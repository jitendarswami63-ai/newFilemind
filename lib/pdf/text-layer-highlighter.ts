import {
  extractSearchTerms,
  findBestPassageRanges,
  findKeywordMatchRanges,
  type HighlightMode,
  type NormalizedBBox,
} from '../ai/source-location.ts'

export interface ComputedHighlightRect {
  id: string
  pageNumber: number
  matchIndex: number
  /** Percentage coordinates in [0, 100] relative to page container */
  leftPct: number
  topPct: number
  widthPct: number
  heightPct: number
  kind: HighlightMode
  isActive: boolean
}

export interface PageTextNodeSegment {
  node: Text
  start: number
  end: number
}

export function collectTextLayerSegments(container: HTMLElement): {
  fullText: string
  segments: PageTextNodeSegment[]
} {
  const walker = document.createTreeWalker(container, NodeFilter.SHOW_TEXT)
  const segments: PageTextNodeSegment[] = []
  let fullText = ''
  let current: Node | null = walker.nextNode()

  while (current) {
    const textNode = current as Text
    const val = textNode.nodeValue ?? ''
    if (val.length > 0) {
      const start = fullText.length
      // Add virtual space between separate span elements unless punctuation/whitespace handles it
      if (
        fullText.length > 0 &&
        !/[\s-]$/.test(fullText) &&
        !/^[\s.,;:!?)]/.test(val)
      ) {
        fullText += ' '
      }
      const adjustedStart = fullText.length
      fullText += val
      segments.push({
        node: textNode,
        start: adjustedStart,
        end: adjustedStart + val.length,
      })
      void start
    }
    current = walker.nextNode()
  }

  return { fullText, segments }
}

function locateNodePosition(
  segments: PageTextNodeSegment[],
  charOffset: number,
  isEnd: boolean
): { node: Text; offset: number } | null {
  if (segments.length === 0) return null

  for (let i = 0; i < segments.length; i++) {
    const seg = segments[i]
    if (!isEnd) {
      if (charOffset >= seg.start && charOffset < seg.end) {
        return { node: seg.node, offset: charOffset - seg.start }
      }
      if (charOffset < seg.start) {
        return { node: seg.node, offset: 0 }
      }
    } else {
      if (charOffset > seg.start && charOffset <= seg.end) {
        return { node: seg.node, offset: charOffset - seg.start }
      }
      if (charOffset <= seg.start && i > 0) {
        const prev = segments[i - 1]
        return { node: prev.node, offset: prev.end - prev.start }
      }
    }
  }

  const last = segments[segments.length - 1]
  return {
    node: last.node,
    offset: isEnd ? last.end - last.start : 0,
  }
}

function mergeHorizontalLineRects(rects: DOMRect[]): Array<{ left: number; top: number; right: number; bottom: number }> {
  const valid = rects
    .filter((r) => r.width >= 1.5 && r.height >= 2)
    .map((r) => ({ left: r.left, top: r.top, right: r.right, bottom: r.bottom }))
    .sort((a, b) => a.top - b.top || a.left - b.left)

  const merged: Array<{ left: number; top: number; right: number; bottom: number }> = []
  for (const r of valid) {
    const prev = merged[merged.length - 1]
    if (
      prev &&
      Math.abs(prev.top - r.top) <= Math.max(4, (prev.bottom - prev.top) * 0.45) &&
      r.left <= prev.right + 14
    ) {
      prev.left = Math.min(prev.left, r.left)
      prev.top = Math.min(prev.top, r.top)
      prev.right = Math.max(prev.right, r.right)
      prev.bottom = Math.max(prev.bottom, r.bottom)
    } else {
      merged.push({ ...r })
    }
  }
  return merged
}

