/**
 * Pure TypeScript source-location, normalized-offset mapping, and
 * evidence-passage extraction utilities for FileMind (#10 AI Source Highlighting).
 *
 * Intentionally free of 'server-only', DOM globals, and runtime '@/*' path
 * aliases so both Next.js client/server code and Node.js test suites import
 * this single authoritative module.
 */

export interface NormalizedBBox {
  page_number: number
  page_index: number
  /** Normalized left coordinate in [0, 1] from top-left origin */
  x: number
  /** Normalized top coordinate in [0, 1] from top-left origin */
  y: number
  /** Normalized width in (0, 1] */
  w: number
  /** Normalized height in (0, 1] */
  h: number
}

export interface PageTextBlock {
  block_id: string
  text: string
  start_char_offset: number
  end_char_offset: number
  bboxes: NormalizedBBox[]
}

export interface ChunkPageSpan {
  page_number: number
  page_index: number
  start_char_offset: number
  end_char_offset: number
  block_ids: string[]
  exact_text: string
  bboxes?: NormalizedBBox[]
}

export type HighlightMode = 'keyword' | 'semantic' | 'citation' | 'hybrid'

export interface EvidenceHighlightTarget {
  id: string
  documentId: string
  chunkId?: string
  citationId?: string
  pageNumber: number
  originalPageIndex: number
  mode: HighlightMode
  label: string
  excerpt: string
  terms: string[]
  startCharOffset?: number | null
  endCharOffset?: number | null
  blockId?: string | null
  bboxes?: NormalizedBBox[]
  sourceLocations?: ChunkPageSpan[]
  extractionMethod?: string | null
  mappingAvailable: boolean
  fallbackReason?: string | null
}

export interface NormalizedOffsetMap {
  raw: string
  normalized: string
  normalizedLower: string
  /** For each index i in normalized, start index (inclusive) in raw */
  origStarts: number[]
  /** For each index i in normalized, end index (exclusive) in raw */
  origEnds: number[]
}

export interface RawCharRange {
  start: number
  end: number
  score: number
  matchedText?: string
}

const LIGATURE_MAP: Record<string, string> = {
  '\uFB00': 'ff',
  '\uFB01': 'fi',
  '\uFB02': 'fl',
  '\uFB03': 'ffi',
  '\uFB04': 'ffl',
  '\uFB05': 'st',
  '\uFB06': 'st',
}

const STOP_WORDS = new Set([
  'a', 'an', 'and', 'are', 'as', 'at', 'be', 'been', 'being', 'but', 'by',
  'can', 'could', 'did', 'do', 'does', 'for', 'from', 'had', 'has', 'have',
  'he', 'her', 'here', 'hers', 'him', 'his', 'how', 'i', 'if', 'in', 'into',
  'is', 'it', 'its', 'may', 'might', 'more', 'most', 'must', 'no', 'not',
  'of', 'on', 'or', 'our', 'ours', 'out', 'shall', 'she', 'should', 'so',
  'some', 'such', 'than', 'that', 'the', 'their', 'theirs', 'them', 'then',
  'there', 'these', 'they', 'this', 'those', 'to', 'up', 'was', 'we', 'were',
  'what', 'when', 'where', 'which', 'while', 'who', 'will', 'with', 'would',
])

function isWhitespaceChar(ch: string): boolean {
  return (
    ch === ' ' ||
    ch === '\t' ||
    ch === '\n' ||
    ch === '\r' ||
    ch === '\v' ||
    ch === '\f' ||
    ch === '\u00A0' ||
    ch === '\u1680' ||
    (ch >= '\u2000' && ch <= '\u200A') ||
    ch === '\u2028' ||
    ch === '\u2029' ||
    ch === '\u202F' ||
    ch === '\u205F' ||
    ch === '\u3000'
  )
}

function isInvisibleFormatChar(ch: string): boolean {
  return (
    ch === '\u00AD' ||
    ch === '\u200B' ||
    ch === '\u200C' ||
    ch === '\u200D' ||
    ch === '\uFEFF'
  )
}

function isWordAscii(ch: string): boolean {
  const code = ch.charCodeAt(0)
  return (
    (code >= 48 && code <= 57) ||
    (code >= 65 && code <= 90) ||
    (code >= 97 && code <= 122)
  )
}

