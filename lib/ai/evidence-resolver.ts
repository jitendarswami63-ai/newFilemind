/**
 * Server & shared helper to build viewer evidence links and resolve authoritative
 * source highlight targets strictly from database records for a single authorized document.
 */

import {
  extractBestSupportingExcerpt,
  extractSearchTerms,
  findBestPassageRanges,
  findKeywordMatchRanges,
  mergeBBoxesForOffsets,
  type ChunkPageSpan,
  type EvidenceHighlightTarget,
  type HighlightMode,
  type NormalizedBBox,
  type PageTextBlock,
} from './source-location.ts'

export interface EvidencePageRecord {
  page_number: number
  extracted_text: string
  original_page_index?: number | null
  extraction_method?: string | null
  text_blocks?: PageTextBlock[] | null
}

export interface EvidenceChunkRecord {
  id: string
  document_id: string
  chunk_index: number
  page_start: number
  page_end: number
  content: string
  original_page_number?: number | null
  original_page_index?: number | null
  start_char_offset?: number | null
  end_char_offset?: number | null
  block_id?: string | null
  source_locations?: ChunkPageSpan[] | null
  bounding_boxes?: NormalizedBBox[] | null
  extraction_method?: string | null
}

export interface StoredVerifiedCitation {
  citationId?: string
  raw?: string
  filename?: string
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
}

export interface BuildReaderHrefInput {
  documentId: string
  page?: number
  mode?: HighlightMode
  query?: string
  chunkId?: string
  citationId?: string
  conversationId?: string
  messageId?: string
  offset?: number | null
  anchor?: string
}

export function buildReaderEvidenceHref(input: BuildReaderHrefInput): string {
  const params = new URLSearchParams()
  const safePage =
    typeof input.page === 'number' && Number.isFinite(input.page) && input.page >= 1
      ? Math.floor(input.page)
      : 1
  params.set('page', String(safePage))

  if (input.mode) {
    params.set('mode', input.mode)
  }
  if (input.query && input.query.trim()) {
    params.set('q', input.query.trim().slice(0, 180))
  }
  if (input.chunkId && input.chunkId.trim()) {
    params.set('chunkId', input.chunkId.trim().slice(0, 120))
  }
  if (input.citationId && input.citationId.trim()) {
    params.set('citId', input.citationId.trim().slice(0, 64))
  }
  if (input.conversationId && input.conversationId.trim()) {
    params.set('convId', input.conversationId.trim().slice(0, 64))
  }
  if (input.messageId && input.messageId.trim()) {
    params.set('msgId', input.messageId.trim().slice(0, 64))
  }
  if (typeof input.offset === 'number' && Number.isFinite(input.offset) && input.offset >= 0) {
    params.set('offset', String(Math.floor(input.offset)))
  }
  if (input.anchor && input.anchor.trim()) {
    params.set('anchor', input.anchor.trim().slice(0, 120))
  }

  return `/documents/${input.documentId}?${params.toString()}`
}

export interface ResolveEvidenceInput {
  documentId: string
  mode: HighlightMode
  query?: string
  requestedPage: number
  requestedChunkId?: string | null
  requestedCitationId?: string | null
  requestedOffset?: number | null
  requestedAnchor?: string | null
  chunk?: EvidenceChunkRecord | null
  pages: EvidencePageRecord[]
  messageCitations?: StoredVerifiedCitation[]
}

export interface ResolvedEvidenceBundle {
  targets: EvidenceHighlightTarget[]
  activeTargetIndex: number
}

