import 'server-only'
import { GoogleGenAI } from '@google/genai'
import crypto from 'crypto'
import { EMBEDDING_BATCH_SIZE } from '../constants.ts'
import type { TelemetryContext } from './providers/types.ts'
import {
  createTelemetryRequestId,
  recordAiAttempt,
  startAiAttempt,
} from './telemetry/recorder.ts'
import { getTelemetryAdminClient, isMissingMigrationError } from './telemetry/supabase-admin.ts'
import {
  MonthlyBudgetExceededError,
  calculateActualCostInr,
  estimateMaxRequestCostInr,
  reserveMonthlySpending,
} from './telemetry/spending-controller.ts'
import {
  classifyProviderError,
  extractGeminiUsageMetadata,
  extractNvidiaUsageMetadata,
} from './telemetry/usage-extractors.ts'
import {
  NVIDIA_NIM_BASE_URL,
  DEFAULT_NVIDIA_EMBEDDING_MODEL,
  NVIDIA_EMBEDDING_BATCH_SIZE,
  getNvidiaEmbeddingModelName,
  getActiveEmbeddingProvider,
  getActiveEmbeddingModelName as resolveActiveEmbeddingModelName,
  isNvidiaContentFilterError,
  isNvidiaEmbeddingUnavailableError,
  type EmbeddingProvider,
} from './providers/provider-utils.ts'

export {
  DEFAULT_NVIDIA_EMBEDDING_MODEL,
  NVIDIA_EMBEDDING_BATCH_SIZE,
  getActiveEmbeddingProvider,
  isNvidiaContentFilterError,
  isNvidiaEmbeddingUnavailableError,
  type EmbeddingProvider,
}

const NVIDIA_EMBED_COOLDOWN_MS = 30 * 60 * 1000
const NVIDIA_HEALTH_CHECK_TTL_MS = 10 * 60 * 1000

interface GlobalEmbeddingState {
  nvidiaDegradedUntilMs: number
  nvidiaHealthCheckedAtMs: number
  nvidiaHealthCheckPromise: Promise<void> | null
  queryCache: Map<string, CacheEntry>
  inFlightQueries: Map<string, Promise<number[]>>
}

const GLOBAL_EMBED_STATE_KEY = '__filemindEmbeddingRuntimeState'

function getGlobalEmbeddingState(): GlobalEmbeddingState {
  const g = globalThis as unknown as Record<string, GlobalEmbeddingState | undefined>
  if (!g[GLOBAL_EMBED_STATE_KEY]) {
    g[GLOBAL_EMBED_STATE_KEY] = {
      nvidiaDegradedUntilMs: 0,
      nvidiaHealthCheckedAtMs: 0,
      nvidiaHealthCheckPromise: null,
      queryCache: new Map<string, CacheEntry>(),
      inFlightQueries: new Map<string, Promise<number[]>>(),
    }
  }
  return g[GLOBAL_EMBED_STATE_KEY]!
}

export function markNvidiaEmbeddingsDegraded(): void {
  getGlobalEmbeddingState().nvidiaDegradedUntilMs = Date.now() + NVIDIA_EMBED_COOLDOWN_MS
}

export function isNvidiaEmbeddingsDegraded(nowMs: number = Date.now()): boolean {
  return nowMs < getGlobalEmbeddingState().nvidiaDegradedUntilMs
}

/**
 * Checks recent `ai_usage_events` ONCE per 10 minutes on cold start when NVIDIA is the primary
 * embedding provider so an active NVIDIA outage never stalls a live user search with a cold timeout.
 */
async function syncNvidiaHealthFromTelemetryOnce(): Promise<void> {
  const state = getGlobalEmbeddingState()
  const now = Date.now()
  if (now < state.nvidiaDegradedUntilMs) return
  if (now - state.nvidiaHealthCheckedAtMs < NVIDIA_HEALTH_CHECK_TTL_MS) return

  if (state.nvidiaHealthCheckPromise) {
    return state.nvidiaHealthCheckPromise
  }

  state.nvidiaHealthCheckPromise = (async () => {
    try {
      const admin = getTelemetryAdminClient()
      if (!admin) return
      const windowIso = new Date(Date.now() - 30 * 60 * 1000).toISOString()
      const { data, error } = await admin
        .from('ai_usage_events')
        .select('request_status, error_code, http_status, created_at')
        .eq('provider', 'nvidia')
        .ilike('feature', '%embed%')
        .gte('created_at', windowIso)
        .order('created_at', { ascending: false })
        .limit(4)

      if (error) {
        if (!isMissingMigrationError(error)) {
          console.warn('[Embedding] Health probe skipped:', error.message)
        }
        return
      }

      if (Array.isArray(data) && data.length > 0) {
        const hasRecentSuccess = data.some((r) => r.request_status === 'completed')
        const consecutiveRecentFailures = data.filter(
          (r) =>
            r.request_status === 'failed' &&
            (r.error_code === 'TIMEOUT' ||
              r.http_status === 400 ||
              r.http_status === 404 ||
              r.http_status === 410 ||
              (typeof r.http_status === 'number' && r.http_status >= 500))
        ).length

        if (!hasRecentSuccess && consecutiveRecentFailures >= 2) {
          markNvidiaEmbeddingsDegraded()
        }
      }
    } catch {
      // Non-fatal
    } finally {
      state.nvidiaHealthCheckedAtMs = Date.now()
      state.nvidiaHealthCheckPromise = null
    }
  })()

  return state.nvidiaHealthCheckPromise
}

export function hasGeminiEmbeddingFallback(apiKeyOverride?: string): boolean {
  return Boolean(
    (apiKeyOverride && apiKeyOverride.trim().length > 0) ||
      (process.env.GEMINI_API_KEY && process.env.GEMINI_API_KEY.trim().length > 0)
  )
}

