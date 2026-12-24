import { createHash } from 'crypto'
import {
  computeChunkLocationMetadata,
  type ChunkPageSpan,
  type NormalizedBBox,
  type PageTextBlock,
} from './source-location.ts'

export interface PageText {
  page_number: number
  text: string
  original_page_index?: number | null
  extraction_method?: string | null
  text_blocks?: PageTextBlock[]
}

export interface DocumentChunk {
  document_id: string
  chunk_index: number
  page_start: number
  page_end: number
  content: string
  content_hash: string
  original_page_number?: number
  original_page_index?: number
  start_char_offset?: number | null
  end_char_offset?: number | null
  block_id?: string | null
  source_locations?: ChunkPageSpan[]
  bounding_boxes?: NormalizedBBox[]
  extraction_method?: string | null
}

const TARGET_CHUNK_CHARS = 3200

const OVERLAP_CHARS = 500

const MIN_CHUNK_CHARS = 100

/**
 * Conservative token estimator (~2.2 chars/token) so math notation, tables,
 * and code symbols stay within Gemini Free Tier's 30k TPM limit.
 */
export function estimateChunkTokens(text: string): number {
  return Math.ceil((text?.length || 0) / 2.2) + 24
}

export function chunkDocumentPages(
  documentId: string,
  pages: PageText[]
): DocumentChunk[] {
  if (!pages || pages.length === 0) {
    return []
  }

  const sortedPages = [...pages].sort((a, b) => a.page_number - b.page_number)

  interface TextSegment {
    text: string
    page: number
  }

  const segments: TextSegment[] = []

  for (const page of sortedPages) {
    const rawText = page.text || ''

    const paragraphs = rawText.split(/\n\s*\n/)

    for (const para of paragraphs) {
      const trimmed = para.trim()
      if (trimmed.length > 0) {
        segments.push({ text: trimmed, page: page.page_number })
      }
    }
  }

  if (segments.length === 0) {
    return []
  }

  const rawChunks: Array<{
    content: string
    page_start: number
    page_end: number
  }> = []

  let currentBuffer: string[] = []
  let currentPages: number[] = []
  let currentLength = 0

  for (let i = 0; i < segments.length; i++) {
    const seg = segments[i]

    if (currentLength + seg.text.length > TARGET_CHUNK_CHARS && currentLength >= MIN_CHUNK_CHARS) {
      const chunkText = currentBuffer.join('\n\n').trim()
      if (chunkText.length > 0) {
        rawChunks.push({
          content: chunkText,
          page_start: Math.min(...currentPages),
          page_end: Math.max(...currentPages),
        })
      }

      const overlapBuffer: string[] = []
      const overlapPages: number[] = []
      let overlapLen = 0

      for (let j = currentBuffer.length - 1; j >= 0; j--) {
        const item = currentBuffer[j]
        if (overlapLen + item.length <= OVERLAP_CHARS) {
          overlapBuffer.unshift(item)
          overlapPages.unshift(currentPages[j])
          overlapLen += item.length
        } else {
          break
        }
      }

      currentBuffer = [...overlapBuffer, seg.text]
      currentPages = [...overlapPages, seg.page]
      currentLength = currentBuffer.reduce((sum, item) => sum + item.length, 0)
    } else {
      currentBuffer.push(seg.text)
      currentPages.push(seg.page)
      currentLength += seg.text.length
    }
  }

  if (currentBuffer.length > 0) {
    const chunkText = currentBuffer.join('\n\n').trim()
    if (chunkText.length > 0) {

      if (rawChunks.length > 0 && chunkText.length < MIN_CHUNK_CHARS) {
        const lastChunk = rawChunks[rawChunks.length - 1]
        if (lastChunk.content.length + chunkText.length < TARGET_CHUNK_CHARS * 1.5) {
          lastChunk.content = `${lastChunk.content}\n\n${chunkText}`
          lastChunk.page_end = Math.max(lastChunk.page_end, ...currentPages)
        } else {
          rawChunks.push({
            content: chunkText,
            page_start: Math.min(...currentPages),
            page_end: Math.max(...currentPages),
          })
        }
      } else {
        rawChunks.push({
          content: chunkText,
          page_start: Math.min(...currentPages),
          page_end: Math.max(...currentPages),
        })
      }
    }
  }

  if (rawChunks.length === 0 && segments.length > 0) {
    const combined = segments.map((s) => s.text).join('\n\n')
    const pageNum = segments[0].page
    rawChunks.push({
      content: combined.slice(0, TARGET_CHUNK_CHARS),
      page_start: pageNum,
      page_end: segments[segments.length - 1].page,
    })
  }

  return rawChunks.map((chunk, index) => {
    const hash = createHash('sha256')
      .update(`${documentId}:${index}:${chunk.page_start}:${chunk.page_end}:${chunk.content}`)
      .digest('hex')

    const pagesInRange = sortedPages.filter(
      (p) => p.page_number >= chunk.page_start && p.page_number <= chunk.page_end
    )
    const location = computeChunkLocationMetadata(
      chunk.content,
      chunk.page_start,
      chunk.page_end,
      pagesInRange
    )

    return {
      document_id: documentId,
      chunk_index: index,
      page_start: chunk.page_start,
      page_end: chunk.page_end,
      content: chunk.content,
      content_hash: hash,
      original_page_number: location.original_page_number,
      original_page_index: location.original_page_index,
      start_char_offset: location.start_char_offset,
      end_char_offset: location.end_char_offset,
      block_id: location.block_id,
      source_locations: location.source_locations,
      bounding_boxes: location.bounding_boxes,
      extraction_method: location.extraction_method,
    }
  })
}

export function scopeContentHashToModel(baseHash: string, modelName: string): string {
  if (!modelName || modelName === 'gemini-embedding-2') {
    return baseHash
  }
  return createHash('sha256').update(`${modelName}:${baseHash}`).digest('hex')
}

export function validateChunksIntegrity(chunks: DocumentChunk[]): void {
  if (!Array.isArray(chunks)) {
    throw new Error('Chunks must be an array')
  }

  for (let i = 0; i < chunks.length; i++) {
    const c = chunks[i]
    if (c.chunk_index !== i) {
      throw new Error(`Non-contiguous chunk_index: expected ${i}, got ${c.chunk_index}`)
    }
    if (!c.content || c.content.trim().length === 0) {
      throw new Error(`Empty chunk content at index ${i}`)
    }
    if (c.page_start < 1 || c.page_end < c.page_start) {
      throw new Error(`Invalid page range at index ${i}: ${c.page_start} to ${c.page_end}`)
    }
    if (!c.content_hash || c.content_hash.length !== 64) {
      throw new Error(`Invalid content_hash at index ${i}`)
    }
  }
}
