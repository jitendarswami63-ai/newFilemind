import crypto from 'crypto'
import type { BillingTier } from '../providers/types.ts'
import { PLAN_CONFIGS } from '../../subscription/plans.ts'
import { upsertDeduplicatedAlert } from './alerts.ts'
import {
  computeQuotaStatusSummary,
  findNewlyCrossedThresholds,
  getPeriodKeys,
  normalizeTierName,
  resolveEffectiveLimits,
  type UserQuotaStatusSummary,
} from './quota-core.ts'
import { broadcastAdminAiEvent } from './realtime.ts'
import { getTelemetryAdminClient, isMissingMigrationError } from './supabase-admin.ts'

export interface ReserveQuotaParams {
  userId: string
  requestId?: string
  feature: string
  tier: BillingTier | string
  estimatedTokens?: number
  estimatedCostUsd?: number
  skipHardLimits?: boolean
}

export interface ReserveQuotaResult {
  allowed: boolean
  reservationId: string | null
  requestId: string
  reasonCode?: string
  limit?: number | null
  used?: number | null
  statusMessage?: string
  httpStatus?: number
}

export interface ReconcileQuotaParams {
  reservationId?: string | null
  userId?: string | null
  actualTokens?: number
  actualCostUsd?: number
  countRequest?: boolean
  syncAskCounter?: boolean
  tier?: BillingTier | string
}

/**
 * Atomically reserves request/token/spend allowance for a user using Postgres row locks
 * (`reserve_ai_quota`) so concurrent API requests cannot exceed limits.
 * Falls back cleanly if Migration 19 has not been applied yet.
 */
export async function reserveUserAiQuota(
  params: ReserveQuotaParams
): Promise<ReserveQuotaResult> {
  const requestId = params.requestId || crypto.randomUUID()
  const tier = normalizeTierName(params.tier)
  const { dailyKey, monthlyKey } = getPeriodKeys()
  const defaultMonthlyReq = PLAN_CONFIGS[tier].monthlyAiAllowance

  const admin = getTelemetryAdminClient()
  if (!admin) {
    return {
      allowed: true,
      reservationId: null,
      requestId,
    }
  }

  try {
    const { data, error } = await admin.rpc('reserve_ai_quota', {
      p_user_id: params.userId,
      p_request_id: requestId,
      p_feature: params.feature,
      p_tier: tier,
      p_daily_key: dailyKey,
      p_monthly_key: monthlyKey,
      p_estimated_tokens: Math.max(0, Math.round(params.estimatedTokens ?? 0)),
      p_estimated_cost_usd: Math.max(0, Number(params.estimatedCostUsd ?? 0)),
      p_default_monthly_req: defaultMonthlyReq,
      p_skip_hard_limits: Boolean(params.skipHardLimits),
    })

    if (error) {
      if (isMissingMigrationError(error)) {
        return {
          allowed: true,
          reservationId: null,
          requestId,
        }
      }
      console.warn('[AI Quota] reserve_ai_quota RPC error:', error.message)
      return {
        allowed: true,
        reservationId: null,
        requestId,
      }
    }

    const res = (data || {}) as Record<string, unknown>
    const allowed = Boolean(res.allowed)

    if (!allowed) {
      const reasonCode = String(res.reason_code || 'AI_LIMIT_EXCEEDED')
      const limit = typeof res.limit === 'number' ? res.limit : null
      const used = typeof res.used === 'number' ? res.used : null

      let friendly = 'Your AI usage allowance has been reached for this period.'
      if (reasonCode === 'DAILY_REQUEST_LIMIT_EXCEEDED') {
        friendly = `Daily AI request limit reached (${used ?? 0}/${limit ?? 0}).`
      } else if (reasonCode === 'MONTHLY_REQUEST_LIMIT_EXCEEDED') {
        friendly = `Monthly AI request limit reached (${used ?? 0}/${limit ?? 0}).`
      } else if (reasonCode === 'DAILY_TOKEN_LIMIT_EXCEEDED') {
        friendly = `Daily token allowance reached (${(used ?? 0).toLocaleString()}/${(limit ?? 0).toLocaleString()} tokens).`
      } else if (reasonCode === 'MONTHLY_TOKEN_LIMIT_EXCEEDED') {
        friendly = `Monthly token allowance reached (${(used ?? 0).toLocaleString()}/${(limit ?? 0).toLocaleString()} tokens).`
      } else if (reasonCode === 'MONTHLY_SPEND_LIMIT_EXCEEDED') {
        friendly = `Monthly AI spend budget reached ($${Number(used ?? 0).toFixed(4)}/$${Number(limit ?? 0).toFixed(2)}).`
      }

      await upsertDeduplicatedAlert({
        alertKey: `user_limit_blocked:${params.userId}:${monthlyKey}:${reasonCode}`,
        alertType: 'user_limit_threshold',
        severity: 'critical',
        userId: params.userId,
        title: `User AI Limit Reached (100%)`,
        message: `${friendly} (${params.feature})`,
        metadata: { reason_code: reasonCode, limit, used, feature: params.feature, tier },
        cooldownMinutes: 30,
      })

      return {
        allowed: false,
        reservationId: null,
        requestId,
        reasonCode,
        limit,
        used,
        statusMessage: friendly,
        httpStatus: 429,
      }
    }

    return {
      allowed: true,
      reservationId: typeof res.reservation_id === 'string' ? res.reservation_id : null,
      requestId,
    }
  } catch (err) {
    console.warn('[AI Quota] Unexpected error during reserveUserAiQuota:', err)
    return {
      allowed: true,
      reservationId: null,
      requestId,
    }
  }
}

