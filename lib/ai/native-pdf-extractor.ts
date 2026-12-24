import { extractText, extractTextItems, getDocumentProxy, type StructuredTextItem } from 'unpdf'
import type { NormalizedBBox, PageTextBlock } from './source-location.ts'
import { findAllNormalizedMatches, normalizeTextWithOffsetMap } from './source-location.ts'

export interface ExtractedPage {
  page_number: number
  original_page_index?: number
  extraction_method?: string
  text_blocks?: PageTextBlock[]
  text: string
}

export interface NativeExtractionResult {
  isDigital: boolean
  pages: ExtractedPage[]
  totalPages: number
  nonBlankPagesCount: number
  totalCharacters: number
  averageCharsPerPage: number
}

function clampUnit(value: number): number {
  if (!Number.isFinite(value)) return 0
  return Math.max(0, Math.min(1, Number(value.toFixed(5))))
}

function mergeLineBBoxes(boxes: NormalizedBBox[]): NormalizedBBox[] {
  if (boxes.length <= 1) return boxes
  const sorted = [...boxes].sort((a, b) => a.y - b.y || a.x - b.x)
  const merged: NormalizedBBox[] = []
  for (const box of sorted) {
    const prev = merged[merged.length - 1]
    if (prev && Math.abs(prev.y - box.y) < 0.014 && Math.abs(prev.h - box.h) < 0.025) {
      const minX = Math.min(prev.x, box.x)
      const minY = Math.min(prev.y, box.y)
      const maxX = Math.max(prev.x + prev.w, box.x + box.w)
      const maxY = Math.max(prev.y + prev.h, box.y + box.h)
      prev.x = minX
      prev.y = minY
      prev.w = clampUnit(maxX - minX)
      prev.h = clampUnit(maxY - minY)
    } else {
      merged.push({ ...box })
    }
  }
  return merged
}

function buildTextBlocksFromPdfItems(
  pageNumber: number,
  pageIndex: number,
  pageText: string,
  items: StructuredTextItem[],
  convertPoint: (x: number, y: number) => [number, number],
  viewportWidth: number,
  viewportHeight: number
): PageTextBlock[] {
  if (!pageText || !items || items.length === 0 || viewportWidth <= 0 || viewportHeight <= 0) {
    return []
  }

  // Group runs of text items separated by paragraph vertical gaps (~1.5x font height)
  interface RawBlock {
    textParts: string[]
    boxes: NormalizedBBox[]
  }
  const rawBlocks: RawBlock[] = []
  let current: RawBlock | null = null
  let prevVy: number | null = null
  let prevHeight = 12

  for (const item of items) {
    const str = item.str || ''
    if (!str.trim() && !item.hasEOL) continue

    const itemHeight = Math.max(item.height || item.fontSize || 10, 6)
    const itemWidth = Math.max(item.width || 4, 2)
    const [vx1, vy1] = convertPoint(item.x, item.y)
    const [vx2, vy2] = convertPoint(item.x + itemWidth, item.y + itemHeight)

    const left = Math.min(vx1, vx2)
    const right = Math.max(vx1, vx2)
    const top = Math.min(vy1, vy2)
    const bottom = Math.max(vy1, vy2)

    const box: NormalizedBBox = {
      page_number: pageNumber,
      page_index: pageIndex,
      x: clampUnit(left / viewportWidth),
      y: clampUnit(top / viewportHeight),
      w: clampUnit(Math.max(4, right - left) / viewportWidth),
      h: clampUnit(Math.max(6, bottom - top) / viewportHeight),
    }

    const verticalGap = prevVy !== null ? Math.abs(top - prevVy) : 0
    const isParagraphBreak =
      current !== null &&
      ((verticalGap > Math.max(prevHeight * 1.45, 16) && current.textParts.join('').length > 24) ||
        current.textParts.length >= 24)

    if (!current || isParagraphBreak) {
      if (current && current.textParts.join('').trim().length > 0) {
        rawBlocks.push(current)
      }
      current = { textParts: [], boxes: [] }
    }

    if (str.trim()) {
      current.textParts.push(str + (item.hasEOL ? '\n' : ' '))
      current.boxes.push(box)
    }

    prevVy = top
    prevHeight = itemHeight
  }

  if (current && current.textParts.join('').trim().length > 0) {
    rawBlocks.push(current)
  }

  const pageBlocks: PageTextBlock[] = []
  let searchCursor = 0

  for (let bIdx = 0; bIdx < rawBlocks.length && pageBlocks.length < 48; bIdx++) {
    const blkText = rawBlocks[bIdx].textParts.join('').replace(/\s+/g, ' ').trim()
    if (!blkText) continue

    let startOffset = pageText.indexOf(blkText.slice(0, 40), searchCursor)
    let endOffset = startOffset !== -1 ? Math.min(pageText.length, startOffset + blkText.length) : -1

    if (startOffset === -1) {
      const probe = blkText.slice(0, Math.min(64, blkText.length))
      const tailSlice = pageText.slice(searchCursor)
      const tailMap = normalizeTextWithOffsetMap(tailSlice)
      const matches = findAllNormalizedMatches(tailMap, probe)
      if (matches.length > 0) {
        startOffset = searchCursor + matches[0].start
        endOffset = Math.min(pageText.length, startOffset + blkText.length)
      }
    }

    if (startOffset !== -1 && endOffset > startOffset) {
      searchCursor = Math.min(pageText.length, endOffset)
      pageBlocks.push({
        block_id: `p${pageNumber}_b${pageBlocks.length}`,
        text: pageText.slice(startOffset, Math.min(endOffset, startOffset + 400)),
        start_char_offset: startOffset,
        end_char_offset: endOffset,
        bboxes: mergeLineBBoxes(rawBlocks[bIdx].boxes).slice(0, 16),
      })
    }
  }

  return pageBlocks
}

