import { GoogleGenAI, Type } from '@google/genai'
import {
  MonthlyBudgetExceededError,
  calculateActualCostInr,
  estimateMaxRequestCostInr,
  reserveMonthlySpending,
} from './telemetry/spending-controller.ts'
import type { DocumentMetadataResult } from './metadata-synthesizer'
import type { TelemetryContext } from './providers/types.ts'
import {
  createTelemetryRequestId,
  recordAiAttempt,
  startAiAttempt,
} from './telemetry/recorder.ts'
import {
  classifyProviderError,
  extractGeminiUsageMetadata,
} from './telemetry/usage-extractors.ts'
import {
  MAX_AUDIO_BYTES,
  isDeepgramConfigured,
  transcribeAudio,
} from '../audio/deepgram.ts'

export const MAX_GEMINI_VIDEO_BYTES = 50 * 1024 * 1024 // 50 MB inline processing cap

const MEDIA_AI_RESPONSE_SCHEMA = {
  type: Type.OBJECT,
  properties: {
    smart_title: { type: Type.STRING },
    summary: { type: Type.STRING },
    doc_category: { type: Type.STRING },
    extracted_text: { type: Type.STRING },
    transcript: { type: Type.STRING },
    tags: {
      type: Type.ARRAY,
      items: { type: Type.STRING },
    },
    metadata: {
      type: Type.ARRAY,
      items: {
        type: Type.OBJECT,
        properties: {
          key: { type: Type.STRING },
          type: {
            type: Type.STRING,
            enum: ['string', 'number', 'date', 'boolean'],
          },
          value_string: { type: Type.STRING },
          value_number: { type: Type.NUMBER },
          value_boolean: { type: Type.BOOLEAN },
          currency: { type: Type.STRING },
        },
        required: ['key', 'type'],
      },
    },
  },
  required: ['smart_title', 'summary', 'doc_category', 'extracted_text', 'tags', 'metadata'],
}

export interface MediaAnalysisOutcome extends DocumentMetadataResult {
  extraction_method: 'gemini_video' | 'deepgram_stt' | 'gemini_video_and_deepgram' | 'media_metadata_fallback'
  transcript?: string
  has_real_content: boolean
}

function buildFallbackResult(filename: string, mimeType: string, isVideo: boolean): MediaAnalysisOutcome {
  const label = isVideo ? 'Video' : 'Audio'
  const cleanName = filename.replace(/\.[a-zA-Z0-9]+$/i, '').replace(/[-_]/g, ' ').trim()
  return {
    doc_category: label,
    tags: [label],
    metadata: [{ key: 'mime_type', type: 'string', value_string: mimeType }],
    is_scanned: false,
    smart_title: cleanName || filename,
    summary: `${label} asset "${filename}" cataloged in media library.`,
    extracted_text: `${label} file: ${filename} (${mimeType}). Stored securely in FileMind vault.`,
    extraction_method: 'media_metadata_fallback',
    has_real_content: false,
  }
}

async function waitForGeminiFileActive(
  geminiClient: GoogleGenAI,
  fileName: string,
  maxWaitMs: number = 30_000
): Promise<{ uri: string; mimeType?: string } | null> {
  const deadline = Date.now() + maxWaitMs
  while (Date.now() < deadline) {
    const info = await geminiClient.files.get({ name: fileName })
    const state = String(info?.state || '').toUpperCase()
    if (state === 'ACTIVE') {
      if (!info.uri) return null
      return { uri: info.uri, mimeType: info.mimeType }
    }
    if (state === 'FAILED') {
      console.warn(`[MediaAnalyzer] Gemini file ${fileName} entered FAILED state.`)
      return null
    }
    await new Promise((r) => setTimeout(r, 1_500))
  }
  console.warn(`[MediaAnalyzer] Timed out waiting for Gemini file ${fileName} to become ACTIVE.`)
  return null
}

/**
 * Extracts visual frames, on-screen text (OCR), spoken audio transcript, summary, and metadata
 * from video files using the Gemini Files API (and Deepgram STT as fallback/complement).
 */
