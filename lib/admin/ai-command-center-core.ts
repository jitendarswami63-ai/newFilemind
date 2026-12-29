/**
 * Pure TypeScript calculations for the FileMind AI Command Center.
 * Intentionally free of 'server-only' and '@/*' aliases so Node test suites
 * import and verify exact accounting, percentiles, budgets, and fallback chains.
 */

export interface LatencyPercentiles {
  samples: number
  avgMs: number | null
  p50Ms: number | null
  p90Ms: number | null
  p95Ms: number | null
  p99Ms: number | null
  maxMs: number | null
}

export type BudgetHealthState =
  | 'not_configured'
  | 'healthy'
  | 'warning'
  | 'critical'
  | 'exceeded'

export interface TokenBudgetSummary {
  label: string
  period: 'daily' | 'monthly' | 'all_time'
  source: 'admin_config' | 'subscription_pool' | 'unconfigured'
  allocated: number | null
  consumed: number
  remaining: number | null
  consumptionPct: number | null
  status: BudgetHealthState
  warningThresholds: number[]
}

export type CommandCenterProviderStatus =
  | 'healthy'
  | 'degraded'
  | 'unavailable'
  | 'recovering'
  | 'unknown'

export interface FallbackChainAttempt {
  id: string
  attemptNumber: number
  provider: string
  requestedModel: string
  actualModel: string
  requestStatus: string
  isFallback: boolean
  isByok: boolean
  durationMs: number | null
  httpStatus: number | null
  errorCode: string | null
  errorSummary: string | null
  inputTokens: number | null
  outputTokens: number | null
  thinkingTokens: number | null
  cachedTokens: number | null
  embeddingTokens: number | null
  totalTokens: number | null
  estimatedCostUsd: number | null
  estimatedCostInr: number | null
  createdAt: string
  completedAt: string | null
}

export interface FallbackChainRecord {
  requestId: string
  userId: string | null
  feature: string
  documentId: string | null
  startedAt: string
  completedAt: string | null
  originalProvider: string
  originalModel: string
  finalProvider: string
  finalModel: string
  finalStatus: string
  hadFallback: boolean
  retryCount: number
  attemptCount: number
  failureReason: string | null
  failureLatencyMs: number | null
  totalDurationMs: number | null
  additionalFallbackCostUsd: number
  totalCostUsd: number
  totalTokens: number
  attempts: FallbackChainAttempt[]
}

/**
 * Computes exact nearest-rank latency percentiles from recorded millisecond durations.
 */
export function computeLatencyPercentiles(rawDurations: Array<number | null | undefined>): LatencyPercentiles {
  const valid = rawDurations
    .filter((v): v is number => typeof v === 'number' && Number.isFinite(v) && v >= 0)
    .sort((a, b) => a - b)

  if (valid.length === 0) {
    return {
      samples: 0,
      avgMs: null,
      p50Ms: null,
      p90Ms: null,
      p95Ms: null,
      p99Ms: null,
      maxMs: null,
    }
  }

  const percentile = (p: number): number => {
    const idx = Math.min(valid.length - 1, Math.max(0, Math.ceil((p / 100) * valid.length) - 1))
    return Math.round(valid[idx])
  }

  const sum = valid.reduce((acc, n) => acc + n, 0)
  return {
    samples: valid.length,
    avgMs: Math.round(sum / valid.length),
    p50Ms: percentile(50),
    p90Ms: percentile(90),
    p95Ms: percentile(95),
    p99Ms: percentile(99),
    maxMs: Math.round(valid[valid.length - 1]),
  }
}

/**
 * Computes truthful token budget state using:
 *   Remaining = Allocated - Consumed
 *   Consumption % = (Consumed / Allocated) * 100
 * Never invents an allocation when null/undefined.
 */
