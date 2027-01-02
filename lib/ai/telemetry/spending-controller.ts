import crypto from 'node:crypto'
import { REFERENCE_MODEL_PRICING } from './pricing-core.ts'
import { getTelemetryAdminClient, isMissingMigrationError } from './supabase-admin.ts'

export const MONTHLY_TARGET_BUDGET_INR = 200
export const MONTHLY_BILLING_RESERVE_INR = 20
export const HARD_SPENDING_LIMIT_INR = 180
export const DEFAULT_USD_TO_INR = 86.5
const RESERVATION_SAFETY_MULTIPLIER = 1.2

export class MonthlyBudgetExceededError extends Error {
  readonly code = 'MONTHLY_BUDGET_REACHED'
  readonly httpStatus = 429
  readonly spentInr: number
  readonly reservedInr: number
  readonly limitInr: number

  constructor(params: { spentInr: number; reservedInr: number; limitInr: number; estimatedInr: number }) {
    super(
      `Monthly AI spending ceiling reached (₹${(params.spentInr + params.reservedInr).toFixed(2)} / ₹${params.limitInr.toFixed(0)} limit; request estimated ₹${params.estimatedInr.toFixed(4)}). Free local processing, cached summaries, and keyword search remain available.`
    )
    this.name = 'MonthlyBudgetExceededError'
    this.spentInr = params.spentInr
    this.reservedInr = params.reservedInr
    this.limitInr = params.limitInr
  }
}

export function getUtcMonthKey(date: Date = new Date()): string {
  return `${date.getUTCFullYear()}-${String(date.getUTCMonth() + 1).padStart(2, '0')}`
}

export function getHardMonthlyLimitInr(): number {
  const raw = process.env.MONTHLY_AI_BUDGET_INR
  if (!raw) return HARD_SPENDING_LIMIT_INR
  const parsed = Number.parseFloat(raw)
  if (!Number.isFinite(parsed) || parsed <= 0) return HARD_SPENDING_LIMIT_INR
  // Hard-clamp so env config can lower the ceiling safely but never silently exceed ₹200.
  return Math.min(MONTHLY_TARGET_BUDGET_INR, parsed)
}

export function getUsdToInrRate(): number {
  const raw = process.env.AI_USD_TO_INR_RATE
  if (!raw) return DEFAULT_USD_TO_INR
  const parsed = Number.parseFloat(raw)
  return Number.isFinite(parsed) && parsed > 0 ? parsed : DEFAULT_USD_TO_INR
}

function findReferencePricing(provider: string, model: string) {
  const p = provider.toLowerCase()
  const m = model.toLowerCase()
  return (
    REFERENCE_MODEL_PRICING.find((r) => r.provider.toLowerCase() === p && r.model_id.toLowerCase() === m) ||
    REFERENCE_MODEL_PRICING.find(
      (r) =>
        r.provider.toLowerCase() === p &&
        (m.includes('embed') ? r.embedding_price_per_1m_usd > 0 : r.input_price_per_1m_usd > 0)
    ) ||
    null
  )
}

/**
 * Estimates conservative maximum INR cost for a single external AI call using actual reference
 * model rates from `pricing-core.ts` plus a 1.2x variance buffer.
 */
export function estimateMaxRequestCostInr(params: {
  provider: string
  model: string
  inputTokens?: number
  outputTokens?: number
  embeddingTokens?: number
  audioSeconds?: number
  ttsCharacters?: number
  fxRate?: number
}): number {
  const p = params.provider.toLowerCase()
  // Free/zero-marginal-cost providers configured locally (e.g. NVIDIA NIM free tier)
  if (p === 'nvidia') return 0

  const fx = params.fxRate ?? getUsdToInrRate()
  const ref = findReferencePricing(p, params.model)
  const inTok = Math.max(0, params.inputTokens ?? 0)
  const outTok = Math.max(0, params.outputTokens ?? 0)
  const embTok = Math.max(0, params.embeddingTokens ?? 0)

  let usd = 0
  if (ref) {
    usd += (inTok / 1_000_000) * ref.input_price_per_1m_usd
    usd += (outTok / 1_000_000) * ref.output_price_per_1m_usd
    usd += (embTok / 1_000_000) * ref.embedding_price_per_1m_usd
  } else if (embTok > 0) {
    // Conservative paid embedding fallback ($0.15 / 1M)
    usd += (embTok / 1_000_000) * 0.15
  } else if (inTok > 0 || outTok > 0) {
    // Conservative paid generation fallback ($0.10 in / $0.40 out per 1M)
    usd += (inTok / 1_000_000) * 0.1 + (outTok / 1_000_000) * 0.4
  }

  // Deepgram native billing units: audio seconds (STT nova-3 ~$0.0043/min) & TTS chars (aura ~$0.015/1K chars)
  if (p === 'deepgram') {
    const audioSec = Math.max(0, params.audioSeconds ?? 0)
    const ttsChars = Math.max(0, params.ttsCharacters ?? 0)
    if (audioSec > 0) usd += (audioSec / 60) * 0.0043
    if (ttsChars > 0) usd += (ttsChars / 1000) * 0.015
    if (audioSec === 0 && ttsChars === 0 && usd === 0) usd += 0.0043 // conservative 1-min floor
  }

  return Number((usd * fx * RESERVATION_SAFETY_MULTIPLIER).toFixed(6))
}