const rawEnvModel = process.env.GEMINI_EMBEDDING_MODEL
const effectiveDefaultModel = (!rawEnvModel || rawEnvModel === 'text-embedding-004') ? 'gemini-embedding-2' : rawEnvModel
export const EMBEDDING_MODEL = effectiveDefaultModel
export const FALLBACK_EMBEDDING_MODELS = Array.from(
  new Set(
    [
      EMBEDDING_MODEL,
      'gemini-embedding-2',
      'gemini-embedding-2-preview',
    ].filter((m) => m && m !== 'text-embedding-004' && m !== 'gemini-embedding-001')
  )
)
export const NVIDIA_EMBEDDING_MODEL = getNvidiaEmbeddingModelName()
export const EMBEDDING_DIMENSION = 768
export const CACHE_CAPACITY = 500
export const CACHE_TTL_MS = 60 * 60 * 1000
const BASE_DELAY_MS = 1000
const MAX_CONCURRENT_EMBEDDINGS = 5

export function getActiveEmbeddingModelName(): string {
  return resolveActiveEmbeddingModelName(EMBEDDING_MODEL)
}

export function resolveEffectiveEmbeddingProvider(apiKeyOverride?: string): {
  provider: EmbeddingProvider
  modelName: string
  failoverActive: boolean
} {
  const primary = getActiveEmbeddingProvider()
  if (
    primary === 'nvidia' &&
    isNvidiaEmbeddingsDegraded() &&
    hasGeminiEmbeddingFallback(apiKeyOverride)
  ) {
    return {
      provider: 'gemini',
      modelName: EMBEDDING_MODEL,
      failoverActive: true,
    }
  }
  return {
    provider: primary,
    modelName: resolveActiveEmbeddingModelName(EMBEDDING_MODEL),
    failoverActive: false,
  }
}

let geminiClient: GoogleGenAI | null = null

interface CacheEntry {
  embedding: number[]
  createdAt: number
}

function dispatchTelemetryTask(
  telemetry: TelemetryContext | undefined,
  task: () => Promise<void>
): void {
  const promise = task().catch(() => {})
  if (telemetry?._pendingTelemetry) {
    telemetry._pendingTelemetry.push(promise)
  }
}

const queryEmbeddingCache = getGlobalEmbeddingState().queryCache

const inFlightQueryRequests = getGlobalEmbeddingState().inFlightQueries

export function hasCachedQueryEmbedding(query: string, apiKeyOverride?: string): boolean {
  const cleanQuery = query.trim()
  if (!cleanQuery) return false
  try {
    const resolved = resolveEffectiveEmbeddingProvider(apiKeyOverride)
    const primaryKey = generateQueryCacheKey(cleanQuery, resolved.modelName)
    if (getCachedQueryEmbedding(primaryKey)) return true
    if (resolved.provider === 'nvidia' && hasGeminiEmbeddingFallback(apiKeyOverride)) {
      const geminiKey = generateQueryCacheKey(cleanQuery, EMBEDDING_MODEL)
      if (getCachedQueryEmbedding(geminiKey)) return true
    }
  } catch {}
  return false
}

export function generateQueryCacheKey(query: string, modelOverride?: string): string {
  const normalized = query.trim().toLowerCase().replace(/\s+/g, ' ')
  const modelName = modelOverride || resolveEffectiveEmbeddingProvider().modelName
  return crypto
    .createHash('sha256')
    .update(`${normalized}:${modelName}:${EMBEDDING_DIMENSION}:v1`)
    .digest('hex')
}

export function getCachedQueryEmbedding(key: string): number[] | null {
  try {
    const entry = queryEmbeddingCache.get(key)
    if (!entry) return null

    if (Date.now() - entry.createdAt > CACHE_TTL_MS) {
      queryEmbeddingCache.delete(key)
      return null
    }

    queryEmbeddingCache.delete(key)
    queryEmbeddingCache.set(key, entry)
    return entry.embedding
  } catch {
    return null
  }
}

export function setCachedQueryEmbedding(key: string, embedding: number[]): void {
  try {
    validateEmbeddingVector(embedding)

    if (queryEmbeddingCache.size >= CACHE_CAPACITY && !queryEmbeddingCache.has(key)) {
      const firstKey = queryEmbeddingCache.keys().next().value
      if (firstKey) {
        queryEmbeddingCache.delete(firstKey)
      }
    }

    if (queryEmbeddingCache.has(key)) {
      queryEmbeddingCache.delete(key)
    }

    queryEmbeddingCache.set(key, {
      embedding,
      createdAt: Date.now(),
    })
  } catch {} }

export function getQueryCacheStats(): { size: number; capacity: number; inFlightCount: number } {
  return {
    size: queryEmbeddingCache.size,
    capacity: CACHE_CAPACITY,
    inFlightCount: inFlightQueryRequests.size,
  }
}

export function clearQueryCache(): void {
  queryEmbeddingCache.clear()
  inFlightQueryRequests.clear()
}

function getGeminiClient(apiKeyOverride?: string): GoogleGenAI {
  if (apiKeyOverride && apiKeyOverride.trim()) {
    return new GoogleGenAI({ apiKey: apiKeyOverride.trim() })
  }

  if (geminiClient) {
    return geminiClient
  }

  const apiKey = process.env.GEMINI_API_KEY
  if (!apiKey) {
    throw new Error('GEMINI_API_KEY is not configured on the server')
  }

  geminiClient = new GoogleGenAI({ apiKey })
  return geminiClient
}

export function validateEmbeddingVector(vector: unknown): number[] {
  if (!Array.isArray(vector)) {
    throw new Error('Embedding vector must be an array')
  }

  if (vector.length !== EMBEDDING_DIMENSION) {
    throw new Error(
      `Invalid embedding dimension: expected ${EMBEDDING_DIMENSION}, got ${vector.length}`
    )
  }

  for (let i = 0; i < vector.length; i++) {
    const val = vector[i]
    if (typeof val !== 'number' || !Number.isFinite(val) || Number.isNaN(val)) {
      throw new Error(`Embedding element at index ${i} is not a valid finite number: ${val}`)
    }
  }

  return vector as number[]
}

