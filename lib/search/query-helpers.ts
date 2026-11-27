export interface ExtractedMetadataItem {
  key?: string
  type?: string
  value_string?: string
  value_number?: number
  value?: unknown
}

export interface DocumentMetadataRecord {
  id: string
  filename: string
  doc_category?: string | null
  tags?: string[] | null
  page_count?: number | null
  extracted_data?: unknown
}

export interface QueryIntent {
  isBibliographic: boolean
  isOverview: boolean
}

const STOP_WORDS = new Set([
  'what', 'when', 'where', 'which', 'whose', 'whom', 'who', 'why', 'how',
  'this', 'that', 'these', 'those', 'with', 'from', 'about', 'into', 'your',
  'book', 'books', 'document', 'documents', 'file', 'files', 'pdf', 'pdfs',
  'page', 'pages', 'tell', 'explain', 'summarize', 'summary', 'find', 'show',
  'list', 'give', 'does', 'have', 'been', 'were', 'they', 'them', 'their',
  'there', 'here', 'some', 'more', 'most', 'very', 'much', 'many', 'also',
  'said', 'says', 'written', 'mentioned', 'discussed', 'covered', 'content',
])

const BIBLIOGRAPHIC_SYNONYMS = [
  'author',
  'authors',
  'publisher',
  'published',
  'copyright',
  'edition',
]

/**
 * Extracts a requested positive page number from a raw user question,
 * supporting formats like "page 100", "pg. 12", "100 page", or "100th page".
 */
