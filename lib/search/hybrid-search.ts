import 'server-only'
import { SupabaseClient } from '@supabase/supabase-js'
import {
  embedSearchQuery,
  resolveEffectiveEmbeddingProvider,
} from '@/lib/ai/embeddings'
import { hasActiveBiometricLease } from '@/lib/auth/webauthn'
import {
  SearchResultItem,
  HybridSearchOptions,
  SemanticCandidate,
  LexicalCandidate,
  DEFAULT_SEMANTIC_SIMILARITY_THRESHOLD,
  NVIDIA_SEMANTIC_SIMILARITY_THRESHOLD,
  NVIDIA_RELAXED_SIMILARITY_THRESHOLD,
  CANDIDATE_LIMIT,
  containsWholeToken,
  isVideoDocument,
  isVideoSearchQuery,
  fuseAndFilterSearchResults,
} from './search-fusion'
import {
  DocumentMetadataRecord,
  QueryIntent,
  detectQueryIntent,
  extractExplicitPageNumber,
  extractSearchKeywords,
  formatExtractedDataEvidence,
  hasTopicTermsBeyondPageRef,
  isBoilerplateFrontMatter,
  stripConversationalWrapper,
} from './query-helpers'

export * from './search-fusion'
export * from './query-helpers'

/**
 * Returns the subset of document IDs that are currently locked and lack an active biometric lease.
 */
async function getDisallowedLockedDocIds(
  supabase: SupabaseClient,
  docIds: string[]
): Promise<Set<string>> {
  const uniqueIds = Array.from(new Set(docIds.filter(Boolean)))
  if (uniqueIds.length === 0) return new Set()

  const { data: lockedDocs } = await supabase
    .from('documents')
    .select('id')
    .in('id', uniqueIds)
    .eq('is_locked', true)

  if (!lockedDocs || lockedDocs.length === 0) {
    return new Set()
  }

  let userId: string | null = null
  try {
    const {
      data: { user },
    } = await supabase.auth.getUser()
    userId = user?.id || null
  } catch {
    userId = null
  }

  const allowedIds = new Set<string>()
  if (userId) {
    for (const doc of lockedDocs as Array<{ id: string }>) {
      const hasLease = await hasActiveBiometricLease(userId, doc.id)
      if (hasLease) {
        allowedIds.add(doc.id)
      }
    }
  }

  return new Set(
    (lockedDocs as Array<{ id: string }>)
      .map((d) => d.id)
      .filter((id) => !allowedIds.has(id))
  )
}

/**
 * Retrieves explicit page candidates (`pageNum` plus +/-1 neighbor pages) across either
 * the targeted document or unlocked completed documents containing that page number.
 */