export function computeDomHighlightRectsForPage(params: {
  textLayerContainer: HTMLElement
  pageContainer: HTMLElement
  pageNumber: number
  mode: HighlightMode
  queryOrExcerpt: string
  terms?: string[]
  preferredCharOffset?: number | null
  activeMatchIndex?: number
  activeSource?: boolean
}): {
  rects: ComputedHighlightRect[]
  matchCount: number
} {
  const { fullText, segments } = collectTextLayerSegments(params.textLayerContainer)
  if (!fullText.trim() || segments.length === 0) {
    return { rects: [], matchCount: 0 }
  }

  const pageRect = params.pageContainer.getBoundingClientRect()
  if (pageRect.width <= 0 || pageRect.height <= 0) {
    return { rects: [], matchCount: 0 }
  }

  let ranges: Array<{ start: number; end: number }> = []

  if (params.mode === 'keyword' || params.mode === 'hybrid') {
    const q = params.queryOrExcerpt.trim() || (params.terms ?? []).join(' ')
    ranges = findKeywordMatchRanges(fullText, q)
  }

  if (ranges.length === 0 && params.queryOrExcerpt.trim()) {
    const passageRes = findBestPassageRanges(
      fullText,
      params.queryOrExcerpt,
      params.preferredCharOffset
    )
    ranges = passageRes.ranges
  }

  // In hybrid mode, also keep supporting passage if keyword scan returned nothing
  if (ranges.length === 0 && params.terms && params.terms.length > 0 && params.mode !== 'semantic') {
    ranges = findKeywordMatchRanges(fullText, params.terms.join(' '))
  }

  if (ranges.length === 0) {
    return { rects: [], matchCount: 0 }
  }

  const computedRects: ComputedHighlightRect[] = []
  const maxRanges = params.mode === 'keyword' ? 40 : 12

  ranges.slice(0, maxRanges).forEach((rng, matchIdx) => {
    const startPos = locateNodePosition(segments, rng.start, false)
    const endPos = locateNodePosition(segments, rng.end, true)
    if (!startPos || !endPos) return

    try {
      const domRange = document.createRange()
      domRange.setStart(startPos.node, Math.max(0, startPos.offset))
      domRange.setEnd(endPos.node, Math.max(0, endPos.offset))
      const rawClientRects = Array.from(domRange.getClientRects())
      const mergedRects = mergeHorizontalLineRects(rawClientRects)

      const isActiveMatch =
        params.activeSource !== false &&
        (params.mode === 'keyword'
          ? matchIdx === (params.activeMatchIndex ?? 0)
          : true)

      mergedRects.forEach((mr, rIdx) => {
        const leftPct = Math.max(0, ((mr.left - pageRect.left) / pageRect.width) * 100)
        const topPct = Math.max(0, ((mr.top - pageRect.top) / pageRect.height) * 100)
        const widthPct = Math.min(100 - leftPct, ((mr.right - mr.left) / pageRect.width) * 100)
        const heightPct = Math.min(100 - topPct, ((mr.bottom - mr.top) / pageRect.height) * 100)

        if (widthPct > 0.1 && heightPct > 0.1) {
          computedRects.push({
            id: `dom_p${params.pageNumber}_m${matchIdx}_r${rIdx}`,
            pageNumber: params.pageNumber,
            matchIndex: matchIdx,
            leftPct,
            topPct,
            widthPct,
            heightPct,
            kind: params.mode,
            isActive: isActiveMatch,
          })
        }
      })
    } catch {
      // Skip invalid DOM Range edges safely
    }
  })

  return {
    rects: computedRects,
    matchCount: Math.min(ranges.length, maxRanges),
  }
}

export function buildBBoxHighlightRects(params: {
  bboxes: NormalizedBBox[]
  pageNumber: number
  mode: HighlightMode
  activeSource: boolean
}): ComputedHighlightRect[] {
  return params.bboxes
    .filter((b) => b.page_number === params.pageNumber && b.w > 0 && b.h > 0)
    .map((b, idx) => ({
      id: `bbox_p${params.pageNumber}_${idx}`,
      pageNumber: params.pageNumber,
      matchIndex: 0,
      leftPct: Math.max(0, Math.min(100, b.x * 100)),
      topPct: Math.max(0, Math.min(100, b.y * 100)),
      widthPct: Math.max(0.5, Math.min(100, b.w * 100)),
      heightPct: Math.max(0.8, Math.min(100, b.h * 100)),
      kind: params.mode,
      isActive: params.activeSource,
    }))
}

export { extractSearchTerms }