/**
 * Settles an in-flight quota reservation with actual provider-reported tokens/cost
 * (or releases the reservation cleanly if the operation did not execute) and checks warning thresholds.
 */
export async function reconcileUserAiQuota(
  params: ReconcileQuotaParams
): Promise<void> {
  const admin = getTelemetryAdminClient()
  if (!admin || (!params.reservationId && !params.userId)) return

  const tier = normalizeTierName(params.tier)
  const { dailyKey, monthlyKey } = getPeriodKeys()

  try {
    const { data, error } = await admin.rpc('reconcile_ai_usage', {
      p_reservation_id: params.reservationId || null,
      p_user_id: params.userId || null,
      p_daily_key: dailyKey,
      p_monthly_key: monthlyKey,
      p_actual_tokens: Math.max(0, Math.round(params.actualTokens ?? 0)),
      p_actual_cost_usd: Math.max(0, Number(params.actualCostUsd ?? 0)),
      p_count_request: params.countRequest ?? true,
      p_sync_ask_counter: params.syncAskCounter ?? false,
      p_tier: tier,
    })

    if (error) {
      if (!isMissingMigrationError(error)) {
        console.warn('[AI Quota] reconcile_ai_usage RPC error:', error.message)
      }
      return
    }

    if (!params.userId) return

    const summary = await getUserQuotaStatus(params.userId, tier)
    if (summary) {
      await broadcastAdminAiEvent('quota_updated', {
        user_id: params.userId,
        tier,
        daily_used_tokens: summary.dailyTokens.used,
        daily_limit_tokens: summary.dailyTokens.limit,
        monthly_used_tokens: summary.monthlyTokens.used,
        monthly_limit_tokens: summary.monthlyTokens.limit,
        daily_used_requests: summary.dailyRequests.used,
        daily_limit_requests: summary.dailyRequests.limit,
        monthly_used_requests: summary.monthlyRequests.used,
        monthly_limit_requests: summary.monthlyRequests.limit,
        monthly_used_cost_usd: summary.monthlySpendUsd.used,
        monthly_limit_usd: summary.monthlySpendUsd.limit,
        highest_pct: summary.highestPct,
      })

      const reqInc = params.countRequest ?? true ? 1 : 0
      const tokInc = Math.max(0, Math.round(params.actualTokens ?? 0))
      const costInc = Math.max(0, Number(params.actualCostUsd ?? 0))

      const calcPct = (used: number, lim: number | null) =>
        lim && lim > 0 ? (Math.max(0, used) / lim) * 100 : 0

      const prevCandidates = [
        calcPct(summary.dailyTokens.used - tokInc, summary.dailyTokens.limit),
        calcPct(summary.monthlyTokens.used - tokInc, summary.monthlyTokens.limit),
        calcPct(summary.dailyRequests.used - reqInc, summary.dailyRequests.limit),
        calcPct(summary.monthlyRequests.used - reqInc, summary.monthlyRequests.limit),
        calcPct(summary.monthlySpendUsd.used - costInc, summary.monthlySpendUsd.limit),
      ]
      const prevPct = Math.max(0, ...prevCandidates)

      const crossed = findNewlyCrossedThresholds(
        prevPct,
        summary.highestPct,
        [75, 90, 100]
      )
      for (const threshold of crossed) {
        await upsertDeduplicatedAlert({
          alertKey: `user_threshold:${params.userId}:${monthlyKey}:${threshold}`,
          alertType: 'user_limit_threshold',
          severity: threshold >= 100 ? 'critical' : 'warning',
          userId: params.userId,
          title: `User Reached ${threshold}% of AI Allowance`,
          message: `User reached ${summary.highestPct.toFixed(1)}% of configured AI limits (${tier.toUpperCase()} tier).`,
          metadata: {
            threshold,
            highest_pct: summary.highestPct,
            monthly_used_tokens: summary.monthlyTokens.used,
            monthly_limit_tokens: summary.monthlyTokens.limit,
          },
          cooldownMinutes: 120,
        })
      }
    } else if (data) {
      await broadcastAdminAiEvent('quota_updated', {
        user_id: params.userId,
        tier,
        ...(data as Record<string, unknown>),
      })
    }
  } catch (err) {
    console.warn('[AI Quota] reconcileUserAiQuota error:', err)
  }
}