export function calculateDeepgramActualCostInr(params: {
  audioSeconds?: number | null
  ttsCharacters?: number | null
  fxRate?: number
}): number {
  const fx = params.fxRate ?? getUsdToInrRate()
  const audioSec = Math.max(0, params.audioSeconds ?? 0)
  const ttsChars = Math.max(0, params.ttsCharacters ?? 0)
  const usd = (audioSec / 60) * 0.0043 + (ttsChars / 1000) * 0.015
  return Number((usd * fx).toFixed(6))
}

export function calculateActualCostInr(params: {
  provider: string
  model: string
  inputTokens?: number | null
  outputTokens?: number | null
  embeddingTokens?: number | null
  fxRate?: number
}): number {
  const p = params.provider.toLowerCase()
  if (p === 'nvidia') return 0

  const fx = params.fxRate ?? getUsdToInrRate()
  const ref = findReferencePricing(p, params.model)
  const inTok = Math.max(0, params.inputTokens ?? 0)
  const outTok = Math.max(0, params.outputTokens ?? 0)
  const embTok = Math.max(0, params.embeddingTokens ?? 0)

  let usd = 0
  if (ref) {
    usd += (inTok / 1_000_000) * ref.input_price_per_1m_usd
    usd += (outTok / 1_000_000) * ref.output_price_per_1m_usd
    usd += (embTok / 1_000_000) * ref.embedding_price_per_1m_usd
  } else if (embTok > 0) {
    usd += (embTok / 1_000_000) * 0.15
  } else {
    usd += (inTok / 1_000_000) * 0.1 + (outTok / 1_000_000) * 0.4
  }

  return Number((usd * fx).toFixed(6))
}

/* ============================================================================
 * In-process atomic fallback ledger (used before Migration 31 is applied AND
 * for deterministic unit/concurrency tests without hitting live DB).
 * ============================================================================ */
interface LocalLedgerState {
  monthKey: string
  confirmedInr: number
  reservedInr: number
  seededFromDb: boolean
  reservations: Map<string, { monthKey: string; estimatedInr: number; status: 'reserved' | 'reconciled' | 'released' }>
  mutex: Promise<void>
}

const LOCAL_STATE_KEY = '__filemindMonthlyBudgetLedger'

function getLocalState(): LocalLedgerState {
  const g = globalThis as unknown as Record<string, LocalLedgerState | undefined>
  if (!g[LOCAL_STATE_KEY]) {
    g[LOCAL_STATE_KEY] = {
      monthKey: getUtcMonthKey(),
      confirmedInr: 0,
      reservedInr: 0,
      seededFromDb: false,
      reservations: new Map(),
      mutex: Promise.resolve(),
    }
  }
  return g[LOCAL_STATE_KEY]!
}

export function resetLocalBudgetLedgerForTest(params?: { monthKey?: string; initialConfirmedInr?: number }): void {
  const g = globalThis as unknown as Record<string, LocalLedgerState | undefined>
  g[LOCAL_STATE_KEY] = {
    monthKey: params?.monthKey || getUtcMonthKey(),
    confirmedInr: Math.max(0, params?.initialConfirmedInr ?? 0),
    reservedInr: 0,
    seededFromDb: true,
    reservations: new Map(),
    mutex: Promise.resolve(),
  }
}

export function getLocalBudgetLedgerSnapshot() {
  const s = getLocalState()
  return {
    monthKey: s.monthKey,
    confirmedInr: Number(s.confirmedInr.toFixed(6)),
    reservedInr: Number(s.reservedInr.toFixed(6)),
    totalCommittedInr: Number((s.confirmedInr + s.reservedInr).toFixed(6)),
  }
}

