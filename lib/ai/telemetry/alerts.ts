import type { TelemetryProvider } from '../providers/types.ts'
import { broadcastAdminAiEvent } from './realtime.ts'
import { getTelemetryAdminClient, isMissingMigrationError } from './supabase-admin.ts'

export interface AiAlertConfigRow {
  id: string
  daily_spend_budget_usd: number
  monthly_spend_budget_usd: number
  user_warning_thresholds: number[]
  high_token_request_threshold: number
  spend_spike_hourly_usd: number
  excessive_retry_threshold: number
  repeated_quota_error_threshold: number
  repeated_indexing_fail_threshold: number
  provider_outage_5xx_threshold: number
  window_minutes: number
  updated_by?: string | null
  updated_at?: string | null
}

export const DEFAULT_ALERT_CONFIG: AiAlertConfigRow = {
  id: 'global',
  daily_spend_budget_usd: 0.29,
  monthly_spend_budget_usd: 2.08,
  user_warning_thresholds: [50, 75, 90, 100],
  high_token_request_threshold: 150_000,
  spend_spike_hourly_usd: 0.2,
  excessive_retry_threshold: 3,
  repeated_quota_error_threshold: 5,
  repeated_indexing_fail_threshold: 3,
  provider_outage_5xx_threshold: 5,
  window_minutes: 15,
}

let cachedAlertConfig: { row: AiAlertConfigRow; loadedAt: number } | null = null

export function invalidateAlertConfigCache(): void {
  cachedAlertConfig = null
}

export async function getGlobalAlertConfig(): Promise<AiAlertConfigRow> {
  if (cachedAlertConfig && Date.now() - cachedAlertConfig.loadedAt < 30_000) {
    return cachedAlertConfig.row
  }
  const admin = getTelemetryAdminClient()
  if (!admin) return DEFAULT_ALERT_CONFIG

  try {
    const { data, error } = await admin
      .from('ai_alert_configs')
      .select('*')
      .eq('id', 'global')
      .maybeSingle()

    if (error) {
      if (!isMissingMigrationError(error)) {
        console.warn('[AI Alerts] Failed loading ai_alert_configs:', error.message)
      }
      return DEFAULT_ALERT_CONFIG
    }

    const row: AiAlertConfigRow = data
      ? {
          id: data.id,
          daily_spend_budget_usd: Number(data.daily_spend_budget_usd ?? 5),
          monthly_spend_budget_usd: Number(data.monthly_spend_budget_usd ?? 50),
          user_warning_thresholds: Array.isArray(data.user_warning_thresholds)
            ? data.user_warning_thresholds.map(Number)
            : [75, 90, 100],
          high_token_request_threshold: Number(data.high_token_request_threshold ?? 150_000),
          spend_spike_hourly_usd: Number(data.spend_spike_hourly_usd ?? 2),
          excessive_retry_threshold: Number(data.excessive_retry_threshold ?? 5),
          repeated_quota_error_threshold: Number(data.repeated_quota_error_threshold ?? 5),
          repeated_indexing_fail_threshold: Number(data.repeated_indexing_fail_threshold ?? 3),
          provider_outage_5xx_threshold: Number(data.provider_outage_5xx_threshold ?? 5),
          window_minutes: Number(data.window_minutes ?? 15),
          updated_by: data.updated_by ?? null,
          updated_at: data.updated_at ?? null,
        }
      : DEFAULT_ALERT_CONFIG

    cachedAlertConfig = { row, loadedAt: Date.now() }
    return row
  } catch {
    return DEFAULT_ALERT_CONFIG
  }
}

/**
 * Upserts or deduplicates an alert within a cooldown window and broadcasts to admins.
 */
