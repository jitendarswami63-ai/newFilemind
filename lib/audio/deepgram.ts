import 'server-only'
import { DeepgramClient } from '@deepgram/sdk'
import type { TelemetryContext } from '../ai/providers/types.ts'
import {
  createTelemetryRequestId,
  recordAiAttempt,
  startAiAttempt,
} from '../ai/telemetry/recorder.ts'
import {
  MonthlyBudgetExceededError,
  calculateDeepgramActualCostInr,
  estimateMaxRequestCostInr,
  reserveMonthlySpending,
} from '../ai/telemetry/spending-controller.ts'
import {
  classifyProviderError,
  extractDeepgramSttUsage,
  extractDeepgramTtsUsage,
} from '../ai/telemetry/usage-extractors.ts'
import {
  MAX_AUDIO_BYTES,
  MIN_AUDIO_BYTES,
  MAX_TTS_TEXT_LENGTH,
  MAX_RAW_TTS_INPUT_LENGTH,
  DEEPGRAM_TTS_MAX_CHUNK_CHARS,
  DEFAULT_STT_MODEL,
  DEFAULT_TTS_VOICE,
  SUPPORTED_AUDIO_MIME_TYPES,
  cleanTextForSpeech,
  truncateTextForSpeech,
  splitTextIntoTtsChunks,
  isDeepgramConfigured,
  sanitizeDeepgramError,
} from './speech-utils.ts'

export {
  MAX_AUDIO_BYTES,
  MIN_AUDIO_BYTES,
  MAX_TTS_TEXT_LENGTH,
  MAX_RAW_TTS_INPUT_LENGTH,
  DEEPGRAM_TTS_MAX_CHUNK_CHARS,
  DEFAULT_STT_MODEL,
  DEFAULT_TTS_VOICE,
  SUPPORTED_AUDIO_MIME_TYPES,
  cleanTextForSpeech,
  truncateTextForSpeech,
  splitTextIntoTtsChunks,
  isDeepgramConfigured,
  sanitizeDeepgramError,
}

export function getDeepgramApiKey(serviceType: 'stt' | 'tts' = 'stt'): string {
  const specificKey =
    serviceType === 'stt'
      ? process.env.DEEPGRAM_STT_API_KEY
      : process.env.DEEPGRAM_TTS_API_KEY

  const fallbackKey =
    serviceType === 'stt'
      ? process.env.DEEPGRAM_TTS_API_KEY
      : process.env.DEEPGRAM_STT_API_KEY

  const key = process.env.DEEPGRAM_API_KEY || specificKey || fallbackKey

  if (!key || !key.trim()) {
    throw new Error(
      'DEEPGRAM_API_KEY is not configured on the server. Please set DEEPGRAM_API_KEY in your .env.local file to enable voice features.'
    )
  }
  return key.trim()
}

