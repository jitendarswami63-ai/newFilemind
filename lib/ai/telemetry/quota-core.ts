import type { BillingTier } from '../providers/types.ts'

export interface EffectiveAiLimits {
  tier: BillingTier
  dailyTokenLimit: number | null
  monthlyTokenLimit: number | null
  dailyRequestLimit: number | null
  monthlyRequestLimit: number | null
  monthlySpendLimitUsd: number | null
  warningThresholds: number[]
  hardLimitEnabled: boolean
  hasUserOverride: boolean
}

export interface PlanDefaultLimitRow {
  tier: BillingTier
  daily_token_limit: number | null
  monthly_token_limit: number | null
  daily_request_limit: number | null
  monthly_request_limit: number | null
  monthly_spend_limit_usd: number | null
  warning_thresholds?: number[] | null
  hard_limit_enabled?: boolean | null
}

export interface UserLimitOverrideRow {
  user_id: string
  daily_token_limit?: number | null
  monthly_token_limit?: number | null
  daily_request_limit?: number | null
  monthly_request_limit?: number | null
  monthly_spend_limit_usd?: number | null
  warning_thresholds?: number[] | null
  hard_limit_enabled?: boolean | null
  notes?: string | null
  updated_by?: string | null
  updated_at?: string | null
}

export interface PeriodCounterSnapshot {
  confirmedRequests: number
  reservedRequests: number
  confirmedTokens: number
  reservedTokens: number
  confirmedCostUsd: number
  reservedCostUsd: number
}

export interface QuotaMetricSummary {
  used: number
  reserved: number
  limit: number | null
  remaining: number | null
  pct: number | null
}

export interface UserQuotaStatusSummary {
  dailyTokens: QuotaMetricSummary
  monthlyTokens: QuotaMetricSummary
  dailyRequests: QuotaMetricSummary
  monthlyRequests: QuotaMetricSummary
  monthlySpendUsd: QuotaMetricSummary
  highestPct: number
  crossedThresholds: number[]
  isBlocked: boolean
}

export const PLAN_DEFAULT_LIMITS_FALLBACK: Record<BillingTier, PlanDefaultLimitRow> = {
  free: {
    tier: 'free',
    daily_token_limit: 0,
    monthly_token_limit: 0,
    daily_request_limit: 0,
    monthly_request_limit: 0,
    monthly_spend_limit_usd: 0,
    warning_thresholds: [75, 90, 100],
    hard_limit_enabled: true,
  },
  pro: {
    tier: 'pro',
    daily_token_limit: 1_500_000,
    monthly_token_limit: 15_000_000,
    daily_request_limit: 100,
    monthly_request_limit: 500,
    monthly_spend_limit_usd: 5,
    warning_thresholds: [75, 90, 100],
    hard_limit_enabled: true,
  },
  elite: {
    tier: 'elite',
    daily_token_limit: 10_000_000,
    monthly_token_limit: 100_000_000,
    daily_request_limit: 500,
    monthly_request_limit: 2500,
    monthly_spend_limit_usd: 20,
    warning_thresholds: [75, 90, 100],
    hard_limit_enabled: true,
  },
}

/**
 * Returns canonical UTC period keys matching SQL `ai_usage_period_counters` and `ai_usage_daily_rollups`.
 */
export function getPeriodKeys(now: Date = new Date()): {
  dailyKey: string
  monthlyKey: string
  usageDate: string
} {
  const iso = now.toISOString()
  const usageDate = iso.slice(0, 10)
  const monthlyKey = iso.slice(0, 7)
  return {
    dailyKey: usageDate,
    monthlyKey,
    usageDate,
  }
}

export function normalizeTierName(raw: string | null | undefined): BillingTier {
  const lower = (raw || '').toLowerCase().trim()
  if (lower === 'pro' || lower === 'elite') return lower
  return 'free'
}

export function normalizeWarningThresholds(raw: unknown): number[] {
  if (!Array.isArray(raw) || raw.length === 0) return [75, 90, 100]
  const clean = raw
    .map((v) => Number(v))
    .filter((v) => Number.isFinite(v) && v > 0 && v <= 1000)
    .map((v) => Math.round(v))
  return clean.length > 0 ? Array.from(new Set(clean)).sort((a, b) => a - b) : [75, 90, 100]
}

/**
 * Resolves effective per-user limits by merging override columns cleanly over plan defaults.
 */