export async function analyzeVideoWithAI({
  geminiClient,
  buffer,
  mimeType,
  filename,
  candidateModels,
  telemetry,
}: {
  geminiClient: GoogleGenAI | null
  buffer: Buffer
  mimeType: string
  filename: string
  candidateModels: string[]
  telemetry?: TelemetryContext
}): Promise<MediaAnalysisOutcome> {
  const cleanName = filename.replace(/\.[a-zA-Z0-9]+$/i, '').replace(/[-_]/g, ' ').trim()
  let geminiResult: (Partial<DocumentMetadataResult> & { transcript?: string }) | null = null

  if (geminiClient && buffer.length > 0 && buffer.length <= MAX_GEMINI_VIDEO_BYTES) {
    let uploadedName: string | null = null
    try {
      const safeMime = mimeType.split(';')[0].trim() || 'video/mp4'
      const blob = new Blob([new Uint8Array(buffer)], { type: safeMime })
      const uploaded = await geminiClient.files.upload({
        file: blob,
        config: {
          mimeType: safeMime,
          displayName: filename,
        },
      })

      uploadedName = uploaded?.name || null
      if (uploadedName) {
        const readyFile = await waitForGeminiFileActive(geminiClient, uploadedName, 30_000)
        if (readyFile?.uri) {
          const requestId = createTelemetryRequestId(telemetry?.requestId)
          const requestedModel = candidateModels[0] || 'gemini-flash-lite-latest'
          const prompt = `Analyze this video named "${filename}" thoroughly (both visuals/screen content and any spoken audio):
1. smart_title: Clear descriptive title.
2. summary: Concise 2-4 sentence overview of what happens in the video, key actions, UI/code/slides shown, and spoken topics.
3. doc_category: Classification (e.g. Screen Recording, Tutorial, Lecture, Presentation, Demo, Meeting Recording, Video Clip).
4. extracted_text: Detailed chronological extraction containing:
   - All readable on-screen text, commands, code, titles, numbers, and key labels (with approximate timestamps like [00:05] where helpful).
   - Clear description of key visual scenes or steps shown.
   - Any spoken dialogue or narration.
5. transcript: Verbatim spoken dialogue/narration if speech is present (or empty string if silent).
6. tags: 4 to 10 relevant topical and technical tags.
7. metadata: Key-value attributes detected in the video.`

          for (let modelIdx = 0; modelIdx < candidateModels.length; modelIdx++) {
            const model = candidateModels[modelIdx]
            const attemptNumber = (telemetry?.attemptOffset ?? 0) + modelIdx + 1
            const attemptStart = Date.now()

            await startAiAttempt({
              requestId,
              attemptNumber,
              userId: telemetry?.userId,
              documentId: telemetry?.documentId,
              billingTier: telemetry?.billingTier,
              provider: 'gemini',
              requestedModel,
              actualModel: model,
              feature: telemetry?.feature || 'video_ai_analysis',
              operationType: 'generate_content_video',
              triggerSource: telemetry?.triggerSource || 'ingestion',
              isFallback: modelIdx > 0,
              isByok: Boolean(telemetry?.isByok),
            })

            const estVideoInTokens = Math.max(2048, Math.ceil(prompt.length / 3.5) + 4096)
            const videoBudget = await reserveMonthlySpending({
              reservationId: `${requestId}:video:${attemptNumber}`,
              provider: 'gemini',
              model,
              operation: telemetry?.feature || 'video_ai_analysis',
              estimatedInr: estimateMaxRequestCostInr({
                provider: 'gemini',
                model,
                inputTokens: estVideoInTokens,
                outputTokens: 1536,
              }),
              isByok: Boolean(telemetry?.isByok),
              userId: telemetry?.userId,
              documentId: telemetry?.documentId,
            })

            if (!videoBudget.allowed) {
              throw new MonthlyBudgetExceededError({
                spentInr: videoBudget.confirmedInr,
                reservedInr: videoBudget.reservedInr,
                limitInr: videoBudget.limitInr,
                estimatedInr: videoBudget.estimatedInr,
              })
            }

            try {
              const genPromise = geminiClient.models.generateContent({
                model,
                contents: [
                  {
                    fileData: {
                      fileUri: readyFile.uri,
                      mimeType: readyFile.mimeType || safeMime,
                    },
                  },
                  { text: prompt },
                ],
                config: {
                  systemInstruction:
                    'You are an authoritative multimodal video analysis and OCR/transcription model. Output strictly valid JSON matching the schema.',
                  responseMimeType: 'application/json',
                  responseSchema: MEDIA_AI_RESPONSE_SCHEMA,
                  temperature: 0.1,
                },
              })

              const response = await Promise.race([
                genPromise,
                new Promise<never>((_, reject) =>
                  setTimeout(
                    () => reject(new Error(`video_ai_analysis timeout (35000ms) on ${model}`)),
                    35_000
                  )
                ),
              ])

              const durationMs = Date.now() - attemptStart
              const usage = extractGeminiUsageMetadata(response, { operationType: 'generate' })
              await videoBudget.reconcile(
                calculateActualCostInr({
                  provider: 'gemini',
                  model,
                  inputTokens: usage.inputTokens ?? estVideoInTokens,
                  outputTokens: usage.outputTokens ?? Math.ceil((response?.text?.length || 0) / 4),
                })
              )
              const rawJson = response?.text?.trim()

              if (rawJson) {
                geminiResult = JSON.parse(rawJson) as Partial<DocumentMetadataResult> & { transcript?: string }
                await recordAiAttempt({
                  requestId,
                  attemptNumber,
                  userId: telemetry?.userId,
                  documentId: telemetry?.documentId,
                  billingTier: telemetry?.billingTier,
                  provider: 'gemini',
                  requestedModel,
                  actualModel: model,
                  feature: telemetry?.feature || 'video_ai_analysis',
                  operationType: 'generate_content_video',
                  triggerSource: telemetry?.triggerSource || 'ingestion',
                  isFallback: modelIdx > 0,
                  isByok: Boolean(telemetry?.isByok),
                  requestStatus: 'completed',
                  usage,
                  durationMs,
                })
                break
              }
            } catch (err: unknown) {
              await videoBudget.release()
              if (err instanceof MonthlyBudgetExceededError) throw err
              const durationMs = Date.now() - attemptStart
              const classified = classifyProviderError(err)
              await recordAiAttempt({
                requestId,
                attemptNumber,
                userId: telemetry?.userId,
                documentId: telemetry?.documentId,
                billingTier: telemetry?.billingTier,
                provider: 'gemini',
                requestedModel,
                actualModel: model,
                feature: telemetry?.feature || 'video_ai_analysis',
                operationType: 'generate_content_video',
                triggerSource: telemetry?.triggerSource || 'ingestion',
                isFallback: modelIdx > 0,
                isByok: Boolean(telemetry?.isByok),
                requestStatus: 'failed',
                usage: null,
                durationMs,
                httpStatus: classified.httpStatus,
                errorCode: classified.errorCode,
                errorSummary: classified.errorSummary,
              })
              console.warn(`[MediaAnalyzer] Gemini video model ${model} failed:`, classified.errorSummary)
            }
          }
        }
      }
    } catch (uploadErr) {
      console.warn(`[MediaAnalyzer] Gemini video upload/processing warning for ${filename}:`, uploadErr)
    } finally {
      if (uploadedName) {
        try {
          await geminiClient.files.delete({ name: uploadedName })
        } catch {}
      }
    }
  }

  // Optional Deepgram speech transcription if Gemini returned no spoken transcript or failed
  let deepgramTranscript = ''
  const geminiHasTranscript = Boolean(geminiResult?.transcript && geminiResult.transcript.trim().length > 10)
  if (!geminiHasTranscript && isDeepgramConfigured() && buffer.length <= MAX_AUDIO_BYTES) {
    try {
      const stt = await transcribeAudio(buffer, mimeType, {
        telemetry: telemetry
          ? {
              ...telemetry,
              feature: 'video_audio_transcription',
              triggerSource: 'video_ingestion',
            }
          : undefined,
      })
      if (stt.transcript && stt.transcript.trim().length > 0) {
        deepgramTranscript = stt.transcript.trim()
      }
    } catch (sttErr) {
      // Silent videos often have no audio track — treat as non-fatal
      console.warn(`[MediaAnalyzer] Deepgram audio transcription skipped for ${filename}:`, sttErr instanceof Error ? sttErr.message : sttErr)
    }
  }

  if (geminiResult) {
    const sections: string[] = []
    if (geminiResult.extracted_text?.trim()) {
      sections.push(geminiResult.extracted_text.trim())
    }
    const finalTranscript = deepgramTranscript || geminiResult.transcript?.trim() || ''
    if (finalTranscript && (!geminiResult.extracted_text || !geminiResult.extracted_text.includes(finalTranscript.slice(0, 40)))) {
      sections.push(`Audio Transcript:\n${finalTranscript}`)
    }

    const combinedText = sections.join('\n\n') || geminiResult.summary || `Video: ${filename}`
    return {
      doc_category: geminiResult.doc_category || 'Video',
      tags: Array.isArray(geminiResult.tags) ? Array.from(new Set(['Video', ...geminiResult.tags])).slice(0, 15) : ['Video'],
      metadata: Array.isArray(geminiResult.metadata) ? geminiResult.metadata.slice(0, 25) : [],
      is_scanned: false,
      smart_title: geminiResult.smart_title || cleanName || filename,
      summary: geminiResult.summary || `AI video analysis completed for ${filename}.`,
      extracted_text: combinedText,
      transcript: finalTranscript || undefined,
      extraction_method: deepgramTranscript ? 'gemini_video_and_deepgram' : 'gemini_video',
      has_real_content: true,
    }
  }

  if (deepgramTranscript) {
    return {
      doc_category: 'Video',
      tags: ['Video', 'Transcribed'],
      metadata: [{ key: 'mime_type', type: 'string', value_string: mimeType }],
      is_scanned: false,
      smart_title: cleanName || filename,
      summary: `Spoken audio transcribed from "${filename}": ${deepgramTranscript.slice(0, 260)}${deepgramTranscript.length > 260 ? '...' : ''}`,
      extracted_text: `Audio Transcript (${filename}):\n${deepgramTranscript}`,
      transcript: deepgramTranscript,
      extraction_method: 'deepgram_stt',
      has_real_content: true,
    }
  }

  return buildFallbackResult(filename, mimeType, true)
}