function normalizeSingleChar(ch: string): string {
  if (ch in LIGATURE_MAP) return LIGATURE_MAP[ch]
  if (ch === '\u2018' || ch === '\u2019' || ch === '\u2032') return "'"
  if (ch === '\u201C' || ch === '\u201D' || ch === '\u2033') return '"'
  if (ch === '\u2013' || ch === '\u2014' || ch === '\u2212') return '-'
  return ch
}

/**
 * Normalizes arbitrary PDF / extracted text while preserving an O(1) index map
 * back to exact [start, end) character offsets in the original raw string.
 */
export function normalizeTextWithOffsetMap(raw: string): NormalizedOffsetMap {
  if (!raw) {
    return { raw: '', normalized: '', normalizedLower: '', origStarts: [], origEnds: [] }
  }

  const chars: string[] = []
  const origStarts: number[] = []
  const origEnds: number[] = []
  let pendingSpaceStart = -1
  let pendingSpaceEnd = -1

  let i = 0
  while (i < raw.length) {
    const ch = raw[i]

    if (isInvisibleFormatChar(ch)) {
      i++
      continue
    }

    // De-hyphenate wrapped words at line breaks: e.g. "com-\npliance" -> "compliance"
    if (
      ch === '-' &&
      i > 0 &&
      isWordAscii(raw[i - 1]) &&
      (raw[i + 1] === '\n' || raw[i + 1] === '\r')
    ) {
      let lookahead = i + 1
      while (lookahead < raw.length && isWhitespaceChar(raw[lookahead])) {
        lookahead++
      }
      if (lookahead < raw.length && isWordAscii(raw[lookahead])) {
        i = lookahead
        continue
      }
    }

    if (isWhitespaceChar(ch)) {
      if (chars.length > 0) {
        if (pendingSpaceStart === -1) pendingSpaceStart = i
        pendingSpaceEnd = i + 1
      }
      i++
      continue
    }

    if (pendingSpaceStart !== -1 && chars.length > 0) {
      chars.push(' ')
      origStarts.push(pendingSpaceStart)
      origEnds.push(pendingSpaceEnd)
      pendingSpaceStart = -1
      pendingSpaceEnd = -1
    }

    const mapped = normalizeSingleChar(ch)
    for (let k = 0; k < mapped.length; k++) {
      chars.push(mapped[k])
      origStarts.push(i)
      origEnds.push(i + 1)
    }
    i++
  }

  const normalized = chars.join('')
  return {
    raw,
    normalized,
    normalizedLower: normalized.toLowerCase(),
    origStarts,
    origEnds,
  }
}

export function normalizePlainText(raw: string): string {
  return normalizeTextWithOffsetMap(raw).normalized
}

function mapNormalizedSpanToRaw(
  map: NormalizedOffsetMap,
  normStart: number,
  normEnd: number,
  score: number
): RawCharRange | null {
  if (normStart < 0 || normEnd <= normStart || normEnd > map.origEnds.length) {
    return null
  }
  const start = map.origStarts[normStart]
  const end = map.origEnds[normEnd - 1]
  if (start === undefined || end === undefined || end <= start) return null
  return {
    start,
    end,
    score,
    matchedText: map.raw.slice(start, end),
  }
}

function dedupeAndSortRanges(ranges: RawCharRange[]): RawCharRange[] {
  if (ranges.length <= 1) return ranges
  const sorted = [...ranges].sort((a, b) => a.start - b.start || b.score - a.score || b.end - a.end)
  const merged: RawCharRange[] = []
  for (const r of sorted) {
    const prev = merged[merged.length - 1]
    if (!prev || r.start >= prev.end) {
      merged.push({ ...r })
      continue
    }
    // Overlapping ranges: merge when scores agree cleanly or keep higher score
    const overlap = Math.min(prev.end, r.end) - r.start
    const minLen = Math.min(prev.end - prev.start, r.end - r.start)
    if (overlap >= minLen * 0.5) {
      if (r.score > prev.score || (r.score === prev.score && r.end - r.start > prev.end - prev.start)) {
        merged[merged.length - 1] = { ...r }
      }
    } else {
      prev.end = Math.max(prev.end, r.end)
      prev.score = Math.max(prev.score, r.score)
    }
  }
  return merged
}

/**
 * Finds all non-overlapping normalized exact matches of `needle` inside `haystackMap`.
 */