async function fetchExplicitPageCandidates(
  supabase: SupabaseClient,
  pageNum: number,
  cleanQuery: string,
  filterDocId: string | null
): Promise<SearchResultItem[]> {
  try {
    let targetDoc: { id: string; filename: string; doc_category?: string } | null = null

    if (filterDocId) {
      const { data: docInfo } = await supabase
        .from('documents')
        .select('id, filename, doc_category, status')
        .eq('id', filterDocId)
        .maybeSingle()

      if (!docInfo || docInfo.status !== 'completed' || isVideoDocument(docInfo.doc_category, docInfo.filename)) {
        return []
      }
      targetDoc = {
        id: docInfo.id,
        filename: docInfo.filename,
        doc_category: docInfo.doc_category ?? undefined,
      }
    } else {
      const { data: pageHits } = await supabase
        .from('document_pages')
        .select(
          'document_id, extracted_text, documents!inner(id, filename, doc_category, status, is_locked, updated_at)'
        )
        .eq('page_number', pageNum)
        .eq('documents.status', 'completed')
        .limit(10)

      if (!Array.isArray(pageHits) || pageHits.length === 0) {
        return []
      }

      const hitDocIds = pageHits.map((r) => r.document_id as string)
      const disallowed = await getDisallowedLockedDocIds(supabase, hitDocIds)

      const keywords = extractSearchKeywords(cleanQuery)
      const scoredHits = pageHits
        .filter((r) => !disallowed.has(r.document_id as string))
        .filter((r) => ((r.extracted_text as string) || '').trim().length > 0)
        .map((r) => {
          const rawDoc = r.documents as unknown as
            | { id: string; filename: string; doc_category?: string; updated_at?: string }
            | Array<{ id: string; filename: string; doc_category?: string; updated_at?: string }>
          const docMeta = Array.isArray(rawDoc) ? rawDoc[0] : rawDoc
          if (isVideoDocument(docMeta?.doc_category, docMeta?.filename)) {
            return null
          }
          const lowerText = ((r.extracted_text as string) || '').toLowerCase()
          const lowerName = (docMeta?.filename || '').toLowerCase()
          const kwScore = keywords.reduce(
            (acc, kw) => acc + (lowerText.includes(kw) || lowerName.includes(kw) ? 1 : 0),
            0
          )
          const updatedAtMs = docMeta?.updated_at ? Date.parse(docMeta.updated_at) || 0 : 0
          return { docMeta, kwScore, updatedAtMs }
        })
        .filter((item): item is { docMeta: { id: string; filename: string; doc_category?: string; updated_at?: string }; kwScore: number; updatedAtMs: number } => Boolean(item && item.docMeta?.id))
        .sort((a, b) => b.kwScore - a.kwScore || b.updatedAtMs - a.updatedAtMs)

      if (scoredHits.length > 0 && scoredHits[0].docMeta) {
        targetDoc = {
          id: scoredHits[0].docMeta.id,
          filename: scoredHits[0].docMeta.filename,
          doc_category: scoredHits[0].docMeta.doc_category ?? undefined,
        }
      }
    }

    if (!targetDoc) {
      return []
    }

    const { data: pageRows } = await supabase
      .from('document_pages')
      .select('page_number, extracted_text')
      .eq('document_id', targetDoc.id)
      .gte('page_number', Math.max(1, pageNum - 1))
      .lte('page_number', pageNum + 1)
      .order('page_number', { ascending: true })

    if (!Array.isArray(pageRows) || pageRows.length === 0) {
      return []
    }

    const exactPage = pageRows.find((p) => p.page_number === pageNum)
    if (!exactPage || !(exactPage.extracted_text || '').trim()) {
      return []
    }

    const otherPages = pageRows.filter((p) => p.page_number !== pageNum)
    const orderedPages = [exactPage, ...otherPages]

    return orderedPages
      .filter((p) => (p.extracted_text || '').trim().length > 0)
      .map((p, idx) => ({
        chunk_id: `page_${targetDoc!.id}_${p.page_number}`,
        document_id: targetDoc!.id,
        filename: targetDoc!.filename || 'Document',
        doc_category: targetDoc!.doc_category,
        page_start: p.page_number,
        page_end: p.page_number,
        matching_pages: [p.page_number],
        chunk_index: idx,
        content: p.extracted_text,
        snippet: p.extracted_text.slice(0, 300),
        score: p.page_number === pageNum ? 1.0 : 0.85,
        rank_score: p.page_number === pageNum ? 1.0 : 0.85,
        is_exact_match: true,
      }))
  } catch (pageErr) {
    console.warn(`[Search] Error fetching explicit page ${pageNum}:`, pageErr)
    return []
  }
}

/**
 * Checks whether document_pages lexical search should run in addition to chunk RPCs
 * (for example when embeddings failed, are still indexing waves, or have sparse coverage).
 */
async function shouldRunPageFallbackSearch(
  supabase: SupabaseClient,
  filterDocId: string | null,
  semanticCount: number,
  lexicalCount: number
): Promise<boolean> {
  if (semanticCount === 0 && lexicalCount === 0) {
    return true
  }

  try {
    if (filterDocId) {
      const { data: docStatus } = await supabase
        .from('documents')
        .select('embedding_status, page_count')
        .eq('id', filterDocId)
        .maybeSingle()

      if (!docStatus || docStatus.embedding_status !== 'completed') {
        return true
      }

      if (typeof docStatus.page_count === 'number' && docStatus.page_count > 30) {
        const { count: chunkCount } = await supabase
          .from('document_chunks')
          .select('id', { count: 'exact', head: true })
          .eq('document_id', filterDocId)

        if (typeof chunkCount === 'number' && chunkCount < Math.ceil(docStatus.page_count / 12)) {
          return true
        }
      }
      return false
    }

    if (lexicalCount < 4) {
      return true
    }

    const { data: unindexedDocs } = await supabase
      .from('documents')
      .select('id')
      .eq('status', 'completed')
      .neq('embedding_status', 'completed')
      .not('tags', 'cs', '{"Free Tier"}')
      .limit(1)

    return Array.isArray(unindexedDocs) && unindexedDocs.length > 0
  } catch {
    return semanticCount === 0 || lexicalCount === 0
  }
}