/**
 * Extracts spoken transcript from audio files using Deepgram STT.
 */
export async function analyzeAudioWithAI({
  buffer,
  mimeType,
  filename,
  telemetry,
}: {
  buffer: Buffer
  mimeType: string
  filename: string
  telemetry?: TelemetryContext
}): Promise<MediaAnalysisOutcome> {
  const cleanName = filename.replace(/\.[a-zA-Z0-9]+$/i, '').replace(/[-_]/g, ' ').trim()

  if (isDeepgramConfigured() && buffer.length > 0 && buffer.length <= MAX_AUDIO_BYTES) {
    try {
      const stt = await transcribeAudio(buffer, mimeType, {
        telemetry: telemetry
          ? {
              ...telemetry,
              feature: 'audio_file_transcription',
              triggerSource: 'audio_ingestion',
            }
          : undefined,
      })
      const transcript = stt.transcript?.trim() || ''
      if (transcript.length > 0) {
        return {
          doc_category: 'Audio',
          tags: ['Audio', 'Transcribed'],
          metadata: [
            { key: 'mime_type', type: 'string', value_string: mimeType },
            { key: 'word_count', type: 'number', value_number: stt.wordsCount },
            { key: 'confidence', type: 'number', value_number: Number(stt.confidence.toFixed(3)) },
          ],
          is_scanned: false,
          smart_title: cleanName || filename,
          summary: `Audio transcript (${stt.wordsCount} words): ${transcript.slice(0, 260)}${transcript.length > 260 ? '...' : ''}`,
          extracted_text: `Audio Transcript (${filename}):\n${transcript}`,
          transcript,
          extraction_method: 'deepgram_stt',
          has_real_content: true,
        }
      }
    } catch (err) {
      console.warn(`[MediaAnalyzer] Deepgram transcription failed for ${filename}:`, err instanceof Error ? err.message : err)
    }
  }

  return buildFallbackResult(filename, mimeType, false)
}