export function computeBudgetSummary(params: {
  label: string
  period: 'daily' | 'monthly' | 'all_time'
  source: 'admin_config' | 'subscription_pool' | 'unconfigured'
  allocated: number | null | undefined
  consumed: number
  warningThresholds?: number[]
}): TokenBudgetSummary {
  const thresholds = (params.warningThresholds && params.warningThresholds.length > 0
    ? [...params.warningThresholds].sort((a, b) => a - b)
    : [75, 90, 100])
  const consumed = Math.max(0, Math.round(Number(params.consumed) || 0))

  if (
    params.allocated === null ||
    params.allocated === undefined ||
    !Number.isFinite(params.allocated) ||
    params.allocated < 0
  ) {
    return {
      label: params.label,
      period: params.period,
      source: 'unconfigured',
      allocated: null,
      consumed,
      remaining: null,
      consumptionPct: null,
      status: 'not_configured',
      warningThresholds: thresholds,
    }
  }

  const allocated = Math.round(params.allocated)
  if (allocated === 0) {
    return {
      label: params.label,
      period: params.period,
      source: params.source,
      allocated: 0,
      consumed,
      remaining: Math.max(0, 0 - consumed),
      consumptionPct: consumed > 0 ? 100 : 0,
      status: consumed > 0 ? 'exceeded' : 'healthy',
      warningThresholds: thresholds,
    }
  }

  const remaining = allocated - consumed
  const consumptionPct = Number(((consumed / allocated) * 100).toFixed(2))

  let status: BudgetHealthState = 'healthy'
  if (consumptionPct >= 100) {
    status = 'exceeded'
  } else if (consumptionPct >= (thresholds[1] ?? 90)) {
    status = 'critical'
  } else if (consumptionPct >= (thresholds[0] ?? 75)) {
    status = 'warning'
  }

  return {
    label: params.label,
    period: params.period,
    source: params.source,
    allocated,
    consumed,
    remaining,
    consumptionPct,
    status,
    warningThresholds: thresholds,
  }
}

/**
 * Derives truthful operational health from real recorded telemetry & circuit breaker state.
 */
export function deriveProviderHealthStatus(input: {
  totalRequests: number
  successCount: number
  failedCount: number
  serverErrors5xx: number
  timeoutCount: number
  circuitBreakerOpen: boolean
  recentEvents?: Array<{ requestStatus: string; createdAt: string }>
}): CommandCenterProviderStatus {
  if (input.totalRequests === 0 && !input.circuitBreakerOpen) {
    return 'unknown'
  }
  if (input.circuitBreakerOpen) {
    return 'unavailable'
  }

  const failRate = input.totalRequests > 0 ? input.failedCount / input.totalRequests : 0
  const s5xxRate = input.totalRequests > 0 ? input.serverErrors5xx / input.totalRequests : 0

  if (input.successCount === 0 && input.failedCount >= 3) {
    return 'unavailable'
  }

  if (input.recentEvents && input.recentEvents.length >= 2) {
    const sorted = [...input.recentEvents].sort((a, b) => b.createdAt.localeCompare(a.createdAt))
    const latest = sorted[0]
    const priorFailed = sorted.slice(1, 5).some((e) => e.requestStatus === 'failed')
    if (latest.requestStatus === 'completed' && priorFailed && failRate >= 0.1) {
      return 'recovering'
    }
  }

  if (input.serverErrors5xx >= 3 && s5xxRate > 0.25) {
    return 'unavailable'
  }
  if (failRate > 0.1 || input.timeoutCount >= 2 || input.serverErrors5xx >= 2) {
    return 'degraded'
  }
  return 'healthy'
}

/**
 * Groups individual provider API attempts by `request_id` into unified
 * operation records preserving every failed attempt, retry, and cross-provider fallback.
 */
