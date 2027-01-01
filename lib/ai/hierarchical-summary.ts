import 'server-only'
import { generateAnswerWithProvider } from './providers'
import type { BillingTier } from './providers/types'

export type SummaryLevel = 'quick' | 'detailed' | 'chapters' | 'topics'

export interface DetectedChapter {
  index: number
  title: string
  startPage: number
  endPage: number
}

export interface ChapterSummary {
  index: number
  title: string
  startPage: number
  endPage: number
  summary: string
  concepts: string[]
  definitions: string[]
  formulas: string[]
  generatedAt: string
}

export interface TopicExplanation {
  topic: string
  explanation: string
  definitions: string[]
  formulas: string[]
  examples: string[]
  pageRefs: number[]
  generatedAt: string
}

export interface HierarchicalSummaryData {
  version: 1
  quick?: {
    text: string
    generatedAt: string
    provider: string
    model: string
  }
  detailed?: {
    text: string
    generatedAt: string
    provider: string
    model: string
  }
  detectedChapters?: DetectedChapter[]
  chapters?: ChapterSummary[]
  suggestedTopics?: string[]
  topics?: Record<string, TopicExplanation>
  updatedAt: string
}

export interface ExtractedPageRow {
  page_number: number
  extracted_text: string | null
}

const CHAPTER_HEADING_REGEX =
  /^\s*(chapter|unit|module|part)\s+([0-9]+|[ivxlcdm]+)\s*[:.\-–—]?\s*(.{2,90})?$/i

const NOISE_HEADING_REGEX =
  /^(contents|table of contents|preface|index|bibliography|references|copyright|all rights reserved|acknowledgements?|figure|table|page)\b/i

function normalizeHeading(line: string): string {
  return line.replace(/\s+/g, ' ').trim()
}

/**
 * Deterministically detects real chapter/unit/module boundaries from extracted PDF pages.
 * Never invents chapter titles or page numbers.
 */
export function detectChaptersFromPages(pages: ExtractedPageRow[], maxChapters = 24): DetectedChapter[] {
  const ordered = [...pages].sort((a, b) => a.page_number - b.page_number)
  const rawHits: Array<{ label: string; key: string; startPage: number }> = []
  const seenKeys = new Set<string>()

  for (const page of ordered) {
    const text = page.extracted_text || ''
    if (!text.trim()) continue

    // Skip obvious TOC / front-matter pages when looking for actual chapter starts
    const lines = text.split(/\r?\n/).slice(0, 20)
    const dotLeaderLines = lines.filter((l) => /\.{3,}\s*\d+\s*$/.test(l)).length
    if (dotLeaderLines >= 3) continue

    for (const rawLine of lines) {
      const line = normalizeHeading(rawLine)
      if (line.length < 6 || line.length > 110) continue
      if (/\.{3,}\s*\d+$/.test(line)) continue
      if (NOISE_HEADING_REGEX.test(line)) continue

      const match = line.match(CHAPTER_HEADING_REGEX)
      if (!match) continue

      const kind = match[1].toLowerCase()
      const num = match[2].toLowerCase()
      const key = `${kind}-${num}`
      if (seenKeys.has(key)) continue
      seenKeys.add(key)

      const tail = (match[3] || '').replace(/\.{2,}\s*\d*$/, '').trim()
      const label = tail
        ? `${match[1].charAt(0).toUpperCase()}${match[1].slice(1).toLowerCase()} ${match[2]}: ${tail}`
        : `${match[1].charAt(0).toUpperCase()}${match[1].slice(1).toLowerCase()} ${match[2]}`

      rawHits.push({ label, key, startPage: page.page_number })
      break // max 1 chapter start per page
    }

    if (rawHits.length >= maxChapters) break
  }

  const lastPage = ordered.length > 0 ? ordered[ordered.length - 1].page_number : 1

  // Fallback for documents without explicit Chapter/Unit headings: split evenly into grounded sections
  if (rawHits.length === 0 && ordered.length > 0) {
    const sectionCount = Math.min(8, Math.max(1, Math.ceil(ordered.length / 25)))
    const pagesPerSection = Math.ceil(ordered.length / sectionCount)
    const sections: DetectedChapter[] = []
    for (let i = 0; i < sectionCount; i++) {
      const slice = ordered.slice(i * pagesPerSection, (i + 1) * pagesPerSection)
      if (slice.length === 0) continue
      sections.push({
        index: i + 1,
        title: `Section ${i + 1} (Pages ${slice[0].page_number}–${slice[slice.length - 1].page_number})`,
        startPage: slice[0].page_number,
        endPage: slice[slice.length - 1].page_number,
      })
    }
    return sections
  }

  return rawHits.map((hit, idx) => ({
    index: idx + 1,
    title: hit.label,
    startPage: hit.startPage,
    endPage: idx + 1 < rawHits.length ? Math.max(hit.startPage, rawHits[idx + 1].startPage - 1) : lastPage,
  }))
}