function extractRetryDelayMs(error: unknown): number | null {
  if (error && typeof error === 'object') {
    const errObj = error as Record<string, unknown>
    if (Array.isArray(errObj.details)) {
      for (const d of errObj.details) {
        if (typeof (d as Record<string, unknown>)?.retryDelay === 'string') {
          const seconds = parseFloat(((d as Record<string, unknown>).retryDelay as string).replace('s', ''))
          if (!isNaN(seconds)) return Math.ceil(seconds * 1000)
        }
      }
    }
    const msg = String(errObj.message || '')
    const match = msg.match(/retry in\s+([\d.]+)\s*s/i)
    if (match && match[1]) {
      const seconds = parseFloat(match[1])
      if (!isNaN(seconds)) return Math.ceil(seconds * 1000)
    }
  }
  return null
}

function sleepWithJitter(attempt: number, error?: unknown): Promise<void> {
  const serverDelayMs = extractRetryDelayMs(error)
  if (serverDelayMs !== null) {
    const safeDelay = Math.min(serverDelayMs + 1000, 65000)
    console.log(`[Embedding] Quota rate limit detected. Pacing worker for ${Math.round(safeDelay / 1000)}s...`)
    return new Promise((resolve) => setTimeout(resolve, safeDelay))
  }

  const exponentialDelay = BASE_DELAY_MS * Math.pow(2, attempt)
  const jitter = Math.random() * 500
  const totalDelay = Math.min(exponentialDelay + jitter, 15000)
  return new Promise((resolve) => setTimeout(resolve, totalDelay))
}

export function isPerMinuteTokenRateLimitError(err: unknown): boolean {
  if (!err) return false
  const msg = String(err instanceof Error ? err.message : err).toLowerCase()
  return (
    msg.includes('embed_content_free_tier_tokens') ||
    msg.includes('tokens per minute') ||
    msg.includes('tpm')
  )
}

export function isQuotaExhaustedError(err: unknown): boolean {
  if (!err) return false
  const msg = String(err instanceof Error ? err.message : err).toLowerCase()
  return (
    msg.includes('exceeded your current quota') ||
    msg.includes('per day limit') ||
    msg.includes('embed_content_free_tier_requests') ||
    msg.includes('embed_content_free_tier_tokens') ||
    msg.includes('generate_content_free_tier_requests') ||
    msg.includes('daily limit') ||
    msg.includes('resource_exhausted')
  )
}

function isTransientError(error: unknown): boolean {
  if (isQuotaExhaustedError(error)) {
    return false
  }
  if (error instanceof Error) {
    const msg = error.message.toLowerCase()
    return (
      msg.includes('503') ||
      msg.includes('unavailable') ||
      msg.includes('timeout') ||
      msg.includes('high demand') ||
      msg.includes('econnreset')
    )
  }
  return false
}

