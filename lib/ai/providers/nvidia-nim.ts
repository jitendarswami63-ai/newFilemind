import 'server-only'
import {
  createTelemetryRequestId,
  recordAiAttempt,
  startAiAttempt,
} from '../telemetry/recorder.ts'
import {
  classifyProviderError,
  extractNvidiaUsageMetadata,
} from '../telemetry/usage-extractors.ts'
import type {
  ProviderGenerateOptions,
  ProviderGenerateResult,
  ProviderChatMessage,
} from './types.ts'
import {
  DEFAULT_NVIDIA_MODEL,
  NVIDIA_NIM_BASE_URL,
  CANDIDATE_NVIDIA_MODELS,
  isNvidiaConfigured,
  sanitizeNvidiaError,
  normalizeNvidiaModel,
} from './provider-utils.ts'

export {
  DEFAULT_NVIDIA_MODEL,
  NVIDIA_NIM_BASE_URL,
  CANDIDATE_NVIDIA_MODELS,
  isNvidiaConfigured,
  sanitizeNvidiaError,
  normalizeNvidiaModel,
}

export function getNvidiaApiKey(): string {
  const apiKey = process.env.NVIDIA_API_KEY || process.env.NVIDIA_NIM_API_KEY
  if (!apiKey || !apiKey.trim()) {
    throw new Error(
      'NVIDIA_API_KEY is not configured on the server. Please set NVIDIA_API_KEY in your .env.local file to use NVIDIA NIM models.'
    )
  }
  return apiKey.trim()
}

function shouldDisableThinking(model: string): boolean {
  const lower = model.toLowerCase()
  return lower.includes('nemotron-3.5') || lower.includes('nemotron-3-')
}

