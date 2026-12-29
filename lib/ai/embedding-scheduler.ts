/**
 * Pure, dependency-free scheduling utilities for large-PDF embedding waves:
 * - Token-budgeted batch packing
 * - Provider Retry-After parsing & adaptive exponential backoff with jitter
 * - Failure classification (rate limit vs daily quota vs transient vs permanent)
 * - Adaptive micro-batch sizing
 */

export type EmbeddingFailureKind =
  | 'rate_limit_minute'
  | 'quota_daily'
  | 'transient'
  | 'permanent'

export interface BatchPlannerOptions {
  maxChunksPerBatch: number
  maxTokensPerBatch: number
  maxWaveTokens: number
  estimateTokens: (text: string) => number
}

export interface AdaptiveBackoffOptions {
  attempt: number
  baseDelayMs?: number
  maxDelayMs?: number
  retryAfterMs?: number | null
  jitterRatio?: number
  randomFn?: () => number
}

const MIN_RETRY_AFTER_MS = 1_000
const MAX_RETRY_AFTER_MS = 300_000

/**
 * Extracts a Retry-After delay (ms) from an HTTP header value or provider error message.
 * Clamped to [1s, 5m]. Returns null when no hint is present.
 */
export function parseRetryAfterMs(errOrHeader: unknown, nowMs: number = Date.now()): number | null {
  if (typeof errOrHeader === 'number' && Number.isFinite(errOrHeader) && errOrHeader > 0) {
    return Math.min(MAX_RETRY_AFTER_MS, Math.max(MIN_RETRY_AFTER_MS, Math.round(errOrHeader * 1000)))
  }

  let text = ''
  if (typeof errOrHeader === 'string') {
    text = errOrHeader
  } else if (errOrHeader && typeof errOrHeader === 'object') {
    const obj = errOrHeader as {
      message?: unknown
      retryAfter?: unknown
      headers?: { get?: (k: string) => string | null }
    }
    const headerVal = obj.headers?.get?.('retry-after')
    if (headerVal) {
      const fromHeader = parseRetryAfterMs(headerVal, nowMs)
      if (fromHeader !== null) return fromHeader
    }
    if (obj.retryAfter !== undefined) {
      const fromField = parseRetryAfterMs(obj.retryAfter, nowMs)
      if (fromField !== null) return fromField
    }
    text = typeof obj.message === 'string' ? obj.message : String(errOrHeader)
  }

  if (!text) return null

  const trimmed = text.trim()
  // Pure numeric seconds (e.g. Retry-After: 45)
  if (/^\d+(\.\d+)?$/.test(trimmed)) {
    const ms = Math.round(parseFloat(trimmed) * 1000)
    return Math.min(MAX_RETRY_AFTER_MS, Math.max(MIN_RETRY_AFTER_MS, ms))
  }

  // Common provider error patterns: "retry in 42.3s", "retry after ~65s", "retryDelay":"38s"
  const secMatch = trimmed.match(/retry[-_\s]*(?:in|after|delay)?[^0-9]{0,8}(\d+(?:\.\d+)?)\s*(?:s|sec|secs|seconds)\b/i)
  if (secMatch) {
    const ms = Math.round(parseFloat(secMatch[1]) * 1000)
    return Math.min(MAX_RETRY_AFTER_MS, Math.max(MIN_RETRY_AFTER_MS, ms))
  }

  // HTTP-date Retry-After header
  const dateMs = Date.parse(trimmed)
  if (!Number.isNaN(dateMs) && dateMs > nowMs) {
    return Math.min(MAX_RETRY_AFTER_MS, Math.max(MIN_RETRY_AFTER_MS, dateMs - nowMs))
  }

  return null
}

/**
 * Computes retry backoff respecting Retry-After when available, else exponential
 * backoff with bounded jitter.
 */
export function computeAdaptiveBackoffMs(options: AdaptiveBackoffOptions): number {
  const baseDelayMs = Math.max(100, options.baseDelayMs ?? 1_500)
  const maxDelayMs = Math.max(baseDelayMs, options.maxDelayMs ?? 65_000)
  const jitterRatio = Math.min(0.5, Math.max(0, options.jitterRatio ?? 0.2))
  const rng = options.randomFn ?? Math.random

  if (typeof options.retryAfterMs === 'number' && Number.isFinite(options.retryAfterMs) && options.retryAfterMs > 0) {
    const clamped = Math.min(MAX_RETRY_AFTER_MS, Math.max(MIN_RETRY_AFTER_MS, options.retryAfterMs))
    const jitter = clamped * (jitterRatio * 0.5) * rng()
    return Math.round(clamped + jitter)
  }

  const exp = Math.min(maxDelayMs, baseDelayMs * Math.pow(2, Math.max(0, options.attempt)))
  const jitter = exp * jitterRatio * (rng() * 2 - 1)
  return Math.max(100, Math.min(MAX_RETRY_AFTER_MS, Math.round(exp + jitter)))
}

