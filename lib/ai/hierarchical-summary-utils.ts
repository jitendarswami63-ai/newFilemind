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

export function normalizeTopicKey(topic: string): string {
  return topic.trim().toLowerCase().replace(/\s+/g, ' ').slice(0, 80)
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
      break
    }

    if (rawHits.length >= maxChapters) break
  }

  const lastPage = ordered.length > 0 ? ordered[ordered.length - 1].page_number : 1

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

/**
 * Builds a grounded, zero-AI-cost extractive Level 1 Quick Summary (₹0.00)
 * from already-extracted PDF pages and real detected chapter headings.
 */
export function buildExtractiveQuickSummary(
  filename: string,
  pages: ExtractedPageRow[],
  detectedChapters: DetectedChapter[],
  maxWords = 135
): string {
  const ordered = [...pages].sort((a, b) => a.page_number - b.page_number)
  const cleanTitle = filename.replace(/\.pdf$/i, '').replace(/[_-]+/g, ' ').trim()
  const parts: string[] = [`${cleanTitle} (${ordered.length} extracted page${ordered.length === 1 ? '' : 's'}).`]

  const chapterTitles = detectedChapters
    .slice(0, 6)
    .map((c) => c.title.replace(/\s+/g, ' ').trim())
    .filter(Boolean)

  if (chapterTitles.length > 0) {
    parts.push(`Detected sections include: ${chapterTitles.join('; ')}.`)
  }

  const seenSentences = new Set<string>()
  let wordCount = parts.join(' ').split(/\s+/).length

  for (const page of ordered.slice(0, 12)) {
    const text = (page.extracted_text || '').replace(/\s+/g, ' ').trim()
    if (text.length < 40) continue
    const sentences = text.split(/(?<=[.!?])\s+/)
    for (const rawSentence of sentences) {
      const s = rawSentence.trim()
      if (s.length < 45 || s.length > 260) continue
      if (/copyright|all rights reserved|isbn|printed in|table of contents/i.test(s)) continue
      const key = s.toLowerCase().slice(0, 50)
      if (seenSentences.has(key)) continue
      seenSentences.add(key)

      const sWords = s.split(/\s+/).length
      if (wordCount + sWords > maxWords) break
      parts.push(s)
      wordCount += sWords
    }
    if (wordCount >= maxWords - 15) break
  }

  return parts.join(' ').trim()
}
