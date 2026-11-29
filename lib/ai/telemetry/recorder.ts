import crypto from 'crypto'
import type {
  BillingTier,
  ProviderUsageMetrics,
  TelemetryProvider,
} from '../providers/types.ts'
import { evaluatePostAttemptAlerts } from './alerts.ts'
import { estimateAttemptCost } from './pricing.ts'
import { getPeriodKeys, normalizeTierName } from './quota-core.ts'
import { broadcastAdminAiEvent } from './realtime.ts'
import { getTelemetryAdminClient, isMissingMigrationError } from './supabase-admin.ts'
import { unreportedUsageMetrics } from './usage-extractors.ts'

export interface StartAiAttemptParams {
  requestId?: string
  attemptNumber?: number
  userId?: string | null
  documentId?: string | null
  billingTier?: BillingTier | string | null
  provider: TelemetryProvider
  requestedModel: string
  actualModel?: string
  feature: string
  operationType: string
  triggerSource?: string
  isFallback?: boolean
  isByok?: boolean
}

export interface RecordAiAttemptParams extends StartAiAttemptParams {
  actualModel: string
  requestStatus: 'completed' | 'failed' | 'cancelled'
  usage?: ProviderUsageMetrics | null
  durationMs?: number | null
  httpStatus?: number | null
  errorCode?: string | null
  errorSummary?: string | null
}

export interface RecordedAiAttemptOutcome {
  eventId: string | null
  estimatedCostUsd: number | null
  estimatedCostInr: number | null
  totalTokens: number
}

export function createTelemetryRequestId(existing?: string): string {
  if (existing && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(existing)) {
    return existing
  }
  return crypto.randomUUID()
}

/**
 * Records an in-flight AI provider attempt (`active` state) and notifies live Admin dashboards.
 * Safe no-op if Supabase env is unavailable or Migration 19 has not yet been applied.
 */
export async function startAiAttempt(params: StartAiAttemptParams): Promise<string> {
  const requestId = createTelemetryRequestId(params.requestId)
  const attemptNumber = Math.max(1, params.attemptNumber ?? 1)
  const billingTier = normalizeTierName(params.billingTier)
  const actualModel = params.actualModel || params.requestedModel
  const { usageDate } = getPeriodKeys()

  const admin = getTelemetryAdminClient()
  if (!admin) return requestId

  try {
    const { error } = await admin.rpc('record_ai_usage_event_and_rollup', {
      p_request_id: requestId,
      p_attempt_number: attemptNumber,
      p_user_id: params.userId || null,
      p_document_id: params.documentId || null,
      p_billing_tier: billingTier,
      p_provider: params.provider,
      p_requested_model: params.requestedModel,
      p_actual_model: actualModel,
      p_feature: params.feature,
      p_operation_type: params.operationType,
      p_trigger_source: params.triggerSource || null,
      p_is_fallback: Boolean(params.isFallback),
      p_is_byok: Boolean(params.isByok),
      p_request_status: 'active',
      p_input_tokens: null,
      p_output_tokens: null,
      p_thinking_tokens: null,
      p_cached_tokens: null,
      p_tool_use_tokens: null,
      p_embedding_tokens: null,
      p_total_tokens: null,
      p_audio_seconds: null,
      p_tts_characters: null,
      p_token_accuracy: 'provider_reported',
      p_pricing_version_id: null,
      p_pricing_version: null,
      p_estimated_cost_usd: null,
      p_fx_rate_usd_to_inr: null,
      p_fx_rate_recorded_at: null,
      p_estimated_cost_inr: null,
      p_cost_status: params.isByok ? 'byok_external' : 'estimated',
      p_duration_ms: null,
      p_http_status: null,
      p_error_code: null,
      p_error_summary: null,
      p_usage_date: usageDate,
    })

    if (error && !isMissingMigrationError(error)) {
      console.warn('[AI Telemetry] startAiAttempt RPC failed:', error.message)
    }

    await broadcastAdminAiEvent('request_started', {
      request_id: requestId,
      attempt_number: attemptNumber,
      user_id: params.userId || null,
      document_id: params.documentId || null,
      billing_tier: billingTier,
      provider: params.provider,
      requested_model: params.requestedModel,
      actual_model: actualModel,
      feature: params.feature,
      operation_type: params.operationType,
      trigger_source: params.triggerSource || null,
      is_fallback: Boolean(params.isFallback),
      is_byok: Boolean(params.isByok),
      request_status: 'active',
    })
  } catch (err) {
    console.warn('[AI Telemetry] startAiAttempt skipped:', err instanceof Error ? err.message : err)
  }

  return requestId
}

/**
 * Settles an AI provider attempt (`completed` | `failed` | `cancelled`), updates daily rollups
 * atomically inside Postgres, checks alert rules, and broadcasts live telemetry updates.
 */
