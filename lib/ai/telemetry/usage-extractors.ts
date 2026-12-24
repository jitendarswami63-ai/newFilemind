import type { ProviderUsageMetrics, TokenAccuracy } from '../providers/types.ts'

export interface ClassifiedProviderError {
  httpStatus: number | null
  errorCode: string
  errorSummary: string
  isQuotaError: boolean
  isServerError: boolean
  isTimeoutError: boolean
  isAuthError: boolean
}

function toNonNegativeInt(val: unknown): number | null {
  if (typeof val !== 'number' || !Number.isFinite(val) || val < 0) return null
  return Math.round(val)
}

function toNonNegativeFloat(val: unknown): number | null {
  if (typeof val !== 'number' || !Number.isFinite(val) || val < 0) return null
  return val
}

/**
 * Redacts potential API keys, bearer tokens, or oversized text from error summaries
 * so admin telemetry stays privacy-safe and credential-safe.
 */
function extractRawErrorText(rawMessage: unknown): string {
  if (typeof rawMessage === 'string') {
    return rawMessage
  }
  if (rawMessage instanceof Error) {
    return rawMessage.message || rawMessage.name || 'Provider error'
  }
  if (rawMessage && typeof rawMessage === 'object') {
    const obj = rawMessage as Record<string, unknown>
    const nestedErr =
      obj.error && typeof obj.error === 'object'
        ? (obj.error as Record<string, unknown>)
        : null
    const candidate =
      (typeof obj.message === 'string' && obj.message.trim() ? obj.message : null) ??
      (typeof obj.detail === 'string' && obj.detail.trim() ? obj.detail : null) ??
      (typeof obj.error_summary === 'string' && obj.error_summary.trim() ? obj.error_summary : null) ??
      (typeof obj.error === 'string' && obj.error.trim() ? obj.error : null) ??
      (nestedErr && typeof nestedErr.message === 'string' && nestedErr.message.trim()
        ? nestedErr.message
        : null) ??
      (typeof obj.title === 'string' && obj.title.trim() ? obj.title : null)

    if (candidate) {
      return typeof obj.status === 'number' && !candidate.includes(String(obj.status))
        ? `HTTP ${obj.status}: ${candidate}`
        : candidate
    }
    try {
      const json = JSON.stringify(rawMessage)
      if (json && json !== '{}') return json
    } catch {}
    return 'Unknown provider error'
  }
  return String(rawMessage ?? 'Unknown provider error')
}

export function sanitizeErrorSummary(rawMessage: unknown, maxLength = 220): string {
  const str = extractRawErrorText(rawMessage)

  return str
    .replace(/AIza[0-9A-Za-z_-]{16,}/g, 'AIza[REDACTED]')
    .replace(/nvapi-[0-9A-Za-z_-]{12,}/g, 'nvapi-[REDACTED]')
    .replace(/Token\s+[0-9A-Za-z._-]{12,}/gi, 'Token [REDACTED]')
    .replace(/Bearer\s+[0-9A-Za-z._-]{12,}/gi, 'Bearer [REDACTED]')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, maxLength)
}

/**
 * Extracts authoritative usage metadata from @google/genai generateContent or embedContent responses.
 * Never fabricates token counts from character lengths when provider metadata is omitted.
 */