export function findAllNormalizedMatches(
  haystackMap: NormalizedOffsetMap,
  needle: string,
  score = 1
): RawCharRange[] {
  const normNeedle = normalizePlainText(needle).toLowerCase()
  if (!normNeedle || normNeedle.length < 2 || !haystackMap.normalizedLower) return []

  const results: RawCharRange[] = []
  let idx = 0
  while (idx <= haystackMap.normalizedLower.length - normNeedle.length) {
    const found = haystackMap.normalizedLower.indexOf(normNeedle, idx)
    if (found === -1) break
    const mapped = mapNormalizedSpanToRaw(haystackMap, found, found + normNeedle.length, score)
    if (mapped) results.push(mapped)
    idx = found + normNeedle.length
  }
  return results
}

function splitPassageIntoClauses(text: string): string[] {
  const norm = normalizePlainText(text)
  if (!norm) return []

  // Split first by sentence boundaries or explicit line/semicolon/bullet breaks
  const rawClauses = text
    .split(/(?<=[.!?])\s+|\r?\n+|;\s+|\s+\|\s+/)
    .map((c) => normalizePlainText(c))
    .filter((c) => c.length >= 22 && c.split(' ').length >= 3)

  if (rawClauses.length > 0) return rawClauses

  // Fallback sliding slices for dense prose without punctuation
  const words = norm.split(' ')
  if (words.length <= 6) return [norm]
  const slices: string[] = []
  for (let i = 0; i < words.length; i += 6) {
    const chunk = words.slice(i, i + 10).join(' ')
    if (chunk.length >= 20) slices.push(chunk)
  }
  return slices
}

/**
 * Finds the best matching raw character ranges in `pageText` for a multi-word passage.
 * Supports repeated phrases (using `preferredCharOffset`), multi-line spans, PDF soft-hyphens,
 * ligatures, and multi-clause passages — never fabricating coordinates when no grounded match exists.
 */
