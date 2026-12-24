import {
  extractBestSupportingExcerpt,
  extractClaimSentenceBeforeIndex,
  findBestPassageRanges,
  mergeBBoxesForOffsets,
  type ChunkPageSpan,
  type NormalizedBBox,
} from './source-location.ts'

export interface VerifiedCitation {
  citationId?: string
  raw: string
  filename: string
  pageStart: number
  pageEnd: number
  verified: boolean
  matchedDocumentId?: string
  matchedChunkId?: string
  originalPageNumber?: number
  originalPageIndex?: number
  excerpt?: string
  startCharOffset?: number | null
  endCharOffset?: number | null
  blockId?: string | null
  sourceLocations?: ChunkPageSpan[]
  bboxes?: NormalizedBBox[]
  extractionMethod?: string | null
  unverifiedReason?: string
}

export interface CitationVerificationResult {
  annotatedText: string
  citations: VerifiedCitation[]
  verifiedIndices: Set<number>
}

export function normalizeFilename(name: string): string {
  return name
    .trim()
    .replace(/^["']|["']$/g, '')
    .trim()
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .replace(/\.pdf$/i, '')
}

export interface CitationEvidenceCandidate {
  document_id: string
  filename: string
  chunk_id?: string
  page_start: number
  page_end: number
  matching_pages?: number[]
  content?: string
  snippet?: string
  original_page_number?: number
  original_page_index?: number
  start_char_offset?: number | null
  end_char_offset?: number | null
  block_id?: string | null
  source_locations?: ChunkPageSpan[]
  bounding_boxes?: NormalizedBBox[]
  extraction_method?: string | null
}

function buildCitationLocationFields(
  item: CitationEvidenceCandidate,
  claimSentence: string,
  pStart: number,
  pEnd: number
) {
  const chunkText = item.content || item.snippet || ''
  const targetSpan = (item.source_locations ?? []).find(
    (s) => s.page_number >= pStart && s.page_number <= pEnd
  )

  const anchorText = targetSpan?.exact_text || chunkText
  const extracted = claimSentence
    ? extractBestSupportingExcerpt(claimSentence, chunkText || anchorText, { maxLength: 320 })
    : {
        excerpt: (anchorText || chunkText).slice(0, 320).trim(),
        localStartOffset: 0,
        localEndOffset: Math.min(320, chunkText.length),
        matchScore: 0,
      }

  const pageTextForOffset = targetSpan?.exact_text || chunkText
  const passageRange =
    extracted.excerpt && pageTextForOffset
      ? findBestPassageRanges(pageTextForOffset, extracted.excerpt)
      : { ranges: [] }

  const chunkBaseStart =
    targetSpan?.start_char_offset ??
    (typeof item.start_char_offset === 'number' ? item.start_char_offset : 0)

  let startCharOffset: number | null = null
  let endCharOffset: number | null = null

  if (passageRange.ranges.length > 0) {
    startCharOffset = chunkBaseStart + passageRange.ranges[0].start
    endCharOffset = chunkBaseStart + passageRange.ranges[passageRange.ranges.length - 1].end
  } else if (typeof item.start_char_offset === 'number' && typeof item.end_char_offset === 'number') {
    startCharOffset = item.start_char_offset
    endCharOffset = item.end_char_offset
  }

  const candidateSpans = (item.source_locations ?? []).filter(
    (s) => s.page_number >= pStart && s.page_number <= pEnd
  )
  const effectiveSpans =
    candidateSpans.length > 0 ? candidateSpans : item.source_locations ?? undefined

  const spanBlocks =
    effectiveSpans?.map((sp) => ({
      block_id: sp.block_ids[0] ?? `p${sp.page_number}`,
      text: sp.exact_text,
      start_char_offset: sp.start_char_offset,
      end_char_offset: sp.end_char_offset,
      bboxes: sp.bboxes ?? [],
    })) ?? []

  const spanBBoxes =
    spanBlocks.length > 0
      ? mergeBBoxesForOffsets(spanBlocks, startCharOffset, endCharOffset)
      : []

  const itemBBoxes = (item.bounding_boxes ?? []).filter(
    (b) => b.page_number >= pStart && b.page_number <= pEnd
  )
  const finalBBoxes = spanBBoxes.length > 0 ? spanBBoxes : itemBBoxes

  return {
    matchedChunkId: item.chunk_id,
    originalPageNumber: targetSpan?.page_number ?? item.original_page_number ?? pStart,
    originalPageIndex:
      targetSpan?.page_index ?? item.original_page_index ?? Math.max(0, pStart - 1),
    excerpt: extracted.excerpt || undefined,
    startCharOffset,
    endCharOffset,
    blockId: targetSpan?.block_ids[0] ?? item.block_id ?? null,
    sourceLocations: effectiveSpans,
    bboxes: finalBBoxes.length > 0 ? finalBBoxes : undefined,
    extractionMethod: item.extraction_method ?? null,
  }
}

export function verifyCitationsAgainstEvidence(
  text: string,
  evidence: CitationEvidenceCandidate[]
): CitationVerificationResult {
  if (!text) {
    return { annotatedText: '', citations: [], verifiedIndices: new Set() }
  }

  const citationRegex =
    /\[(?:(?:Document|Doc):\s*)?["']?([^,"'\n\]]+?)["']?,\s*(?:Pages?|p\.?|pp\.?):?\s*(\d+)(?:\s*[–-]\s*(\d+))?\]/gi

  const citations: VerifiedCitation[] = []
  const verifiedIndices = new Set<number>()

  const annotatedText = text.replace(citationRegex, (raw, rawName, rawPStart, rawPEnd, offset) => {
    const pStart = parseInt(rawPStart, 10)
    const pEnd = rawPEnd ? parseInt(rawPEnd, 10) : pStart
    const cleanCitName = normalizeFilename(rawName)
    const claimSentence =
      typeof offset === 'number' ? extractClaimSentenceBeforeIndex(text, offset) : ''

    let matchIdx = -1
    let unverifiedReason = ''

    const evidenceIdxMatch = rawName.match(/^(?:Evidence|Source)\s*#?(\d+)$/i)
    if (evidenceIdxMatch) {
      const eIdx = parseInt(evidenceIdxMatch[1], 10) - 1
      if (eIdx >= 0 && eIdx < evidence.length) {
        const item = evidence[eIdx]
        const pageMatches =
          (pStart <= item.page_end && pEnd >= item.page_start) ||
          (item.matching_pages && item.matching_pages.some((p) => p >= pStart && p <= pEnd))
        if (pageMatches) {
          matchIdx = eIdx
        } else {
          unverifiedReason = `Page ${pStart} not in evidence item ${eIdx + 1} (pages ${item.page_start}–${item.page_end})`
        }
      } else {
        unverifiedReason = `Evidence index "${rawName}" out of bounds`
      }
    } else {
      const matchingDocs = evidence
        .map((e, idx) => ({ e, idx }))
        .filter(({ e }) => {
          const docClean = normalizeFilename(e.filename)
          if (docClean === cleanCitName) return true
          const docAlpha = docClean.replace(/[^a-z0-9]/g, '')
          const citAlpha = cleanCitName.replace(/[^a-z0-9]/g, '')
          return docAlpha === citAlpha || (docAlpha.length > 5 && citAlpha.length > 5 && (docAlpha.includes(citAlpha) || citAlpha.includes(docAlpha)))
        })

      if (matchingDocs.length === 0) {
        unverifiedReason = `Document "${rawName}" not found in retrieved evidence`
      } else {
        const pageMatches = matchingDocs.filter(
          ({ e }) =>
            (pStart <= e.page_end && pEnd >= e.page_start) ||
            (e.matching_pages && e.matching_pages.some((p) => p >= pStart && p <= pEnd))
        )
        if (pageMatches.length === 1) {
          matchIdx = pageMatches[0].idx
        } else if (pageMatches.length > 1) {
          // Disambiguate multiple chunks on the same page range using the preceding claim sentence
          if (claimSentence) {
            let bestScore = -1
            let bestIdx = pageMatches[0].idx
            for (const candidate of pageMatches) {
              const candidateText = candidate.e.content || candidate.e.snippet || ''
              const ex = extractBestSupportingExcerpt(claimSentence, candidateText, { maxLength: 260 })
              if (ex.matchScore > bestScore) {
                bestScore = ex.matchScore
                bestIdx = candidate.idx
              }
            }
            matchIdx = bestIdx
          } else {
            matchIdx = pageMatches[0].idx
          }
        } else {
          unverifiedReason = `Page ${pStart} not in retrieved passages for "${rawName}"`
        }
      }
    }

    const citationId = `cit_${citations.length + 1}`

    if (matchIdx >= 0) {
      verifiedIndices.add(matchIdx)
      const matchedItem = evidence[matchIdx]
      const locFields = buildCitationLocationFields(matchedItem, claimSentence, pStart, pEnd)

      citations.push({
        citationId,
        raw,
        filename: matchedItem.filename,
        pageStart: pStart,
        pageEnd: pEnd,
        verified: true,
        matchedDocumentId: matchedItem.document_id,
        ...locFields,
      })
      return raw
    } else {
      citations.push({
        citationId,
        raw,
        filename: rawName,
        pageStart: pStart,
        pageEnd: pEnd,
        verified: false,
        unverifiedReason,
      })
      return raw.replace(/\]$/, ' (Unverified Citation)]')
    }
  })

  return {
    annotatedText,
    citations,
    verifiedIndices,
  }
}