export async function extractNativePdfText(
  pdfBuffer: Buffer
): Promise<NativeExtractionResult> {
  let proxy: Awaited<ReturnType<typeof getDocumentProxy>> | null = null
  try {
    const uint8 = new Uint8Array(pdfBuffer.byteLength)
    uint8.set(
      new Uint8Array(
        pdfBuffer.buffer,
        pdfBuffer.byteOffset,
        pdfBuffer.byteLength
      )
    )

    proxy = await getDocumentProxy(uint8)
    const rawResult = await extractText(proxy, { mergePages: false })
    const rawPages = Array.isArray(rawResult.text) ? rawResult.text : [rawResult.text || '']
    const totalPages = rawResult.totalPages || rawPages.length

    let itemsByPage: StructuredTextItem[][] = []
    try {
      const itemsRes = await extractTextItems(proxy)
      itemsByPage = itemsRes.items || []
    } catch {
      itemsByPage = []
    }

    let totalCharacters = 0
    let nonBlankPagesCount = 0

    const pages: ExtractedPage[] = []
    for (let index = 0; index < rawPages.length; index++) {
      const pageNum = index + 1
      const cleaned = (rawPages[index] || '').trim()
      const charCount = cleaned.length
      totalCharacters += charCount
      if (charCount >= 25) {
        nonBlankPagesCount++
      }

      let textBlocks: PageTextBlock[] = []
      const pageItems = itemsByPage[index]
      if (cleaned.length > 0 && pageItems && pageItems.length > 0) {
        try {
          const pdfPage = await proxy.getPage(pageNum)
          const vp = pdfPage.getViewport({ scale: 1.0 })
          textBlocks = buildTextBlocksFromPdfItems(
            pageNum,
            index,
            cleaned,
            pageItems,
            (x, y) => vp.convertToViewportPoint(x, y) as [number, number],
            vp.width,
            vp.height
          )
          pdfPage.cleanup()
        } catch {
          textBlocks = []
        }
      }

      pages.push({
        page_number: pageNum,
        original_page_index: index,
        extraction_method: 'pdf_native_pdfjs',
        text_blocks: textBlocks,
        text: cleaned,
      })
    }

    const averageCharsPerPage = totalPages > 0 ? totalCharacters / totalPages : 0

    const isDigital =
      totalPages <= 5
        ? nonBlankPagesCount >= 1
        : nonBlankPagesCount / totalPages >= 0.2 || totalCharacters >= 500

    return {
      isDigital,
      pages,
      totalPages,
      nonBlankPagesCount,
      totalCharacters,
      averageCharsPerPage,
    }
  } catch (error: unknown) {
    console.warn(
      '[NativePDFExtractor] Native extraction failed, flagging for visual OCR fallback:',
      error instanceof Error ? error.message : String(error)
    )
    return {
      isDigital: false,
      pages: [],
      totalPages: 0,
      nonBlankPagesCount: 0,
      totalCharacters: 0,
      averageCharsPerPage: 0,
    }
  } finally {
    await proxy?.cleanup?.().catch(() => {})
  }
}

export function extractIntroductorySample(
  pages: ExtractedPage[],
  maxPages: number = 8,
  maxChars: number = 6000
): string {
  const introPages = pages.slice(0, maxPages)
  let combined = ''

  for (const page of introPages) {
    if (!page.text) continue
    const section = `--- Page ${page.page_number} ---\n${page.text}\n\n`
    if (combined.length + section.length > maxChars) {
      const remaining = maxChars - combined.length
      if (remaining > 100) {
        combined += section.substring(0, remaining) + '...'
      }
      break
    }
    combined += section
  }

  return combined.trim()
}