export async function getUserQuotaStatus(
  userId: string,
  tierInput: BillingTier | string
): Promise<UserQuotaStatusSummary | null> {
  const admin = getTelemetryAdminClient()
  if (!admin) return null

  const tier = normalizeTierName(tierInput)
  const { dailyKey, monthlyKey } = getPeriodKeys()

  try {
    const [planRes, overrideRes, countersRes] = await Promise.all([
      admin.from('ai_plan_default_limits').select('*').eq('tier', tier).maybeSingle(),
      admin.from('ai_user_limits').select('*').eq('user_id', userId).maybeSingle(),
      admin
        .from('ai_usage_period_counters')
        .select('*')
        .eq('user_id', userId)
        .in('period_key', [dailyKey, monthlyKey]),
    ])

    if (planRes.error && isMissingMigrationError(planRes.error)) return null

    const effectiveLimits = resolveEffectiveLimits(
      tier,
      planRes.data || undefined,
      overrideRes.data || undefined,
      PLAN_CONFIGS[tier].monthlyAiAllowance
    )

    const rows = countersRes.data || []
    const dailyRow = rows.find((r) => r.period_type === 'daily' && r.period_key === dailyKey)
    const monthlyRow = rows.find((r) => r.period_type === 'monthly' && r.period_key === monthlyKey)

    return computeQuotaStatusSummary(
      effectiveLimits,
      {
        confirmedRequests: Number(dailyRow?.confirmed_requests ?? 0),
        reservedRequests: Number(dailyRow?.reserved_requests ?? 0),
        confirmedTokens: Number(dailyRow?.confirmed_tokens ?? 0),
        reservedTokens: Number(dailyRow?.reserved_tokens ?? 0),
        confirmedCostUsd: Number(dailyRow?.confirmed_cost_usd ?? 0),
        reservedCostUsd: Number(dailyRow?.reserved_cost_usd ?? 0),
      },
      {
        confirmedRequests: Number(monthlyRow?.confirmed_requests ?? 0),
        reservedRequests: Number(monthlyRow?.reserved_requests ?? 0),
        confirmedTokens: Number(monthlyRow?.confirmed_tokens ?? 0),
        reservedTokens: Number(monthlyRow?.reserved_tokens ?? 0),
        confirmedCostUsd: Number(monthlyRow?.confirmed_cost_usd ?? 0),
        reservedCostUsd: Number(monthlyRow?.reserved_cost_usd ?? 0),
      }
    )
  } catch {
    return null
  }
}

export type BudgetPolicyMode =
  | 'normal'
  | 'optimize'
  | 'restrict'
  | 'essential_only'
  | 'exhausted'

export interface GlobalMonthlyBudgetCheck {
  allowed: boolean
  spentInr: number
  limitInr: number
  remainingInr: number
  percentUsed: number
  thresholdReached: 0 | 70 | 85 | 95 | 100
  mode: BudgetPolicyMode
  code?: 'MONTHLY_BUDGET_REACHED'
}

export function resolveBudgetPolicyMode(percentUsed: number): {
  thresholdReached: 0 | 70 | 85 | 95 | 100
  mode: BudgetPolicyMode
} {
  if (percentUsed >= 100) return { thresholdReached: 100, mode: 'exhausted' }
  if (percentUsed >= 95) return { thresholdReached: 95, mode: 'essential_only' }
  if (percentUsed >= 85) return { thresholdReached: 85, mode: 'restrict' }
  if (percentUsed >= 70) return { thresholdReached: 70, mode: 'optimize' }
  return { thresholdReached: 0, mode: 'normal' }
}