export function extractExplicitPageNumber(query: string): number | null {
  if (!query || !query.trim()) return null

  const clean = query.trim()
  const match = clean.match(
    /(?:(?:pages?|pg\.?|p\.?|page\s*no\.?|page\s*number)\s*#?\s*(\d+)|\b(\d+)(?:st|nd|rd|th)?\s*pages?)\b/i
  )
  if (!match) return null

  const rawNum = match[1] || match[2]
  if (!rawNum) return null

  const parsed = parseInt(rawNum, 10)
  if (!Number.isInteger(parsed) || parsed <= 0 || parsed > 100_000) {
    return null
  }
  return parsed
}

/**
 * Classifies high-level bibliographic and overview intent so front-matter
 * pages and structured metadata can be included reliably.
 */
export function detectQueryIntent(query: string): QueryIntent {
  const clean = (query || '').trim()
  return {
    isBibliographic: /\b(writer|writers|author|authors|wrote|written\s+by|publisher|published|edition|isbn|eisbn|copyright|title\s+of)\b/i.test(
      clean
    ),
    isOverview: /\b(summary|summarize|overview|about\s+(?:this|the)\s+(?:book|document|pdf)|table\s+of\s+contents|contents|topics|chapters|syllabus|what\s+is\s+(?:this|the)\s+(?:book|document|pdf)\s+about)\b/i.test(
      clean
    ),
  }
}

/**
 * Removes common conversational question prefixes and boilerplate scope phrases.
 */
export function stripConversationalWrapper(query: string): string {
  return (query || '')
    .trim()
    .replace(
      /^(?:what\s+(?:is|are|were|was)|who\s+(?:is|are|was|wrote)|can\s+you\s+(?:explain|summarize|tell\s+me\s+about)|summarize\s+(?:the|my)?|list\s+(?:any|the)?|give\s+me\s+(?:an?|the)?|tell\s+me\s+(?:about)?)\s+/gi,
      ''
    )
    .replace(
      /\s+(?:across\s+my\s+documents|in\s+this\s+document|in\s+my\s+(?:vault|document)|of\s+this\s+(?:book|document|pdf)|from\s+the\s+(?:uploaded\s+)?documents?)\b/gi,
      ''
    )
    .trim()
}

/**
 * Extracts normalized search keywords for fallback page scanning and expands
 * bibliographic synonyms when asking about authorship or publication details.
 */
export function extractSearchKeywords(query: string): string[] {
  const clean = query.trim()
  if (!clean) return []

  const intent = detectQueryIntent(clean)
  const stripped = stripConversationalWrapper(clean)
  const sourceText = stripped.length >= 3 ? stripped : clean

  const tokens = sourceText
    .toLowerCase()
    .replace(/['’]s\b/g, '')
    .replace(/[^\p{L}\p{N}\s-]/gu, ' ')
    .split(/\s+/)
    .map((w) => w.trim())
    .filter((w) => w.length >= 3 && !STOP_WORDS.has(w))

  const keywordSet = new Set<string>(tokens)

  if (intent.isBibliographic) {
    for (const syn of BIBLIOGRAPHIC_SYNONYMS) {
      keywordSet.add(syn)
    }
  }

  return Array.from(keywordSet).slice(0, 6)
}

const PAGE_QUERY_FILLER_WORDS = new Set([
  ...STOP_WORDS,
  'say',
  'says',
  'please',
  'chapter',
  'section',
  'details',
  'detail',
  'happens',
  'happened',
  'matter',
])

/**
 * Checks whether a question contains topic terms beyond page-reference boilerplate.
 */
export function hasTopicTermsBeyondPageRef(query: string): boolean {
  const withoutPagePhrase = (query || '').replace(
    /(?:(?:pages?|pg\.?|p\.?|page\s*no\.?|page\s*number)\s*#?\s*\d+|\b\d+(?:st|nd|rd|th)?\s*pages?)\b/gi,
    ' '
  )

  const remainingTokens = withoutPagePhrase
    .toLowerCase()
    .replace(/['’]s\b/g, '')
    .replace(/[^\p{L}\p{N}\s-]/gu, ' ')
    .split(/\s+/)
    .map((w) => w.trim())
    .filter((w) => w.length >= 3 && !PAGE_QUERY_FILLER_WORDS.has(w))

  return remainingTokens.length > 0
}

/**
 * Formats stored document metadata (`extracted_data`, tags, category) into a
 * grounded evidence string so bibliographic and summary questions succeed
 * even when chunk embeddings are incomplete or front-matter pages are scanned.
 */
export function formatExtractedDataEvidence(doc: DocumentMetadataRecord): string | null {
  const parts: string[] = [`Document Metadata Summary for "${doc.filename}":`]

  if (doc.doc_category) {
    parts.push(`Category: ${doc.doc_category}`)
  }
  if (typeof doc.page_count === 'number' && doc.page_count > 0) {
    parts.push(`Total Pages: ${doc.page_count}`)
  }
  if (Array.isArray(doc.tags) && doc.tags.length > 0) {
    parts.push(`Topics/Tags: ${doc.tags.join(', ')}`)
  }

  const raw = doc.extracted_data
  let hasRichMetadata = false

  if (Array.isArray(raw)) {
    for (const item of raw as ExtractedMetadataItem[]) {
      const k = typeof item?.key === 'string' ? item.key.trim() : ''
      const v =
        item?.value_string ??
        (item?.value_number !== undefined ? String(item.value_number) : undefined) ??
        (item?.value !== undefined ? String(item.value) : undefined)
      if (k && v && String(v).trim()) {
        parts.push(`${k}: ${String(v).trim()}`)
        hasRichMetadata = true
      }
    }
  } else if (raw && typeof raw === 'object') {
    const obj = raw as Record<string, unknown>
    if (typeof obj.smart_title === 'string' && obj.smart_title.trim()) {
      parts.push(`Title: ${obj.smart_title.trim()}`)
      hasRichMetadata = true
    }
    if (typeof obj.summary === 'string' && obj.summary.trim()) {
      parts.push(`Summary: ${obj.summary.trim()}`)
      hasRichMetadata = true
    }
    if (Array.isArray(obj.metadata)) {
      for (const item of obj.metadata as ExtractedMetadataItem[]) {
        const k = typeof item?.key === 'string' ? item.key.trim() : ''
        const v =
          item?.value_string ??
          (item?.value_number !== undefined ? String(item.value_number) : undefined) ??
          (item?.value !== undefined ? String(item.value) : undefined)
        if (k && v && String(v).trim()) {
          parts.push(`${k}: ${String(v).trim()}`)
          hasRichMetadata = true
        }
      }
    }
  }

  if (!hasRichMetadata && (!doc.tags || doc.tags.length === 0)) {
    return null
  }

  return parts.join('\n')
}

const BOILERPLATE_PAGE_PATTERNS = [
  /^this page is intentionally left blank\.?$/i,
  /^intentionally left blank\.?$/i,
  /^blank page\.?$/i,
]

/**
 * Returns true if a front-matter page is empty or only contains publisher
 * boilerplate (e.g. "This page is intentionally left blank", short dedications).
 */
export function isBoilerplateFrontMatter(text: string | null | undefined): boolean {
  const normalized = (text || '').replace(/\s+/g, ' ').trim()
  if (normalized.length <= 35) return true
  if (BOILERPLATE_PAGE_PATTERNS.some((re) => re.test(normalized))) return true
  if (normalized.length < 80 && /intentionally left blank/i.test(normalized)) return true
  return false
}

/**
 * Builds the retrieval query for Ask AI, preserving prior-turn context for
 * pronoun/short follow-ups while preventing prior numbers from hijacking explicit page queries.
 */
export function buildFollowUpRetrievalQuery(
  cleanQuestion: string,
  history?: Array<{ role: string; content?: string }>,
  explicitPageNumber?: number | null
): string {
  const trimmed = (cleanQuestion || '').trim()
  if (!trimmed) return ''

  // Never prepend prior turns onto an explicit page query, or earlier page/number mentions can override it.
  if (explicitPageNumber !== undefined && explicitPageNumber !== null) {
    return trimmed
  }

  if (Array.isArray(history) && history.length > 0) {
    const isFollowUpPattern =
      /\b(it|its|they|them|their|this|that|these|those|more|further|detail|why|how so|what about)\b/i.test(
        trimmed
      ) || trimmed.length < 35

    if (isFollowUpPattern) {
      const lastUserTurn = [...history]
        .reverse()
        .find((t) => t.role === 'user' && t.content?.trim())
      if (lastUserTurn && lastUserTurn.content) {
        const cleanLast = lastUserTurn.content.trim().slice(0, 100)
        return `${cleanLast} ${trimmed}`
      }
    }
  }

  return trimmed
}