export async function generateWithNvidiaNim(
  options: ProviderGenerateOptions
): Promise<ProviderGenerateResult> {
  const apiKey = getNvidiaApiKey()
  const timeoutMs = options.timeoutMs || 45000
  const temperature = options.temperature ?? 0.2
  const maxTokens = Math.max(options.maxTokens ?? 3072, 4096)

  const primaryModel = normalizeNvidiaModel(
    options.model || process.env.NVIDIA_MODEL || DEFAULT_NVIDIA_MODEL
  )

  const modelsToTry = Array.from(
    new Set([primaryModel, ...CANDIDATE_NVIDIA_MODELS.map(normalizeNvidiaModel)])
  )

  const messages: ProviderChatMessage[] = []

  const baseInstruction = options.systemInstruction || ''
  const systemContent = baseInstruction
    ? `${baseInstruction}\n\nIMPORTANT: Provide your final answer directly to the user. Do not include your internal thinking processes or meta-planning.`
    : 'Provide your final answer directly to the user. Do not include your internal thinking processes or meta-planning.'

  messages.push({
    role: 'system',
    content: systemContent,
  })

  if (options.history && options.history.length > 0) {
    for (const turn of options.history) {
      messages.push({
        role: turn.role,
        content: turn.content,
      })
    }
  }

  messages.push({
    role: 'user',
    content: options.prompt,
  })

  const requestId = createTelemetryRequestId(options.telemetry?.requestId)
  const counter =
    options.telemetry?._attemptCounter || {
      current: options.telemetry?.attemptOffset ?? 0,
    }
  const feature = options.telemetry?.feature || 'ask_ai'
  const triggerSource = options.telemetry?.triggerSource || feature
  const isByok = Boolean(options.telemetry?.isByok)

  let lastError: unknown = null

  for (let modelIndex = 0; modelIndex < modelsToTry.length; modelIndex++) {
    const model = modelsToTry[modelIndex]
    let allowThinkingKwargs = shouldDisableThinking(model)

    for (let attempt = 0; attempt < 2; attempt++) {
      const startTime = Date.now()
      counter.current += 1
      const attemptNumber = counter.current
      const isFallback = Boolean(
        options.telemetry?.isCrossProviderFallback || modelIndex > 0
      )
      let attemptRecorded = false

      await startAiAttempt({
        requestId,
        attemptNumber,
        userId: options.telemetry?.userId,
        documentId: options.telemetry?.documentId,
        billingTier: options.telemetry?.billingTier,
        provider: 'nvidia',
        requestedModel: primaryModel,
        actualModel: model,
        feature,
        operationType: 'chat_completion',
        triggerSource,
        isFallback,
        isByok,
      })

      try {
        const requestBody: Record<string, unknown> = {
          model,
          messages,
          temperature,
          max_tokens: maxTokens,
          top_p: 0.95,
          stream: false,
        }
        if (allowThinkingKwargs) {
          requestBody.chat_template_kwargs = { enable_thinking: false }
        }

        const response = await fetch(`${NVIDIA_NIM_BASE_URL}/chat/completions`, {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${apiKey}`,
            'Content-Type': 'application/json',
            Accept: 'application/json',
          },
          body: JSON.stringify(requestBody),
          signal: AbortSignal.timeout(timeoutMs),
        })

        const latencyMs = Date.now() - startTime

        if (!response.ok) {
          const errorText = await response.text().catch(() => '')
          const status = response.status
          const classified = classifyProviderError({ status, message: errorText })

          attemptRecorded = true
          await recordAiAttempt({
            requestId,
            attemptNumber,
            userId: options.telemetry?.userId,
            documentId: options.telemetry?.documentId,
            billingTier: options.telemetry?.billingTier,
            provider: 'nvidia',
            requestedModel: primaryModel,
            actualModel: model,
            feature,
            operationType: 'chat_completion',
            triggerSource,
            isFallback,
            isByok,
            requestStatus: 'failed',
            usage: null,
            durationMs: latencyMs,
            httpStatus: status,
            errorCode: classified.errorCode,
            errorSummary: classified.errorSummary,
          })

          if (status === 401 || status === 403) {
            throw new Error(`NVIDIA NIM returned HTTP ${status}: ${errorText.slice(0, 200)}`)
          }

          if ((status === 400 || status === 422) && allowThinkingKwargs && attempt === 0) {
            allowThinkingKwargs = false
            continue
          }

          if ((status === 429 || status === 503) && attempt === 0) {
            console.warn(
              `[NVIDIA NIM] Model ${model} returned HTTP ${status}. Retrying in 1.5s...`
            )
            await new Promise((r) => setTimeout(r, 1500))
            continue
          }

          if (status === 404 || status === 410) {
            lastError = new Error(`NVIDIA NIM returned HTTP ${status}: ${errorText.slice(0, 200)}`)
            console.warn(
              `[NVIDIA NIM] Model ${model} returned ${status} (unavailable/EOL). Trying fallback model...`
            )
            break
          }

          lastError = new Error(
            `NVIDIA NIM returned HTTP ${status}: ${errorText.slice(0, 200)}`
          )
          break
        }

        const data = await response.json()
        const usage = extractNvidiaUsageMetadata(data, { operationType: 'generate' })
        const choice = data.choices?.[0]
        let text = choice?.message?.content

        if (!text || typeof text !== 'string' || !text.trim()) {
          // Do not surface truncated internal reasoning_content as the answer; try the next healthy model instead.
          lastError = new Error(
            `NVIDIA NIM model ${model} returned empty content (finish_reason=${choice?.finish_reason || 'unknown'}).`
          )
          attemptRecorded = true
          await recordAiAttempt({
            requestId,
            attemptNumber,
            userId: options.telemetry?.userId,
            documentId: options.telemetry?.documentId,
            billingTier: options.telemetry?.billingTier,
            provider: 'nvidia',
            requestedModel: primaryModel,
            actualModel: model,
            feature,
            operationType: 'chat_completion',
            triggerSource,
            isFallback,
            isByok,
            requestStatus: 'failed',
            usage,
            durationMs: latencyMs,
            errorCode: 'EMPTY_COMPLETION',
            errorSummary: lastError instanceof Error ? lastError.message : 'Empty completion',
          })
          console.warn(`[NVIDIA NIM] ${lastError instanceof Error ? lastError.message : lastError} Trying next fallback model...`)
          break
        }

        text = text.replace(/<think>[\s\S]*?<\/think>/gi, '').trim()
        if (text.startsWith("Here's a thinking process:")) {
          const parts = text.split(/\n\s*---\s*\n|\n\s*###\s+|\n\n(?=[A-Z][a-z]+|\*\*)/)
          if (parts.length > 1) {
            text = parts.slice(1).join('\n\n').trim()
          }
        }

        if (!text) {
          lastError = new Error(`NVIDIA NIM model ${model} produced empty text after stripping thinking blocks.`)
          attemptRecorded = true
          await recordAiAttempt({
            requestId,
            attemptNumber,
            userId: options.telemetry?.userId,
            documentId: options.telemetry?.documentId,
            billingTier: options.telemetry?.billingTier,
            provider: 'nvidia',
            requestedModel: primaryModel,
            actualModel: model,
            feature,
            operationType: 'chat_completion',
            triggerSource,
            isFallback,
            isByok,
            requestStatus: 'failed',
            usage,
            durationMs: latencyMs,
            errorCode: 'EMPTY_COMPLETION',
            errorSummary: 'Empty text after stripping thinking blocks',
          })
          break
        }

        attemptRecorded = true
        const outcome = await recordAiAttempt({
          requestId,
          attemptNumber,
          userId: options.telemetry?.userId,
          documentId: options.telemetry?.documentId,
          billingTier: options.telemetry?.billingTier,
          provider: 'nvidia',
          requestedModel: primaryModel,
          actualModel: model,
          feature,
          operationType: 'chat_completion',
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
          text: text.trim(),
          model,
          provider: 'nvidia',
          latencyMs,
          usage,
          attemptCount: attemptNumber,
          isFallback,
        }
      } catch (err: unknown) {
        lastError = err
        const latencyMs = Date.now() - startTime
        const msg = err instanceof Error ? err.message : String(err)

        if (!attemptRecorded) {
          const classified = classifyProviderError(err)
          await recordAiAttempt({
            requestId,
            attemptNumber,
            userId: options.telemetry?.userId,
            documentId: options.telemetry?.documentId,
            billingTier: options.telemetry?.billingTier,
            provider: 'nvidia',
            requestedModel: primaryModel,
            actualModel: model,
            feature,
            operationType: 'chat_completion',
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
        }

        if (msg.includes('HTTP 401') || msg.includes('HTTP 403')) {
          throw err
        }

        const isTimeout =
          err instanceof Error &&
          (err.name === 'TimeoutError' || err.name === 'AbortError')

        console.warn(
          `[NVIDIA NIM] Model ${model} attempt ${attempt + 1}/2 failed:`,
          msg.slice(0, 150)
        )

        if (isTimeout && attempt === 0) {
          continue
        }
        break
      }
    }
  }

  throw (
    lastError ||
    new Error('Failed to generate answer from NVIDIA NIM models.')
  )
}