export const MONTHLY_TARGET_BUDGET_INR = 200
export const MONTHLY_BILLING_RESERVE_INR = 20
export const MONTHLY_HARD_STOP_INR = 180

export function getConfiguredMonthlyBudgetInr(): number {
  const raw = process.env.MONTHLY_AI_BUDGET_INR
  if (!raw) return MONTHLY_HARD_STOP_INR
  const parsed = Number.parseFloat(raw)
  if (!Number.isFinite(parsed) || parsed <= 0) return MONTHLY_HARD_STOP_INR
  return Math.min(MONTHLY_TARGET_BUDGET_INR, parsed)
}

/**
 * Checks total estimated INR AI spend in `ai_usage_events` for the current UTC calendar month
 * against the strict hard cap (`MONTHLY_AI_BUDGET_INR`, default ₹200/month).
 * Fails open safely only if the telemetry table/client is unavailable.
 */
export async function checkGlobalMonthlyBudget(): Promise<GlobalMonthlyBudgetCheck> {
  const limitInr = getConfiguredMonthlyBudgetInr()
  const admin = getTelemetryAdminClient()
  if (!admin) {
    return {
      allowed: true,
      spentInr: 0,
      limitInr,
      remainingInr: limitInr,
      percentUsed: 0,
      thresholdReached: 0,
      mode: 'normal',
    }
  }

  try {
    const now = new Date()
    const monthStartIso = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1)).toISOString()
    const { data, error } = await admin
      .from('ai_usage_events')
      .select('estimated_cost_inr')
      .gte('created_at', monthStartIso)
      .not('estimated_cost_inr', 'is', null)
      .limit(5000)

    if (error) {
      if (!isMissingMigrationError(error)) {
        console.warn('[AI Budget] Failed to query monthly spend:', error.message)
      }
      return {
        allowed: true,
        spentInr: 0,
        limitInr,
        remainingInr: limitInr,
        percentUsed: 0,
        thresholdReached: 0,
        mode: 'normal',
      }
    }

    const spentInr = Number(
      (data || [])
        .reduce((sum, r) => sum + Number((r as { estimated_cost_inr?: number | null }).estimated_cost_inr || 0), 0)
        .toFixed(4)
    )
    const remainingInr = Number(Math.max(0, limitInr - spentInr).toFixed(4))
    const percentUsed = Number(Math.min(999, (spentInr / limitInr) * 100).toFixed(1))
    const { thresholdReached, mode } = resolveBudgetPolicyMode(percentUsed)
    const monthKey = `${now.getUTCFullYear()}-${String(now.getUTCMonth() + 1).padStart(2, '0')}`

    if (thresholdReached >= 70 && thresholdReached < 100) {
      await upsertDeduplicatedAlert({
        alertKey: `monthly_budget_threshold_${thresholdReached}:${monthKey}`,
        alertType: 'monthly_budget_warning',
        severity: thresholdReached >= 95 ? 'critical' : 'warning',
        title: `Monthly AI budget at ${thresholdReached}% (₹${spentInr.toFixed(2)} / ₹${limitInr.toFixed(0)})`,
        message:
          thresholdReached >= 95
            ? 'Essential operations only. Prefer local extraction, cached summaries, and NVIDIA NIM.'
            : thresholdReached >= 85
              ? 'Restricting non-essential paid AI calls to stay within the ₹200 monthly budget.'
              : 'Cost optimization mode active: monitor embedding and fallback usage closely.',
      }).catch(() => {})
    }

    if (spentInr >= limitInr) {
      await upsertDeduplicatedAlert({
        alertKey: `monthly_budget_exhausted:${monthKey}`,
        alertType: 'monthly_budget_exhausted',
        severity: 'critical',
        title: `Monthly AI budget exhausted (₹${spentInr.toFixed(2)} / ₹${limitInr.toFixed(0)})`,
        message: 'Non-essential paid AI operations have been paused gracefully to prevent exceeding the monthly INR cap.',
      }).catch(() => {})

      return {
        allowed: false,
        spentInr,
        limitInr,
        remainingInr: 0,
        percentUsed,
        thresholdReached: 100,
        mode: 'exhausted',
        code: 'MONTHLY_BUDGET_REACHED',
      }
    }

    return {
      allowed: true,
      spentInr,
      limitInr,
      remainingInr,
      percentUsed,
      thresholdReached,
      mode,
    }
  } catch {
    return {
      allowed: true,
      spentInr: 0,
      limitInr,
      remainingInr: limitInr,
      percentUsed: 0,
      thresholdReached: 0,
      mode: 'normal',
    }
  }
}