export function extractGeminiUsageMetadata(
  response: unknown,
  options?: {
    operationType?: 'generate' | 'embedding'
    isStreamingApproximate?: boolean
  }
): ProviderUsageMetrics {
  const op = options?.operationType || 'generate'
  const res = response as Record<string, unknown> | null | undefined

  const rawMeta = (
    res?.usageMetadata ??
    (Array.isArray(res?.candidates)
      ? (res.candidates[0] as Record<string, unknown> | undefined)?.usageMetadata
      : undefined)
  ) as Record<string, unknown> | undefined

  if (op === 'embedding') {
    const embMeta = (res?.metadata as Record<string, unknown> | undefined) ?? undefined
    const promptTokens =
      toNonNegativeInt(rawMeta?.promptTokenCount) ??
      toNonNegativeInt(rawMeta?.totalTokenCount) ??
      toNonNegativeInt(embMeta?.billableTokenCount)

    if (promptTokens !== null) {
      return {
        inputTokens: null,
        outputTokens: null,
        thinkingTokens: null,
        cachedTokens: null,
        toolUseTokens: null,
        embeddingTokens: promptTokens,
        totalTokens: promptTokens,
        tokenAccuracy: 'provider_reported',
      }
    }

    return unreportedUsageMetrics()
  }

  if (!rawMeta || typeof rawMeta !== 'object') {
    return unreportedUsageMetrics()
  }

  const promptTokens = toNonNegativeInt(rawMeta.promptTokenCount)
  const outputTokens = toNonNegativeInt(rawMeta.candidatesTokenCount)
  const thinkingTokens = toNonNegativeInt(rawMeta.thoughtsTokenCount)
  const cachedTokens = toNonNegativeInt(rawMeta.cachedContentTokenCount)
  const toolUseTokens = toNonNegativeInt(rawMeta.toolUsePromptTokenCount)
  const explicitTotal = toNonNegativeInt(rawMeta.totalTokenCount)

  const hasAny =
    promptTokens !== null ||
    outputTokens !== null ||
    thinkingTokens !== null ||
    cachedTokens !== null ||
    toolUseTokens !== null ||
    explicitTotal !== null

  if (!hasAny) {
    return unreportedUsageMetrics()
  }

  const computedTotal =
    explicitTotal ??
    ((promptTokens ?? 0) +
      (outputTokens ?? 0) +
      (thinkingTokens ?? 0) +
      (toolUseTokens ?? 0))

  const accuracy: TokenAccuracy = options?.isStreamingApproximate
    ? 'approximate_streaming'
    : 'provider_reported'

  return {
    inputTokens: promptTokens,
    outputTokens,
    thinkingTokens,
    cachedTokens,
    toolUseTokens,
    embeddingTokens: null,
    totalTokens: computedTotal,
    tokenAccuracy: accuracy,
  }
}

/**
 * Extracts authoritative usage metadata from OpenAI-compatible NVIDIA NIM chat or embedding responses.
 */
export function extractNvidiaUsageMetadata(
  response: unknown,
  options?: {
    operationType?: 'generate' | 'embedding'
  }
): ProviderUsageMetrics {
  const op = options?.operationType || 'generate'
  const res = response as Record<string, unknown> | null | undefined
  const usage = res?.usage as Record<string, unknown> | undefined

  if (!usage || typeof usage !== 'object') {
    return unreportedUsageMetrics()
  }

  const promptTokens = toNonNegativeInt(usage.prompt_tokens)
  const completionTokens = toNonNegativeInt(usage.completion_tokens)
  const totalTokens = toNonNegativeInt(usage.total_tokens)

  const promptDetails = usage.prompt_tokens_details as Record<string, unknown> | undefined
  const completionDetails = usage.completion_tokens_details as Record<string, unknown> | undefined
  const cachedTokens = toNonNegativeInt(promptDetails?.cached_tokens)
  const reasoningTokens = toNonNegativeInt(completionDetails?.reasoning_tokens)

  if (op === 'embedding') {
    const embTokens = promptTokens ?? totalTokens
    if (embTokens === null) {
      return unreportedUsageMetrics()
    }
    return {
      inputTokens: null,
      outputTokens: null,
      thinkingTokens: null,
      cachedTokens: null,
      toolUseTokens: null,
      embeddingTokens: embTokens,
      totalTokens: totalTokens ?? embTokens,
      tokenAccuracy: 'provider_reported',
    }
  }

  if (promptTokens === null && completionTokens === null && totalTokens === null) {
    return unreportedUsageMetrics()
  }

  const effectiveOutput =
    completionTokens !== null && reasoningTokens !== null && completionTokens >= reasoningTokens
      ? completionTokens - reasoningTokens
      : completionTokens

  return {
    inputTokens: promptTokens,
    outputTokens: effectiveOutput,
    thinkingTokens: reasoningTokens,
    cachedTokens,
    toolUseTokens: null,
    embeddingTokens: null,
    totalTokens: totalTokens ?? ((promptTokens ?? 0) + (completionTokens ?? 0)),
    tokenAccuracy: 'provider_reported',
  }
}

/**
 * Extracts duration seconds from Deepgram STT responses.
 */