export function findBestPassageRanges(
  pageText: string,
  passageText: string,
  preferredCharOffset?: number | null
): { ranges: RawCharRange[]; confidence: number; exactMatchCount: number } {
  const haystackMap = normalizeTextWithOffsetMap(pageText)
  const normPassage = normalizePlainText(passageText)
  if (!haystackMap.normalizedLower || !normPassage || normPassage.length < 2) {
    return { ranges: [], confidence: 0, exactMatchCount: 0 }
  }

  // Strip surrounding ellipsis markers if passage came from a truncated snippet
  const cleanedPassage = normPassage.replace(/^(?:\.{3}|…)\s*/, '').replace(/\s*(?:\.{3}|…)$/, '').trim()
  if (!cleanedPassage || cleanedPassage.length < 2) {
    return { ranges: [], confidence: 0, exactMatchCount: 0 }
  }

  // 1. Direct normalized substring match(es)
  const exactMatches = findAllNormalizedMatches(haystackMap, cleanedPassage, 1.0)
  if (exactMatches.length > 0) {
    if (preferredCharOffset !== undefined && preferredCharOffset !== null && exactMatches.length > 1) {
      const sortedByProximity = [...exactMatches].sort((a, b) => {
        const distA = Math.abs(a.start - preferredCharOffset)
        const distB = Math.abs(b.start - preferredCharOffset)
        return distA - distB
      })
      return {
        ranges: [sortedByProximity[0]],
        confidence: 1.0,
        exactMatchCount: exactMatches.length,
      }
    }
    return {
      ranges: [exactMatches[0]],
      confidence: 1.0,
      exactMatchCount: exactMatches.length,
    }
  }

  // 2. Hyphen-tolerant normalized fallback (handles wrapped or space-split hyphens in tables/columns)
  const normNoHyphenNeedle = cleanedPassage.replace(/-/g, ' ')
  if (normNoHyphenNeedle !== cleanedPassage) {
    const relaxedHaystack = normalizeTextWithOffsetMap(pageText.replace(/-(?=\S)/g, ' '))
    const relaxedMatches = findAllNormalizedMatches(relaxedHaystack, normNoHyphenNeedle, 0.92)
    if (relaxedMatches.length > 0) {
      const picked =
        preferredCharOffset != null && relaxedMatches.length > 1
          ? [...relaxedMatches].sort((a, b) => Math.abs(a.start - preferredCharOffset) - Math.abs(b.start - preferredCharOffset))[0]
          : relaxedMatches[0]
      return { ranges: [picked], confidence: 0.92, exactMatchCount: relaxedMatches.length }
    }
  }

  // 3. Multi-clause matching (supports multi-line / cross-column passages with minor PDF header/footer noise)
  const clauses = splitPassageIntoClauses(cleanedPassage)
  const clauseRanges: RawCharRange[] = []
  let matchedChars = 0

  for (const clause of clauses) {
    const matches = findAllNormalizedMatches(haystackMap, clause, 0.85)
    if (matches.length > 0) {
      const chosen =
        preferredCharOffset != null && matches.length > 1
          ? [...matches].sort((a, b) => Math.abs(a.start - preferredCharOffset) - Math.abs(b.start - preferredCharOffset))[0]
          : matches[0]
      clauseRanges.push(chosen)
      matchedChars += clause.length
    }
  }

  const coverageRatio = cleanedPassage.length > 0 ? matchedChars / cleanedPassage.length : 0
  if (clauseRanges.length > 0 && (coverageRatio >= 0.42 || matchedChars >= 36)) {
    return {
      ranges: dedupeAndSortRanges(clauseRanges),
      confidence: Math.min(0.9, Math.max(0.55, coverageRatio)),
      exactMatchCount: clauseRanges.length,
    }
  }

  // 4. Anchor-head to anchor-tail bounded span bridge (handles small middle extraction variance)
  const lowerNeedle = cleanedPassage.toLowerCase()
  if (lowerNeedle.length >= 60) {
    const headLen = Math.min(36, Math.floor(lowerNeedle.length * 0.28))
    const tailLen = Math.min(36, Math.floor(lowerNeedle.length * 0.28))
    const headStr = lowerNeedle.slice(0, headLen).trim()
    const tailStr = lowerNeedle.slice(lowerNeedle.length - tailLen).trim()

    if (headStr.length >= 18 && tailStr.length >= 18) {
      const hayLower = haystackMap.normalizedLower
      let hIdx = hayLower.indexOf(headStr)
      const bridged: RawCharRange[] = []
      while (hIdx !== -1) {
        const minTailStart = hIdx + Math.max(10, Math.floor(lowerNeedle.length * 0.45) - tailStr.length)
        const maxSearchEnd = Math.min(
          hayLower.length,
          hIdx + Math.min(2600, Math.ceil(lowerNeedle.length * 2.2) + 80)
        )
        const sliceAfter = hayLower.slice(minTailStart, maxSearchEnd)
        const relTailIdx = sliceAfter.indexOf(tailStr)
        if (relTailIdx !== -1) {
          const normEnd = minTailStart + relTailIdx + tailStr.length
          const mapped = mapNormalizedSpanToRaw(haystackMap, hIdx, normEnd, 0.78)
          if (mapped) bridged.push(mapped)
        }
        hIdx = hayLower.indexOf(headStr, hIdx + headStr.length)
      }

      if (bridged.length > 0) {
        const chosen =
          preferredCharOffset != null && bridged.length > 1
            ? [...bridged].sort((a, b) => Math.abs(a.start - preferredCharOffset) - Math.abs(b.start - preferredCharOffset))[0]
            : bridged[0]
        return { ranges: [chosen], confidence: 0.78, exactMatchCount: bridged.length }
      }
    }
  }

  return { ranges: [], confidence: 0, exactMatchCount: 0 }
}

/**
 * Extracts quoted phrases and searchable tokens from a user search query.
 */
export function extractSearchTerms(query: string): { phrases: string[]; tokens: string[] } {
  const cleaned = normalizePlainText(query)
  if (!cleaned) return { phrases: [], tokens: [] }

  const phrases: string[] = []
  const quoteRegex = /"([^"]+)"/g
  let qMatch: RegExpExecArray | null
  let remainder = cleaned

  while ((qMatch = quoteRegex.exec(cleaned)) !== null) {
    const phrase = normalizePlainText(qMatch[1])
    if (phrase.length >= 2) phrases.push(phrase)
    remainder = remainder.replace(qMatch[0], ' ')
  }

  const rawWords = remainder
    .split(/\s+/)
    .map((w) => w.replace(/^[^A-Za-z0-9$%]+|[^A-Za-z0-9%]+$/g, ''))
    .filter((w) => w.length >= 2)

  const meaningfulWords = rawWords.filter((w) => !STOP_WORDS.has(w.toLowerCase()))
  const selectedWords = meaningfulWords.length > 0 ? meaningfulWords : rawWords

  // If unquoted multi-word query looks like an exact phrase search too, try full query as phrase first
  if (phrases.length === 0 && rawWords.length >= 2) {
    phrases.push(cleaned)
  }

  const seenTokens = new Set<string>()
  const tokens: string[] = []
  for (const w of selectedWords) {
    const low = w.toLowerCase()
    if (!seenTokens.has(low)) {
      seenTokens.add(low)
      tokens.push(w)
    }
  }

  return { phrases, tokens }
}