/**
 * Scans extracted `document_pages` directly using AND-first + OR-supplemented
 * keyword ILIKE matching so multi-word queries locate the right section even on unindexed PDFs.
 */
async function fetchDocumentPagesLexicalCandidates(
  supabase: SupabaseClient,
  cleanQuery: string,
  intent: QueryIntent,
  filterDocId: string | null,
  limit: number
): Promise<LexicalCandidate[]> {
  const keywords = extractSearchKeywords(cleanQuery)
    .map((k) => k.replace(/[%_,()]/g, ''))
    .filter(Boolean)
  if (keywords.length === 0) return []

  type PageMatchRow = {
    document_id: string
    page_number: number
    extracted_text: string
    documents:
      | { filename?: string; doc_category?: string }
      | Array<{ filename?: string; doc_category?: string }>
      | null
  }

  const collected = new Map<string, PageMatchRow>()

  // For multi-keyword topic queries, intersect top terms first so broad single terms
  // cannot exhaust the limit before the target section appears.
  if (keywords.length >= 2 && !intent.isBibliographic) {
    const andTerms = keywords.slice(0, Math.min(3, keywords.length))
    let andQuery = supabase
      .from('document_pages')
      .select(
        'document_id, page_number, extracted_text, documents!inner(filename, doc_category, status, is_locked)'
      )
      .eq('documents.status', 'completed')

    if (filterDocId) {
      andQuery = andQuery.eq('document_id', filterDocId)
    }
    for (const term of andTerms) {
      andQuery = andQuery.ilike('extracted_text', `%${term}%`)
    }

    const { data: andRows } = await andQuery.order('page_number', { ascending: true }).limit(limit)
    if (Array.isArray(andRows)) {
      for (const row of andRows as PageMatchRow[]) {
        collected.set(`${row.document_id}:${row.page_number}`, row)
      }
    }

    if (collected.size === 0 && andTerms.length > 2) {
      let pairQuery = supabase
        .from('document_pages')
        .select(
          'document_id, page_number, extracted_text, documents!inner(filename, doc_category, status, is_locked)'
        )
        .eq('documents.status', 'completed')
        .ilike('extracted_text', `%${keywords[0]}%`)
        .ilike('extracted_text', `%${keywords[1]}%`)

      if (filterDocId) {
        pairQuery = pairQuery.eq('document_id', filterDocId)
      }
      const { data: pairRows } = await pairQuery.order('page_number', { ascending: true }).limit(limit)
      if (Array.isArray(pairRows)) {
        for (const row of pairRows as PageMatchRow[]) {
          collected.set(`${row.document_id}:${row.page_number}`, row)
        }
      }
    }
  }

  if (collected.size < limit) {
    const orFilter = keywords.map((k) => `extracted_text.ilike.%${k}%`).join(',')
    if (orFilter) {
      let pageQuery = supabase
        .from('document_pages')
        .select(
          'document_id, page_number, extracted_text, documents!inner(filename, doc_category, status, is_locked)'
        )
        .eq('documents.status', 'completed')
        .or(orFilter)
        .order('page_number', { ascending: true })
        .limit(Math.max(limit * 3, 30))

      if (filterDocId) {
        pageQuery = pageQuery.eq('document_id', filterDocId)
      }

      const { data: orRows } = await pageQuery
      if (Array.isArray(orRows)) {
        for (const row of orRows as PageMatchRow[]) {
          const key = `${row.document_id}:${row.page_number}`
          if (!collected.has(key)) {
            collected.set(key, row)
          }
        }
      }
    }
  }

  if (collected.size === 0) {
    return []
  }

  const lowerClean = cleanQuery.toLowerCase()
  return Array.from(collected.values())
    .flatMap((row, idx) => {
      const docMeta = Array.isArray(row.documents) ? row.documents[0] : row.documents
      if (isVideoDocument(docMeta?.doc_category, docMeta?.filename)) return []
      const text = row.extracted_text || ''
      if (!text.trim()) return []

      // Count only genuine whole-token matches so substrings like "dance" in "attendance" are excluded.
      const hitCount = keywords.filter((k) => containsWholeToken(text, k)).length
      const exactPhrase = containsWholeToken(text, lowerClean)
      const isExact =
        exactPhrase ||
        (keywords.length >= 2 && hitCount >= 2) ||
        (keywords.length === 1 && hitCount === 1)

      if (hitCount === 0 && !isExact) return []

      return [
        {
          chunk_id: `page_${row.document_id}_${row.page_number}`,
          document_id: row.document_id,
          filename: docMeta?.filename || 'Document',
          doc_category: docMeta?.doc_category,
          page_start: row.page_number,
          page_end: row.page_number,
          chunk_index: idx,
          content: text,
          rank_score: exactPhrase ? 0.9 : 0.1 + hitCount * 0.15,
          is_exact_match: isExact,
        },
      ]
    })
    .sort((a, b) => (b.rank_score ?? 0) - (a.rank_score ?? 0))
    .slice(0, limit)
}