async function callEmbedWithRetry(
  formattedText: string,
  apiKeyOverride?: string,
  telemetry?: TelemetryContext
): Promise<number[]> {
  const client = getGeminiClient(apiKeyOverride)
  const requestedModel = FALLBACK_EMBEDDING_MODELS[0] || EMBEDDING_MODEL
  const feature = telemetry?.feature || 'embedding_generation'
  const triggerSource = telemetry?.triggerSource || feature
  const isByok = Boolean(telemetry?.isByok || (apiKeyOverride && apiKeyOverride.trim().length > 0))
  const requestId = createTelemetryRequestId(telemetry?.requestId)
  const deferTelemetry = Boolean(telemetry?._deferTelemetry)
  let attemptCount = 0
  let lastError: unknown = null

  for (let modelIdx = 0; modelIdx < FALLBACK_EMBEDDING_MODELS.length; modelIdx++) {
    const modelName = FALLBACK_EMBEDDING_MODELS[modelIdx]
    for (let attempt = 0; attempt < 2; attempt++) {
      attemptCount += 1
      const attemptNumber = (telemetry?.attemptOffset ?? 0) + attemptCount
      const isFallback = modelIdx > 0 || Boolean(telemetry?.isCrossProviderFallback)
      const startedAt = Date.now()

      if (!deferTelemetry) {
        await startAiAttempt({
          requestId,
          attemptNumber,
          userId: telemetry?.userId,
          documentId: telemetry?.documentId,
          billingTier: telemetry?.billingTier,
          provider: 'gemini',
          requestedModel,
          actualModel: modelName,
          feature,
          operationType: 'embed_content',
          triggerSource,
          isFallback,
          isByok,
        })
      }

      const estSingleEmbTokens = Math.ceil(formattedText.length / 2.2) + 24
      const singleBudget = await reserveMonthlySpending({
        reservationId: `${requestId}:emb:${attemptNumber}`,
        provider: 'gemini',
        model: modelName,
        operation: feature,
        estimatedInr: estimateMaxRequestCostInr({
          provider: 'gemini',
          model: modelName,
          embeddingTokens: estSingleEmbTokens,
        }),
        isByok,
        userId: telemetry?.userId,
        documentId: telemetry?.documentId,
      })

      if (!singleBudget.allowed) {
        throw new MonthlyBudgetExceededError({
          spentInr: singleBudget.confirmedInr,
          reservedInr: singleBudget.reservedInr,
          limitInr: singleBudget.limitInr,
          estimatedInr: singleBudget.estimatedInr,
        })
      }

      try {
        const response = await client.models.embedContent({
          model: modelName,
          contents: [formattedText],
          config: {
            outputDimensionality: EMBEDDING_DIMENSION,
          },
        })

        const durationMs = Date.now() - startedAt
        const usage = extractGeminiUsageMetadata(response, { operationType: 'embedding' })
        await singleBudget.reconcile(
          calculateActualCostInr({
            provider: 'gemini',
            model: modelName,
            embeddingTokens: usage.embeddingTokens ?? usage.totalTokens ?? estSingleEmbTokens,
          })
        )
        const values =
          response.embeddings?.[0]?.values ??
          (response as unknown as { embedding?: { values?: number[] } }).embedding?.values
        if (!values) {
          throw new Error(`Gemini ${modelName} embedContent response did not return embedding values`)
        }

        const validated = validateEmbeddingVector(values)
        if (deferTelemetry) {
          if (telemetry?._totals) {
            telemetry._totals.tokens += Math.max(
              0,
              usage.totalTokens ?? usage.embeddingTokens ?? usage.inputTokens ?? 0
            )
          }
          dispatchTelemetryTask(telemetry, async () => {
            await startAiAttempt({
              requestId,
              attemptNumber,
              userId: telemetry?.userId,
              documentId: telemetry?.documentId,
              billingTier: telemetry?.billingTier,
              provider: 'gemini',
              requestedModel,
              actualModel: modelName,
              feature,
              operationType: 'embed_content',
              triggerSource,
              isFallback,
              isByok,
            })
            const outcome = await recordAiAttempt({
              requestId,
              attemptNumber,
              userId: telemetry?.userId,
              documentId: telemetry?.documentId,
              billingTier: telemetry?.billingTier,
              provider: 'gemini',
              requestedModel,
              actualModel: modelName,
              feature,
              operationType: 'embed_content',
              triggerSource,
              isFallback,
              isByok,
              requestStatus: 'completed',
              usage,
              durationMs,
            })
            if (telemetry?._totals) {
              telemetry._totals.costUsd += outcome.estimatedCostUsd ?? 0
            }
          })
        } else {
          const outcome = await recordAiAttempt({
            requestId,
            attemptNumber,
            userId: telemetry?.userId,
            documentId: telemetry?.documentId,
            billingTier: telemetry?.billingTier,
            provider: 'gemini',
            requestedModel,
            actualModel: modelName,
            feature,
            operationType: 'embed_content',
            triggerSource,
            isFallback,
            isByok,
            requestStatus: 'completed',
            usage,
            durationMs,
          })
          if (telemetry?._totals) {
            telemetry._totals.tokens += outcome.totalTokens
            telemetry._totals.costUsd += outcome.estimatedCostUsd ?? 0
          }
        }

        return validated
      } catch (err: unknown) {
        await singleBudget.release()
        if (err instanceof MonthlyBudgetExceededError) throw err
        lastError = err
        const durationMs = Date.now() - startedAt
        const classified = classifyProviderError(err)

        if (deferTelemetry) {
          dispatchTelemetryTask(telemetry, async () => {
            await startAiAttempt({
              requestId,
              attemptNumber,
              userId: telemetry?.userId,
              documentId: telemetry?.documentId,
              billingTier: telemetry?.billingTier,
              provider: 'gemini',
              requestedModel,
              actualModel: modelName,
              feature,
              operationType: 'embed_content',
              triggerSource,
              isFallback,
              isByok,
            })
            await recordAiAttempt({
              requestId,
              attemptNumber,
              userId: telemetry?.userId,
              documentId: telemetry?.documentId,
              billingTier: telemetry?.billingTier,
              provider: 'gemini',
              requestedModel,
              actualModel: modelName,
              feature,
              operationType: 'embed_content',
              triggerSource,
              isFallback,
              isByok,
              requestStatus: 'failed',
              usage: null,
              durationMs,
              httpStatus: classified.httpStatus,
              errorCode: classified.errorCode,
              errorSummary: classified.errorSummary,
            })
          })
        } else {
          await recordAiAttempt({
            requestId,
            attemptNumber,
            userId: telemetry?.userId,
            documentId: telemetry?.documentId,
            billingTier: telemetry?.billingTier,
            provider: 'gemini',
            requestedModel,
            actualModel: modelName,
            feature,
            operationType: 'embed_content',
            triggerSource,
            isFallback,
            isByok,
            requestStatus: 'failed',
            usage: null,
            durationMs,
            httpStatus: classified.httpStatus,
            errorCode: classified.errorCode,
            errorSummary: classified.errorSummary,
          })
        }

        if (isQuotaExhaustedError(err)) {
          console.warn(`[Embedding] Model ${modelName} daily quota exhausted. Bypassing semantic search to prevent vector space pollution and allowing instant lexical failover.`)
          throw err
        }

        if (!isTransientError(err) || attempt === 1) {
          break
        }

        console.warn(
          `[Embedding] Transient failure on ${modelName} attempt ${attempt + 1}. Retrying... Detail:`,
          err instanceof Error ? err.message : err
        )
        await sleepWithJitter(attempt, err)
      }
    }
  }

  throw new Error(
    `Failed to generate embedding across all models: ${
      lastError instanceof Error ? lastError.message : 'Unknown error'
    }`
  )
}