export function resolveEffectiveLimits(
  tierInput: string | null | undefined,
  planDefault?: Partial<PlanDefaultLimitRow> | null,
  userOverride?: Partial<UserLimitOverrideRow> | null,
  fallbackMonthlyRequestLimit?: number | null
): EffectiveAiLimits {
  const tier = normalizeTierName(tierInput)
  const base = PLAN_DEFAULT_LIMITS_FALLBACK[tier]

  const hasUserOverride = Boolean(
    userOverride &&
      (userOverride.daily_token_limit != null ||
        userOverride.monthly_token_limit != null ||
        userOverride.daily_request_limit != null ||
        userOverride.monthly_request_limit != null ||
        userOverride.monthly_spend_limit_usd != null ||
        userOverride.hard_limit_enabled != null ||
        (Array.isArray(userOverride.warning_thresholds) && userOverride.warning_thresholds.length > 0))
  )

  const dailyTokenLimit =
    userOverride?.daily_token_limit ??
    planDefault?.daily_token_limit ??
    base.daily_token_limit ??
    null

  const monthlyTokenLimit =
    userOverride?.monthly_token_limit ??
    planDefault?.monthly_token_limit ??
    base.monthly_token_limit ??
    null

  const dailyRequestLimit =
    userOverride?.daily_request_limit ??
    planDefault?.daily_request_limit ??
    base.daily_request_limit ??
    null

  const monthlyRequestLimit =
    userOverride?.monthly_request_limit ??
    (fallbackMonthlyRequestLimit != null ? fallbackMonthlyRequestLimit : null) ??
    planDefault?.monthly_request_limit ??
    base.monthly_request_limit ??
    null

  const monthlySpendLimitUsd =
    userOverride?.monthly_spend_limit_usd ??
    planDefault?.monthly_spend_limit_usd ??
    base.monthly_spend_limit_usd ??
    null

  const warningThresholds = normalizeWarningThresholds(
    userOverride?.warning_thresholds ??
      planDefault?.warning_thresholds ??
      base.warning_thresholds
  )

  const hardLimitEnabled =
    userOverride?.hard_limit_enabled ??
    planDefault?.hard_limit_enabled ??
    base.hard_limit_enabled ??
    true

  return {
    tier,
    dailyTokenLimit: dailyTokenLimit !== null ? Number(dailyTokenLimit) : null,
    monthlyTokenLimit: monthlyTokenLimit !== null ? Number(monthlyTokenLimit) : null,
    dailyRequestLimit: dailyRequestLimit !== null ? Number(dailyRequestLimit) : null,
    monthlyRequestLimit: monthlyRequestLimit !== null ? Number(monthlyRequestLimit) : null,
    monthlySpendLimitUsd: monthlySpendLimitUsd !== null ? Number(monthlySpendLimitUsd) : null,
    warningThresholds,
    hardLimitEnabled,
    hasUserOverride,
  }
}

function buildMetricSummary(used: number, reserved: number, limit: number | null): QuotaMetricSummary {
  const safeUsed = Math.max(0, Number(used) || 0)
  const safeReserved = Math.max(0, Number(reserved) || 0)
  if (limit === null || !Number.isFinite(limit)) {
    return {
      used: safeUsed,
      reserved: safeReserved,
      limit: null,
      remaining: null,
      pct: null,
    }
  }
  const effectiveUsed = safeUsed + safeReserved
  const safeLimit = Math.max(0, Number(limit))
  const remaining = Math.max(0, safeLimit - effectiveUsed)
  const pct =
    safeLimit === 0
      ? (effectiveUsed > 0 ? 100 : 0)
      : Number(Math.min(999, (effectiveUsed / safeLimit) * 100).toFixed(2))

  return {
    used: safeUsed,
    reserved: safeReserved,
    limit: safeLimit,
    remaining,
    pct,
  }
}

/**
 * Computes full remaining / percent / warning threshold state across daily & monthly counters.
 */
export function computeQuotaStatusSummary(
  limits: EffectiveAiLimits,
  daily: Partial<PeriodCounterSnapshot>,
  monthly: Partial<PeriodCounterSnapshot>
): UserQuotaStatusSummary {
  const dailyTokens = buildMetricSummary(
    daily.confirmedTokens ?? 0,
    daily.reservedTokens ?? 0,
    limits.dailyTokenLimit
  )
  const monthlyTokens = buildMetricSummary(
    monthly.confirmedTokens ?? 0,
    monthly.reservedTokens ?? 0,
    limits.monthlyTokenLimit
  )
  const dailyRequests = buildMetricSummary(
    daily.confirmedRequests ?? 0,
    daily.reservedRequests ?? 0,
    limits.dailyRequestLimit
  )
  const monthlyRequests = buildMetricSummary(
    monthly.confirmedRequests ?? 0,
    monthly.reservedRequests ?? 0,
    limits.monthlyRequestLimit
  )
  const monthlySpendUsd = buildMetricSummary(
    monthly.confirmedCostUsd ?? 0,
    monthly.reservedCostUsd ?? 0,
    limits.monthlySpendLimitUsd
  )

  const pcts = [
    dailyTokens.pct,
    monthlyTokens.pct,
    dailyRequests.pct,
    monthlyRequests.pct,
    monthlySpendUsd.pct,
  ].filter((p): p is number => p !== null)

  const highestPct = pcts.length > 0 ? Math.max(...pcts) : 0
  const crossedThresholds = limits.warningThresholds.filter((t) => highestPct >= t)

  const isBlocked =
    limits.hardLimitEnabled &&
    ((dailyTokens.limit !== null && dailyTokens.used + dailyTokens.reserved >= dailyTokens.limit && dailyTokens.limit > 0) ||
      (monthlyTokens.limit !== null && monthlyTokens.used + monthlyTokens.reserved >= monthlyTokens.limit && monthlyTokens.limit > 0) ||
      (dailyRequests.limit !== null && dailyRequests.used + dailyRequests.reserved >= dailyRequests.limit && dailyRequests.limit > 0) ||
      (monthlyRequests.limit !== null && monthlyRequests.used + monthlyRequests.reserved >= monthlyRequests.limit && monthlyRequests.limit > 0) ||
      (monthlySpendUsd.limit !== null && monthlySpendUsd.used + monthlySpendUsd.reserved >= monthlySpendUsd.limit && monthlySpendUsd.limit > 0))

  return {
    dailyTokens,
    monthlyTokens,
    dailyRequests,
    monthlyRequests,
    monthlySpendUsd,
    highestPct,
    crossedThresholds,
    isBlocked,
  }
}

/**
 * Identifies newly crossed warning thresholds (e.g. 75%, 90%, 100%) on transition.
 */
export function findNewlyCrossedThresholds(
  previousPct: number,
  currentPct: number,
  thresholds: number[] = [75, 90, 100]
): number[] {
  const ordered = normalizeWarningThresholds(thresholds)
  return ordered.filter((t) => previousPct < t && currentPct >= t)
}