export async function upsertDeduplicatedAlert(input: {
  alertKey: string
  alertType: string
  severity: 'info' | 'warning' | 'critical'
  userId?: string | null
  provider?: TelemetryProvider | string | null
  model?: string | null
  title: string
  message: string
  metadata?: Record<string, unknown>
  cooldownMinutes?: number
}): Promise<void> {
  const admin = getTelemetryAdminClient()
  if (!admin) return

  const cooldownMs = Math.max(1, input.cooldownMinutes ?? 15) * 60_000
  const cutoffIso = new Date(Date.now() - cooldownMs).toISOString()

  try {
    const { data: existing, error: findErr } = await admin
      .from('ai_alerts')
      .select('id, occurrence_count, last_triggered_at')
      .eq('alert_key', input.alertKey)
      .in('status', ['open', 'acknowledged'])
      .gte('last_triggered_at', cutoffIso)
      .order('last_triggered_at', { ascending: false })
      .limit(1)
      .maybeSingle()

    if (findErr) {
      if (!isMissingMigrationError(findErr)) {
        console.warn('[AI Alerts] Alert lookup error:', findErr.message)
      }
      return
    }

    const nowIso = new Date().toISOString()

    if (existing?.id) {
      const nextCount = Number(existing.occurrence_count || 1) + 1
      await admin
        .from('ai_alerts')
        .update({
          severity: input.severity,
          message: input.message,
          metadata: input.metadata || {},
          occurrence_count: nextCount,
          last_triggered_at: nowIso,
        })
        .eq('id', existing.id)

      await broadcastAdminAiEvent('alert_triggered', {
        id: existing.id,
        alert_key: input.alertKey,
        alert_type: input.alertType,
        severity: input.severity,
        title: input.title,
        message: input.message,
        occurrence_count: nextCount,
        provider: input.provider ?? null,
        model: input.model ?? null,
        user_id: input.userId ?? null,
        last_triggered_at: nowIso,
      })
      return
    }

    const { data: inserted, error: insertErr } = await admin
      .from('ai_alerts')
      .insert({
        alert_key: input.alertKey,
        alert_type: input.alertType,
        severity: input.severity,
        user_id: input.userId || null,
        provider: input.provider || null,
        model: input.model || null,
        title: input.title,
        message: input.message,
        metadata: input.metadata || {},
        status: 'open',
        occurrence_count: 1,
        last_triggered_at: nowIso,
      })
      .select('id')
      .single()

    if (insertErr) {
      if (!isMissingMigrationError(insertErr)) {
        console.warn('[AI Alerts] Failed inserting alert:', insertErr.message)
      }
      return
    }

    await broadcastAdminAiEvent('alert_triggered', {
      id: inserted?.id ?? null,
      alert_key: input.alertKey,
      alert_type: input.alertType,
      severity: input.severity,
      title: input.title,
      message: input.message,
      occurrence_count: 1,
      provider: input.provider ?? null,
      model: input.model ?? null,
      user_id: input.userId ?? null,
      last_triggered_at: nowIso,
    })
  } catch (err) {
    console.warn('[AI Alerts] Unexpected alert evaluation error:', err)
  }
}

/**
 * Evaluates event anomalies (high single-request tokens, spend spikes, excessive retries,
 * repeated 429 quota errors, repeated indexing failures, and 5xx provider outages).
 */