export async function transcribeAudio(
  audioBuffer: Buffer,
  mimeType: string = 'audio/webm',
  options: { model?: string; language?: string; telemetry?: TelemetryContext } = {}
): Promise<{ transcript: string; confidence: number; wordsCount: number }> {
  if (!audioBuffer || audioBuffer.length === 0) {
    throw new Error('Audio recording buffer is empty.')
  }

  if (audioBuffer.length < MIN_AUDIO_BYTES) {
    throw new Error('Audio recording is too short or contains no audio data.')
  }

  if (audioBuffer.length > MAX_AUDIO_BYTES) {
    throw new Error(
      `Audio recording exceeds maximum allowed size of 25MB (received ${(
        audioBuffer.length /
        (1024 * 1024)
      ).toFixed(1)}MB).`
    )
  }

  const apiKey = getDeepgramApiKey('stt')
  const model = options.model || process.env.DEEPGRAM_STT_MODEL || DEFAULT_STT_MODEL
  const cleanMimeType = mimeType.split(';')[0].trim()
  const telemetry = options.telemetry
  const requestId = createTelemetryRequestId(telemetry?.requestId)
  const feature = telemetry?.feature || 'audio_stt'
  const triggerSource = telemetry?.triggerSource || 'audio_transcribe'

  const sdkStart = Date.now()
  await startAiAttempt({
    requestId,
    attemptNumber: 1,
    userId: telemetry?.userId,
    documentId: telemetry?.documentId,
    billingTier: telemetry?.billingTier,
    provider: 'deepgram',
    requestedModel: model,
    actualModel: model,
    feature,
    operationType: 'speech_to_text',
    triggerSource,
    isFallback: false,
    isByok: Boolean(telemetry?.isByok),
  })

  // Conservative audio duration estimate (~16 KB/sec) before provider returns exact metadata.duration
  const estAudioSeconds = Math.max(10, Math.ceil(audioBuffer.length / 16_000))
  const sdkBudget = await reserveMonthlySpending({
    reservationId: `${requestId}:dg_stt:sdk`,
    provider: 'deepgram',
    model,
    operation: feature,
    estimatedInr: estimateMaxRequestCostInr({
      provider: 'deepgram',
      model,
      audioSeconds: estAudioSeconds,
    }),
    isByok: Boolean(telemetry?.isByok),
    userId: telemetry?.userId,
    documentId: telemetry?.documentId,
  })
  if (!sdkBudget.allowed) {
    throw new MonthlyBudgetExceededError({
      spentInr: sdkBudget.confirmedInr,
      reservedInr: sdkBudget.reservedInr,
      limitInr: sdkBudget.limitInr,
      estimatedInr: sdkBudget.estimatedInr,
    })
  }

  try {
    const deepgram = new DeepgramClient({ apiKey })

    const response = await deepgram.listen.v1.media.transcribeFile(audioBuffer, {
      model,
      smart_format: true,
      punctuate: true,
      ...(options.language ? { language: options.language } : {}),
    })

    const durationMs = Date.now() - sdkStart
    const payload = response as unknown as {
      metadata?: { duration?: number }
      results?: {
        channels?: Array<{
          alternatives?: Array<{
            transcript?: string
            confidence?: number
            words?: Array<{ word: string }>
          }>
        }>
      }
      data?: {
        metadata?: { duration?: number }
        results?: {
          channels?: Array<{
            alternatives?: Array<{
              transcript?: string
              confidence?: number
              words?: Array<{ word: string }>
            }>
          }>
        }
      }
    }

    const sttMetaPayload = payload.metadata ? payload : payload.data
    const usage = extractDeepgramSttUsage(sttMetaPayload)
    await sdkBudget.reconcile(
      calculateDeepgramActualCostInr({
        audioSeconds: usage.audioSeconds ?? estAudioSeconds,
      })
    )
    const outcome = await recordAiAttempt({
      requestId,
      attemptNumber: 1,
      userId: telemetry?.userId,
      documentId: telemetry?.documentId,
      billingTier: telemetry?.billingTier,
      provider: 'deepgram',
      requestedModel: model,
      actualModel: model,
      feature,
      operationType: 'speech_to_text',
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

    const results = payload.results || payload.data?.results
    const firstAlternative = results?.channels?.[0]?.alternatives?.[0]
    const rawTranscript = firstAlternative?.transcript || ''
    const confidence = firstAlternative?.confidence ?? 0
    const wordsCount =
      firstAlternative?.words?.length ??
      (rawTranscript.trim() ? rawTranscript.trim().split(/\s+/).length : 0)

    return {
      transcript: rawTranscript.trim(),
      confidence,
      wordsCount,
    }
  } catch (sdkError: unknown) {
    const sdkDuration = Date.now() - sdkStart
    const classifiedSdk = classifyProviderError(sdkError)
    await recordAiAttempt({
      requestId,
      attemptNumber: 1,
      userId: telemetry?.userId,
      documentId: telemetry?.documentId,
      billingTier: telemetry?.billingTier,
      provider: 'deepgram',
      requestedModel: model,
      actualModel: model,
      feature,
      operationType: 'speech_to_text',
      triggerSource,
      isFallback: false,
      isByok: Boolean(telemetry?.isByok),
      requestStatus: 'failed',
      usage: null,
      durationMs: sdkDuration,
      httpStatus: classifiedSdk.httpStatus,
      errorCode: classifiedSdk.errorCode,
      errorSummary: classifiedSdk.errorSummary,
    })

    console.warn(
      '[Deepgram] SDK transcribeFile fallback to REST API:',
      sdkError instanceof Error ? sdkError.message : sdkError
    )
    await sdkBudget.release()
    if (sdkError instanceof MonthlyBudgetExceededError) throw sdkError

    const restStart = Date.now()
    await startAiAttempt({
      requestId,
      attemptNumber: 2,
      userId: telemetry?.userId,
      documentId: telemetry?.documentId,
      billingTier: telemetry?.billingTier,
      provider: 'deepgram',
      requestedModel: model,
      actualModel: model,
      feature,
      operationType: 'speech_to_text_rest',
      triggerSource,
      isFallback: true,
      isByok: Boolean(telemetry?.isByok),
    })

    const params = new URLSearchParams({
      model,
      smart_format: 'true',
      punctuate: 'true',
    })
    if (options.language) {
      params.set('language', options.language)
    }

    const sttBudget = await reserveMonthlySpending({
      reservationId: `${requestId}:dg_stt:rest`,
      provider: 'deepgram',
      model,
      operation: feature,
      estimatedInr: estimateMaxRequestCostInr({
        provider: 'deepgram',
        model,
        audioSeconds: estAudioSeconds,
      }),
      isByok: Boolean(telemetry?.isByok),
      userId: telemetry?.userId,
      documentId: telemetry?.documentId,
    })
    if (!sttBudget.allowed) {
      throw new MonthlyBudgetExceededError({
        spentInr: sttBudget.confirmedInr,
        reservedInr: sttBudget.reservedInr,
        limitInr: sttBudget.limitInr,
        estimatedInr: sttBudget.estimatedInr,
      })
    }

    try {
      const restResponse = await fetch(`https://api.deepgram.com/v1/listen?${params.toString()}`, {
        method: 'POST',
        headers: {
          Authorization: `Token ${apiKey}`,
          'Content-Type': cleanMimeType || 'application/octet-stream',
        },
        body: new Uint8Array(audioBuffer),
      })

      const restDuration = Date.now() - restStart

      if (!restResponse.ok) {
        await sttBudget.release()
        const errorText = await restResponse.text().catch(() => '')
        const err = new Error(
          `Deepgram STT API responded with HTTP ${restResponse.status}: ${
            errorText || restResponse.statusText
          }`
        )
        const classifiedRest = classifyProviderError({ status: restResponse.status, message: errorText })
        await recordAiAttempt({
          requestId,
          attemptNumber: 2,
          userId: telemetry?.userId,
          documentId: telemetry?.documentId,
          billingTier: telemetry?.billingTier,
          provider: 'deepgram',
          requestedModel: model,
          actualModel: model,
          feature,
          operationType: 'speech_to_text_rest',
          triggerSource,
          isFallback: true,
          isByok: Boolean(telemetry?.isByok),
          requestStatus: 'failed',
          usage: null,
          durationMs: restDuration,
          httpStatus: restResponse.status,
          errorCode: classifiedRest.errorCode,
          errorSummary: classifiedRest.errorSummary,
        })
        throw err
      }

      const restData = await restResponse.json()
      const restUsage = extractDeepgramSttUsage(restData)
      await sttBudget.reconcile(
        calculateDeepgramActualCostInr({
          audioSeconds: restUsage.audioSeconds ?? estAudioSeconds,
        })
      )
      const outcome = await recordAiAttempt({
        requestId,
        attemptNumber: 2,
        userId: telemetry?.userId,
        documentId: telemetry?.documentId,
        billingTier: telemetry?.billingTier,
        provider: 'deepgram',
        requestedModel: model,
        actualModel: model,
        feature,
        operationType: 'speech_to_text_rest',
        triggerSource,
        isFallback: true,
        isByok: Boolean(telemetry?.isByok),
        requestStatus: 'completed',
        usage: restUsage,
        durationMs: restDuration,
      })
      if (telemetry?._totals) {
        telemetry._totals.costUsd += outcome.estimatedCostUsd ?? 0
      }

      const firstAlternative = restData?.results?.channels?.[0]?.alternatives?.[0]
      const rawTranscript = firstAlternative?.transcript || ''
      const confidence = firstAlternative?.confidence ?? 0
      const wordsCount =
        firstAlternative?.words?.length ??
        (rawTranscript.trim() ? rawTranscript.trim().split(/\s+/).length : 0)

      return {
        transcript: rawTranscript.trim(),
        confidence,
        wordsCount,
      }
    } catch (restErr) {
      await sttBudget.release()
      if (!(restErr instanceof Error && restErr.message.includes('Deepgram STT API responded with HTTP'))) {
        const classified = classifyProviderError(restErr)
        await recordAiAttempt({
          requestId,
          attemptNumber: 2,
          userId: telemetry?.userId,
          documentId: telemetry?.documentId,
          billingTier: telemetry?.billingTier,
          provider: 'deepgram',
          requestedModel: model,
          actualModel: model,
          feature,
          operationType: 'speech_to_text_rest',
          triggerSource,
          isFallback: true,
          isByok: Boolean(telemetry?.isByok),
          requestStatus: 'failed',
          usage: null,
          durationMs: Date.now() - restStart,
          httpStatus: classified.httpStatus,
          errorCode: classified.errorCode,
          errorSummary: classified.errorSummary,
        })
      }
      throw restErr
    }
  }
}

async function synthesizeSingleChunk(
  textChunk: string,
  apiKey: string,
  voice: string,
  telemetry?: TelemetryContext,
  chunkIndex: number = 0
): Promise<Buffer> {
  const requestId = createTelemetryRequestId(chunkIndex === 0 ? telemetry?.requestId : undefined)
  const feature = telemetry?.feature || 'audio_tts'
  const triggerSource = telemetry?.triggerSource || 'audio_synthesize'
  const usage = extractDeepgramTtsUsage(textChunk.length)

  const sdkStart = Date.now()
  await startAiAttempt({
    requestId,
    attemptNumber: 1,
    userId: telemetry?.userId,
    documentId: telemetry?.documentId,
    billingTier: telemetry?.billingTier,
    provider: 'deepgram',
    requestedModel: voice,
    actualModel: voice,
    feature,
    operationType: 'text_to_speech',
    triggerSource,
    isFallback: false,
    isByok: Boolean(telemetry?.isByok),
  })

  try {
    const deepgram = new DeepgramClient({ apiKey })
    const binaryResponse = await deepgram.speak.v1.audio.generate({
      text: textChunk,
      model: voice,
    })

    const arrayBuf = await binaryResponse.arrayBuffer()
    const durationMs = Date.now() - sdkStart
    const outcome = await recordAiAttempt({
      requestId,
      attemptNumber: 1,
      userId: telemetry?.userId,
      documentId: telemetry?.documentId,
      billingTier: telemetry?.billingTier,
      provider: 'deepgram',
      requestedModel: voice,
      actualModel: voice,
      feature,
      operationType: 'text_to_speech',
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
    return Buffer.from(arrayBuf)
  } catch (sdkError: unknown) {
    const classifiedSdk = classifyProviderError(sdkError)
    await recordAiAttempt({
      requestId,
      attemptNumber: 1,
      userId: telemetry?.userId,
      documentId: telemetry?.documentId,
      billingTier: telemetry?.billingTier,
      provider: 'deepgram',
      requestedModel: voice,
      actualModel: voice,
      feature,
      operationType: 'text_to_speech',
      triggerSource,
      isFallback: false,
      isByok: Boolean(telemetry?.isByok),
      requestStatus: 'failed',
      usage: null,
      durationMs: Date.now() - sdkStart,
      httpStatus: classifiedSdk.httpStatus,
      errorCode: classifiedSdk.errorCode,
      errorSummary: classifiedSdk.errorSummary,
    })

    console.warn(
      '[Deepgram] SDK speak fallback to REST API:',
      sdkError instanceof Error ? sdkError.message : sdkError
    )

    const restStart = Date.now()
    await startAiAttempt({
      requestId,
      attemptNumber: 2,
      userId: telemetry?.userId,
      documentId: telemetry?.documentId,
      billingTier: telemetry?.billingTier,
      provider: 'deepgram',
      requestedModel: voice,
      actualModel: voice,
      feature,
      operationType: 'text_to_speech_rest',
      triggerSource,
      isFallback: true,
      isByok: Boolean(telemetry?.isByok),
    })

    const params = new URLSearchParams({
      model: voice,
    })

    const ttsBudget = await reserveMonthlySpending({
      reservationId: `${requestId}:dg_tts:rest`,
      provider: 'deepgram',
      model: voice,
      operation: feature,
      estimatedInr: estimateMaxRequestCostInr({
        provider: 'deepgram',
        model: voice,
        ttsCharacters: textChunk.length,
      }),
      isByok: Boolean(telemetry?.isByok),
      userId: telemetry?.userId,
      documentId: telemetry?.documentId,
    })
    if (!ttsBudget.allowed) {
      throw new MonthlyBudgetExceededError({
        spentInr: ttsBudget.confirmedInr,
        reservedInr: ttsBudget.reservedInr,
        limitInr: ttsBudget.limitInr,
        estimatedInr: ttsBudget.estimatedInr,
      })
    }

    try {
      const restResponse = await fetch(`https://api.deepgram.com/v1/speak?${params.toString()}`, {
        method: 'POST',
        headers: {
          Authorization: `Token ${apiKey}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ text: textChunk }),
      })

      const restDuration = Date.now() - restStart

      if (!restResponse.ok) {
        await ttsBudget.release()
        const errorText = await restResponse.text().catch(() => '')
        const classifiedRest = classifyProviderError({ status: restResponse.status, message: errorText })
        await recordAiAttempt({
          requestId,
          attemptNumber: 2,
          userId: telemetry?.userId,
          documentId: telemetry?.documentId,
          billingTier: telemetry?.billingTier,
          provider: 'deepgram',
          requestedModel: voice,
          actualModel: voice,
          feature,
          operationType: 'text_to_speech_rest',
          triggerSource,
          isFallback: true,
          isByok: Boolean(telemetry?.isByok),
          requestStatus: 'failed',
          usage: null,
          durationMs: restDuration,
          httpStatus: restResponse.status,
          errorCode: classifiedRest.errorCode,
          errorSummary: classifiedRest.errorSummary,
        })
        throw new Error(
          `Deepgram TTS API responded with HTTP ${restResponse.status}: ${
            errorText || restResponse.statusText
          }`
        )
      }

      const arrayBuf = await restResponse.arrayBuffer()
      await ttsBudget.reconcile(
        calculateDeepgramActualCostInr({
          ttsCharacters: usage.ttsCharacters ?? textChunk.length,
        })
      )
      const outcome = await recordAiAttempt({
        requestId,
        attemptNumber: 2,
        userId: telemetry?.userId,
        documentId: telemetry?.documentId,
        billingTier: telemetry?.billingTier,
        provider: 'deepgram',
        requestedModel: voice,
        actualModel: voice,
        feature,
        operationType: 'text_to_speech_rest',
        triggerSource,
        isFallback: true,
        isByok: Boolean(telemetry?.isByok),
        requestStatus: 'completed',
        usage,
        durationMs: restDuration,
      })
      if (telemetry?._totals) {
        telemetry._totals.costUsd += outcome.estimatedCostUsd ?? 0
      }
      return Buffer.from(arrayBuf)
    } catch (ttsErr) {
      await ttsBudget.release()
      throw ttsErr
    }
  }
}

export async function synthesizeSpeech(
  text: string,
  options: { voice?: string; telemetry?: TelemetryContext } = {}
): Promise<{ audioBuffer: Buffer; contentType: string }> {
  const preparedText = cleanTextForSpeech(text)

  if (!preparedText) {
    throw new Error('No spoken content remains after removing citations and formatting.')
  }

  const boundedText = truncateTextForSpeech(preparedText, MAX_TTS_TEXT_LENGTH)

  const apiKey = getDeepgramApiKey('tts')
  const voice = options.voice || process.env.DEEPGRAM_TTS_MODEL || DEFAULT_TTS_VOICE

  const chunks = splitTextIntoTtsChunks(boundedText, DEEPGRAM_TTS_MAX_CHUNK_CHARS)

  if (chunks.length === 0) {
    throw new Error('No spoken content remains after removing citations and formatting.')
  }

  if (chunks.length === 1) {
    const audioBuffer = await synthesizeSingleChunk(chunks[0], apiKey, voice, options.telemetry, 0)
    return {
      audioBuffer,
      contentType: 'audio/mpeg',
    }
  }

  const audioBuffers = await Promise.all(
    chunks.map((chunk, idx) => synthesizeSingleChunk(chunk, apiKey, voice, options.telemetry, idx))
  )

  const combinedAudio = Buffer.concat(audioBuffers)

  return {
    audioBuffer: combinedAudio,
    contentType: 'audio/mpeg',
  }
}
