import 'server-only'
import { GoogleGenAI } from '@google/genai'
import {
  createTelemetryRequestId,
  recordAiAttempt,
  startAiAttempt,
} from '../telemetry/recorder.ts'
import {
  MonthlyBudgetExceededError,
  calculateActualCostInr,
  estimateMaxRequestCostInr,
  reserveMonthlySpending,
} from '../telemetry/spending-controller.ts'
import {
  classifyProviderError,
  extractGeminiUsageMetadata,
} from '../telemetry/usage-extractors.ts'
import type {
  ProviderGenerateOptions,
  ProviderGenerateResult,
} from './types.ts'

let geminiClient: GoogleGenAI | null = null

export function getGeminiClient(apiKeyOverride?: string): GoogleGenAI {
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

const CANDIDATE_GEMINI_MODELS = [
  'gemini-flash-lite-latest',
  'gemini-3.5-flash-lite',
  'gemini-flash-latest',
  'gemini-3.8-flash',
  'gemini-3.1-flash-lite',
]

export function isQuotaExhaustedError(err: unknown): boolean {
  if (!err) return false
  const msg = String(err instanceof Error ? err.message : err).toLowerCase()
  return (
    msg.includes('exceeded your current quota') ||
    msg.includes('per day limit') ||
    msg.includes('generate_content_free_tier_requests') ||
    msg.includes('daily limit') ||
    msg.includes('resource_exhausted') ||
    msg.includes('429')
  )
}

export function isTransientError(err: unknown): boolean {
  if (!err) return false
  const msg = String(err instanceof Error ? err.message : err).toLowerCase()
  return (
    msg.includes('503') ||
    msg.includes('high demand') ||
    msg.includes('unavailable') ||
    msg.includes('overloaded') ||
    msg.includes('deadline exceeded')
  )
}

/**
 * Generates an answer using Google Gemini models with model cascade and backoff.
 */
export async function generateWithGemini(
  options: ProviderGenerateOptions
): Promise<ProviderGenerateResult> {
  const client = getGeminiClient(options.apiKey)
  const candidateModels = Array.from(
    new Set(
      [
        options.model,
        process.env.GEMINI_MODEL,
        ...CANDIDATE_GEMINI_MODELS,
        process.env.GEMINI_FALLBACK_MODEL,
      ].filter(Boolean) as string[]
    )
  )

  const requestedModel = candidateModels[0] || 'gemini-flash-lite-latest'
  const requestId = createTelemetryRequestId(options.telemetry?.requestId)
  const counter =
    options.telemetry?._attemptCounter || {
      current: options.telemetry?.attemptOffset ?? 0,
    }
  const feature = options.telemetry?.feature || 'ask_ai'
  const triggerSource = options.telemetry?.triggerSource || feature
  const isByok = Boolean(
    options.telemetry?.isByok || (options.apiKey && options.apiKey.trim().length > 0)
  )

  let lastError: unknown = null

  for (let modelIndex = 0; modelIndex < candidateModels.length; modelIndex++) {
    const modelName = candidateModels[modelIndex]
    for (let attempt = 0; attempt < 3; attempt++) {
      const startTime = Date.now()
      let timeoutHandle: NodeJS.Timeout | null = null
      counter.current += 1
      const attemptNumber = counter.current
      const isFallback = Boolean(
        options.telemetry?.isCrossProviderFallback || modelIndex > 0
      )

      await startAiAttempt({
        requestId,
        attemptNumber,
        userId: options.telemetry?.userId,
        documentId: options.telemetry?.documentId,
        billingTier: options.telemetry?.billingTier,
        provider: 'gemini',
        requestedModel,
        actualModel: modelName,
        feature,
        operationType: 'generate_content',
        triggerSource,
        isFallback,
        isByok,
      })

      const estInputTokens = Math.ceil(((options.systemInstruction?.length || 0) + options.prompt.length) / 3.5) + 32
      const estOutputTokens = Math.max(128, Math.min(options.maxTokens ?? 2048, 2048))
      const budgetHandle = await reserveMonthlySpending({
        reservationId: `${requestId}:gen:${attemptNumber}`,
        provider: 'gemini',
        model: modelName,
        operation: feature,
        estimatedInr: estimateMaxRequestCostInr({
          provider: 'gemini',
          model: modelName,
          inputTokens: estInputTokens,
          outputTokens: estOutputTokens,
        }),
        isByok,
        userId: options.telemetry?.userId,
        documentId: options.telemetry?.documentId,
      })

      if (!budgetHandle.allowed) {
        throw new MonthlyBudgetExceededError({
          spentInr: budgetHandle.confirmedInr,
          reservedInr: budgetHandle.reservedInr,
          limitInr: budgetHandle.limitInr,
          estimatedInr: budgetHandle.estimatedInr,
        })
      }

      try {
        const genPromise = client.models.generateContent({
          model: modelName,
          contents: [{ text: options.prompt }],
          config: {
            systemInstruction: options.systemInstruction,
            temperature: options.temperature ?? 0.2,
            maxOutputTokens: options.maxTokens ?? 2048,
          },
        })

        const timeoutPromise = new Promise<never>((_, reject) => {
          timeoutHandle = setTimeout(() => reject(new Error(`Gemini generation timeout (12s) on ${modelName}`)), 12_000)
        })

        const response = await Promise.race([genPromise, timeoutPromise])
        const latencyMs = Date.now() - startTime
        const usage = extractGeminiUsageMetadata(response, { operationType: 'generate' })

        await budgetHandle.reconcile(
          calculateActualCostInr({
            provider: 'gemini',
            model: modelName,
            inputTokens: usage.inputTokens ?? estInputTokens,
            outputTokens: usage.outputTokens ?? Math.ceil((response?.text?.length || 0) / 4),
          })
        )

        if (response && response.text) {
          const outcome = await recordAiAttempt({
            requestId,
            attemptNumber,
            userId: options.telemetry?.userId,
            documentId: options.telemetry?.documentId,
            billingTier: options.telemetry?.billingTier,
            provider: 'gemini',
            requestedModel,
            actualModel: modelName,
            feature,
            operationType: 'generate_content',
            triggerSource,
            isFallback,
            isByok,
            requestStatus: 'completed',
            usage,
            durationMs: latencyMs,
          })
          if (options.telemetry?._totals) {
            options.telemetry._totals.tokens += outcome.totalTokens
            options.telemetry._totals.costUsd += outcome.estimatedCostUsd ?? 0
          }

          return {
            text: response.text.trim(),
            model: modelName,
            provider: 'gemini',
            latencyMs,
            usage,
            attemptCount: attemptNumber,
            isFallback,
          }
        }

        await recordAiAttempt({
          requestId,
          attemptNumber,
          userId: options.telemetry?.userId,
          documentId: options.telemetry?.documentId,
          billingTier: options.telemetry?.billingTier,
          provider: 'gemini',
          requestedModel,
          actualModel: modelName,
          feature,
          operationType: 'generate_content',
          triggerSource,
          isFallback,
          isByok,
          requestStatus: 'failed',
          usage,
          durationMs: latencyMs,
          errorCode: 'EMPTY_RESPONSE',
          errorSummary: `Gemini model ${modelName} returned empty text payload.`,
        })
      } catch (err: unknown) {
        await budgetHandle.release()
        if (err instanceof MonthlyBudgetExceededError) throw err
        lastError = err
        const latencyMs = Date.now() - startTime
        const classified = classifyProviderError(err)
        const isQuota = isQuotaExhaustedError(err)
        const isTransient = isTransientError(err)

        await recordAiAttempt({
          requestId,
          attemptNumber,
          userId: options.telemetry?.userId,
          documentId: options.telemetry?.documentId,
          billingTier: options.telemetry?.billingTier,
          provider: 'gemini',
          requestedModel,
          actualModel: modelName,
          feature,
          operationType: 'generate_content',
          triggerSource,
          isFallback,
          isByok,
          requestStatus: 'failed',
          usage: null,
          durationMs: latencyMs,
          httpStatus: classified.httpStatus,
          errorCode: classified.errorCode,
          errorSummary: classified.errorSummary,
        })

        console.warn(
          `[Gemini Provider] Model ${modelName} attempt ${attempt + 1}/3 error:`,
          err instanceof Error ? err.message : String(err).slice(0, 150)
        )

        if (isQuota) {
          break
        }

        if (isTransient && attempt < 2) {
          const delayMs = 1000 * Math.pow(2, attempt) + Math.random() * 400
          await new Promise((r) => setTimeout(r, delayMs))
        } else {
          break
        }
      } finally {
        if (timeoutHandle) clearTimeout(timeoutHandle)
      }
    }
  }

  throw (
    lastError ||
    new Error('Failed to generate answer from Gemini models. Please try again.')
  )
}