function isWordBoundaryAt(str: string, index: number, isStart: boolean): boolean {
  if (isStart) {
    return index === 0 || !/[a-z0-9]/i.test(str[index - 1])
  }
  return index >= str.length || !/[a-z0-9]/i.test(str[index])
}

/**
 * Finds exact keyword / phrase match ranges inside `pageText` for Hybrid / Keyword Search.
 */
export function findKeywordMatchRanges(
  pageText: string,
  query: string,
  limitPerPage = 40
): RawCharRange[] {
  const haystackMap = normalizeTextWithOffsetMap(pageText)
  if (!haystackMap.normalizedLower) return []

  const { phrases, tokens } = extractSearchTerms(query)
  const ranges: RawCharRange[] = []

  // Exact phrases get top score (1.0)
  for (const phrase of phrases) {
    const matches = findAllNormalizedMatches(haystackMap, phrase, 1.0)
    ranges.push(...matches)
  }

  // Meaningful keyword tokens get 0.75 (exact boundary) or 0.55 (prefix/substring if >= 4 chars)
  const hayLower = haystackMap.normalizedLower
  for (const tok of tokens) {
    const low = tok.toLowerCase()
    if (low.length < 2) continue
    let idx = 0
    while (idx <= hayLower.length - low.length) {
      const found = hayLower.indexOf(low, idx)
      if (found === -1) break
      const startOk = isWordBoundaryAt(hayLower, found, true)
      const endOk = isWordBoundaryAt(hayLower, found + low.length, false)

      if ((startOk && endOk) || low.length >= 4) {
        const mapped = mapNormalizedSpanToRaw(
          haystackMap,
          found,
          found + low.length,
          startOk && endOk ? 0.78 : 0.55
        )
        if (mapped) ranges.push(mapped)
      }
      idx = found + low.length
    }
  }

  return dedupeAndSortRanges(ranges).slice(0, limitPerPage)
}

function extractSignificantWords(text: string): { words: Set<string>; highSignalTokens: Set<string> } {
  const normalized = normalizePlainText(text).toLowerCase()
  const words = new Set<string>()
  const highSignalTokens = new Set<string>()

  for (const rawTok of normalized.split(/[^a-z0-9$.%-]+/)) {
    const tok = rawTok.replace(/^[^a-z0-9$]+|[^a-z0-9%]+$/g, '')
    if (!tok || tok.length < 2) continue
    if (!STOP_WORDS.has(tok)) words.add(tok)
    if (/\d/.test(tok) || tok.includes('$') || tok.includes('%') || tok.length >= 6) {
      highSignalTokens.add(tok)
    }
  }
  return { words, highSignalTokens }
}

/**
 * Selects the single highest-relevance sub-passage inside `chunkContent` that supports
 * a specific Ask AI claim sentence or search query, returning both the exact excerpt text
 * and its relative [startOffset, endOffset) inside `chunkContent`.
 */