export function extractDeepgramSttUsage(
  result: unknown,
  fallbackDurationSeconds?: number | null
): ProviderUsageMetrics {
  const res = result as Record<string, unknown> | null | undefined
  const metadata = res?.metadata as Record<string, unknown> | undefined
  const reportedDuration = toNonNegativeFloat(metadata?.duration)
  const audioSeconds = reportedDuration ?? toNonNegativeFloat(fallbackDurationSeconds)

  return {
    inputTokens: 0,
    outputTokens: 0,
    thinkingTokens: 0,
    cachedTokens: 0,
    toolUseTokens: 0,
    embeddingTokens: 0,
    totalTokens: 0,
    audioSeconds: audioSeconds !== null ? Number(audioSeconds.toFixed(3)) : null,
    ttsCharacters: null,
    tokenAccuracy: reportedDuration !== null ? 'provider_reported' : 'unreported_by_provider',
  }
}

/**
 * Records exact Deepgram TTS character count without estimating token equivalents.
 */
export function extractDeepgramTtsUsage(characterCount: number): ProviderUsageMetrics {
  const safeChars = Number.isFinite(characterCount) && characterCount >= 0
    ? Math.round(characterCount)
    : 0

  return {
    inputTokens: 0,
    outputTokens: 0,
    thinkingTokens: 0,
    cachedTokens: 0,
    toolUseTokens: 0,
    embeddingTokens: 0,
    totalTokens: 0,
    audioSeconds: null,
    ttsCharacters: safeChars,
    tokenAccuracy: 'provider_reported',
  }
}

export function unreportedUsageMetrics(): ProviderUsageMetrics {
  return {
    inputTokens: null,
    outputTokens: null,
    thinkingTokens: null,
    cachedTokens: null,
    toolUseTokens: null,
    embeddingTokens: null,
    totalTokens: null,
    tokenAccuracy: 'unreported_by_provider',
  }
}

/**
 * Classifies provider/HTTP/network errors cleanly for health telemetry and alerts.
 */
export function classifyProviderError(err: unknown): ClassifiedProviderError {
  const summary = sanitizeErrorSummary(err)
  const lower = summary.toLowerCase()
  const errObj = err as Record<string, unknown> | null | undefined
  const responseObj = errObj?.response as Record<string, unknown> | undefined

  let httpStatus: number | null = null
  const candidateStatuses = [errObj?.status, errObj?.statusCode, responseObj?.status]
  for (const cand of candidateStatuses) {
    if (typeof cand === 'number' && Number.isInteger(cand) && cand >= 100 && cand <= 599) {
      httpStatus = cand
      break
    }
  }

  if (httpStatus === null) {
    const match = /\b(429|500|502|503|504|401|403|404|400|422)\b/.exec(summary)
    if (match) {
      httpStatus = Number(match[1])
    }
  }

  const isQuotaError =
    httpStatus === 429 ||
    lower.includes('resource_exhausted') ||
    lower.includes('exceeded your current quota') ||
    lower.includes('per day limit') ||
    lower.includes('daily limit') ||
    lower.includes('rate limit') ||
    lower.includes('quota')

  const isTimeoutError =
    lower.includes('timed out') ||
    lower.includes('timeout') ||
    lower.includes('aborted') ||
    lower.includes('deadline exceeded')

  const isAuthError =
    httpStatus === 401 ||
    httpStatus === 403 ||
    lower.includes('api key') ||
    lower.includes('unauthorized') ||
    lower.includes('permission denied')

  const isServerError =
    (httpStatus !== null && httpStatus >= 500) ||
    lower.includes('overloaded') ||
    lower.includes('unavailable') ||
    lower.includes('high demand') ||
    lower.includes('bad gateway')

  let errorCode = 'PROVIDER_ERROR'
  if (isQuotaError) {
    errorCode = 'PROVIDER_QUOTA_429'
    if (httpStatus === null) httpStatus = 429
  } else if (isTimeoutError) {
    errorCode = 'TIMEOUT'
  } else if (isAuthError) {
    errorCode = 'AUTH_ERROR'
  } else if (httpStatus !== null && httpStatus >= 500) {
    errorCode = `HTTP_${httpStatus}`
  } else if (isServerError) {
    errorCode = 'PROVIDER_5XX'
    if (httpStatus === null) httpStatus = 503
  } else if (httpStatus === 400 || httpStatus === 422) {
    errorCode = `HTTP_${httpStatus}`
  }

  return {
    httpStatus,
    errorCode,
    errorSummary: summary,
    isQuotaError,
    isServerError,
    isTimeoutError,
    isAuthError,
  }
}