/**
 * Samples representative excerpts from a range of pages within a strict character budget.
 */
export function buildPageRangeDigest(
  pages: ExtractedPageRow[],
  startPage: number,
  endPage: number,
  maxChars = 12_000
): string {
  const inRange = pages
    .filter((p) => p.page_number >= startPage && p.page_number <= endPage && (p.extracted_text || '').trim())
    .sort((a, b) => a.page_number - b.page_number)

  if (inRange.length === 0) return ''

  const step = Math.max(1, Math.floor(inRange.length / 8))
  const sampled: ExtractedPageRow[] = []
  for (let i = 0; i < inRange.length; i += step) {
    sampled.push(inRange[i])
  }
  if (sampled[sampled.length - 1]?.page_number !== inRange[inRange.length - 1].page_number) {
    sampled.push(inRange[inRange.length - 1])
  }

  const perPageBudget = Math.max(400, Math.floor(maxChars / Math.max(1, sampled.length)))
  const parts: string[] = []
  let total = 0

  for (const p of sampled) {
    const clean = (p.extracted_text || '').replace(/\s+/g, ' ').trim().slice(0, perPageBudget)
    if (!clean) continue
    const block = `[Page ${p.page_number}] ${clean}`
    if (total + block.length > maxChars) break
    parts.push(block)
    total += block.length
  }

  return parts.join('\n\n')
}

function safeParseJson<T>(raw: string): T | null {
  try {
    const cleaned = raw.replace(/^```json\s*/i, '').replace(/```\s*$/i, '').trim()
    return JSON.parse(cleaned) as T
  } catch {
    const match = raw.match(/\{[\s\S]*\}/)
    if (!match) return null
    try {
      return JSON.parse(match[0]) as T
    } catch {
      return null
    }
  }
}

export function normalizeTopicKey(topic: string): string {
  return topic.trim().toLowerCase().replace(/\s+/g, ' ').slice(0, 80)
}

export async function generateQuickSummary(params: {
  filename: string
  pages: ExtractedPageRow[]
  detectedChapters: DetectedChapter[]
  existingSummary?: string | null
  userId: string
  documentId: string
  tier: BillingTier
  apiKey?: string
}): Promise<{ text: string; provider: string; model: string }> {
  const { filename, pages, detectedChapters, existingSummary, userId, documentId, tier, apiKey } = params
  const lastPage = pages.length > 0 ? Math.max(...pages.map((p) => p.page_number)) : 1
  const frontDigest = buildPageRangeDigest(pages, 1, Math.min(20, lastPage), 7_000)
  const chapterList = detectedChapters.slice(0, 20).map((c) => `- ${c.title} (pp. ${c.startPage}–${c.endPage})`).join('\n')

  const result = await generateAnswerWithProvider({
    prompt: `Write a crisp, grounded Level 1 Quick Summary (100–150 words) for "${filename}" (${pages.length} extracted pages).
Include:
1. Document purpose
2. Main subject
3. Key topics covered
4. Important highlights

Rules:
- Use ONLY the provided evidence below. Never invent chapter names, formulas, or facts.
- Plain, polished prose (no markdown heading spam).

${existingSummary ? `Existing short note: ${existingSummary}\n` : ''}
Detected structure:
${chapterList || '(No explicit chapter headings detected)'}

Representative excerpts:
${frontDigest}`,
    systemInstruction: 'You are a precise academic document summarizer. Never hallucinate facts not present in the excerpts.',
    maxTokens: 450,
    temperature: 0.2,
    timeoutMs: 30_000,
    apiKey,
    telemetry: {
      userId,
      documentId,
      feature: 'hierarchical_summary_quick',
      triggerSource: 'reader_summary_panel',
      billingTier: tier,
    },
  })

  return { text: result.text.trim(), provider: result.provider, model: result.model }
}