export function extractBestSupportingExcerpt(
  claimOrQueryText: string,
  chunkContent: string,
  options?: { maxLength?: number }
): {
  excerpt: string
  localStartOffset: number
  localEndOffset: number
  matchScore: number
} {
  const maxLength = options?.maxLength ?? 340
  const trimmedChunk = chunkContent.trim()
  if (!trimmedChunk) {
    return { excerpt: '', localStartOffset: 0, localEndOffset: 0, matchScore: 0 }
  }

  // Split chunk into candidate sentences with exact character offsets inside chunkContent
  const sentenceRegex = /[^\n.!?]+(?:[.!?]+|\n|$)/g
  const candidates: Array<{ start: number; end: number; text: string }> = []
  let m: RegExpExecArray | null
  while ((m = sentenceRegex.exec(chunkContent)) !== null) {
    const rawSeg = m[0]
    const leadingWs = rawSeg.search(/\S/)
    if (leadingWs === -1) continue
    const trimmedSeg = rawSeg.trim()
    if (trimmedSeg.length < 8) continue
    const start = m.index + leadingWs
    const end = start + trimmedSeg.length
    candidates.push({ start, end, text: trimmedSeg })
  }

  if (candidates.length === 0) {
    const fallback = trimmedChunk.slice(0, maxLength)
    return { excerpt: fallback, localStartOffset: 0, localEndOffset: fallback.length, matchScore: 0.25 }
  }

  const { words: claimWords, highSignalTokens: claimSignals } = extractSignificantWords(claimOrQueryText)
  const claimLower = normalizePlainText(claimOrQueryText).toLowerCase()

  // Also test 2-sentence sliding windows for claims referencing adjacent lines
  const windows: Array<{ start: number; end: number; text: string }> = [...candidates]
  for (let i = 0; i < candidates.length - 1; i++) {
    const combinedLen = candidates[i + 1].end - candidates[i].start
    if (combinedLen <= maxLength) {
      windows.push({
        start: candidates[i].start,
        end: candidates[i + 1].end,
        text: chunkContent.slice(candidates[i].start, candidates[i + 1].end),
      })
    }
  }

  let best = windows[0]
  let bestScore = -1

  for (const win of windows) {
    const winNorm = normalizePlainText(win.text).toLowerCase()
    const { words: winWords, highSignalTokens: winSignals } = extractSignificantWords(win.text)

    let score = 0
    for (const cw of claimWords) {
      if (winWords.has(cw)) score += 1.0
    }
    for (const sig of claimSignals) {
      if (winSignals.has(sig) || winNorm.includes(sig)) score += 2.5
    }

    // Sub-phrase boost for 3-word sequences shared verbatim
    if (claimLower.length >= 16) {
      const claimWordList = claimLower.split(/\s+/).filter((w) => w.length >= 3)
      for (let wIdx = 0; wIdx <= claimWordList.length - 3; wIdx++) {
        const trigram = `${claimWordList[wIdx]} ${claimWordList[wIdx + 1]} ${claimWordList[wIdx + 2]}`
        if (winNorm.includes(trigram)) score += 4.0
      }
    }

    // Mild length regularizer: prefer focused evidence over overly bloated windows when tied
    if (win.text.length >= 30 && win.text.length <= maxLength) {
      score += 0.25
    } else if (win.text.length > maxLength) {
      score -= 0.2
    }

    if (score > bestScore) {
      bestScore = score
      best = win
    }
  }

  const boundedExcerpt =
    best.text.length > maxLength ? best.text.slice(0, maxLength).trimEnd() : best.text
  return {
    excerpt: boundedExcerpt,
    localStartOffset: best.start,
    localEndOffset: best.start + boundedExcerpt.length,
    matchScore: Math.max(0, bestScore),
  }
}

/**
 * Merges horizontally-adjacent bounding boxes on similar text baselines so multi-word
 * and multi-line OCR/native bounding boxes stay sharp and accurate.
 */
export function mergeBBoxesForOffsets(
  textBlocks: PageTextBlock[] | null | undefined,
  startOffset: number | null | undefined,
  endOffset: number | null | undefined
): NormalizedBBox[] {
  if (!textBlocks || textBlocks.length === 0) return []
  const rawBoxes: NormalizedBBox[] = []

  for (const block of textBlocks) {
    const overlaps =
      startOffset == null || endOffset == null
        ? true
        : block.end_char_offset > startOffset && block.start_char_offset < endOffset
    if (overlaps && Array.isArray(block.bboxes)) {
      for (const box of block.bboxes) {
        if (box.w > 0 && box.h > 0) rawBoxes.push(box)
      }
    }
  }

  if (rawBoxes.length <= 1) return rawBoxes

  const sorted = [...rawBoxes].sort((a, b) => a.page_number - b.page_number || a.y - b.y || a.x - b.x)
  const merged: NormalizedBBox[] = []

  for (const b of sorted) {
    const prev = merged[merged.length - 1]
    if (
      prev &&
      prev.page_number === b.page_number &&
      Math.abs(prev.y - b.y) <= Math.max(prev.h, b.h) * 0.55 &&
      b.x <= prev.x + prev.w + 0.035
    ) {
      const right = Math.max(prev.x + prev.w, b.x + b.w)
      const bottom = Math.max(prev.y + prev.h, b.y + b.h)
      prev.x = Math.min(prev.x, b.x)
      prev.y = Math.min(prev.y, b.y)
      prev.w = Math.max(0.002, right - prev.x)
      prev.h = Math.max(0.002, bottom - prev.y)
    } else {
      merged.push({ ...b })
    }
  }
  return merged
}

export interface PageForSpanMapping {
  page_number: number
  original_page_index?: number | null
  text: string
  text_blocks?: PageTextBlock[]
  extraction_method?: string | null
}

export interface ComputedChunkLocationMetadata {
  original_page_number: number
  original_page_index: number
  start_char_offset: number | null
  end_char_offset: number | null
  block_id: string | null
  source_locations: ChunkPageSpan[]
  bounding_boxes: NormalizedBBox[]
  extraction_method: string | null
}