/**
 * Searches `documents.filename`, `doc_category`, and `tags` on whole-word boundaries so
 * media files (e.g. Videos/Images with empty pages) and exact filenames remain searchable.
 */
async function fetchDocumentMetadataKeywordCandidates(
  supabase: SupabaseClient,
  cleanQuery: string,
  filterDocId: string | null,
  limit: number
): Promise<LexicalCandidate[]> {
  const keywords = extractSearchKeywords(cleanQuery)
    .map((k) => k.replace(/[%_,()]/g, ''))
    .filter(Boolean)
  if (keywords.length === 0) return []

  const orClauses = keywords
    .flatMap((k) => [`filename.ilike.%${k}%`, `doc_category.ilike.%${k}%`])
    .join(',')
  if (!orClauses) return []

  let metaQuery = supabase
    .from('documents')
    .select('id, filename, doc_category, tags, page_count, extracted_data, is_locked')
    .eq('status', 'completed')
    .or(orClauses)
    .limit(Math.max(limit * 3, 24))

  if (filterDocId) {
    metaQuery = metaQuery.eq('id', filterDocId)
  }

  const { data: docs } = await metaQuery
  if (!Array.isArray(docs) || docs.length === 0) return []

  const docIds = docs.map((d) => d.id as string)
  const disallowed = await getDisallowedLockedDocIds(supabase, docIds)

  const candidates: LexicalCandidate[] = []
  for (const rawDoc of docs as Array<DocumentMetadataRecord & { id: string }>) {
    if (disallowed.has(rawDoc.id)) continue
    if (isVideoDocument(rawDoc.doc_category, rawDoc.filename)) continue

    const normalizedFilename = (rawDoc.filename || '').replace(/[_-]+/g, ' ')
    const tagsText = Array.isArray(rawDoc.tags) ? rawDoc.tags.join(' ') : ''
    const formattedMeta = formatExtractedDataEvidence(rawDoc) || ''
    const combinedMeta = `${normalizedFilename} ${rawDoc.doc_category || ''} ${tagsText} ${formattedMeta}`.trim()

    const hitCount = keywords.filter((k) => containsWholeToken(combinedMeta, k)).length
    // Require all query terms to match on multi-word metadata queries (prevents generic "Video" matching "dance video").
    if (keywords.length >= 2 ? hitCount < Math.min(2, keywords.length) : hitCount === 0) {
      continue
    }

    const content =
      formattedMeta ||
      `${rawDoc.doc_category || 'Document'} file: ${rawDoc.filename}${tagsText ? ` (Tags: ${tagsText})` : ''}`

    candidates.push({
      chunk_id: `filemeta_${rawDoc.id}`,
      document_id: rawDoc.id,
      filename: rawDoc.filename,
      doc_category: rawDoc.doc_category ?? undefined,
      page_start: 1,
      page_end: 1,
      chunk_index: 0,
      content,
      rank_score: 0.75 + hitCount * 0.05,
      is_exact_match: hitCount === keywords.length,
    })
  }

  return candidates.sort((a, b) => (b.rank_score ?? 0) - (a.rank_score ?? 0)).slice(0, limit)
}

/**
 * Adds structured `documents.extracted_data` metadata and meaningful front-matter
 * pages (`page_number <= 10`) for bibliographic, overview, or single-document fallback queries.
 */