function buildTargetFromSpan(params: {
  id: string
  documentId: string
  chunkId?: string
  citationId?: string
  pageNumber: number
  pageRecord?: EvidencePageRecord
  mode: HighlightMode
  label: string
  passageHint: string
  terms: string[]
  preferredOffset?: number | null
  fallbackStartOffset?: number | null
  fallbackEndOffset?: number | null
  fallbackBlockId?: string | null
  fallbackBBoxes?: NormalizedBBox[]
  sourceLocations?: ChunkPageSpan[]
  fallbackExtractionMethod?: string | null
}): EvidenceHighlightTarget {
  const pageText = params.pageRecord?.extracted_text || ''
  const pageIndex =
    params.pageRecord?.original_page_index ?? Math.max(0, params.pageNumber - 1)
  const blocks = Array.isArray(params.pageRecord?.text_blocks)
    ? params.pageRecord!.text_blocks
    : []
  const extractionMethod =
    params.pageRecord?.extraction_method ?? params.fallbackExtractionMethod ?? null

  const cleanHint = params.passageHint.trim()
  let startOffset: number | null = params.fallbackStartOffset ?? null
  let endOffset: number | null = params.fallbackEndOffset ?? null
  let excerpt = cleanHint
  let mappedBBoxes: NormalizedBBox[] = (params.fallbackBBoxes ?? []).filter(
    (b) => b.page_number === params.pageNumber
  )
  let mappingAvailable = false

  if (pageText.trim()) {
    if ((params.mode === 'keyword' || params.mode === 'hybrid') && params.terms.length > 0) {
      const kwMatches = findKeywordMatchRanges(pageText, cleanHint || params.terms.join(' '))
      if (kwMatches.length > 0) {
        const first = kwMatches[0]
        const contextStart = Math.max(0, first.start - 60)
        const contextEnd = Math.min(pageText.length, first.end + 140)
        startOffset = first.start
        endOffset = first.end
        excerpt = cleanHint || pageText.slice(contextStart, contextEnd).trim()
        const boxMatches = mergeBBoxesForOffsets(blocks, startOffset, endOffset)
        if (boxMatches.length > 0) {
          mappedBBoxes = boxMatches
        }
        mappingAvailable = true
      }
    }

    if (!mappingAvailable && cleanHint) {
      const rangeRes = findBestPassageRanges(pageText, cleanHint, params.preferredOffset)
      if (rangeRes.ranges.length > 0) {
        startOffset = rangeRes.ranges[0].start
        endOffset = rangeRes.ranges[rangeRes.ranges.length - 1].end
        excerpt = pageText.slice(startOffset, Math.min(endOffset, startOffset + 420)).trim()
        const boxMatches = mergeBBoxesForOffsets(blocks, startOffset, endOffset)
        if (boxMatches.length > 0) {
          mappedBBoxes = boxMatches
        }
        mappingAvailable = true
      }
    }

    if (!mappingAvailable && startOffset != null && endOffset != null && endOffset > startOffset && endOffset <= pageText.length) {
      excerpt = excerpt || pageText.slice(startOffset, Math.min(endOffset, startOffset + 420)).trim()
      const boxMatches = mergeBBoxesForOffsets(blocks, startOffset, endOffset)
      if (boxMatches.length > 0) {
        mappedBBoxes = boxMatches
      }
      mappingAvailable = true
    }
  }

  if (!mappingAvailable && mappedBBoxes.length > 0) {
    mappingAvailable = true
  }

  const matchedBlock =
    startOffset != null && endOffset != null
      ? blocks.find((b) => b.end_char_offset > startOffset! && b.start_char_offset < endOffset!)
      : undefined

  return {
    id: params.id,
    documentId: params.documentId,
    chunkId: params.chunkId,
    citationId: params.citationId,
    pageNumber: params.pageNumber,
    originalPageIndex: pageIndex,
    mode: params.mode,
    label: params.label,
    excerpt: excerpt || (params.pageRecord?.extracted_text || '').slice(0, 320).trim(),
    terms: params.terms,
    startCharOffset: startOffset,
    endCharOffset: endOffset,
    blockId: matchedBlock?.block_id ?? params.fallbackBlockId ?? null,
    bboxes: mappedBBoxes.length > 0 ? mappedBBoxes : undefined,
    sourceLocations: params.sourceLocations,
    extractionMethod,
    mappingAvailable,
  }
}