/**
 * Resolves exact per-page character offsets, block IDs, multi-page spans, and
 * bounding boxes for a document chunk against its constituent original pages.
 */
export function computeChunkLocationMetadata(
  chunkContent: string,
  pageStart: number,
  pageEnd: number,
  pagesInRange: PageForSpanMapping[]
): ComputedChunkLocationMetadata {
  const orderedPages = [...pagesInRange]
    .filter((p) => p.page_number >= pageStart && p.page_number <= pageEnd)
    .sort((a, b) => a.page_number - b.page_number)

  const fallbackPageIndex = Math.max(0, pageStart - 1)
  if (orderedPages.length === 0) {
    return {
      original_page_number: pageStart,
      original_page_index: fallbackPageIndex,
      start_char_offset: null,
      end_char_offset: null,
      block_id: null,
      source_locations: [],
      bounding_boxes: [],
      extraction_method: null,
    }
  }

  const spans: ChunkPageSpan[] = []
  const allBBoxes: NormalizedBBox[] = []
  let primaryMethod: string | null = null

  // Single-page chunk: map leading/full passage directly against page text
  if (orderedPages.length === 1) {
    const p = orderedPages[0]
    primaryMethod = p.extraction_method ?? null
    const pageIndex = p.original_page_index ?? Math.max(0, p.page_number - 1)

    // Chunks on 1 page can still be slices of a longer page; use start/end anchors for long chunks
    let startOffset: number | null = null
    let endOffset: number | null = null
    if (p.text && chunkContent) {
      const directIdx = p.text.indexOf(chunkContent.slice(0, Math.min(80, chunkContent.length)))
      if (directIdx !== -1) {
        startOffset = directIdx
        const tailAnchor = chunkContent.slice(Math.max(0, chunkContent.length - Math.min(80, chunkContent.length)))
        const tailIdx = p.text.indexOf(tailAnchor, directIdx)
        endOffset = tailIdx !== -1 ? tailIdx + tailAnchor.length : Math.min(p.text.length, directIdx + chunkContent.length)
      } else {
        const mapped = findBestPassageRanges(p.text, chunkContent)
        if (mapped.ranges.length > 0) {
          startOffset = mapped.ranges[0].start
          endOffset = mapped.ranges[mapped.ranges.length - 1].end
        }
      }
    }

    const pageBlocks = (p.text_blocks ?? []).filter(
      (blk) =>
        startOffset == null ||
        endOffset == null ||
        (blk.end_char_offset > startOffset && blk.start_char_offset < endOffset)
    )
    const blockIds = pageBlocks.map((b) => b.block_id)
    const bboxes = mergeBBoxesForOffsets(p.text_blocks, startOffset, endOffset)
    allBBoxes.push(...bboxes)

    if (startOffset != null && endOffset != null) {
      spans.push({
        page_number: p.page_number,
        page_index: pageIndex,
        start_char_offset: startOffset,
        end_char_offset: endOffset,
        block_ids: blockIds,
        exact_text: p.text.slice(startOffset, Math.min(endOffset, startOffset + 600)),
        ...(bboxes.length > 0 ? { bboxes } : {}),
      })
    }

    return {
      original_page_number: p.page_number,
      original_page_index: pageIndex,
      start_char_offset: startOffset,
      end_char_offset: endOffset,
      block_id: blockIds[0] ?? (startOffset != null ? `p${p.page_number}_c0` : null),
      source_locations: spans,
      bounding_boxes: allBBoxes,
      extraction_method: primaryMethod,
    }
  }

  // Multi-page chunk: split chunkContent across `[Page N]` / paragraph segments or match each page overlap
  for (let i = 0; i < orderedPages.length; i++) {
    const p = orderedPages[i]
    if (!primaryMethod && p.extraction_method) primaryMethod = p.extraction_method
    const pageIndex = p.original_page_index ?? Math.max(0, p.page_number - 1)
    const pText = p.text ?? ''
    if (!pText.trim()) continue

    let spanStart = 0
    let spanEnd = pText.length

    if (i === 0) {
      // First page ends at end of page; locate chunk start inside page 0
      const leadSlice = chunkContent.slice(0, Math.min(120, chunkContent.length))
      const foundLead = findBestPassageRanges(pText, leadSlice)
      if (foundLead.ranges.length > 0) {
        spanStart = foundLead.ranges[0].start
      } else {
        spanStart = Math.max(0, pText.length - Math.min(pText.length, chunkContent.length))
      }
      spanEnd = pText.length
    } else if (i === orderedPages.length - 1) {
      // Last page starts at 0; locate chunk tail inside last page
      spanStart = 0
      const tailSlice = chunkContent.slice(Math.max(0, chunkContent.length - Math.min(120, chunkContent.length)))
      const foundTail = findBestPassageRanges(pText, tailSlice)
      if (foundTail.ranges.length > 0) {
        spanEnd = foundTail.ranges[foundTail.ranges.length - 1].end
      } else {
        spanEnd = Math.min(pText.length, chunkContent.length)
      }
    }

    const pageBlocks = (p.text_blocks ?? []).filter(
      (blk) => blk.end_char_offset > spanStart && blk.start_char_offset < spanEnd
    )
    const bboxes = mergeBBoxesForOffsets(p.text_blocks, spanStart, spanEnd)
    allBBoxes.push(...bboxes)

    spans.push({
      page_number: p.page_number,
      page_index: pageIndex,
      start_char_offset: spanStart,
      end_char_offset: spanEnd,
      block_ids: pageBlocks.map((b) => b.block_id),
      exact_text: pText.slice(spanStart, Math.min(spanEnd, spanStart + 450)),
      ...(bboxes.length > 0 ? { bboxes } : {}),
    })
  }

  const firstSpan = spans[0]
  return {
    original_page_number: firstSpan?.page_number ?? pageStart,
    original_page_index: firstSpan?.page_index ?? fallbackPageIndex,
    start_char_offset: firstSpan?.start_char_offset ?? null,
    end_char_offset: spans.length > 0 ? spans[spans.length - 1].end_char_offset : null,
    block_id: firstSpan?.block_ids[0] ?? (firstSpan ? `p${firstSpan.page_number}_multi` : null),
    source_locations: spans,
    bounding_boxes: allBBoxes,
    extraction_method: primaryMethod,
  }
}