export async function recordAiAttempt(
  params: RecordAiAttemptParams
): Promise<RecordedAiAttemptOutcome> {
  const requestId = createTelemetryRequestId(params.requestId)
  const attemptNumber = Math.max(1, params.attemptNumber ?? 1)
  const billingTier = normalizeTierName(params.billingTier)
  const usage = params.usage ?? unreportedUsageMetrics()
  const { usageDate } = getPeriodKeys()

  const costResult = await estimateAttemptCost({
    provider: params.provider,
    modelId: params.actualModel,
    billingTier,
    usage,
    isByok: params.isByok,
  })

  const totalTokens = Math.max(
    0,
    usage.totalTokens ??
      ((usage.inputTokens ?? 0) +
        (usage.outputTokens ?? 0) +
        (usage.thinkingTokens ?? 0) +
        (usage.toolUseTokens ?? 0) +
        (usage.embeddingTokens ?? 0))
  )

  const admin = getTelemetryAdminClient()
  if (!admin) {
    return {
      eventId: null,
      estimatedCostUsd: costResult.estimatedCostUsd,
      estimatedCostInr: costResult.estimatedCostInr,
      totalTokens,
    }
  }

  let eventId: string | null = null

  try {
    const { data, error } = await admin.rpc('record_ai_usage_event_and_rollup', {
      p_request_id: requestId,
      p_attempt_number: attemptNumber,
      p_user_id: params.userId || null,
      p_document_id: params.documentId || null,
      p_billing_tier: billingTier,
      p_provider: params.provider,
      p_requested_model: params.requestedModel,
      p_actual_model: params.actualModel,
      p_feature: params.feature,
      p_operation_type: params.operationType,
      p_trigger_source: params.triggerSource || null,
      p_is_fallback: Boolean(params.isFallback),
      p_is_byok: Boolean(params.isByok),
      p_request_status: params.requestStatus,
      p_input_tokens: usage.inputTokens,
      p_output_tokens: usage.outputTokens,
      p_thinking_tokens: usage.thinkingTokens,
      p_cached_tokens: usage.cachedTokens,
      p_tool_use_tokens: usage.toolUseTokens,
      p_embedding_tokens: usage.embeddingTokens,
      p_total_tokens: usage.totalTokens,
      p_audio_seconds: usage.audioSeconds ?? null,
      p_tts_characters: usage.ttsCharacters ?? null,
      p_token_accuracy: usage.tokenAccuracy,
      p_pricing_version_id: costResult.pricingVersionId,
      p_pricing_version: costResult.pricingVersion,
      p_estimated_cost_usd: costResult.estimatedCostUsd,
      p_fx_rate_usd_to_inr: costResult.fxRateUsdToInr,
      p_fx_rate_recorded_at: costResult.fxRateRecordedAt,
      p_estimated_cost_inr: costResult.estimatedCostInr,
      p_cost_status: costResult.costStatus,
      p_duration_ms:
        typeof params.durationMs === 'number' && Number.isFinite(params.durationMs)
          ? Math.max(0, Math.round(params.durationMs))
          : null,
      p_http_status: params.httpStatus ?? null,
      p_error_code: params.errorCode || null,
      p_error_summary: params.errorSummary || null,
      p_usage_date: usageDate,
    })

    if (error) {
      if (!isMissingMigrationError(error)) {
        console.warn('[AI Telemetry] recordAiAttempt RPC failed:', error.message)
      }
    } else if (typeof data === 'string') {
      eventId = data
    }

    const broadcastName =
      params.requestStatus === 'completed' ? 'request_completed' : 'request_failed'

    await broadcastAdminAiEvent(broadcastName, {
      id: eventId,
      request_id: requestId,
      attempt_number: attemptNumber,
      user_id: params.userId || null,
      document_id: params.documentId || null,
      billing_tier: billingTier,
      provider: params.provider,
      requested_model: params.requestedModel,
      actual_model: params.actualModel,
      feature: params.feature,
      operation_type: params.operationType,
      trigger_source: params.triggerSource || null,
      is_fallback: Boolean(params.isFallback),
      is_byok: Boolean(params.isByok),
      request_status: params.requestStatus,
      input_tokens: usage.inputTokens,
      output_tokens: usage.outputTokens,
      thinking_tokens: usage.thinkingTokens,
      cached_tokens: usage.cachedTokens,
      embedding_tokens: usage.embeddingTokens,
      total_tokens: usage.totalTokens,
      audio_seconds: usage.audioSeconds ?? null,
      tts_characters: usage.ttsCharacters ?? null,
      token_accuracy: usage.tokenAccuracy,
      estimated_cost_usd: costResult.estimatedCostUsd,
      estimated_cost_inr: costResult.estimatedCostInr,
      cost_status: costResult.costStatus,
      duration_ms: params.durationMs ?? null,
      http_status: params.httpStatus ?? null,
      error_code: params.errorCode ?? null,
      error_summary: params.errorSummary ?? null,
    })

    if (params.httpStatus === 429 || (params.httpStatus !== null && params.httpStatus !== undefined && params.httpStatus >= 500) || params.isFallback) {
      await broadcastAdminAiEvent('provider_health_updated', {
        provider: params.provider,
        model: params.actualModel,
        http_status: params.httpStatus ?? null,
        error_code: params.errorCode ?? null,
        is_fallback: Boolean(params.isFallback),
        attempt_number: attemptNumber,
        request_status: params.requestStatus,
      })
    }

    await evaluatePostAttemptAlerts({
      userId: params.userId,
      provider: params.provider,
      model: params.actualModel,
      feature: params.feature,
      attemptNumber,
      requestStatus: params.requestStatus,
      totalTokens: usage.totalTokens,
      estimatedCostUsd: costResult.estimatedCostUsd,
      httpStatus: params.httpStatus ?? null,
      errorCode: params.errorCode ?? null,
    })
  } catch (err) {
    console.warn('[AI Telemetry] recordAiAttempt error:', err instanceof Error ? err.message : err)
  }

  return {
    eventId,
    estimatedCostUsd: costResult.estimatedCostUsd,
    estimatedCostInr: costResult.estimatedCostInr,
    totalTokens,
  }
}

/**
 * Broadcasts privacy-safe document / indexing job lifecycle transitions to the Admin Activity Feed.
 */
export async function broadcastJobStatusChange(payload: {
  documentId: string
  userId?: string | null
  feature: string
  status: string
  detail?: string
}): Promise<void> {
  await broadcastAdminAiEvent('job_status_changed', {
    document_id: payload.documentId,
    user_id: payload.userId || null,
    feature: payload.feature,
    status: payload.status,
    detail: payload.detail || null,
  })
}