async function fetchMetadataAndFrontMatterCandidates(
  supabase: SupabaseClient,
  cleanQuery: string,
  intent: QueryIntent,
  filterDocId: string | null,
  hasExistingCandidates: boolean,
  requestedExplicitPage: number | null,
  limit: number
): Promise<LexicalCandidate[]> {
  if (requestedExplicitPage !== null) {
    return []
  }

  const shouldIncludeFrontMatter =
    intent.isBibliographic || intent.isOverview || (Boolean(filterDocId) && !hasExistingCandidates)

  if (!shouldIncludeFrontMatter) {
    return []
  }

  const results: LexicalCandidate[] = []

  let docQuery = supabase
    .from('documents')
    .select('id, filename, doc_category, tags, page_count, extracted_data, is_locked')
    .eq('status', 'completed')
    .order('updated_at', { ascending: false })
    .limit(filterDocId ? 1 : 6)

  if (filterDocId) {
    docQuery = docQuery.eq('id', filterDocId)
  }

  const { data: docs } = await docQuery
  if (!Array.isArray(docs) || docs.length === 0) {
    return []
  }

  const docIds = docs.map((d) => d.id as string)
  const disallowed = await getDisallowedLockedDocIds(supabase, docIds)
  const unlockedDocs = (docs as Array<DocumentMetadataRecord & { id: string }>).filter(
    (d) => !disallowed.has(d.id) && !isVideoDocument(d.doc_category, d.filename)
  )

  if (unlockedDocs.length === 0) {
    return []
  }

  const targetDocs = filterDocId ? unlockedDocs : unlockedDocs.slice(0, 2)

  for (const doc of targetDocs) {
    const metaText = formatExtractedDataEvidence(doc)
    if (metaText) {
      results.push({
        chunk_id: `meta_${doc.id}`,
        document_id: doc.id,
        filename: doc.filename || 'Document',
        doc_category: doc.doc_category ?? undefined,
        page_start: 1,
        page_end: 1,
        chunk_index: 0,
        content: metaText,
        rank_score: intent.isBibliographic || intent.isOverview ? 0.85 : 0.4,
        is_exact_match: true,
      })
    }

    const frontMatterEndPage = intent.isOverview ? 20 : 10
    const { data: introPages } = await supabase
      .from('document_pages')
      .select('page_number, extracted_text')
      .eq('document_id', doc.id)
      .lte('page_number', frontMatterEndPage)
      .order('page_number', { ascending: true })

    if (Array.isArray(introPages) && introPages.length > 0) {
      const meaningfulPages = introPages.filter(
        (p) => !isBoilerplateFrontMatter(p.extracted_text)
      )
      const cap = filterDocId ? limit : Math.min(4, limit)
      for (const p of meaningfulPages.slice(0, cap)) {
        results.push({
          chunk_id: `page_${doc.id}_${p.page_number}`,
          document_id: doc.id,
          filename: doc.filename || 'Document',
          doc_category: doc.doc_category ?? undefined,
          page_start: p.page_number,
          page_end: p.page_number,
          chunk_index: p.page_number,
          content: p.extracted_text,
          rank_score: p.page_number <= 5 ? 0.55 : 0.25,
          is_exact_match: false,
        })
      }
    }
  }

  return results
}

function sanitizeSqlLexicalCandidates(
  candidates: LexicalCandidate[],
  queryText: string
): LexicalCandidate[] {
  const keywords = extractSearchKeywords(queryText)
  if (keywords.length === 0) return candidates

  return candidates.filter((c) => {
    const exactWordPhrase = containsWholeToken(c.content, queryText)
    const anyWholeKeyword = keywords.some((k) => containsWholeToken(c.content, k))
    // When SQL FTS didn't match (rank_score ~0.1 fallback to ILIKE '%q%'), reject pure substring collisions like "attendance".
    if (c.is_exact_match && !exactWordPhrase) {
      c.is_exact_match = anyWholeKeyword && keywords.length === 1
    }
    if ((c.rank_score ?? 0) <= 0.11 && !anyWholeKeyword && !exactWordPhrase) {
      return false
    }
    return true
  })
}

function mergeLexicalCandidates(
  existing: LexicalCandidate[],
  additions: LexicalCandidate[]
): LexicalCandidate[] {
  const byId = new Map<string, LexicalCandidate>()
  for (const item of existing) {
    byId.set(item.chunk_id, item)
  }
  for (const item of additions) {
    const prev = byId.get(item.chunk_id)
    if (!prev || (item.rank_score ?? 0) > (prev.rank_score ?? 0)) {
      byId.set(item.chunk_id, item)
    }
  }
  return Array.from(byId.values())
}