/**
 * Extracts the immediate sentence / bullet claim preceding `[Document: ...]` inside an Ask AI response.
 */
export function extractClaimSentenceBeforeIndex(responseText: string, citationStartIndex: number): string {
  const safeIdx = Math.max(0, Math.min(responseText.length, citationStartIndex))
  const before = responseText.slice(Math.max(0, safeIdx - 600), safeIdx)
  // Strip any earlier citation tags so sibling citations on the same line stay clean
  const cleaned = before.replace(/\[Document:\s*"[^"]+"\s*,\s*Page:\s*[^\]]+\]/gi, ' ')
  const segments = cleaned
    .split(/(?<=[.!?])\s+|\r?\n+/)
    .map((s) => s.trim())
    .filter((s) => s.length >= 6)
  return segments.length > 0 ? segments[segments.length - 1] : normalizePlainText(cleaned).slice(-220)
}

/**
 * Builds deterministic paragraph text blocks with exact character offsets when
 * visual PDF text geometry is unavailable (e.g. OCR segments, DOCX/code/text).
 */
export function buildParagraphBlocksFromText(
  text: string,
  pageNumber: number,
  originalPageIndex?: number
): PageTextBlock[] {
  if (!text || !text.trim()) return []
  const resolvedPageIdx = originalPageIndex ?? Math.max(0, pageNumber - 1)
  const blocks: PageTextBlock[] = []
  const regex = /[^\r\n]+(?:\r?\n[^\r\n]+)*/g
  let match: RegExpExecArray | null
  let blockIdx = 0

  while ((match = regex.exec(text)) !== null) {
    const raw = match[0]
    const trimmed = raw.trim()
    if (!trimmed) continue
    const leadingSpaces = raw.indexOf(trimmed[0])
    const startOffset = match.index + Math.max(0, leadingSpaces)
    const endOffset = startOffset + trimmed.length
    blocks.push({
      block_id: `p${pageNumber}_b${blockIdx}`,
      text: trimmed.slice(0, 600),
      start_char_offset: startOffset,
      end_char_offset: endOffset,
      bboxes: [],
    })
    blockIdx++
    if (blocks.length >= 80) break
  }

  // Re-attach single-page fallback index note only if empty after scan
  if (blocks.length === 0 && text.trim()) {
    blocks.push({
      block_id: `p${pageNumber}_pidx${resolvedPageIdx}_b0`,
      text: text.trim().slice(0, 600),
      start_char_offset: 0,
      end_char_offset: text.length,
      bboxes: [],
    })
  }

  return blocks
}