export async function generateDetailedOverview(params: {
  filename: string
  pages: ExtractedPageRow[]
  detectedChapters: DetectedChapter[]
  chapterSummaries?: ChapterSummary[]
  userId: string
  documentId: string
  tier: BillingTier
  apiKey?: string
}): Promise<{ text: string; suggestedTopics: string[]; provider: string; model: string }> {
  const { filename, pages, detectedChapters, chapterSummaries, userId, documentId, tier, apiKey } = params
  const lastPage = pages.length > 0 ? Math.max(...pages.map((p) => p.page_number)) : 1

  const chapterContext =
    chapterSummaries && chapterSummaries.length > 0
      ? chapterSummaries
          .map((c) => `[${c.title}, pp. ${c.startPage}–${c.endPage}] ${c.summary}`)
          .join('\n\n')
          .slice(0, 12_000)
      : detectedChapters
          .slice(0, 16)
          .map((c) => `### ${c.title} (pp. ${c.startPage}–${c.endPage})\n${buildPageRangeDigest(pages, c.startPage, c.endPage, 900)}`)
          .join('\n\n')
          .slice(0, 13_000)

  const fallbackDigest = chapterContext || buildPageRangeDigest(pages, 1, lastPage, 12_000)

  const result = await generateAnswerWithProvider({
    prompt: `Write a Level 2 Detailed Overview (400–650 words) for "${filename}" (${pages.length} pages).
Return strict JSON with this exact shape:
{
  "overview": "400-650 word well-structured overview covering main concepts, document structure, important themes, and learning objectives, grounded strictly in the excerpts.",
  "suggestedTopics": ["5 to 10 real key topics appearing in the provided text"]
}

Evidence:
${fallbackDigest}`,
    systemInstruction: 'Return valid JSON only. Never invent chapters, topics, or formulas absent from the evidence.',
    maxTokens: 1400,
    temperature: 0.2,
    timeoutMs: 40_000,
    apiKey,
    telemetry: {
      userId,
      documentId,
      feature: 'hierarchical_summary_detailed',
      triggerSource: 'reader_summary_panel',
      billingTier: tier,
    },
  })

  const parsed = safeParseJson<{ overview?: string; suggestedTopics?: string[] }>(result.text)
  const text = (parsed?.overview || result.text).trim()
  const suggestedTopics = Array.isArray(parsed?.suggestedTopics)
    ? parsed.suggestedTopics.filter((t): t is string => typeof t === 'string' && t.trim().length > 1).slice(0, 12)
    : []

  return { text, suggestedTopics, provider: result.provider, model: result.model }
}

export async function generateChapterSummaries(params: {
  filename: string
  pages: ExtractedPageRow[]
  detectedChapters: DetectedChapter[]
  existingChapters?: ChapterSummary[]
  batchLimit?: number
  userId: string
  documentId: string
  tier: BillingTier
  apiKey?: string
}): Promise<{ chapters: ChapterSummary[]; remainingCount: number }> {
  const { filename, pages, detectedChapters, existingChapters = [], batchLimit = 6, userId, documentId, tier, apiKey } = params
  const byIndex = new Map<number, ChapterSummary>(existingChapters.map((c) => [c.index, c]))
  const pending = detectedChapters.filter((c) => !byIndex.has(c.index))
  const batch = pending.slice(0, Math.max(1, batchLimit))

  if (batch.length === 0) {
    return {
      chapters: detectedChapters.map((c) => byIndex.get(c.index)).filter(Boolean) as ChapterSummary[],
      remainingCount: 0,
    }
  }

  for (const ch of batch) {
    const digest = buildPageRangeDigest(pages, ch.startPage, ch.endPage, 5_500)
    if (!digest) continue

    const result = await generateAnswerWithProvider({
      prompt: `Summarize ONLY this section of "${filename}":
Title: ${ch.title}
Original PDF pages: ${ch.startPage}–${ch.endPage}

Return strict JSON:
{
  "summary": "150-260 words explaining main concepts strictly from the excerpt.",
  "concepts": ["up to 5 key concepts"],
  "definitions": ["up to 4 important definitions found in the text"],
  "formulas": ["up to 5 exact mathematical formulas/expressions visible in the text, or empty array if none"]
}

Excerpt:
${digest}`,
      systemInstruction: 'Return valid JSON only. Never invent formulas, definitions, or page numbers.',
      maxTokens: 900,
      temperature: 0.2,
      timeoutMs: 35_000,
      apiKey,
      telemetry: {
        userId,
        documentId,
        feature: 'hierarchical_summary_chapter',
        triggerSource: 'reader_summary_panel',
        billingTier: tier,
      },
    })

    const parsed = safeParseJson<{
      summary?: string
      concepts?: string[]
      definitions?: string[]
      formulas?: string[]
    }>(result.text)

    byIndex.set(ch.index, {
      index: ch.index,
      title: ch.title,
      startPage: ch.startPage,
      endPage: ch.endPage,
      summary: (parsed?.summary || result.text).trim(),
      concepts: Array.isArray(parsed?.concepts) ? parsed.concepts.filter((x) => typeof x === 'string').slice(0, 6) : [],
      definitions: Array.isArray(parsed?.definitions) ? parsed.definitions.filter((x) => typeof x === 'string').slice(0, 5) : [],
      formulas: Array.isArray(parsed?.formulas) ? parsed.formulas.filter((x) => typeof x === 'string').slice(0, 6) : [],
      generatedAt: new Date().toISOString(),
    })
  }

  const ordered = detectedChapters
    .map((c) => byIndex.get(c.index))
    .filter(Boolean) as ChapterSummary[]
  const remainingCount = detectedChapters.filter((c) => !byIndex.has(c.index)).length

  return { chapters: ordered, remainingCount }
}