export function resolveEvidenceTargetsFromRecords(
  input: ResolveEvidenceInput
): ResolvedEvidenceBundle {
  const pageMap = new Map<number, EvidencePageRecord>()
  for (const p of input.pages) {
    pageMap.set(p.page_number, p)
  }

  const targets: EvidenceHighlightTarget[] = []
  let activeTargetIndex = 0

  // 1. Ask AI conversation citations (preserves distinct passages across multiple citations!)
  if (
    input.mode === 'citation' &&
    Array.isArray(input.messageCitations) &&
    input.messageCitations.length > 0
  ) {
    const docCitations = input.messageCitations.filter(
      (c) => c.verified && c.matchedDocumentId === input.documentId
    )

    docCitations.forEach((cit, idx) => {
      const targetPage = cit.originalPageNumber ?? cit.pageStart
      const pageRec = pageMap.get(targetPage) ?? pageMap.get(cit.pageStart)
      const hintText = cit.excerpt || (cit.sourceLocations?.[0]?.exact_text ?? '')
      const id = cit.citationId || `cit_${idx + 1}`

      targets.push(
        buildTargetFromSpan({
          id,
          documentId: input.documentId,
          chunkId: cit.matchedChunkId,
          citationId: id,
          pageNumber: cit.pageStart,
          pageRecord: pageRec,
          mode: 'citation',
          label:
            cit.pageStart === cit.pageEnd
              ? `Citation ${idx + 1} · Page ${cit.pageStart}`
              : `Citation ${idx + 1} · Pages ${cit.pageStart}–${cit.pageEnd}`,
          passageHint: hintText,
          terms: extractSearchTerms(hintText).tokens,
          preferredOffset: cit.startCharOffset ?? null,
          fallbackStartOffset: cit.startCharOffset ?? null,
          fallbackEndOffset: cit.endCharOffset ?? null,
          fallbackBlockId: cit.blockId ?? null,
          fallbackBBoxes: cit.bboxes,
          sourceLocations: cit.sourceLocations,
          fallbackExtractionMethod: cit.extractionMethod ?? null,
        })
      )
    })

    if (targets.length > 0) {
      if (input.requestedCitationId) {
        const idxByCit = targets.findIndex((t) => t.citationId === input.requestedCitationId)
        if (idxByCit !== -1) activeTargetIndex = idxByCit
      } else {
        const idxByPage = targets.findIndex(
          (t) =>
            t.pageNumber === input.requestedPage &&
            (!input.requestedChunkId || t.chunkId === input.requestedChunkId)
        )
        if (idxByPage !== -1) activeTargetIndex = idxByPage
      }
      return { targets, activeTargetIndex }
    }
  }

  // 2. Direct Citation or Semantic / Hybrid Chunk Navigation
  const cleanQuery = (input.query || '').trim()
  const parsedTerms = extractSearchTerms(cleanQuery)
  const searchTerms = Array.from(new Set([...parsedTerms.phrases, ...parsedTerms.tokens]))

  if (input.mode === 'citation' || input.mode === 'semantic') {
    const primaryPage = pageMap.get(input.requestedPage)
    const chunk = input.chunk

    // Ground the requested anchor strictly against the authoritative DB text — never echo raw untrusted params
    let groundedPassage = ''
    if (chunk && chunk.content) {
      if (input.requestedAnchor && chunk.content.toLowerCase().includes(input.requestedAnchor.toLowerCase().slice(0, 24))) {
        groundedPassage = input.requestedAnchor
      } else if (input.mode === 'semantic' && cleanQuery) {
        groundedPassage = extractBestSupportingExcerpt(cleanQuery, chunk.content, { maxLength: 380 }).excerpt
      } else if (cleanQuery) {
        groundedPassage = extractBestSupportingExcerpt(cleanQuery, chunk.content, { maxLength: 380 }).excerpt
      } else {
        groundedPassage = chunk.content.slice(0, 420).trim()
      }
    } else if (primaryPage && primaryPage.extracted_text) {
      if (input.requestedAnchor) {
        const found = findBestPassageRanges(
          primaryPage.extracted_text,
          input.requestedAnchor,
          input.requestedOffset
        )
        if (found.ranges.length > 0) {
          groundedPassage = primaryPage.extracted_text
            .slice(found.ranges[0].start, found.ranges[found.ranges.length - 1].end)
            .trim()
        }
      }
      if (!groundedPassage && cleanQuery) {
        groundedPassage = extractBestSupportingExcerpt(
          cleanQuery,
          primaryPage.extracted_text,
          { maxLength: 380 }
        ).excerpt
      }
      if (!groundedPassage) {
        groundedPassage = primaryPage.extracted_text.slice(0, 380).trim()
      }
    }

    // If a chunk or citation spans multiple pages, keep spans aligned cleanly
    const spans = chunk?.source_locations ?? []
    if (spans.length > 1 && input.mode === 'citation') {
      spans.forEach((sp, spIdx) => {
        const spanPageRec = pageMap.get(sp.page_number)
        const spanHint =
          spIdx === 0 && groundedPassage && spanPageRec?.extracted_text.includes(groundedPassage.slice(0, 30))
            ? groundedPassage
            : sp.exact_text
        targets.push(
          buildTargetFromSpan({
            id: `${chunk?.id || 'citation'}_p${sp.page_number}`,
            documentId: input.documentId,
            chunkId: chunk?.id,
            citationId: input.requestedCitationId || undefined,
            pageNumber: sp.page_number,
            pageRecord: spanPageRec,
            mode: 'citation',
            label: `Citation · Page ${sp.page_number}`,
            passageHint: spanHint,
            terms: extractSearchTerms(spanHint).tokens,
            preferredOffset: sp.start_char_offset,
            fallbackStartOffset: sp.start_char_offset,
            fallbackEndOffset: sp.end_char_offset,
            fallbackBlockId: sp.block_ids[0] ?? null,
            fallbackBBoxes: sp.bboxes,
            sourceLocations: spans,
            fallbackExtractionMethod: chunk?.extraction_method ?? null,
          })
        )
      })

      const matchIdx = targets.findIndex((t) => t.pageNumber === input.requestedPage)
      return { targets, activeTargetIndex: matchIdx >= 0 ? matchIdx : 0 }
    }

    targets.push(
      buildTargetFromSpan({
        id: chunk?.id || `page_${input.requestedPage}`,
        documentId: input.documentId,
        chunkId: chunk?.id,
        citationId: input.requestedCitationId || undefined,
        pageNumber: input.requestedPage,
        pageRecord: primaryPage,
        mode: input.mode,
        label:
          input.mode === 'semantic'
            ? `Semantic Match · Page ${input.requestedPage}`
            : `Citation · Page ${input.requestedPage}`,
        passageHint: groundedPassage,
        terms: input.mode === 'semantic' ? extractSearchTerms(groundedPassage).tokens : searchTerms,
        preferredOffset: input.requestedOffset ?? chunk?.start_char_offset ?? null,
        fallbackStartOffset: chunk?.start_char_offset ?? null,
        fallbackEndOffset: chunk?.end_char_offset ?? null,
        fallbackBlockId: chunk?.block_id ?? null,
        fallbackBBoxes: chunk?.bounding_boxes ?? undefined,
        sourceLocations: chunk?.source_locations ?? undefined,
        fallbackExtractionMethod: chunk?.extraction_method ?? null,
      })
    )

    return { targets, activeTargetIndex: 0 }
  }

  // 3. Keyword / Hybrid Search Mode: collect all pages in doc matching the query
  const sortedPages = [...input.pages].sort((a, b) => a.page_number - b.page_number)
  for (const p of sortedPages) {
    if (!p.extracted_text.trim()) continue
    const kwRanges = cleanQuery ? findKeywordMatchRanges(p.extracted_text, cleanQuery) : []
    const isRequestedPage = p.page_number === input.requestedPage

    if (kwRanges.length > 0 || isRequestedPage) {
      const targetHint =
        kwRanges.length > 0
          ? cleanQuery
          : input.chunk && p.page_number >= input.chunk.page_start && p.page_number <= input.chunk.page_end
            ? extractBestSupportingExcerpt(cleanQuery || '', input.chunk.content, { maxLength: 360 }).excerpt
            : ''

      targets.push(
        buildTargetFromSpan({
          id: `search_p${p.page_number}`,
          documentId: input.documentId,
          chunkId:
            input.chunk && p.page_number >= input.chunk.page_start && p.page_number <= input.chunk.page_end
              ? input.chunk.id
              : undefined,
          pageNumber: p.page_number,
          pageRecord: p,
          mode: kwRanges.length > 0 ? input.mode : 'semantic',
          label:
            kwRanges.length > 0
              ? `Match · Page ${p.page_number}`
              : `Passage · Page ${p.page_number}`,
          passageHint: targetHint,
          terms: searchTerms,
          preferredOffset: isRequestedPage ? input.requestedOffset : null,
          fallbackStartOffset: isRequestedPage ? input.chunk?.start_char_offset : null,
          fallbackEndOffset: isRequestedPage ? input.chunk?.end_char_offset : null,
          fallbackBlockId: isRequestedPage ? input.chunk?.block_id : null,
          fallbackBBoxes: isRequestedPage ? input.chunk?.bounding_boxes ?? undefined : undefined,
          fallbackExtractionMethod: p.extraction_method ?? null,
        })
      )
    }
  }

  if (targets.length === 0) {
    // Missing extractable page text -> never fabricate highlights
    const pageRec = pageMap.get(input.requestedPage)
    targets.push({
      id: `fallback_p${input.requestedPage}`,
      documentId: input.documentId,
      chunkId: input.chunk?.id,
      pageNumber: input.requestedPage,
      originalPageIndex: pageRec?.original_page_index ?? Math.max(0, input.requestedPage - 1),
      mode: input.mode,
      label: `Page ${input.requestedPage}`,
      excerpt: input.chunk?.content?.slice(0, 320).trim() || '',
      terms: searchTerms,
      startCharOffset: null,
      endCharOffset: null,
      blockId: null,
      bboxes: undefined,
      extractionMethod: pageRec?.extraction_method ?? null,
      mappingAvailable: false,
    })
  }

  const reqIdx = targets.findIndex((t) => t.pageNumber === input.requestedPage)
  return {
    targets,
    activeTargetIndex: reqIdx >= 0 ? reqIdx : 0,
  }
}
