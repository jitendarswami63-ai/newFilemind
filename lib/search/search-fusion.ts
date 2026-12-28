import type { TelemetryContext } from '@/lib/ai/providers/types'
import {
  extractBestSupportingExcerpt,
  type ChunkPageSpan,
  type HighlightMode,
  type NormalizedBBox,
} from '../ai/source-location.ts'

export interface SearchResultItem {
  document_id: string
  filename: string
  doc_category?: string
  chunk_id: string
  page_start: number
  page_end: number
  matching_pages: number[]
  snippet: string
  score: number
  content?: string
  original_page_number?: number
  original_page_index?: number
  start_char_offset?: number | null
  end_char_offset?: number | null
  block_id?: string | null
  source_locations?: ChunkPageSpan[]
  bounding_boxes?: NormalizedBBox[]
  extraction_method?: string | null
  match_mode?: HighlightMode
  excerpt?: string
}

export interface HybridSearchOptions {
  limit?: number
  documentId?: string
  userId?: string
  minSimilarity?: number
  deduplicateByDocument?: boolean
  enableSemantic?: boolean
  apiKey?: string
  explicitPageNumber?: number | null
  telemetry?: TelemetryContext
}

export interface SemanticCandidate {
  chunk_id: string
  document_id: string
  filename: string
  doc_category?: string
  page_start: number
  page_end: number
  chunk_index?: number
  content: string
  similarity: number
  original_page_number?: number
  original_page_index?: number
  start_char_offset?: number | null
  end_char_offset?: number | null
  block_id?: string | null
  source_locations?: ChunkPageSpan[]
  bounding_boxes?: NormalizedBBox[]
  extraction_method?: string | null
}

export interface LexicalCandidate {
  chunk_id: string
  document_id: string
  filename: string
  doc_category?: string
  page_start: number
  page_end: number
  chunk_index?: number
  content: string
  rank_score?: number
  is_exact_match?: boolean
  original_page_number?: number
  original_page_index?: number
  start_char_offset?: number | null
  end_char_offset?: number | null
  block_id?: string | null
  source_locations?: ChunkPageSpan[]
  bounding_boxes?: NormalizedBBox[]
  extraction_method?: string | null
}

export const DEFAULT_SEMANTIC_SIMILARITY_THRESHOLD = 0.65
export const NVIDIA_SEMANTIC_SIMILARITY_THRESHOLD = 0.32
export const NVIDIA_RELAXED_SIMILARITY_THRESHOLD = 0.24
export const RRF_K = 60
export const CANDIDATE_LIMIT = 30
export const DEFAULT_RESULT_LIMIT = 20
export const MAX_SNIPPET_LENGTH = 750
export const MAX_COALESCED_SNIPPET_LENGTH = 1000
export const EXACT_MATCH_BOOST = 0.05

export function extractIdentifiers(query: string): string[] {
  const matches = query.match(/\b([A-Za-z0-9-_]{4,})\b/g) || []
  return Array.from(new Set(matches.map((m) => m.trim()).filter((m) => m.length >= 4)))
}

const VIDEO_EXTENSION_REGEX = /\.(mp4|mov|avi|mkv|webm|flv|wmv|m4v|3gp|mpeg|mpg)$/i
const VIDEO_QUERY_TOKEN_REGEX =
  /(?<![\p{L}\p{N}])(videos?|vedios?|mp4|mkv|webm|flv|wmv|m4v)(?![\p{L}\p{N}])|\.(?:mov|avi|3gp|mpe?g)(?![\p{L}\p{N}])/iu

/**
 * Returns true if the document is a video media asset (excluded from text search & Ask AI).
 */
export function isVideoDocument(
  docCategory?: string | null,
  filename?: string | null
): boolean {
  if ((docCategory || '').trim().toLowerCase() === 'video') {
    return true
  }
  return VIDEO_EXTENSION_REGEX.test((filename || '').trim())
}

/**
 * Returns true when the user is searching or asking for a video / video file.
 */
export function isVideoSearchQuery(query: string): boolean {
  const clean = (query || '').trim()
  if (!clean) return false
  return VIDEO_QUERY_TOKEN_REGEX.test(clean)
}