export async function executeHybridSearch(
  supabase: SupabaseClient,
  query: string,
  options: HybridSearchOptions = {}
): Promise<SearchResultItem[]> {
  const cleanQuery = query.trim()
  if (!cleanQuery || isVideoSearchQuery(cleanQuery)) {
    return []
  }

  let embeddingProvider = resolveEffectiveEmbeddingProvider(options.apiKey).provider
  const filterDocId = options.documentId || null
  let defaultMinSimilarity =
    embeddingProvider === 'nvidia'
      ? NVIDIA_SEMANTIC_SIMILARITY_THRESHOLD
      : DEFAULT_SEMANTIC_SIMILARITY_THRESHOLD
  let minSimilarity =
    options.minSimilarity !== undefined
      ? options.minSimilarity
      : defaultMinSimilarity

  if (filterDocId) {
    const disallowed = await getDisallowedLockedDocIds(supabase, [filterDocId])
    if (disallowed.has(filterDocId)) {
      return []
    }
    const { data: scopedDoc } = await supabase
      .from('documents')
      .select('filename, doc_category')
      .eq('id', filterDocId)
      .maybeSingle()

    if (scopedDoc && isVideoDocument(scopedDoc.doc_category, scopedDoc.filename)) {
      return []
    }
  }

  const requestedPage =
    options.explicitPageNumber !== undefined
      ? options.explicitPageNumber
      : extractExplicitPageNumber(cleanQuery)
  const intent = detectQueryIntent(cleanQuery)
  const resultLimit = options.limit || 8

  let explicitPageCandidates: SearchResultItem[] = []
  if (requestedPage !== null) {
    explicitPageCandidates = await fetchExplicitPageCandidates(
      supabase,
      requestedPage,
      cleanQuery,
      filterDocId
    )
    // For pure explicit page requests (no additional topic words), return only the requested page neighborhood.
    if (explicitPageCandidates.length > 0 && !hasTopicTermsBeyondPageRef(cleanQuery)) {
      return explicitPageCandidates.slice(0, resultLimit)
    }
  }

  let queryEmbedding: number[] | null = null
  if (options.enableSemantic !== false) {
    try {
      queryEmbedding = await embedSearchQuery(cleanQuery, options.apiKey, {
        ...options.telemetry,
        feature: options.telemetry?.feature || 'semantic_search_embedding',
        documentId: options.telemetry?.documentId ?? filterDocId,
      })
      embeddingProvider = resolveEffectiveEmbeddingProvider(options.apiKey).provider
      defaultMinSimilarity =
        embeddingProvider === 'nvidia'
          ? NVIDIA_SEMANTIC_SIMILARITY_THRESHOLD
          : DEFAULT_SEMANTIC_SIMILARITY_THRESHOLD
      if (options.minSimilarity === undefined) {
        minSimilarity = defaultMinSimilarity
      }
    } catch (err) {
      console.warn(`[Search] Semantic query embedding failed, falling back to lexical-only:`, err)
    }
  }

  let semanticCandidates: SemanticCandidate[] = []
  if (queryEmbedding) {
    const { data, error } = await supabase.rpc('match_document_chunks', {
      p_query_embedding: JSON.stringify(queryEmbedding),
      p_match_count: CANDIDATE_LIMIT,
      p_similarity_threshold: minSimilarity,
      p_filter_document_id: filterDocId,
    })

    if (!error && Array.isArray(data)) {
      semanticCandidates = data
    } else if (error) {
      console.warn(`[Search] match_document_chunks RPC error:`, error.message)
    }
  }

  let lexicalCandidates: LexicalCandidate[] = []
  const { data: lexData, error: lexError } = await supabase.rpc('search_document_chunks_lexical', {
    p_query_text: cleanQuery,
    p_match_count: CANDIDATE_LIMIT,
    p_filter_document_id: filterDocId,
  })

  if (!lexError && Array.isArray(lexData)) {
    lexicalCandidates = sanitizeSqlLexicalCandidates(lexData, cleanQuery)
  } else if (lexError) {
    console.warn(`[Search] search_document_chunks_lexical RPC error:`, lexError.message)
  }

  if (lexicalCandidates.length === 0) {
    const strippedQuery = stripConversationalWrapper(cleanQuery)
    if (strippedQuery && strippedQuery.length >= 3 && strippedQuery !== cleanQuery) {
      const { data: retryLexData } = await supabase.rpc('search_document_chunks_lexical', {
        p_query_text: strippedQuery,
        p_match_count: CANDIDATE_LIMIT,
        p_filter_document_id: filterDocId,
      })
      if (Array.isArray(retryLexData) && retryLexData.length > 0) {
        lexicalCandidates = sanitizeSqlLexicalCandidates(retryLexData, strippedQuery)
      }
    }
  }

  const runPageFallback = await shouldRunPageFallbackSearch(
    supabase,
    filterDocId,
    semanticCandidates.length,
    lexicalCandidates.length
  )

  if (runPageFallback) {
    try {
      const pageHits = await fetchDocumentPagesLexicalCandidates(
        supabase,
        cleanQuery,
        intent,
        filterDocId,
        Math.max(12, resultLimit)
      )
      lexicalCandidates = mergeLexicalCandidates(lexicalCandidates, pageHits)
    } catch (pageSearchErr) {
      console.warn('[Search] document_pages lexical fallback failed:', pageSearchErr)
    }
  }

  if (requestedPage === null) {
    try {
      const fileMetaHits = await fetchDocumentMetadataKeywordCandidates(
        supabase,
        cleanQuery,
        filterDocId,
        resultLimit
      )
      lexicalCandidates = mergeLexicalCandidates(lexicalCandidates, fileMetaHits)
    } catch (fileMetaErr) {
      console.warn('[Search] document metadata keyword search failed:', fileMetaErr)
    }
  }

  // Add metadata & front-matter pages for bibliographic/summary queries or unindexed single-doc fallbacks.
  try {
    const metaAndIntroHits = await fetchMetadataAndFrontMatterCandidates(
      supabase,
      cleanQuery,
      intent,
      filterDocId,
      semanticCandidates.length > 0 || lexicalCandidates.length > 0,
      requestedPage,
      resultLimit
    )
    lexicalCandidates = mergeLexicalCandidates(lexicalCandidates, metaAndIntroHits)
  } catch (metaErr) {
    console.warn('[Search] metadata/front-matter enrichment failed:', metaErr)
  }

  // Only fall back to early document chunks if NO explicit page was requested and nothing matched.
  if (
    requestedPage === null &&
    semanticCandidates.length === 0 &&
    lexicalCandidates.length === 0 &&
    filterDocId
  ) {
    const { data: docFallbackChunks, error: docFallbackErr } = await supabase
      .from('document_chunks')
      .select(
        'id, document_id, page_start, page_end, chunk_index, content, original_page_number, original_page_index, start_char_offset, end_char_offset, block_id, source_locations, bounding_boxes, extraction_method'
      )
      .eq('document_id', filterDocId)
      .order('chunk_index', { ascending: true })
      .limit(resultLimit)

    let resolvedFallbackChunks: Array<Record<string, unknown>> | null = docFallbackChunks as Array<Record<string, unknown>> | null
    if (docFallbackErr && (docFallbackErr.code === '42703' || docFallbackErr.message?.includes('column'))) {
      const legacyFallback = await supabase
        .from('document_chunks')
        .select('id, document_id, page_start, page_end, chunk_index, content')
        .eq('document_id', filterDocId)
        .order('chunk_index', { ascending: true })
        .limit(resultLimit)
      resolvedFallbackChunks = legacyFallback.data as Array<Record<string, unknown>> | null
    }

    if (Array.isArray(resolvedFallbackChunks) && resolvedFallbackChunks.length > 0) {
      const { data: docInfo } = await supabase
        .from('documents')
        .select('filename, doc_category')
        .eq('id', filterDocId)
        .single()

      lexicalCandidates = resolvedFallbackChunks.map((c) => ({
        chunk_id: String(c.id),
        document_id: String(c.document_id),
        filename: docInfo?.filename || 'Document',
        doc_category: docInfo?.doc_category,
        page_start: Number(c.page_start),
        page_end: Number(c.page_end),
        chunk_index: Number(c.chunk_index),
        content: String(c.content || ''),
        rank_score: 0.1,
        is_exact_match: false,
        original_page_number: typeof c.original_page_number === 'number' ? c.original_page_number : Number(c.page_start),
        original_page_index: typeof c.original_page_index === 'number' ? c.original_page_index : Math.max(0, Number(c.page_start) - 1),
        start_char_offset: typeof c.start_char_offset === 'number' ? c.start_char_offset : null,
        end_char_offset: typeof c.end_char_offset === 'number' ? c.end_char_offset : null,
        block_id: typeof c.block_id === 'string' ? c.block_id : null,
        source_locations: Array.isArray(c.source_locations) ? c.source_locations : undefined,
        bounding_boxes: Array.isArray(c.bounding_boxes) ? c.bounding_boxes : undefined,
        extraction_method: typeof c.extraction_method === 'string' ? c.extraction_method : null,
      }))
    }
  }

  const candidateDocIds = Array.from(
    new Set([
      ...semanticCandidates.map((c) => c.document_id),
      ...lexicalCandidates.map((c) => c.document_id),
    ])
  )

  const disallowedDocIds = await getDisallowedLockedDocIds(supabase, candidateDocIds)
  semanticCandidates = semanticCandidates.filter(
    (c) => !disallowedDocIds.has(c.document_id) && !isVideoDocument(c.doc_category, c.filename)
  )
  lexicalCandidates = lexicalCandidates.filter(
    (c) => !disallowedDocIds.has(c.document_id) && !isVideoDocument(c.doc_category, c.filename)
  )

  // Guard explicit missing-page requests: never return low-confidence semantic front pages as fake matches.
  if (requestedPage !== null && explicitPageCandidates.length === 0 && !hasTopicTermsBeyondPageRef(cleanQuery)) {
    return []
  }

  let documentResults = fuseAndFilterSearchResults(
    semanticCandidates,
    lexicalCandidates,
    cleanQuery,
    { ...options, minSimilarity }
  )

  // Two-pass conceptual relaxation only within a user-selected document (`filterDocId`),
  // preventing 0.50-0.59 unrelated cross-vault noise (e.g. exam forms on unrelated queries).
  if (
    Boolean(filterDocId) &&
    documentResults.length === 0 &&
    queryEmbedding &&
    options.minSimilarity === undefined &&
    explicitPageCandidates.length === 0
  ) {
    const RELAXED_THRESHOLD =
      embeddingProvider === 'nvidia' ? NVIDIA_RELAXED_SIMILARITY_THRESHOLD : 0.52
    const { data: relaxedData, error: relaxedErr } = await supabase.rpc('match_document_chunks', {
      p_query_embedding: JSON.stringify(queryEmbedding),
      p_match_count: CANDIDATE_LIMIT,
      p_similarity_threshold: RELAXED_THRESHOLD,
      p_filter_document_id: filterDocId,
    })

    if (!relaxedErr && Array.isArray(relaxedData) && relaxedData.length > 0) {
      const relaxedDocIds = Array.from(
        new Set((relaxedData as SemanticCandidate[]).map((c) => c.document_id))
      )
      const relaxedDisallowed = await getDisallowedLockedDocIds(supabase, relaxedDocIds)
      const filteredRelaxed = (relaxedData as SemanticCandidate[]).filter(
        (c) => !relaxedDisallowed.has(c.document_id)
      )
      if (filteredRelaxed.length > 0) {
        semanticCandidates = filteredRelaxed
        documentResults = fuseAndFilterSearchResults(
          semanticCandidates,
          lexicalCandidates,
          cleanQuery,
          { ...options, minSimilarity: RELAXED_THRESHOLD }
        )
      }
    }
  }

  console.log(
    `[Search] queryLength=${cleanQuery.length} semanticCandidates=${semanticCandidates.length} lexicalCandidates=${lexicalCandidates.length} finalDocumentResults=${documentResults.length}`
  )

  if (explicitPageCandidates.length > 0) {
    const seen = new Set(explicitPageCandidates.map((p) => p.chunk_id))
    const merged = [
      ...explicitPageCandidates,
      ...documentResults.filter((r) => !seen.has(r.chunk_id)),
    ]
    return merged.slice(0, resultLimit)
  }

  return documentResults
}

export async function executeHybridPassageSearch(
  supabase: SupabaseClient,
  query: string,
  options: HybridSearchOptions = {}
): Promise<SearchResultItem[]> {
  return executeHybridSearch(supabase, query, {
    ...options,
    deduplicateByDocument: false,
  })
}
