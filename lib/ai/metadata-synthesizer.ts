import { GoogleGenAI, Type } from '@google/genai'
import {
  MonthlyBudgetExceededError,
  calculateActualCostInr,
  estimateMaxRequestCostInr,
  reserveMonthlySpending,
} from './telemetry/spending-controller.ts'
import type { NormalizedMetadataItem } from './schema'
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

export interface DocumentMetadataResult {
  doc_category: string
  tags: string[]
  metadata: NormalizedMetadataItem[]
  is_scanned: boolean
  smart_title?: string
  summary?: string
  extracted_text?: string
}

const UNIVERSAL_AI_RESPONSE_SCHEMA = {
  type: Type.OBJECT,
  properties: {
    smart_title: { type: Type.STRING },
    summary: { type: Type.STRING },
    doc_category: { type: Type.STRING },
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
  required: ['smart_title', 'summary', 'doc_category', 'tags', 'metadata'],
}

const IMAGE_AI_RESPONSE_SCHEMA = {
  type: Type.OBJECT,
  properties: {
    smart_title: { type: Type.STRING },
    summary: { type: Type.STRING },
    doc_category: { type: Type.STRING },
    extracted_text: { type: Type.STRING },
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

export function inferHeuristicMetadata(
  filename: string,
  introText: string,
  formatLabel?: string
): DocumentMetadataResult {
  const cleanName = filename.replace(/\.[a-zA-Z0-9]+$/i, '').replace(/[-_]/g, ' ').trim()
  const lowerName = cleanName.toLowerCase()
  const lowerIntro = (introText || '').slice(0, 2000).toLowerCase()

  let category = 'Other'
  if (lowerName.includes('math') || lowerName.includes('textbook') || lowerName.includes('physics') || lowerName.includes('chemistry') || lowerIntro.includes('mathematics') || lowerIntro.includes('textbook')) {
    category = 'Education / Textbook'
  } else if (lowerName.includes('report') || lowerName.includes('annual') || lowerName.includes('quarterly')) {
    category = 'Business Report'
  } else if (lowerName.includes('paper') || lowerName.includes('journal') || lowerName.includes('thesis')) {
    category = 'Research Paper'
  } else if (lowerName.includes('spec') || lowerName.includes('architecture') || lowerName.includes('design') || lowerName.includes('api')) {
    category = 'Technical Specification'
  } else if (lowerName.includes('invoice') || lowerName.includes('bill') || lowerName.includes('receipt') || lowerName.includes('salary')) {
    category = 'Financial Document'
  } else if (lowerName.includes('contract') || lowerName.includes('agreement') || lowerName.includes('nda')) {
    category = 'Legal Document'
  } else if (lowerName.includes('slide') || lowerName.includes('presentation') || lowerName.includes('deck') || lowerIntro.includes('slide 1')) {
    category = 'Presentation Deck'
  } else if (lowerName.includes('sheet') || lowerName.includes('data') || lowerName.includes('budget') || lowerName.includes('csv') || lowerName.includes('xlsx')) {
    category = 'Spreadsheet Data'
  } else if (lowerIntro.includes('function ') || lowerIntro.includes('import ') || lowerIntro.includes('class ') || lowerIntro.includes('def ')) {
    category = 'Source Code'
  } else if (lowerIntro.includes('table of contents') || lowerIntro.includes('chapter 1')) {
    category = 'Book / Manual'
  }

  const nameWords = cleanName
    .split(/\s+/)
    .map((w) => w.trim())
    .filter((w) => w.length > 2 && !/^\d+$/.test(w))

  const tags = Array.from(new Set([formatLabel || 'Document', ...nameWords])).slice(0, 8)

  const summary = introText && introText.trim().length > 30
    ? `Document titled "${cleanName}". Contains ${introText.slice(0, 180).replace(/\s+/g, ' ').trim()}...`
    : `Document "${filename}" securely cataloged in the FileMind vault.`

  const metadata: NormalizedMetadataItem[] = [
    {
      key: 'title',
      type: 'string',
      value_string: cleanName,
    },
    {
      key: 'source_file',
      type: 'string',
      value_string: filename,
    },
    {
      key: 'category',
      type: 'string',
      value_string: category,
    },
  ]

  return {
    doc_category: category,
    tags,
    metadata,
    is_scanned: false,
    smart_title: cleanName,
    summary,
  }
}

interface StructuredGeminiCallParams {
  geminiClient: GoogleGenAI
  candidateModels: string[]
  contents: Array<Record<string, unknown>>
  systemInstruction: string
  responseSchema: Record<string, unknown>
  perModelTimeoutMs: number
  totalBudgetMs?: number
  feature: string
  telemetry?: TelemetryContext
}

async function generateStructuredJsonWithTelemetry<T>({
  geminiClient,
  candidateModels,
  contents,
  systemInstruction,
  responseSchema,
  perModelTimeoutMs,
  totalBudgetMs,
  feature,
  telemetry,
}: StructuredGeminiCallParams): Promise<T | null> {
  const startedAt = Date.now()
  const requestedModel = candidateModels[0] || 'gemini-flash-lite-latest'
  const requestId = createTelemetryRequestId(telemetry?.requestId)

  for (let modelIdx = 0; modelIdx < candidateModels.length; modelIdx++) {
    const model = candidateModels[modelIdx]
    const remainingBeforeAttempt = totalBudgetMs ? totalBudgetMs - (Date.now() - startedAt) : perModelTimeoutMs
    if (totalBudgetMs && remainingBeforeAttempt <= 0) {
      break
    }
    if (modelIdx > 0 && totalBudgetMs && remainingBeforeAttempt < 4_000) {
      console.warn(
        `[MetadataSynthesizer] Skipping fallback model ${model} (${feature}) — only ${remainingBeforeAttempt}ms budget remaining.`
      )
      break
    }

    const attemptNumber = (telemetry?.attemptOffset ?? 0) + modelIdx + 1
    const isFallback = modelIdx > 0
    const attemptStart = Date.now()
    let timeoutHandle: NodeJS.Timeout | null = null

    await startAiAttempt({
      requestId,
      attemptNumber,
      userId: telemetry?.userId,
      documentId: telemetry?.documentId,
      billingTier: telemetry?.billingTier,
      provider: 'gemini',
      requestedModel,
      actualModel: model,
      feature: telemetry?.feature || feature,
      operationType: 'generate_content_structured',
      triggerSource: telemetry?.triggerSource || 'ingestion',
      isFallback,
      isByok: Boolean(telemetry?.isByok),
    })

    const estMetaInTokens = Math.max(512, contents.reduce((s, c) => s + (typeof c.text === 'string' ? Math.ceil(c.text.length / 3.5) : 512), 0))
    const metaBudget = await reserveMonthlySpending({
      reservationId: `${requestId}:meta:${attemptNumber}`,
      provider: 'gemini',
      model,
      operation: telemetry?.feature || feature,
      estimatedInr: estimateMaxRequestCostInr({
        provider: 'gemini',
        model,
        inputTokens: estMetaInTokens,
        outputTokens: 1024,
      }),
      isByok: Boolean(telemetry?.isByok),
      userId: telemetry?.userId,
      documentId: telemetry?.documentId,
    })

    if (!metaBudget.allowed) {
      throw new MonthlyBudgetExceededError({
        spentInr: metaBudget.confirmedInr,
        reservedInr: metaBudget.reservedInr,
        limitInr: metaBudget.limitInr,
        estimatedInr: metaBudget.estimatedInr,
      })
    }

    try {
      const genPromise = geminiClient.models.generateContent({
        model,
        contents,
        config: {
          systemInstruction,
          responseMimeType: 'application/json',
          responseSchema,
          temperature: 0.1,
        },
      })

      const remaining = totalBudgetMs
        ? Math.max(1_500, totalBudgetMs - (Date.now() - startedAt))
        : perModelTimeoutMs
      const effectiveTimeoutMs = Math.min(perModelTimeoutMs, remaining)

      const timeoutPromise = new Promise<never>((_, reject) => {
        timeoutHandle = setTimeout(
          () => reject(new Error(`${feature} timeout (${effectiveTimeoutMs}ms) on ${model}`)),
          effectiveTimeoutMs
        )
      })

      const response = await Promise.race([genPromise, timeoutPromise])
      const durationMs = Date.now() - attemptStart
      const usage = extractGeminiUsageMetadata(response, { operationType: 'generate' })
      await metaBudget.reconcile(
        calculateActualCostInr({
          provider: 'gemini',
          model,
          inputTokens: usage.inputTokens ?? estMetaInTokens,
          outputTokens: usage.outputTokens ?? Math.ceil((response?.text?.length || 0) / 4),
        })
      )
      const rawJson = response?.text?.trim()
      const finishReason = (
        response as { candidates?: Array<{ finishReason?: string }> } | null | undefined
      )?.candidates?.[0]?.finishReason

      if (rawJson) {
        const parsed = JSON.parse(rawJson) as T
        await recordAiAttempt({
          requestId,
          attemptNumber,
          userId: telemetry?.userId,
          documentId: telemetry?.documentId,
          billingTier: telemetry?.billingTier,
          provider: 'gemini',
          requestedModel,
          actualModel: model,
          feature: telemetry?.feature || feature,
          operationType: 'generate_content_structured',
          triggerSource: telemetry?.triggerSource || 'ingestion',
          isFallback,
          isByok: Boolean(telemetry?.isByok),
          requestStatus: 'completed',
          usage,
          durationMs,
        })
        return parsed
      }

      const errorCode =
        finishReason === 'RECITATION'
          ? 'RECITATION_BLOCKED'
          : finishReason
            ? `FILTER_${finishReason}`
            : 'EMPTY_JSON_RESPONSE'

      await recordAiAttempt({
        requestId,
        attemptNumber,
        userId: telemetry?.userId,
        documentId: telemetry?.documentId,
        billingTier: telemetry?.billingTier,
        provider: 'gemini',
        requestedModel,
        actualModel: model,
        feature: telemetry?.feature || feature,
        operationType: 'generate_content_structured',
        triggerSource: telemetry?.triggerSource || 'ingestion',
        isFallback,
        isByok: Boolean(telemetry?.isByok),
        requestStatus: 'failed',
        usage,
        durationMs,
        errorCode,
        errorSummary: finishReason
          ? `Gemini model ${model} returned empty output (finishReason=${finishReason}).`
          : `Gemini model ${model} returned empty JSON output.`,
      })

      if (finishReason === 'RECITATION' && (!totalBudgetMs || Date.now() - startedAt < totalBudgetMs - 5_000)) {
        const paraphraseStart = Date.now()
        try {
          const paraphraseContents = contents.map((item, idx) =>
            idx === contents.length - 1 && typeof item.text === 'string'
              ? {
                  ...item,
                  text: `${item.text}\n\nIMPORTANT: Avoid copying printed or copyrighted prose verbatim. Summarize all visible topics, codes, headings, and facts cleanly in original wording matching the JSON schema.`,
                }
              : item
          )
          const paraphraseBudget = await reserveMonthlySpending({
            reservationId: `${requestId}:meta_para:${attemptNumber}`,
            provider: 'gemini',
            model,
            operation: telemetry?.feature || feature,
            estimatedInr: estimateMaxRequestCostInr({
              provider: 'gemini',
              model,
              inputTokens: estMetaInTokens,
              outputTokens: 1024,
            }),
            isByok: Boolean(telemetry?.isByok),
            userId: telemetry?.userId,
            documentId: telemetry?.documentId,
          })
          if (!paraphraseBudget.allowed) {
            throw new MonthlyBudgetExceededError({
              spentInr: paraphraseBudget.confirmedInr,
              reservedInr: paraphraseBudget.reservedInr,
              limitInr: paraphraseBudget.limitInr,
              estimatedInr: paraphraseBudget.estimatedInr,
            })
          }
          const pRes = await Promise.race([
            geminiClient.models.generateContent({
              model,
              contents: paraphraseContents,
              config: {
                systemInstruction,
                responseMimeType: 'application/json',
                responseSchema,
                temperature: 0.4,
              },
            }),
            new Promise<never>((_, reject) =>
              setTimeout(() => reject(new Error(`${feature} paraphrase retry timeout`)), Math.min(perModelTimeoutMs, 12_000))
            ),
          ])
          const pUsage = extractGeminiUsageMetadata(pRes, { operationType: 'generate' })
          await paraphraseBudget.reconcile(
            calculateActualCostInr({
              provider: 'gemini',
              model,
              inputTokens: pUsage.inputTokens ?? estMetaInTokens,
              outputTokens: pUsage.outputTokens ?? Math.ceil((pRes?.text?.length || 0) / 4),
            })
          )
          const pJson = pRes?.text?.trim()
          if (pJson) {
            const pParsed = JSON.parse(pJson) as T
            await recordAiAttempt({
              requestId,
              attemptNumber: attemptNumber + 100,
              userId: telemetry?.userId,
              documentId: telemetry?.documentId,
              billingTier: telemetry?.billingTier,
              provider: 'gemini',
              requestedModel,
              actualModel: model,
              feature: telemetry?.feature || feature,
              operationType: 'generate_content_structured',
              triggerSource: telemetry?.triggerSource || 'ingestion',
              isFallback: true,
              isByok: Boolean(telemetry?.isByok),
              requestStatus: 'completed',
              usage: extractGeminiUsageMetadata(pRes, { operationType: 'generate' }),
              durationMs: Date.now() - paraphraseStart,
            })
            return pParsed
          }
        } catch (pErr) {
          console.warn(`[MetadataSynthesizer] Paraphrase retry after RECITATION failed on ${model}:`, pErr)
        }
        break
      }

      if (finishReason === 'SAFETY' || finishReason === 'PROHIBITED_CONTENT' || finishReason === 'BLOCKLIST') {
        break
      }
    } catch (err: unknown) {
      await metaBudget.release()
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
        feature: telemetry?.feature || feature,
        operationType: 'generate_content_structured',
        triggerSource: telemetry?.triggerSource || 'ingestion',
        isFallback,
        isByok: Boolean(telemetry?.isByok),
        requestStatus: 'failed',
        usage: null,
        durationMs,
        httpStatus: classified.httpStatus,
        errorCode: classified.errorCode,
        errorSummary: classified.errorSummary,
      })

      console.warn(
        `[MetadataSynthesizer] Model ${model} (${feature}) failed (${classified.errorSummary}), trying fallback...`
      )
    } finally {
      if (timeoutHandle) clearTimeout(timeoutHandle)
    }
  }

  return null
}

export async function synthesizeDocumentMetadataWithGemini({
  geminiClient,
  introText,
  filename,
  candidateModels,
  formatLabel,
  telemetry,
}: {
  geminiClient: GoogleGenAI
  introText: string
  filename: string
  candidateModels: string[]
  formatLabel?: string
  telemetry?: TelemetryContext
}): Promise<DocumentMetadataResult> {
  if (!introText || introText.trim().length < 20) {
    return inferHeuristicMetadata(filename, '', formatLabel)
  }

  const prompt = `Analyze this introductory sample from "${filename}" (${formatLabel || 'Document'}) and generate comprehensive metadata:
1. smart_title: Clean, professional human-readable title.
2. summary: A concise, informative 2-3 sentence overview of what the document contains, core topics, and primary findings.
3. doc_category: Concise classification (e.g. Textbook, Technical Specification, Financial Report, Legal Contract, Research Paper, Manual, Presentation Deck, Spreadsheet Data, Source Code, Meeting Notes, Other).
4. tags: 4 to 8 relevant topic keywords and semantic tags.
5. metadata: Array of key-value attributes (e.g. author, date, subject, version, total_pages, language).

Sample Content:
${introText.slice(0, 6000)}`

  const parsed = await generateStructuredJsonWithTelemetry<Partial<DocumentMetadataResult>>({
    geminiClient,
    candidateModels,
    contents: [{ text: prompt }],
    systemInstruction:
      'You are an authoritative document intelligence classifier. Output strictly valid JSON matching the requested schema.',
    responseSchema: UNIVERSAL_AI_RESPONSE_SCHEMA,
    perModelTimeoutMs: 5_000,
    totalBudgetMs: 9_000,
    feature: 'document_metadata_synthesis',
    telemetry,
  })

  if (parsed) {
    return {
      doc_category: parsed.doc_category || 'Other',
      tags: Array.isArray(parsed.tags) ? parsed.tags.slice(0, 15) : [],
      metadata: Array.isArray(parsed.metadata) ? parsed.metadata.slice(0, 25) : [],
      is_scanned: false,
      smart_title: parsed.smart_title || filename.replace(/\.[a-zA-Z0-9]+$/i, ''),
      summary: parsed.summary || `Analysis completed for ${filename}.`,
    }
  }

  console.log('[MetadataSynthesizer] All LLM models unavailable, using heuristic classification')
  return inferHeuristicMetadata(filename, introText, formatLabel)
}

export async function analyzeImageWithGemini({
  geminiClient,
  imageBuffer,
  mimeType,
  filename,
  candidateModels,
  telemetry,
}: {
  geminiClient: GoogleGenAI
  imageBuffer: Buffer
  mimeType: string
  filename: string
  candidateModels: string[]
  telemetry?: TelemetryContext
}): Promise<DocumentMetadataResult> {
  const base64Data = imageBuffer.toString('base64')

  const prompt = `Perform thorough visual analysis and optical character recognition (OCR) on this image named "${filename}":
1. smart_title: Descriptive title for this image.
2. summary: A detailed 2-4 sentence summary of what is depicted, including visual layout, diagrams, charts, or document structure.
3. doc_category: Classification (e.g. Architecture Diagram, Screenshot, Receipt, Invoice, Flowchart, UI Wireframe, Identification, Document Photo, Artwork).
4. extracted_text: Complete, faithful OCR transcription of all readable text, titles, numbers, data points, or diagram labels in the image.
5. tags: 4 to 10 relevant topical and visual tags.
6. metadata: Key-value attributes detected in the image.`

  const parsed = await generateStructuredJsonWithTelemetry<Partial<DocumentMetadataResult>>({
    geminiClient,
    candidateModels,
    contents: [
      {
        inlineData: {
          mimeType,
          data: base64Data,
        },
      },
      { text: prompt },
    ],
    systemInstruction:
      'You are an authoritative vision and document OCR intelligence model. Output strictly valid JSON matching the schema.',
    responseSchema: IMAGE_AI_RESPONSE_SCHEMA,
    perModelTimeoutMs: 20_000,
    totalBudgetMs: 36_000,
    feature: 'image_ocr_analysis',
    telemetry,
  })

  if (parsed) {
    return {
      doc_category: parsed.doc_category || 'Image',
      tags: Array.isArray(parsed.tags) ? parsed.tags.slice(0, 15) : ['Image'],
      metadata: Array.isArray(parsed.metadata) ? parsed.metadata.slice(0, 25) : [],
      is_scanned: false,
      smart_title: parsed.smart_title || filename.replace(/\.[a-zA-Z0-9]+$/i, ''),
      summary: parsed.summary || `Image analysis for ${filename}.`,
      extracted_text: parsed.extracted_text || `Image: ${filename}`,
    }
  }

  const cleanName = filename.replace(/\.[a-zA-Z0-9]+$/i, '').replace(/[-_]/g, ' ')
  return {
    doc_category: 'Image',
    tags: ['Image', 'Visual Media'],
    metadata: [
      { key: 'title', type: 'string', value_string: cleanName },
      { key: 'mime_type', type: 'string', value_string: mimeType },
    ],
    is_scanned: false,
    smart_title: cleanName,
    summary: `Image "${filename}" saved in secure vault.`,
    extracted_text: `Image file: ${filename}`,
  }
}