export async function evaluatePostAttemptAlerts(params: {
  userId?: string | null
  provider: TelemetryProvider
  model: string
  feature: string
  attemptNumber: number
  requestStatus: 'completed' | 'failed' | 'cancelled'
  totalTokens: number | null
  estimatedCostUsd: number | null
  httpStatus: number | null
  errorCode: string | null
}): Promise<void> {
  const admin = getTelemetryAdminClient()
  if (!admin) return

  try {
    const config = await getGlobalAlertConfig()
    const windowIso = new Date(Date.now() - config.window_minutes * 60_000).toISOString()

    // 1. Unusually high single-request token usage
    if (
      params.totalTokens !== null &&
      params.totalTokens >= config.high_token_request_threshold
    ) {
      await upsertDeduplicatedAlert({
        alertKey: `high_token:${params.feature}:${params.userId || 'system'}`,
        alertType: 'high_token_consumption',
        severity: 'warning',
        userId: params.userId,
        provider: params.provider,
        model: params.model,
        title: 'High Single-Request Token Consumption',
        message: `${params.feature} consumed ${params.totalTokens.toLocaleString()} tokens on ${params.model} (threshold ${config.high_token_request_threshold.toLocaleString()}).`,
        metadata: {
          feature: params.feature,
          total_tokens: params.totalTokens,
          threshold: config.high_token_request_threshold,
        },
        cooldownMinutes: config.window_minutes,
      })
    }

    // 2. Repeated quota (429) errors across provider
    if (params.httpStatus === 429 || params.errorCode === 'PROVIDER_QUOTA_429') {
      const { count } = await admin
        .from('ai_usage_events')
        .select('id', { count: 'exact', head: true })
        .eq('provider', params.provider)
        .gte('created_at', windowIso)
        .or('http_status.eq.429,error_code.eq.PROVIDER_QUOTA_429')

      if ((count ?? 0) >= config.repeated_quota_error_threshold) {
        await upsertDeduplicatedAlert({
          alertKey: `quota_storm:${params.provider}`,
          alertType: 'repeated_quota_errors',
          severity: 'critical',
          provider: params.provider,
          model: params.model,
          title: `Repeated ${params.provider.toUpperCase()} 429 Quota Errors`,
          message: `${count} quota errors observed on ${params.provider} within the last ${config.window_minutes} minutes.`,
          metadata: { count, window_minutes: config.window_minutes },
          cooldownMinutes: config.window_minutes,
        })
      }
    }

    // 3. Provider 5xx outages
    if (params.httpStatus !== null && params.httpStatus >= 500) {
      const { count } = await admin
        .from('ai_usage_events')
        .select('id', { count: 'exact', head: true })
        .eq('provider', params.provider)
        .gte('http_status', 500)
        .gte('created_at', windowIso)

      if ((count ?? 0) >= config.provider_outage_5xx_threshold) {
        await upsertDeduplicatedAlert({
          alertKey: `provider_5xx:${params.provider}`,
          alertType: 'provider_outage',
          severity: 'critical',
          provider: params.provider,
          model: params.model,
          title: `${params.provider.toUpperCase()} 5xx Provider Instability`,
          message: `${count} server errors (HTTP 5xx) from ${params.provider} in the past ${config.window_minutes} minutes.`,
          metadata: { count, window_minutes: config.window_minutes },
          cooldownMinutes: config.window_minutes,
        })
      }
    }

    // 4. Excessive retry attempts
    if (params.attemptNumber > 1) {
      const { count } = await admin
        .from('ai_usage_events')
        .select('id', { count: 'exact', head: true })
        .gt('attempt_number', 1)
        .gte('created_at', windowIso)

      if ((count ?? 0) >= config.excessive_retry_threshold) {
        await upsertDeduplicatedAlert({
          alertKey: `excessive_retries:${params.provider}`,
          alertType: 'excessive_retries',
          severity: 'warning',
          provider: params.provider,
          model: params.model,
          title: 'Excessive AI Retry Activity',
          message: `${count} retry attempts triggered across AI calls within the past ${config.window_minutes} minutes.`,
          metadata: { count, window_minutes: config.window_minutes },
          cooldownMinutes: config.window_minutes,
        })
      }
    }

    // 5. Repeated semantic indexing / embedding failures
    if (
      params.requestStatus === 'failed' &&
      (params.feature.includes('embedding') || params.feature.includes('index'))
    ) {
      const { count } = await admin
        .from('ai_usage_events')
        .select('id', { count: 'exact', head: true })
        .eq('request_status', 'failed')
        .gte('created_at', windowIso)
        .or('feature.ilike.%embedding%,feature.ilike.%index%')

      if ((count ?? 0) >= config.repeated_indexing_fail_threshold) {
        await upsertDeduplicatedAlert({
          alertKey: `indexing_failures:${params.provider}`,
          alertType: 'repeated_indexing_failures',
          severity: 'critical',
          provider: params.provider,
          model: params.model,
          title: 'Repeated Embedding / Indexing Failures',
          message: `${count} embedding or semantic indexing failures detected in the past ${config.window_minutes} minutes.`,
          metadata: { count, window_minutes: config.window_minutes },
          cooldownMinutes: config.window_minutes,
        })
      }
    }

    // 6. Spend spike & daily budget alerts
    if (params.estimatedCostUsd && params.estimatedCostUsd > 0) {
      const hourAgoIso = new Date(Date.now() - 60 * 60_000).toISOString()
      const todayKey = new Date().toISOString().slice(0, 10)

      const [{ data: hourRows }, { data: todayRows }] = await Promise.all([
        admin
          .from('ai_usage_events')
          .select('estimated_cost_usd')
          .gte('created_at', hourAgoIso)
          .not('estimated_cost_usd', 'is', null),
        admin
          .from('ai_usage_daily_rollups')
          .select('estimated_cost_usd')
          .eq('usage_date', todayKey),
      ])

      const hourlySpend = (hourRows || []).reduce(
        (sum, r) => sum + Number(r.estimated_cost_usd || 0),
        0
      )
      if (hourlySpend >= config.spend_spike_hourly_usd && config.spend_spike_hourly_usd > 0) {
        await upsertDeduplicatedAlert({
          alertKey: `spend_spike:${todayKey}`,
          alertType: 'spend_spike',
          severity: 'critical',
          title: 'Hourly AI Spend Spike Detected',
          message: `Estimated hourly expenditure reached $${hourlySpend.toFixed(4)} (threshold $${config.spend_spike_hourly_usd.toFixed(2)}/hr).`,
          metadata: { hourly_spend_usd: hourlySpend, threshold_usd: config.spend_spike_hourly_usd },
          cooldownMinutes: 30,
        })
      }

      const dailySpend = (todayRows || []).reduce(
        (sum, r) => sum + Number(r.estimated_cost_usd || 0),
        0
      )
      if (dailySpend >= config.daily_spend_budget_usd && config.daily_spend_budget_usd > 0) {
        await upsertDeduplicatedAlert({
          alertKey: `daily_budget:${todayKey}`,
          alertType: 'global_daily_budget',
          severity: 'critical',
          title: 'Global Daily AI Spend Budget Reached',
          message: `Estimated expenditure today reached $${dailySpend.toFixed(4)} vs daily budget $${config.daily_spend_budget_usd.toFixed(2)}.`,
          metadata: { daily_spend_usd: dailySpend, daily_budget_usd: config.daily_spend_budget_usd },
          cooldownMinutes: 60,
        })
      }
    }
  } catch (err) {
    console.warn('[AI Alerts] Post-attempt alert check error:', err)
  }
}