async function callNvidiaEmbedBatchWithRetry(
  formattedTexts: string[],
  inputType: 'passage' | 'query',
  telemetry?: TelemetryContext,
  options?: { timeoutMs?: number; maxAttempts?: number }
): Promise<number[][]> {
  if (formattedTexts.length === 0) return []

  const apiKey = (process.env.NVIDIA_API_KEY || process.env.NVIDIA_NIM_API_KEY || '').trim()
  if (!apiKey) {
    throw new Error('NVIDIA_API_KEY is not configured on the server for NVIDIA embeddings.')
  }

  const normalizedInputs = formattedTexts.map((t) => (t || '').trim() || 'empty')
  const feature = telemetry?.feature || (inputType === 'query' ? 'semantic_search_embedding' : 'semantic_indexing_embedding')
  const triggerSource = telemetry?.triggerSource || feature
  const requestId = createTelemetryRequestId(telemetry?.requestId)
  const deferTelemetry = Boolean(telemetry?._deferTelemetry)
  const maxAttempts = Math.max(1, options?.maxAttempts ?? 3)
  const timeoutMs = Math.max(500, options?.timeoutMs ?? 15_000)
  let lastError: unknown = null

  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    const attemptNumber = (telemetry?.attemptOffset ?? 0) + attempt + 1
    const startedAt = Date.now()
    let recorded = false

    if (!deferTelemetry) {
      await startAiAttempt({
        requestId,
        attemptNumber,
        userId: telemetry?.userId,
        documentId: telemetry?.documentId,
        billingTier: telemetry?.billingTier,
        provider: 'nvidia',
        requestedModel: NVIDIA_EMBEDDING_MODEL,
        actualModel: NVIDIA_EMBEDDING_MODEL,
        feature,
        operationType: 'embed_batch',
        triggerSource,
        isFallback: false,
        isByok: Boolean(telemetry?.isByok),
      })
    }

    try {
      const response = await fetch(`${NVIDIA_NIM_BASE_URL}/embeddings`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${apiKey}`,
          'Content-Type': 'application/json',
          Accept: 'application/json',
        },
        body: JSON.stringify({
          model: NVIDIA_EMBEDDING_MODEL,
          input: normalizedInputs,
          input_type: inputType,
          encoding_format: 'float',
          truncate: 'END',
          dimensions: EMBEDDING_DIMENSION,
        }),
        signal: AbortSignal.timeout(timeoutMs),
      })

      const durationMs = Date.now() - startedAt

      if (!response.ok) {
        const errText = await response.text().catch(() => '')
        const status = response.status
        const classified = classifyProviderError({ status, message: errText })
        recorded = true
        const recordFailure = async () => {
          if (deferTelemetry) {
            await startAiAttempt({
              requestId,
              attemptNumber,
              userId: telemetry?.userId,
              documentId: telemetry?.documentId,
              billingTier: telemetry?.billingTier,
              provider: 'nvidia',
              requestedModel: NVIDIA_EMBEDDING_MODEL,
              actualModel: NVIDIA_EMBEDDING_MODEL,
              feature,
              operationType: 'embed_batch',
              triggerSource,
              isFallback: false,
              isByok: Boolean(telemetry?.isByok),
            })
          }
          await recordAiAttempt({
            requestId,
            attemptNumber,
            userId: telemetry?.userId,
            documentId: telemetry?.documentId,
            billingTier: telemetry?.billingTier,
            provider: 'nvidia',
            requestedModel: NVIDIA_EMBEDDING_MODEL,
            actualModel: NVIDIA_EMBEDDING_MODEL,
            feature,
            operationType: 'embed_batch',
            triggerSource,
            isFallback: false,
            isByok: Boolean(telemetry?.isByok),
            requestStatus: 'failed',
            usage: null,
            durationMs,
            httpStatus: status,
            errorCode: classified.errorCode,
            errorSummary: classified.errorSummary,
          })
        }
        if (deferTelemetry) {
          dispatchTelemetryTask(telemetry, recordFailure)
        } else {
          await recordFailure()
        }

        if (status === 401 || status === 403 || status === 400 || status === 404 || status === 410 || status === 422) {
          const err = new Error(`NVIDIA embedding error (${status}): ${errText.slice(0, 200)}`)
          if (isNvidiaEmbeddingUnavailableError(err)) {
            markNvidiaEmbeddingsDegraded()
          }
          throw err
        }
        const retryAfterRaw = response.headers.get('retry-after')
        const retryAfterSec = retryAfterRaw ? parseFloat(retryAfterRaw) : NaN
        lastError = new Error(`NVIDIA embedding HTTP ${status}: ${errText.slice(0, 200)}`)
        if (attempt < maxAttempts - 1) {
          const delayMs =
            !Number.isNaN(retryAfterSec) && retryAfterSec > 0
              ? Math.min(Math.ceil(retryAfterSec * 1000), 15_000)
              : 500 * Math.pow(2, attempt) + Math.random() * 250
          await new Promise((r) => setTimeout(r, delayMs))
          continue
        }
        throw lastError
      }

      const json = (await response.json()) as {
        data?: Array<{ index?: number; embedding?: number[] }>
        usage?: Record<string, unknown>
      }
      const usage = extractNvidiaUsageMetadata(json, { operationType: 'embedding' })
      const items = json?.data
      if (!Array.isArray(items) || items.length !== normalizedInputs.length) {
        throw new Error(
          `NVIDIA batch embed (${NVIDIA_EMBEDDING_MODEL}) returned unexpected count: expected ${normalizedInputs.length}, got ${items?.length ?? 0}`
        )
      }

      const ordered = [...items].sort((a, b) => (a.index ?? 0) - (b.index ?? 0))
      const vectors = ordered.map((item, idx) => {
        if (!item?.embedding) {
          throw new Error(`Missing NVIDIA embedding vector at index ${idx}`)
        }
        return validateEmbeddingVector(item.embedding)
      })

      recorded = true
      if (deferTelemetry) {
        if (telemetry?._totals) {
          telemetry._totals.tokens += Math.max(
            0,
            usage.totalTokens ?? usage.embeddingTokens ?? usage.inputTokens ?? 0
          )
        }
        dispatchTelemetryTask(telemetry, async () => {
          await startAiAttempt({
            requestId,
            attemptNumber,
            userId: telemetry?.userId,
            documentId: telemetry?.documentId,
            billingTier: telemetry?.billingTier,
            provider: 'nvidia',
            requestedModel: NVIDIA_EMBEDDING_MODEL,
            actualModel: NVIDIA_EMBEDDING_MODEL,
            feature,
            operationType: 'embed_batch',
            triggerSource,
            isFallback: false,
            isByok: Boolean(telemetry?.isByok),
          })
          const outcome = await recordAiAttempt({
            requestId,
            attemptNumber,
            userId: telemetry?.userId,
            documentId: telemetry?.documentId,
            billingTier: telemetry?.billingTier,
            provider: 'nvidia',
            requestedModel: NVIDIA_EMBEDDING_MODEL,
            actualModel: NVIDIA_EMBEDDING_MODEL,
            feature,
            operationType: 'embed_batch',
            triggerSource,
            isFallback: false,
            isByok: Boolean(telemetry?.isByok),
            requestStatus: 'completed',
            usage,
            durationMs,
          })
          if (telemetry?._totals) {
            telemetry._totals.costUsd += outcome.estimatedCostUsd ?? 0
          }
        })
      } else {
        const outcome = await recordAiAttempt({
          requestId,
          attemptNumber,
          userId: telemetry?.userId,
          documentId: telemetry?.documentId,
          billingTier: telemetry?.billingTier,
          provider: 'nvidia',
          requestedModel: NVIDIA_EMBEDDING_MODEL,
          actualModel: NVIDIA_EMBEDDING_MODEL,
          feature,
          operationType: 'embed_batch',
          triggerSource,
          isFallback: false,
          isByok: Boolean(telemetry?.isByok),
          requestStatus: 'completed',
          usage,
          durationMs,
        })
        if (telemetry?._totals) {
          telemetry._totals.tokens += outcome.totalTokens
          telemetry._totals.costUsd += outcome.estimatedCostUsd ?? 0
        }
      }

      return vectors
    } catch (err: unknown) {
      lastError = err
      const durationMs = Date.now() - startedAt
      if (!recorded) {
        const classified = classifyProviderError(err)
        const recordCaught = async () => {
          if (deferTelemetry) {
            await startAiAttempt({
              requestId,
              attemptNumber,
              userId: telemetry?.userId,
              documentId: telemetry?.documentId,
              billingTier: telemetry?.billingTier,
              provider: 'nvidia',
              requestedModel: NVIDIA_EMBEDDING_MODEL,
              actualModel: NVIDIA_EMBEDDING_MODEL,
              feature,
              operationType: 'embed_batch',
              triggerSource,
              isFallback: false,
              isByok: Boolean(telemetry?.isByok),
            })
          }
          await recordAiAttempt({
            requestId,
            attemptNumber,
            userId: telemetry?.userId,
            documentId: telemetry?.documentId,
            billingTier: telemetry?.billingTier,
            provider: 'nvidia',
            requestedModel: NVIDIA_EMBEDDING_MODEL,
            actualModel: NVIDIA_EMBEDDING_MODEL,
            feature,
            operationType: 'embed_batch',
            triggerSource,
            isFallback: false,
            isByok: Boolean(telemetry?.isByok),
            requestStatus: 'failed',
            usage: null,
            durationMs,
            httpStatus: classified.httpStatus,
            errorCode: classified.errorCode,
            errorSummary: classified.errorSummary,
          })
        }
        if (deferTelemetry) {
          dispatchTelemetryTask(telemetry, recordCaught)
        } else {
          await recordCaught()
        }
      }

      if (isNvidiaEmbeddingUnavailableError(err)) {
        markNvidiaEmbeddingsDegraded()
        throw err
      }
      if (attempt < maxAttempts - 1) {
        await new Promise((r) => setTimeout(r, 400 * Math.pow(2, attempt) + Math.random() * 200))
        continue
      }
    }
  }

  throw new Error(
    `Failed to generate NVIDIA embeddings (${NVIDIA_EMBEDDING_MODEL}): ${
      lastError instanceof Error ? lastError.message : 'Unknown error'
    }`
  )
}

export async function embedDocumentChunk(
  chunkText: string,
  documentTitle?: string | null,
  apiKeyOverride?: string,
  telemetry?: TelemetryContext
): Promise<number[]> {
  const titleFormatted = documentTitle && documentTitle.trim().length > 0 ? documentTitle.trim() : 'none'
  const formattedInput = `title: ${titleFormatted} | text: ${chunkText.trim()}`
  const resolved = resolveEffectiveEmbeddingProvider(apiKeyOverride)
  if (resolved.provider === 'nvidia') {
    try {
      const [vec] = await callNvidiaEmbedBatchWithRetry([formattedInput], 'passage', telemetry)
      return vec
    } catch (err) {
      if (
        (isNvidiaEmbeddingUnavailableError(err) || isNvidiaContentFilterError(err)) &&
        hasGeminiEmbeddingFallback(apiKeyOverride)
      ) {
        if (isNvidiaEmbeddingUnavailableError(err)) markNvidiaEmbeddingsDegraded()
        return await callEmbedWithRetry(formattedInput, apiKeyOverride, {
          ...telemetry,
          isCrossProviderFallback: true,
          attemptOffset: (telemetry?.attemptOffset ?? 0) + 1,
        })
      }
      throw err
    }
  }
  return await callEmbedWithRetry(formattedInput, apiKeyOverride, telemetry)
}

export async function embedSearchQuery(
  queryText: string,
  apiKeyOverride?: string,
  telemetry?: TelemetryContext
): Promise<number[]> {
  const cleanQuery = queryText.trim()
  if (!cleanQuery) {
    throw new Error('Search query text cannot be empty')
  }

  let resolved = resolveEffectiveEmbeddingProvider(apiKeyOverride)

  // Check both active provider cache key and Gemini fallback cache key
  let cacheKey: string | null = null
  try {
    cacheKey = generateQueryCacheKey(cleanQuery, resolved.modelName)
    const cached = getCachedQueryEmbedding(cacheKey)
    if (cached) {
      return cached
    }
    if (resolved.provider === 'nvidia' && hasGeminiEmbeddingFallback(apiKeyOverride)) {
      const geminiCached = getCachedQueryEmbedding(generateQueryCacheKey(cleanQuery, EMBEDDING_MODEL))
      if (geminiCached) {
        return geminiCached
      }
    }
  } catch {}

  if (resolved.provider === 'nvidia' && hasGeminiEmbeddingFallback(apiKeyOverride)) {
    await syncNvidiaHealthFromTelemetryOnce()
    resolved = resolveEffectiveEmbeddingProvider(apiKeyOverride)
    try {
      cacheKey = generateQueryCacheKey(cleanQuery, resolved.modelName)
      const cached = getCachedQueryEmbedding(cacheKey)
      if (cached) {
        return cached
      }
    } catch {}
  }

  if (cacheKey && inFlightQueryRequests.has(cacheKey)) {
    return await inFlightQueryRequests.get(cacheKey)!
  }

  const effectiveTelemetry: TelemetryContext | undefined = telemetry
    ? { ...telemetry, _deferTelemetry: telemetry._deferTelemetry ?? true }
    : { _deferTelemetry: true }

  const formattedQuery =
    resolved.provider === 'nvidia' ? cleanQuery : `task: search result | query: ${cleanQuery}`

  const embeddingPromise = (async () => {
    try {
      let vector: number[]
      if (resolved.provider === 'nvidia') {
        try {
          vector = (
            await callNvidiaEmbedBatchWithRetry(
              [formattedQuery],
              'query',
              effectiveTelemetry,
              { timeoutMs: 2500, maxAttempts: 1 }
            )
          )[0]
        } catch (nvErr) {
          if (
            (isNvidiaEmbeddingUnavailableError(nvErr) || isNvidiaContentFilterError(nvErr)) &&
            hasGeminiEmbeddingFallback(apiKeyOverride)
          ) {
            if (isNvidiaEmbeddingUnavailableError(nvErr)) markNvidiaEmbeddingsDegraded()
            vector = await callEmbedWithRetry(
              `task: search result | query: ${cleanQuery}`,
              apiKeyOverride,
              {
                ...effectiveTelemetry,
                isCrossProviderFallback: true,
                attemptOffset: (effectiveTelemetry?.attemptOffset ?? 0) + 1,
              }
            )
            setCachedQueryEmbedding(generateQueryCacheKey(cleanQuery, EMBEDDING_MODEL), vector)
            return vector
          }
          throw nvErr
        }
      } else {
        vector = await callEmbedWithRetry(formattedQuery, apiKeyOverride, effectiveTelemetry)
      }
      if (cacheKey) {
        setCachedQueryEmbedding(cacheKey, vector)
      }
      return vector
    } finally {
      if (cacheKey) {
        inFlightQueryRequests.delete(cacheKey)
      }
    }
  })()

  if (cacheKey) {
    inFlightQueryRequests.set(cacheKey, embeddingPromise)
  }

  return await embeddingPromise
}

async function callEmbedBatchWithRetry(
  formattedTexts: string[],
  apiKeyOverride?: string,
  telemetry?: TelemetryContext
): Promise<number[][]> {
  if (formattedTexts.length === 0) return []
  if (formattedTexts.length === 1) {
    const single = await callEmbedWithRetry(formattedTexts[0], apiKeyOverride, telemetry)
    return [single]
  }

  const requestedModel = FALLBACK_EMBEDDING_MODELS[0] || EMBEDDING_MODEL
  const feature = telemetry?.feature || 'semantic_indexing_embedding'
  const triggerSource = telemetry?.triggerSource || feature
  const isByok = Boolean(telemetry?.isByok || (apiKeyOverride && apiKeyOverride.trim().length > 0))
  const requestId = createTelemetryRequestId(telemetry?.requestId)
  let attemptCount = 0
  let lastError: unknown = null

  for (let modelIdx = 0; modelIdx < FALLBACK_EMBEDDING_MODELS.length; modelIdx++) {
    const modelName = FALLBACK_EMBEDDING_MODELS[modelIdx]
    for (let attempt = 0; attempt < 2; attempt++) {
      attemptCount += 1
      const attemptNumber = (telemetry?.attemptOffset ?? 0) + attemptCount
      const isFallback = modelIdx > 0 || Boolean(telemetry?.isCrossProviderFallback)
      const startedAt = Date.now()

      await startAiAttempt({
        requestId,
        attemptNumber,
        userId: telemetry?.userId,
        documentId: telemetry?.documentId,
        billingTier: telemetry?.billingTier,
        provider: 'gemini',
        requestedModel,
        actualModel: modelName,
        feature,
        operationType: 'embed_batch',
        triggerSource,
        isFallback,
        isByok,
      })

      const estBatchEmbTokens = formattedTexts.reduce((s, t) => s + Math.ceil(t.length / 2.2) + 24, 0)
      const batchBudget = await reserveMonthlySpending({
        reservationId: `${requestId}:batchemb:${attemptNumber}`,
        provider: 'gemini',
        model: modelName,
        operation: feature,
        estimatedInr: estimateMaxRequestCostInr({
          provider: 'gemini',
          model: modelName,
          embeddingTokens: estBatchEmbTokens,
        }),
        isByok,
        userId: telemetry?.userId,
        documentId: telemetry?.documentId,
      })

      if (!batchBudget.allowed) {
        throw new MonthlyBudgetExceededError({
          spentInr: batchBudget.confirmedInr,
          reservedInr: batchBudget.reservedInr,
          limitInr: batchBudget.limitInr,
          estimatedInr: batchBudget.estimatedInr,
        })
      }

      try {
        const apiKey = (apiKeyOverride?.trim() || process.env.GEMINI_API_KEY?.trim() || '')
        if (!apiKey) {
          throw new Error('GEMINI_API_KEY is not configured on the server')
        }

        const batchRes = await fetch(
          `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(modelName)}:batchEmbedContents`,
          {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              'x-goog-api-key': apiKey,
            },
            body: JSON.stringify({
              requests: formattedTexts.map((text) => ({
                model: `models/${modelName}`,
                content: { parts: [{ text }] },
                outputDimensionality: EMBEDDING_DIMENSION,
              })),
            }),
            signal: AbortSignal.timeout(25_000),
          }
        )

        if (!batchRes.ok) {
          const errText = await batchRes.text().catch(() => '')
          const httpErr = new Error(
            `batchEmbedContents (${modelName}) HTTP ${batchRes.status}: ${errText.slice(0, 300)}`
          ) as Error & { status?: number }
          httpErr.status = batchRes.status
          throw httpErr
        }

        const response = (await batchRes.json()) as {
          embeddings?: Array<{ values?: number[] }>
          usageMetadata?: Record<string, unknown>
        }

        const durationMs = Date.now() - startedAt
        const usage = extractGeminiUsageMetadata(response, { operationType: 'embedding' })
        await batchBudget.reconcile(
          calculateActualCostInr({
            provider: 'gemini',
            model: modelName,
            embeddingTokens: usage.embeddingTokens ?? usage.totalTokens ?? estBatchEmbTokens,
          })
        )

        const embeddingsList = response.embeddings
        if (!Array.isArray(embeddingsList) || embeddingsList.length !== formattedTexts.length) {
          throw new Error(
            `Batch embedContent (${modelName}) returned unexpected count: expected ${formattedTexts.length}, got ${embeddingsList?.length ?? 0}`
          )
        }

        const validatedVectors: number[][] = []
        for (let i = 0; i < embeddingsList.length; i++) {
          const vals = embeddingsList[i]?.values
          if (!vals) {
            throw new Error(`Missing embedding values for batch item at index ${i}`)
          }
          validatedVectors.push(validateEmbeddingVector(vals))
        }

        const outcome = await recordAiAttempt({
          requestId,
          attemptNumber,
          userId: telemetry?.userId,
          documentId: telemetry?.documentId,
          billingTier: telemetry?.billingTier,
          provider: 'gemini',
          requestedModel,
          actualModel: modelName,
          feature,
          operationType: 'embed_batch',
          triggerSource,
          isFallback,
          isByok,
          requestStatus: 'completed',
          usage,
          durationMs,
        })
        if (telemetry?._totals) {
          telemetry._totals.tokens += outcome.totalTokens
          telemetry._totals.costUsd += outcome.estimatedCostUsd ?? 0
        }

        return validatedVectors
      } catch (err: unknown) {
        await batchBudget.release()
        if (err instanceof MonthlyBudgetExceededError) throw err
        lastError = err
        const durationMs = Date.now() - startedAt
        const classified = classifyProviderError(err)

        await recordAiAttempt({
          requestId,
          attemptNumber,
          userId: telemetry?.userId,
          documentId: telemetry?.documentId,
          billingTier: telemetry?.billingTier,
          provider: 'gemini',
          requestedModel,
          actualModel: modelName,
          feature,
          operationType: 'embed_batch',
          triggerSource,
          isFallback,
          isByok,
          requestStatus: 'failed',
          usage: null,
          durationMs,
          httpStatus: classified.httpStatus,
          errorCode: classified.errorCode,
          errorSummary: classified.errorSummary,
        })

        if (isQuotaExhaustedError(err)) {
          console.warn(`[Embedding] Batch model ${modelName} quota exhausted. Aborting batch embedding immediately.`)
          throw err
        }

        if (!isTransientError(err) || attempt === 1) {
          break
        }

        console.warn(
          `[Embedding] Transient failure on batch embed (${modelName}) attempt ${attempt + 1}. Retrying... Detail:`,
          err instanceof Error ? err.message : err
        )
        await sleepWithJitter(attempt, err)
      }
    }
  }

  throw new Error(
    `Failed to generate batch embedding across models: ${
      lastError instanceof Error ? lastError.message : 'Unknown error'
    }`
  )
}

export async function embedChunksConcurrently(
  chunks: Array<{ chunk_index: number; content: string }>,
  documentTitle?: string | null,
  apiKeyOverride?: string,
  telemetry?: TelemetryContext,
  options?: { providerOverride?: EmbeddingProvider }
): Promise<Map<number, number[]>> {
  const results = new Map<number, number[]>()
  if (chunks.length === 0) return results

  const titleFormatted = documentTitle && documentTitle.trim().length > 0 ? documentTitle.trim() : 'none'
  const provider = options?.providerOverride ?? resolveEffectiveEmbeddingProvider(apiKeyOverride).provider
  const batchSize = provider === 'nvidia' ? NVIDIA_EMBEDDING_BATCH_SIZE : EMBEDDING_BATCH_SIZE

  const batches: Array<Array<{ chunk_index: number; content: string }>> = []
  for (let i = 0; i < chunks.length; i += batchSize) {
    batches.push(chunks.slice(i, i + batchSize))
  }

  const batchQueue = [...batches]

  const concurrencyLimit =
    provider === 'nvidia'
      ? Math.min(4, batchQueue.length)
      : batchQueue.length > 8
        ? 1
        : Math.min(MAX_CONCURRENT_EMBEDDINGS, batchQueue.length)

  const embedBatchRecursive = async (
    items: Array<{ chunk_index: number; content: string }>
  ): Promise<void> => {
    const formattedInputs = items.map((item) => `title: ${titleFormatted} | text: ${item.content.trim()}`)
    const batchTelemetry: TelemetryContext | undefined = telemetry
      ? {
          ...telemetry,
          // Distinct requestId per batch/bisect call so uniq_ai_usage_request_attempt never collides across concurrent workers
          requestId: undefined,
        }
      : undefined
    try {
      const vectors =
        provider === 'nvidia'
          ? await callNvidiaEmbedBatchWithRetry(formattedInputs, 'passage', batchTelemetry)
          : await callEmbedBatchWithRetry(formattedInputs, apiKeyOverride, batchTelemetry)
      for (let i = 0; i < items.length; i++) {
        results.set(items[i].chunk_index, vectors[i])
      }
    } catch (batchErr: unknown) {
      if (provider === 'nvidia' && isNvidiaEmbeddingUnavailableError(batchErr)) {
        markNvidiaEmbeddingsDegraded()
        throw batchErr
      }
      if (provider === 'gemini' && isQuotaExhaustedError(batchErr)) {
        throw batchErr
      }
      if (items.length <= 1) {
        if (
          provider === 'nvidia' &&
          isNvidiaContentFilterError(batchErr) &&
          hasGeminiEmbeddingFallback(apiKeyOverride)
        ) {
          console.warn(
            `[Embedding] Single chunk ${items[0]?.chunk_index} rejected by NVIDIA content filter, failing over chunk to Gemini.`
          )
          const vectors = await callEmbedBatchWithRetry(formattedInputs, apiKeyOverride, batchTelemetry)
          results.set(items[0].chunk_index, vectors[0])
          return
        }
        throw batchErr
      }
      const mid = Math.ceil(items.length / 2)
      console.warn(
        `[Embedding] Batch of ${items.length} chunks (${provider}) encountered error, bisecting into ${mid} + ${items.length - mid}:`,
        batchErr instanceof Error ? batchErr.message : batchErr
      )
      await embedBatchRecursive(items.slice(0, mid))
      await embedBatchRecursive(items.slice(mid))
    }
  }

  const workers = Array.from(
    { length: concurrencyLimit },
    async () => {
      while (batchQueue.length > 0) {
        const batch = batchQueue.shift()
        if (!batch) break

        await embedBatchRecursive(batch)

        if (provider === 'gemini' && batchQueue.length > 0) {
          const pacingDelay = batchQueue.length > 4 ? 900 : 350
          await new Promise((r) => setTimeout(r, pacingDelay))
        }
      }
    }
  )

  await Promise.all(workers)

  for (const c of chunks) {
    if (!results.has(c.chunk_index)) {
      throw new Error(`Missing embedding for chunk index ${c.chunk_index}`)
    }
  }

  return results
}