/**
 * Classifies an embedding provider error so retry loops never spin indefinitely
 * on permanent 4xx errors or confuse daily quotas with 1-minute TPM limits.
 */
export function classifyEmbeddingFailure(err: unknown): {
  kind: EmbeddingFailureKind
  retryAfterMs: number | null
  message: string
} {
  const message = err instanceof Error ? err.message : String(err || '')
  const lower = message.toLowerCase()
  const retryAfterMs = parseRetryAfterMs(err)

  if (
    lower.includes('per day limit') ||
    lower.includes('daily limit') ||
    lower.includes('embed_content_free_tier_requests') ||
    lower.includes('quota exceeded for day')
  ) {
    return { kind: 'quota_daily', retryAfterMs, message }
  }

  if (
    lower.includes('429') ||
    lower.includes('rate limit') ||
    lower.includes('too many requests') ||
    lower.includes('tokens per minute') ||
    lower.includes('resource_exhausted') ||
    lower.includes('tpm') ||
    lower.includes('rpm')
  ) {
    return { kind: 'rate_limit_minute', retryAfterMs, message }
  }

  if (
    lower.includes('invalid api key') ||
    lower.includes('api_key_invalid') ||
    lower.includes('unauthorized') ||
    lower.includes('forbidden') ||
    lower.includes('401') ||
    lower.includes('403') ||
    lower.includes('invalid argument') ||
    lower.includes('bad request') ||
    lower.includes('400') ||
    lower.includes('404') ||
    lower.includes('not found') ||
    lower.includes('dimension mismatch')
  ) {
    return { kind: 'permanent', retryAfterMs: null, message }
  }

  if (
    lower.includes('timeout') ||
    lower.includes('timed out') ||
    lower.includes('econnreset') ||
    lower.includes('etimedout') ||
    lower.includes('enotfound') ||
    lower.includes('500') ||
    lower.includes('502') ||
    lower.includes('503') ||
    lower.includes('504') ||
    lower.includes('network') ||
    lower.includes('fetch failed') ||
    lower.includes('unavailable')
  ) {
    return { kind: 'transient', retryAfterMs, message }
  }

  return { kind: 'permanent', retryAfterMs: null, message }
}

/**
 * Packs pending chunks into token-budgeted micro-batches bounded by maxChunksPerBatch,
 * maxTokensPerBatch, and maxWaveTokens. Always includes at least 1 chunk if pending is non-empty.
 */
export function planTokenBudgetedBatches<T extends { content: string }>(
  pendingChunks: T[],
  options: BatchPlannerOptions
): {
  batches: T[][]
  totalChunks: number
  totalEstimatedTokens: number
} {
  const maxChunksPerBatch = Math.max(1, options.maxChunksPerBatch)
  const maxTokensPerBatch = Math.max(1, options.maxTokensPerBatch)
  const maxWaveTokens = Math.max(1, options.maxWaveTokens)

  const batches: T[][] = []
  let currentBatch: T[] = []
  let currentBatchTokens = 0
  let totalEstimatedTokens = 0
  let totalChunks = 0

  for (const chunk of pendingChunks) {
    const chunkTokens = Math.max(1, options.estimateTokens(chunk.content))

    // Stop wave accumulation if adding this chunk would blow the wave token budget
    if (totalChunks > 0 && totalEstimatedTokens + chunkTokens > maxWaveTokens) {
      break
    }

    // Start a new batch if adding this chunk would exceed per-batch chunk or token limits
    if (
      currentBatch.length > 0 &&
      (currentBatch.length >= maxChunksPerBatch || currentBatchTokens + chunkTokens > maxTokensPerBatch)
    ) {
      batches.push(currentBatch)
      currentBatch = []
      currentBatchTokens = 0
    }

    currentBatch.push(chunk)
    currentBatchTokens += chunkTokens
    totalEstimatedTokens += chunkTokens
    totalChunks++
  }

  if (currentBatch.length > 0) {
    batches.push(currentBatch)
  }

  return { batches, totalChunks, totalEstimatedTokens }
}

/**
 * Adaptive micro-batch sizing: halves on rate limit, grows gently on consecutive successes.
 */
export function selectNextBatchSize(
  currentSize: number,
  outcome: 'success' | 'rate_limit',
  minSize: number = 2,
  maxSize: number = 50
): number {
  const clampedMin = Math.max(1, minSize)
  const clampedMax = Math.max(clampedMin, maxSize)
  const cur = Math.min(clampedMax, Math.max(clampedMin, Math.round(currentSize)))

  if (outcome === 'rate_limit') {
    return Math.max(clampedMin, Math.floor(cur / 2))
  }
  return Math.min(clampedMax, cur + Math.max(1, Math.floor(cur * 0.25)))
}