export function buildFallbackChains(
  events: Array<{
    id: string
    request_id: string
    attempt_number: number
    user_id: string | null
    document_id: string | null
    feature: string
    provider: string
    requested_model: string
    actual_model: string
    request_status: string
    is_fallback: boolean
    is_byok: boolean
    duration_ms: number | null
    http_status: number | null
    error_code: string | null
    error_summary: string | null
    input_tokens: number | null
    output_tokens: number | null
    thinking_tokens: number | null
    cached_tokens: number | null
    embedding_tokens: number | null
    total_tokens: number | null
    estimated_cost_usd: number | null
    estimated_cost_inr: number | null
    created_at: string
    completed_at: string | null
  }>
): FallbackChainRecord[] {
  const byRequest = new Map<string, typeof events>()
  for (const ev of events) {
    const arr = byRequest.get(ev.request_id) || []
    arr.push(ev)
    byRequest.set(ev.request_id, arr)
  }

  const chains: FallbackChainRecord[] = []

  for (const [requestId, rawAttempts] of byRequest.entries()) {
    const sorted = [...rawAttempts].sort(
      (a, b) => a.attempt_number - b.attempt_number || a.created_at.localeCompare(b.created_at)
    )
    const first = sorted[0]
    const last = sorted[sorted.length - 1]
    const firstFailure = sorted.find((a) => a.request_status === 'failed') || null

    const hadCrossProviderFallback = sorted.some((a) => a.provider !== first.provider)
    const hadFallback = hadCrossProviderFallback || sorted.some((a) => a.is_fallback)
    const retryCount = Math.max(0, sorted.length - 1)

    let totalDurationMs = 0
    let hasDuration = false
    let totalCostUsd = 0
    let additionalFallbackCostUsd = 0
    let totalTokens = 0

    for (let i = 0; i < sorted.length; i++) {
      const a = sorted[i]
      if (typeof a.duration_ms === 'number' && Number.isFinite(a.duration_ms)) {
        totalDurationMs += a.duration_ms
        hasDuration = true
      }
      const c = typeof a.estimated_cost_usd === 'number' ? a.estimated_cost_usd : 0
      totalCostUsd += c
      if (i > 0 && (a.is_fallback || a.provider !== first.provider)) {
        additionalFallbackCostUsd += c
      }
      if (a.request_status === 'completed' || i === sorted.length - 1) {
        totalTokens += typeof a.total_tokens === 'number' ? a.total_tokens : 0
      }
    }

    chains.push({
      requestId,
      userId: first.user_id,
      feature: first.feature,
      documentId: first.document_id,
      startedAt: first.created_at,
      completedAt: last.completed_at,
      originalProvider: first.provider,
      originalModel: first.requested_model || first.actual_model,
      finalProvider: last.provider,
      finalModel: last.actual_model,
      finalStatus: last.request_status,
      hadFallback,
      retryCount,
      attemptCount: sorted.length,
      failureReason: firstFailure?.error_summary || firstFailure?.error_code || null,
      failureLatencyMs: firstFailure?.duration_ms ?? null,
      totalDurationMs: hasDuration ? totalDurationMs : null,
      additionalFallbackCostUsd: Number(additionalFallbackCostUsd.toFixed(6)),
      totalCostUsd: Number(totalCostUsd.toFixed(6)),
      totalTokens,
      attempts: sorted.map((a) => ({
        id: a.id,
        attemptNumber: a.attempt_number,
        provider: a.provider,
        requestedModel: a.requested_model,
        actualModel: a.actual_model,
        requestStatus: a.request_status,
        isFallback: Boolean(a.is_fallback || a.provider !== first.provider),
        isByok: Boolean(a.is_byok),
        durationMs: a.duration_ms,
        httpStatus: a.http_status,
        errorCode: a.error_code,
        errorSummary: a.error_summary,
        inputTokens: a.input_tokens,
        outputTokens: a.output_tokens,
        thinkingTokens: a.thinking_tokens,
        cachedTokens: a.cached_tokens,
        embeddingTokens: a.embedding_tokens,
        totalTokens: a.total_tokens,
        estimatedCostUsd: a.estimated_cost_usd,
        estimatedCostInr: a.estimated_cost_inr,
        createdAt: a.created_at,
        completedAt: a.completed_at,
      })),
    })
  }

  return chains.sort((a, b) => b.startedAt.localeCompare(a.startedAt))
}

/**
 * Computes conservative projected monthly spend from current month-to-date consumption.
 */
export function computeProjectedMonthlySpend(monthSpendUsd: number, now: Date = new Date()): number {
  const daysInMonth = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 0)).getUTCDate()
  const elapsedDays = Math.max(
    now.getUTCDate() - 1 + (now.getUTCHours() + now.getUTCMinutes() / 60) / 24,
    0.25
  )
  return Number(((monthSpendUsd / elapsedDays) * daysInMonth).toFixed(4))
}
