/**
 * Shared serverless budgeting, stale-lock expiration, and wave cooldown helpers
 * across PDF extraction, vector indexing workers, resume routes, cron, and UI polling.
 */

export const VERCEL_FUNCTION_HARD_STOP_MS = 48_000
export const MIN_INLINE_INDEXING_BUDGET_MS = 10_000
export const MAX_INLINE_INDEXING_WALL_TIME_MS = 35_000
export const DEFAULT_VERCEL_INDEXING_WALL_TIME_MS = 40_000
export const LOCAL_INDEXING_WALL_TIME_MS = 120_000

/**
 * Serverless indexing waves execute inside maxDuration = 60s routes.
 * Reclaim locks older than 75s so terminated lambdas recover quickly without overlapping active waves.
 */
export const STALE_INDEXING_LOCK_MS = 75_000

export const RATE_COOLDOWN_POLL_GAP_MS = 65_000
export const FAST_WAVE_POLL_GAP_MS = 3_000
export const MIN_COOLDOWN_GAP_MS = 5_000
export const MAX_COOLDOWN_GAP_MS = 300_000
export const RATE_LIMIT_MESSAGE_REGEX = /cooling down|rate limit|65s|retry[-_\s]*(?:in|after)|tpm/i

/**
 * Computes safe wall-time budget remaining for inline vector indexing after PDF extraction,
 * or 0 when the container is too close to Vercel's 60s hard kill to acquire a lock safely.
 */
export function computeRemainingIndexingBudgetMs(
  elapsedMs: number,
  isVercel: boolean
): number {
  if (!isVercel) {
    return LOCAL_INDEXING_WALL_TIME_MS
  }

  const remainingMs = VERCEL_FUNCTION_HARD_STOP_MS - Math.max(0, elapsedMs)
  if (remainingMs < MIN_INLINE_INDEXING_BUDGET_MS) {
    return 0
  }

  // Reserve 4s for checkpoint upsert and clean cooldown unlock before hard stop.
  return Math.min(MAX_INLINE_INDEXING_WALL_TIME_MS, Math.max(0, remainingMs - 4_000))
}

/**
 * Extracts an explicit cooldown wait duration (ms) from a persisted cooldown message
 * (e.g., "after ~42s" or "retry in 30s"). Falls back to RATE_COOLDOWN_POLL_GAP_MS.
 */
export function parseCooldownGapFromMessage(embeddingError?: string | null): number | null {
  if (!embeddingError) return null
  const match = embeddingError.match(/(?:after|in|wait)\s*~?\s*(\d{1,3})\s*s\b/i)
  if (!match) return null
  const ms = Number(match[1]) * 1000
  if (!Number.isFinite(ms) || ms <= 0) return null
  return Math.min(MAX_COOLDOWN_GAP_MS, Math.max(MIN_COOLDOWN_GAP_MS, ms))
}

export function getIndexingCooldownRequirement(embeddingError?: string | null): {
  needsRateCooldown: boolean
  requiredGapMs: number
} {
  const needsRateCooldown = RATE_LIMIT_MESSAGE_REGEX.test(embeddingError || '')
  if (!needsRateCooldown) {
    return { needsRateCooldown: false, requiredGapMs: FAST_WAVE_POLL_GAP_MS }
  }
  const explicitGap = parseCooldownGapFromMessage(embeddingError)
  return {
    needsRateCooldown: true,
    requiredGapMs: explicitGap ?? RATE_COOLDOWN_POLL_GAP_MS,
  }
}

export function isIndexingLockExpired(
  lockedAt?: string | null,
  nowMs: number = Date.now(),
  staleMs: number = STALE_INDEXING_LOCK_MS
): boolean {
  if (!lockedAt) return true
  const parsed = new Date(lockedAt).getTime()
  if (Number.isNaN(parsed)) return true
  return nowMs - parsed >= staleMs
}

export function isFreeTierStorageDocument(params: {
  tags?: string[] | null
  extractedData?: Record<string, unknown> | null
}): boolean {
  if (Array.isArray(params.tags) && params.tags.some((t) => t === 'Free Tier')) {
    return true
  }
  const notice = params.extractedData?.notice
  return typeof notice === 'string' && notice.toLowerCase().includes('free tier storage')
}

export function getAdminDocumentStatusDisplay(params: {
  status?: string | null
  embeddingStatus?: string | null
  tags?: string[] | null
  extractedData?: Record<string, unknown> | null
}): {
  label: string
  tone: 'success' | 'warning' | 'danger' | 'neutral'
} {
  if (params.status === 'failed') {
    return { label: 'Failed', tone: 'danger' }
  }
  if (params.status === 'pending' || params.status === 'processing') {
    return { label: params.status === 'pending' ? 'Queued' : 'Processing', tone: 'warning' }
  }
  if (isFreeTierStorageDocument({ tags: params.tags, extractedData: params.extractedData })) {
    return { label: 'Stored (Free Tier · No AI)', tone: 'neutral' }
  }
  if (params.embeddingStatus === 'completed') {
    return { label: 'Completed · AI Indexed', tone: 'success' }
  }
  if (params.embeddingStatus === 'failed') {
    return { label: 'Completed · Embedding Failed', tone: 'danger' }
  }
  if (params.embeddingStatus === 'processing') {
    return { label: 'Completed · Embedding In Progress', tone: 'warning' }
  }
  if (params.embeddingStatus === 'pending') {
    return { label: 'Completed · Embedding Queued', tone: 'warning' }
  }
  return { label: params.status || 'completed', tone: 'neutral' }
}

export function shouldAutoResumeIndexing(params: {
  status?: string | null
  embeddingStatus?: string | null
  embeddingLockedAt?: string | null
  embeddingError?: string | null
  updatedAt?: string | null
  tags?: string[] | null
  extractedData?: Record<string, unknown> | null
  nowMs?: number
}): boolean {
  const nowMs = params.nowMs ?? Date.now()
  if (params.status !== 'completed') return false
  if (isFreeTierStorageDocument({ tags: params.tags, extractedData: params.extractedData })) {
    return false
  }
  if (params.embeddingStatus !== 'pending' && params.embeddingStatus !== 'processing') {
    return false
  }

  if (!isIndexingLockExpired(params.embeddingLockedAt, nowMs)) {
    return false
  }

  if (params.embeddingStatus === 'pending') {
    return true
  }

  const { requiredGapMs } = getIndexingCooldownRequirement(params.embeddingError)
  if (!params.updatedAt) return true
  const updatedMs = new Date(params.updatedAt).getTime()
  if (Number.isNaN(updatedMs)) return true
  return nowMs - updatedMs >= requiredGapMs
}