export async function generateTopicExplanation(params: {
  filename: string
  topic: string
  pages: ExtractedPageRow[]
  userId: string
  documentId: string
  tier: BillingTier
  apiKey?: string
}): Promise<TopicExplanation> {
  const { filename, topic, pages, userId, documentId, tier, apiKey } = params
  const terms = topic
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((t) => t.length >= 3)

  const scored = pages
    .map((p) => {
      const text = (p.extracted_text || '').toLowerCase()
      if (!text) return { page: p, score: 0 }
      let score = 0
      if (text.includes(topic.toLowerCase())) score += 5
      for (const term of terms) {
        if (text.includes(term)) score += 1
      }
      return { page: p, score }
    })
    .filter((x) => x.score > 0)
    .sort((a, b) => b.score - a.score)
    .slice(0, 8)
    .sort((a, b) => a.page.page_number - b.page.page_number)

  if (scored.length === 0) {
    return {
      topic,
      explanation: `No direct references to "${topic}" were found in the extracted text of ${filename}. Try another topic from the suggested list or table of contents.`,
      definitions: [],
      formulas: [],
      examples: [],
      pageRefs: [],
      generatedAt: new Date().toISOString(),
    }
  }

  const pageRefs = scored.map((s) => s.page.page_number)
  const evidence = scored
    .map((s) => `[Page ${s.page.page_number}] ${(s.page.extracted_text || '').replace(/\s+/g, ' ').trim().slice(0, 1_500)}`)
    .join('\n\n')

  const result = await generateAnswerWithProvider({
    prompt: `Provide a Level 4 in-depth explanation of the topic "${topic}" using ONLY the cited pages from "${filename}".

Return strict JSON:
{
  "explanation": "Clear, thorough grounded explanation (200-350 words).",
  "definitions": ["key definitions from the source"],
  "formulas": ["exact formulas from the source, or empty array if none"],
  "examples": ["worked examples or applications mentioned in the source"],
  "pageRefs": [${pageRefs.join(', ')}]
}

Evidence:
${evidence}`,
    systemInstruction: 'Return valid JSON only. Every definition, formula, example, and page reference must come strictly from the provided pages.',
    maxTokens: 1200,
    temperature: 0.2,
    timeoutMs: 35_000,
    apiKey,
    telemetry: {
      userId,
      documentId,
      feature: 'hierarchical_summary_topic',
      triggerSource: 'reader_summary_panel',
      billingTier: tier,
    },
  })

  const parsed = safeParseJson<{
    explanation?: string
    definitions?: string[]
    formulas?: string[]
    examples?: string[]
    pageRefs?: number[]
  }>(result.text)

  const validRefs = Array.isArray(parsed?.pageRefs)
    ? parsed.pageRefs.filter((n): n is number => typeof n === 'number' && pageRefs.includes(n))
    : pageRefs

  return {
    topic,
    explanation: (parsed?.explanation || result.text).trim(),
    definitions: Array.isArray(parsed?.definitions) ? parsed.definitions.filter((x) => typeof x === 'string').slice(0, 6) : [],
    formulas: Array.isArray(parsed?.formulas) ? parsed.formulas.filter((x) => typeof x === 'string').slice(0, 8) : [],
    examples: Array.isArray(parsed?.examples) ? parsed.examples.filter((x) => typeof x === 'string').slice(0, 5) : [],
    pageRefs: validRefs.length > 0 ? validRefs : pageRefs,
    generatedAt: new Date().toISOString(),
  }
}