function escapeRegExp(str: string): string {
  return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/**
 * Checks whether `token` appears in `text` on true token boundaries
 * (preventing substring false positives like matching "dance" inside "attendance").
 */
export function containsWholeToken(text: string, token: string): boolean {
  const clean = (token || '').trim()
  if (!text || !clean) return false

  try {
    const pattern = new RegExp(
      `(?<![\\p{L}\\p{N}])${escapeRegExp(clean)}(?![\\p{L}\\p{N}])`,
      'iu'
    )
    return pattern.test(text)
  } catch {
    return text.toLowerCase().includes(clean.toLowerCase())
  }
}

function findWholeTokenIndex(text: string, token: string): number {
  const clean = (token || '').trim()
  if (!text || !clean) return -1

  try {
    const pattern = new RegExp(
      `(?<![\\p{L}\\p{N}])${escapeRegExp(clean)}(?![\\p{L}\\p{N}])`,
      'iu'
    )
    const match = pattern.exec(text)
    return match ? match.index : -1
  } catch {
    return text.toLowerCase().indexOf(clean.toLowerCase())
  }
}

export function createBoundedSnippet(
  content: string,
  query: string,
  maxLength: number = MAX_SNIPPET_LENGTH
): string {
  if (!content) return ''
  const trimmed = content.trim()

  if (trimmed.length <= maxLength) {
    return trimmed
  }

  let matchIndex = findWholeTokenIndex(trimmed, query.trim())

  if (matchIndex === -1) {
    const identifiers = extractIdentifiers(query)
    for (const id of identifiers) {
      matchIndex = findWholeTokenIndex(trimmed, id)
      if (matchIndex !== -1) break
    }
  }

  if (matchIndex === -1 || matchIndex < 100) {
    return trimmed.slice(0, maxLength).trim() + '...'
  }

  const start = Math.max(0, matchIndex - 150)
  const end = Math.min(trimmed.length, start + maxLength)
  const prefix = start > 0 ? '...' : ''
  const suffix = end < trimmed.length ? '...' : ''

  return `${prefix}${trimmed.slice(start, end).trim()}${suffix}`
}

export function fuseAndFilterSearchResults(
  semanticCandidates: SemanticCandidate[] = [],
  lexicalCandidates: LexicalCandidate[] = [],
  query: string,
  options: HybridSearchOptions = {}
): SearchResultItem[] {
  const cleanQuery = query.trim()
  if (!cleanQuery || isVideoSearchQuery(cleanQuery)) {
    return []
  }

  const eligibleSemantic = semanticCandidates.filter(
    (item) => !isVideoDocument(item.doc_category, item.filename)
  )
  const eligibleLexical = lexicalCandidates.filter(
    (item) => !isVideoDocument(item.doc_category, item.filename)
  )

  const resultLimit = Math.min(options.limit ?? DEFAULT_RESULT_LIMIT, 50)
  const minSimilarity =
    options.minSimilarity !== undefined
      ? options.minSimilarity
      : DEFAULT_SEMANTIC_SIMILARITY_THRESHOLD

  const identifiers = extractIdentifiers(cleanQuery)

  interface ChunkMeta {
    chunk_id: string
    document_id: string
    filename: string
    doc_category?: string
    page_start: number
    page_end: number
    content: string
    semanticRank: number | null
    lexicalRank: number | null
    isExactMatch: boolean
    similarity: number | null
    original_page_number?: number
    original_page_index?: number
    start_char_offset?: number | null
    end_char_offset?: number | null
    block_id?: string | null
    source_locations?: ChunkPageSpan[]
    bounding_boxes?: NormalizedBBox[]
    extraction_method?: string | null
  }

  const chunkMap = new Map<string, ChunkMeta>()

  const sortedSemantic = [...eligibleSemantic].sort(
    (a, b) => (b.similarity ?? 0) - (a.similarity ?? 0)
  )
  sortedSemantic.forEach((item, index) => {
    const rank = index + 1
    const existing = chunkMap.get(item.chunk_id)
    if (existing) {
      existing.semanticRank = rank
      existing.similarity = item.similarity
    } else {
      chunkMap.set(item.chunk_id, {
        chunk_id: item.chunk_id,
        document_id: item.document_id,
        filename: item.filename,
        doc_category: item.doc_category,
        page_start: item.page_start,
        page_end: item.page_end,
        content: item.content,
        semanticRank: rank,
        lexicalRank: null,
        isExactMatch: false,
        similarity: typeof item.similarity === 'number' ? item.similarity : null,
        original_page_number: item.original_page_number ?? item.page_start,
        original_page_index: item.original_page_index ?? Math.max(0, item.page_start - 1),
        start_char_offset: item.start_char_offset ?? null,
        end_char_offset: item.end_char_offset ?? null,
        block_id: item.block_id ?? null,
        source_locations: Array.isArray(item.source_locations) ? item.source_locations : undefined,
        bounding_boxes: Array.isArray(item.bounding_boxes) ? item.bounding_boxes : undefined,
        extraction_method: item.extraction_method ?? null,
      })
    }
  })

  const sortedLexical = [...eligibleLexical].sort(
    (a, b) => (b.rank_score ?? 0) - (a.rank_score ?? 0)
  )
  sortedLexical.forEach((item, index) => {
    const rank = index + 1
    const existing = chunkMap.get(item.chunk_id)
    if (existing) {
      existing.lexicalRank = rank
      if (item.is_exact_match) existing.isExactMatch = true
      if (!existing.block_id && item.block_id) existing.block_id = item.block_id
      if ((!existing.source_locations || existing.source_locations.length === 0) && item.source_locations) {
        existing.source_locations = item.source_locations
      }
      if ((!existing.bounding_boxes || existing.bounding_boxes.length === 0) && item.bounding_boxes) {
        existing.bounding_boxes = item.bounding_boxes
      }
    } else {
      chunkMap.set(item.chunk_id, {
        chunk_id: item.chunk_id,
        document_id: item.document_id,
        filename: item.filename,
        doc_category: item.doc_category,
        page_start: item.page_start,
        page_end: item.page_end,
        content: item.content,
        semanticRank: null,
        lexicalRank: rank,
        isExactMatch: Boolean(item.is_exact_match),
        similarity: null,
        original_page_number: item.original_page_number ?? item.page_start,
        original_page_index: item.original_page_index ?? Math.max(0, item.page_start - 1),
        start_char_offset: item.start_char_offset ?? null,
        end_char_offset: item.end_char_offset ?? null,
        block_id: item.block_id ?? null,
        source_locations: Array.isArray(item.source_locations) ? item.source_locations : undefined,
        bounding_boxes: Array.isArray(item.bounding_boxes) ? item.bounding_boxes : undefined,
        extraction_method: item.extraction_method ?? null,
      })
    }
  })

  for (const item of Array.from(chunkMap.values())) {
    if (containsWholeToken(item.content, cleanQuery)) {
      item.isExactMatch = true
    } else {
      for (const id of identifiers) {
        if (containsWholeToken(item.content, id)) {
          item.isExactMatch = true
          break
        }
      }
    }
  }

  interface InternalScoredChunk {
    document_id: string
    filename: string
    doc_category?: string
    chunk_id: string
    page_start: number
    page_end: number
    content: string
    score: number
    rrfScore: number
    original_page_number?: number
    original_page_index?: number
    start_char_offset?: number | null
    end_char_offset?: number | null
    block_id?: string | null
    source_locations?: ChunkPageSpan[]
    bounding_boxes?: NormalizedBBox[]
    extraction_method?: string | null
    match_mode: HighlightMode
    excerpt: string
  }

  const scoredChunks: InternalScoredChunk[] = []
  let semanticOnlyRejectedCount = 0

  for (const item of Array.from(chunkMap.values())) {
    const isKeywordMatch = item.lexicalRank !== null || item.isExactMatch
    const isSemanticOnly = item.semanticRank !== null && !isKeywordMatch

    if (isSemanticOnly) {
      const sim = typeof item.similarity === 'number' ? item.similarity : 0
      if (sim < minSimilarity) {
        semanticOnlyRejectedCount++
        continue
      }
    }

    let score = 0

    if (item.semanticRank !== null) {
      score += 1 / (RRF_K + item.semanticRank)
    }

    if (item.lexicalRank !== null) {
      score += 1 / (RRF_K + item.lexicalRank)
    }

    if (item.isExactMatch) {
      score += EXACT_MATCH_BOOST
    }

    const matchMode: HighlightMode = isSemanticOnly
      ? 'semantic'
      : item.semanticRank !== null && item.lexicalRank !== null
        ? 'hybrid'
        : 'keyword'

    const bestExcerpt = extractBestSupportingExcerpt(cleanQuery, item.content, { maxLength: 380 }).excerpt

    scoredChunks.push({
      document_id: item.document_id,
      filename: item.filename,
      doc_category: item.doc_category,
      chunk_id: item.chunk_id,
      page_start: item.page_start,
      page_end: item.page_end,
      content: item.content,
      score: Number(score.toFixed(6)),
      rrfScore: score,
      original_page_number: item.original_page_number ?? item.page_start,
      original_page_index: item.original_page_index ?? Math.max(0, item.page_start - 1),
      start_char_offset: item.start_char_offset ?? null,
      end_char_offset: item.end_char_offset ?? null,
      block_id: item.block_id ?? null,
      source_locations: item.source_locations,
      bounding_boxes: item.bounding_boxes,
      extraction_method: item.extraction_method ?? null,
      match_mode: matchMode,
      excerpt: bestExcerpt,
    })
  }

  const rawSimilarities = eligibleSemantic
    .map((c) => c.similarity)
    .filter((s): s is number => typeof s === 'number')
  const minRawSimilarity = rawSimilarities.length ? Math.min(...rawSimilarities) : null
  const maxRawSimilarity = rawSimilarities.length ? Math.max(...rawSimilarities) : null

  if (options.deduplicateByDocument === false) {
    scoredChunks.sort((a, b) => b.score - a.score)
    const passageResults: SearchResultItem[] = scoredChunks.slice(0, resultLimit).map((c) => ({
      document_id: c.document_id,
      filename: c.filename,
      doc_category: c.doc_category,
      chunk_id: c.chunk_id,
      page_start: c.page_start,
      page_end: c.page_end,
      matching_pages: [c.page_start],
      snippet: createBoundedSnippet(c.content, cleanQuery, MAX_SNIPPET_LENGTH),
      score: c.score,
      content: c.content,
      original_page_number: c.original_page_number,
      original_page_index: c.original_page_index,
      start_char_offset: c.start_char_offset,
      end_char_offset: c.end_char_offset,
      block_id: c.block_id,
      source_locations: c.source_locations,
      bounding_boxes: c.bounding_boxes,
      extraction_method: c.extraction_method,
      match_mode: c.match_mode,
      excerpt: c.excerpt,
    }))

    console.log(
      `[Search Diagnostic] query="${cleanQuery}" (Passage Mode) effectiveThreshold=${minSimilarity} semanticCandidates=${eligibleSemantic.length} lexicalCandidates=${eligibleLexical.length} minRawSimilarity=${minRawSimilarity !== null ? minRawSimilarity.toFixed(4) : 'none'} maxRawSimilarity=${maxRawSimilarity !== null ? maxRawSimilarity.toFixed(4) : 'none'} semanticOnlyRejected=${semanticOnlyRejectedCount} finalPassages=${passageResults.length}`
    )
    return passageResults
  }

  const docChunksMap = new Map<string, InternalScoredChunk[]>()
  for (const item of scoredChunks) {
    const list = docChunksMap.get(item.document_id) || []
    list.push(item)
    docChunksMap.set(item.document_id, list)
  }

  const documentResults: SearchResultItem[] = []

  for (const [, chunks] of Array.from(docChunksMap.entries())) {
    chunks.sort((a, b) => b.rrfScore - a.rrfScore)
    const primary = chunks[0]

    const pageSet = new Set<number>()
    for (const c of chunks) {
      for (let p = c.page_start; p <= c.page_end; p++) {
        pageSet.add(p)
      }
    }
    const matchingPages = Array.from(pageSet).sort((a, b) => a - b)

    let coalescedSnippet = createBoundedSnippet(primary.content, cleanQuery, MAX_SNIPPET_LENGTH)

    if (chunks.length > 1) {
      for (let i = 1; i < chunks.length; i++) {
        const sec = chunks[i]
        const secSnippet = createBoundedSnippet(sec.content, cleanQuery, 250)
        if (
          secSnippet &&
          !coalescedSnippet.toLowerCase().includes(secSnippet.slice(0, 40).toLowerCase()) &&
          coalescedSnippet.length + secSnippet.length + 15 <= MAX_COALESCED_SNIPPET_LENGTH
        ) {
          coalescedSnippet += ` ... [p.${sec.page_start}] ${secSnippet}`
        }
        if (coalescedSnippet.length >= MAX_COALESCED_SNIPPET_LENGTH - 100) break
      }
    }

    if (coalescedSnippet.length > MAX_COALESCED_SNIPPET_LENGTH) {
      coalescedSnippet = coalescedSnippet.slice(0, MAX_COALESCED_SNIPPET_LENGTH).trim() + '...'
    }

    documentResults.push({
      document_id: primary.document_id,
      filename: primary.filename,
      doc_category: primary.doc_category,
      chunk_id: primary.chunk_id,
      page_start: primary.page_start,
      page_end: primary.page_end,
      matching_pages: matchingPages,
      snippet: coalescedSnippet,
      score: primary.score,
      content: primary.content,
      original_page_number: primary.original_page_number,
      original_page_index: primary.original_page_index,
      start_char_offset: primary.start_char_offset,
      end_char_offset: primary.end_char_offset,
      block_id: primary.block_id,
      source_locations: primary.source_locations,
      bounding_boxes: primary.bounding_boxes,
      extraction_method: primary.extraction_method,
      match_mode: primary.match_mode,
      excerpt: primary.excerpt,
    })
  }

  documentResults.sort((a, b) => b.score - a.score)

  console.log(
    `[Search Diagnostic] query="${cleanQuery}" effectiveThreshold=${minSimilarity} semanticCandidates=${eligibleSemantic.length} lexicalCandidates=${eligibleLexical.length} minRawSimilarity=${minRawSimilarity !== null ? minRawSimilarity.toFixed(4) : 'none'} maxRawSimilarity=${maxRawSimilarity !== null ? maxRawSimilarity.toFixed(4) : 'none'} semanticOnlyRejected=${semanticOnlyRejectedCount} finalDocumentResults=${documentResults.length}`
  )

  return documentResults.slice(0, resultLimit)
}
