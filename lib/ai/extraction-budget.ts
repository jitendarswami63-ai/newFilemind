/**
 * Shared serverless budgeting, stale-lock detection, and checkpoint-resumption helpers
 * for PDF and universal document extraction workers, queue routes, and UI recovery.
 */

export const EXTRACTION_VERCEL_TIMEOUT_MS = 42_000
export const EXTRACTION_LOCAL_TIMEOUT_MS = 300_000
export const EXTRACTION_WALL_TIME_CUTOFF_RATIO = 0.72

export const STALE_EXTRACTION_LOCK_MS = 120_000
export const STALLED_EXTRACTION_UI_MS = 150_000
export const PENDING_AUTO_RESUME_DELAY_MS = 12_000
export const EXTRACTION_AUTO_RESUME_GAP_MS = 15_000
export const MAX_NON_CHECKPOINT_EXTRACTION_ATTEMPTS = 3

const PAUSED_PAGE_STAGE_REGEX = /^paused_at_page_(\d+)$/

export function isPausedCheckpointStage(stage?: string | null): boolean {
  return Boolean(stage && PAUSED_PAGE_STAGE_REGEX.test(stage))
}

export function getPausedCheckpointPageCount(stage?: string | null): number | null {
  if (!stage) return null
  const match = PAUSED_PAGE_STAGE_REGEX.exec(stage)
  if (!match) return null
  const count = Number.parseInt(match[1], 10)
  return Number.isFinite(count) && count > 0 ? count : null
}

export function getExtractionTimeoutMs(isVercel: boolean = process.env.VERCEL === '1'): number {
  if (isVercel) {
    const raw = Number(process.env.EXTRACTION_VERCEL_TIMEOUT_MS)
    if (Number.isFinite(raw) && raw > 0) {
      return Math.min(55_000, Math.max(15_000, Math.round(raw)))
    }
    return EXTRACTION_VERCEL_TIMEOUT_MS
  }
  const rawLocal = Number(process.env.EXTRACTION_LOCAL_TIMEOUT_MS)
  if (Number.isFinite(rawLocal) && rawLocal > 0) {
    return Math.min(600_000, Math.max(30_000, Math.round(rawLocal)))
  }
  return EXTRACTION_LOCAL_TIMEOUT_MS
}

export function isExtractionLockExpired(
  lockedAt?: string | null,
  nowMs: number = Date.now(),
  staleMs: number = STALE_EXTRACTION_LOCK_MS
): boolean {
  if (!lockedAt) return true
  const parsed = new Date(lockedAt).getTime()
  if (Number.isNaN(parsed)) return true
  return nowMs - parsed >= staleMs
}

export function isExtractionStalledForUi(params: {
  status?: string | null
  processingStage?: string | null
  processingLockedAt?: string | null
  updatedAt?: string | null
  nowMs?: number
}): boolean {
  if (params.status !== 'processing') return false
  const nowMs = params.nowMs ?? Date.now()

  if (params.processingLockedAt) {
    const lockedMs = new Date(params.processingLockedAt).getTime()
    return !Number.isNaN(lockedMs) && nowMs - lockedMs >= STALLED_EXTRACTION_UI_MS
  }

  // Null lock during paused_at_page_ or retrying_after_timeout becomes stalled if no worker picks it up quickly.
  if (params.updatedAt) {
    const updatedMs = new Date(params.updatedAt).getTime()
    return !Number.isNaN(updatedMs) && nowMs - updatedMs >= STALLED_EXTRACTION_UI_MS
  }

  return true
}

export function shouldAutoResumeExtraction(params: {
  status?: string | null
  processingStage?: string | null
  processingAttempts?: number | null
  processingLockedAt?: string | null
  createdAt?: string | null
  updatedAt?: string | null
  nowMs?: number
}): boolean {
  const nowMs = params.nowMs ?? Date.now()
  const attempts = typeof params.processingAttempts === 'number' ? params.processingAttempts : 0

  if (params.status === 'pending') {
    if (attempts >= MAX_NON_CHECKPOINT_EXTRACTION_ATTEMPTS) return false
    const refTimestamp = params.updatedAt || params.createdAt
    if (!refTimestamp) return true
    const refMs = new Date(refTimestamp).getTime()
    return Number.isNaN(refMs) || nowMs - refMs >= PENDING_AUTO_RESUME_DELAY_MS
  }

  if (params.status !== 'processing') return false
  if (!isExtractionLockExpired(params.processingLockedAt, nowMs)) return false

  // If null lock (e.g. paused checkpoint / timeout release), give any active in-flight handoff a tiny grace window
  if (!params.processingLockedAt && params.updatedAt) {
    const updatedMs = new Date(params.updatedAt).getTime()
    if (!Number.isNaN(updatedMs) && nowMs - updatedMs < 3_000) {
      return false
    }
  }

  // Resume both active paused-page checkpoints and stale retries (backend transitions exhausted attempts cleanly to 'failed').
  return isPausedCheckpointStage(params.processingStage) || attempts >= 0
}