async function withLocalMutex<T>(fn: () => Promise<T>): Promise<T> {
  const state = getLocalState()
  const prev = state.mutex
  let release!: () => void
  state.mutex = new Promise<void>((resolve) => {
    release = resolve
  })
  await prev
  try {
    return await fn()
  } finally {
    release()
  }
}

export interface ReserveSpendingParams {
  reservationId?: string
  provider: string
  model: string
  operation: string
  estimatedInr: number
  isByok?: boolean
  userId?: string | null
  documentId?: string | null
  monthKey?: string
  limitInr?: number
  useLocalOnly?: boolean
}

export interface ReserveSpendingHandle {
  allowed: boolean
  reservationId: string
  monthKey: string
  limitInr: number
  confirmedInr: number
  reservedInr: number
  remainingInr: number
  estimatedInr: number
  backend: 'byok' | 'free_provider' | 'postgres_rpc' | 'local_mutex'
  reconcile: (actualInr: number) => Promise<void>
  release: () => Promise<void>
}

export async function reserveMonthlySpending(
  params: ReserveSpendingParams
): Promise<ReserveSpendingHandle> {
  const reservationId = params.reservationId || `res_${crypto.randomUUID()}`
  const monthKey = params.monthKey || getUtcMonthKey()
  const limitInr = params.limitInr ?? getHardMonthlyLimitInr()
  const estimatedInr = Math.max(0, Number(params.estimatedInr || 0))
  const noop = async () => {}

  // User-supplied BYOK keys are billed to the user's own account, not FileMind's ₹200 budget
  if (params.isByok) {
    return {
      allowed: true,
      reservationId,
      monthKey,
      limitInr,
      confirmedInr: 0,
      reservedInr: 0,
      remainingInr: limitInr,
      estimatedInr: 0,
      backend: 'byok',
      reconcile: noop,
      release: noop,
    }
  }

  // Zero-marginal-cost provider (e.g. NVIDIA NIM free tier)
  if (estimatedInr === 0 && params.provider.toLowerCase() === 'nvidia') {
    return {
      allowed: true,
      reservationId,
      monthKey,
      limitInr,
      confirmedInr: 0,
      reservedInr: 0,
      remainingInr: limitInr,
      estimatedInr: 0,
      backend: 'free_provider',
      reconcile: noop,
      release: noop,
    }
  }

  // 1. Try atomic Postgres RPC (Migration 31) unless test forces local mutex
  const admin = params.useLocalOnly ? null : getTelemetryAdminClient()
  if (admin) {
    try {
      const { data, error } = await admin.rpc('reserve_monthly_ai_budget', {
        p_reservation_id: reservationId,
        p_month_key: monthKey,
        p_provider: params.provider,
        p_model: params.model,
        p_operation: params.operation,
        p_estimated_inr: estimatedInr,
        p_limit_inr: limitInr,
        p_user_id: params.userId || null,
        p_document_id: params.documentId || null,
      })

      if (!error && data && typeof data === 'object') {
        const res = data as Record<string, unknown>
        const allowed = Boolean(res.allowed)
        const confirmedInr = Number(res.confirmed_inr ?? 0)
        const reservedInr = Number(res.reserved_inr ?? 0)
        const remainingInr = Number(res.remaining_inr ?? Math.max(0, limitInr - confirmedInr - reservedInr))

        let settled = false
        return {
          allowed,
          reservationId,
          monthKey,
          limitInr,
          confirmedInr,
          reservedInr,
          remainingInr,
          estimatedInr,
          backend: 'postgres_rpc',
          reconcile: async (actualInr: number) => {
            if (!allowed || settled) return
            settled = true
            await admin.rpc('reconcile_monthly_ai_budget', {
              p_reservation_id: reservationId,
              p_actual_inr: Math.max(0, Number(actualInr || 0)),
              p_release_only: false,
            })
          },
          release: async () => {
            if (!allowed || settled) return
            settled = true
            await admin.rpc('reconcile_monthly_ai_budget', {
              p_reservation_id: reservationId,
              p_actual_inr: 0,
              p_release_only: true,
            })
          },
        }
      }

      if (error && !isMissingMigrationError(error)) {
        // Fail closed for unexpected DB errors on paid providers
        console.error('[SpendingController] Postgres RPC error (failing closed):', error.message)
        return {
          allowed: false,
          reservationId,
          monthKey,
          limitInr,
          confirmedInr: limitInr,
          reservedInr: 0,
          remainingInr: 0,
          estimatedInr,
          backend: 'postgres_rpc',
          reconcile: noop,
          release: noop,
        }
      }
    } catch (rpcErr) {
      console.error('[SpendingController] Unexpected RPC exception (failing closed):', rpcErr)
      return {
        allowed: false,
        reservationId,
        monthKey,
        limitInr,
        confirmedInr: limitInr,
        reservedInr: 0,
        remainingInr: 0,
        estimatedInr,
        backend: 'postgres_rpc',
        reconcile: noop,
        release: noop,
      }
    }
  }

  // 2. Fallback: serialized in-process mutex seeded from `ai_usage_events` (if Migration 31 not applied yet)
  return withLocalMutex(async () => {
    const state = getLocalState()

    // Month rollover resets local accounting cleanly
    if (state.monthKey !== monthKey) {
      state.monthKey = monthKey
      state.confirmedInr = 0
      state.reservedInr = 0
      state.seededFromDb = false
      state.reservations.clear()
    }

    if (!state.seededFromDb && admin) {
      const monthStartIso = `${monthKey}-01T00:00:00.000Z`
      const { data: rows, error: seedErr } = await admin
        .from('ai_usage_events')
        .select('estimated_cost_inr')
        .gte('created_at', monthStartIso)
        .not('estimated_cost_inr', 'is', null)
        .limit(5000)

      if (seedErr) {
        // Fail closed if we cannot verify historical month spend
        return {
          allowed: false,
          reservationId,
          monthKey,
          limitInr,
          confirmedInr: limitInr,
          reservedInr: 0,
          remainingInr: 0,
          estimatedInr,
          backend: 'local_mutex',
          reconcile: noop,
          release: noop,
        }
      }

      state.confirmedInr = (rows || []).reduce(
        (sum, r) => sum + Number((r as { estimated_cost_inr?: number | null }).estimated_cost_inr || 0),
        0
      )
      state.seededFromDb = true
    }

    const existing = state.reservations.get(reservationId)
    if (existing) {
      return {
        allowed: existing.status === 'reserved' || existing.status === 'reconciled',
        reservationId,
        monthKey,
        limitInr,
        confirmedInr: state.confirmedInr,
        reservedInr: state.reservedInr,
        remainingInr: Math.max(0, limitInr - (state.confirmedInr + state.reservedInr)),
        estimatedInr: existing.estimatedInr,
        backend: 'local_mutex',
        reconcile: noop,
        release: noop,
      }
    }

    const projected = state.confirmedInr + state.reservedInr + estimatedInr
    if (projected > limitInr) {
      return {
        allowed: false,
        reservationId,
        monthKey,
        limitInr,
        confirmedInr: state.confirmedInr,
        reservedInr: state.reservedInr,
        remainingInr: Math.max(0, limitInr - (state.confirmedInr + state.reservedInr)),
        estimatedInr,
        backend: 'local_mutex',
        reconcile: noop,
        release: noop,
      }
    }

    state.reservedInr += estimatedInr
    state.reservations.set(reservationId, { monthKey, estimatedInr, status: 'reserved' })

    const settle = async (actualInr: number, releaseOnly: boolean) => {
      await withLocalMutex(async () => {
        const rec = state.reservations.get(reservationId)
        if (!rec || rec.status !== 'reserved') return
        if (rec.monthKey !== state.monthKey) return
        rec.status = releaseOnly ? 'released' : 'reconciled'
        state.reservedInr = Math.max(0, state.reservedInr - rec.estimatedInr)
        if (!releaseOnly) {
          state.confirmedInr += Math.max(0, Number(actualInr || 0))
        }
      })
    }

    return {
      allowed: true,
      reservationId,
      monthKey,
      limitInr,
      confirmedInr: state.confirmedInr,
      reservedInr: state.reservedInr,
      remainingInr: Math.max(0, limitInr - projected),
      estimatedInr,
      backend: 'local_mutex',
      reconcile: (actualInr: number) => settle(actualInr, false),
      release: () => settle(0, true),
    }
  })
}

/**
 * Convenience guard that executes a paid AI operation strictly inside an atomic
 * reserve -> execute -> reconcile/release lifecycle.
 */
export async function executeWithMonthlyBudget<T>(
  params: ReserveSpendingParams,
  fn: () => Promise<T>,
  computeActualInr: (result: T) => number
): Promise<T> {
  const handle = await reserveMonthlySpending(params)
  if (!handle.allowed) {
    throw new MonthlyBudgetExceededError({
      spentInr: handle.confirmedInr,
      reservedInr: handle.reservedInr,
      limitInr: handle.limitInr,
      estimatedInr: handle.estimatedInr,
    })
  }

  try {
    const result = await fn()
    const actualInr = computeActualInr(result)
    await handle.reconcile(actualInr)
    return result
  } catch (err) {
    await handle.release()
    throw err
  }
}
