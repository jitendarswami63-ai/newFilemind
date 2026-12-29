import 'server-only'
import { SupabaseClient } from '@supabase/supabase-js'
import {
  embedSearchQuery,
  resolveEffectiveEmbeddingProvider,
} from '@/lib/ai/embeddings'
import { getActiveBiometricLeaseDocIds } from '@/lib/auth/webauthn'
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
import {
  getCachedLockedDocs,
  getCachedUnindexedDocs,
  getMigration23RpcSupport,
  getOrComputeLexicalCandidates,
  setCachedLockedDocs,
  setCachedUnindexedDocs,
  setMigration23RpcSupport,
  type LockedDocsSnapshot,
  type UnindexedDocsSnapshot,
} from './search-cache'

export * from './search-fusion'
export * from './query-helpers'

const LARGE_UNINDEXED_PAGE_THRESHOLD = 80

async function resolveUserId(
  supabase: SupabaseClient,
  providedUserId?: string
): Promise<string | null> {
  if (providedUserId) return providedUserId
  try {
    const authClient = supabase.auth as unknown as {
      getClaims?: () => Promise<{ data?: { claims?: { sub?: string } } | null }>
      getUser: () => Promise<{ data: { user: { id: string } | null } }>
    }
    if (typeof authClient.getClaims === 'function') {
      const claimsRes = await authClient.getClaims()
      const sub = claimsRes?.data?.claims?.sub
      if (sub) return sub
    }
    const {
      data: { user },
    } = await authClient.getUser()
    return user?.id || null
  } catch {
    return null
  }
}

function isMissingRpcError(err: { code?: string; message?: string } | null | undefined): boolean {
  if (!err) return false
  const msg = (err.message || '').toLowerCase()
  return (
    err.code === '42883' ||
    err.code === 'PGRST202' ||
    msg.includes('could not find the function') ||
    msg.includes('does not exist')
  )
}

/**
 * Resolves all currently locked documents for a user in a single batched lookup
 * cached briefly per userId and bounded by earliest biometric lease expiration.
 */
export async function resolveUserLockedDocState(
  supabase: SupabaseClient,
  userId?: string | null
): Promise<LockedDocsSnapshot> {
  if (!userId) {
    return {
      disallowedIds: new Set<string>(),
      earliestLeaseExpiresAtMs: null,
      cachedAt: Date.now(),
    }
  }

  const cached = getCachedLockedDocs(userId)
  if (cached) {
    return cached
  }

  const { data: lockedDocs, error: lockedErr } = await supabase
    .from('documents')
    .select('id')
    .eq('user_id', userId)
    .eq('is_locked', true)

  if (lockedErr) {
    console.warn('[Search] Locked documents lookup failed:', lockedErr.message)
    return {
      disallowedIds: new Set<string>(),
      earliestLeaseExpiresAtMs: null,
      cachedAt: Date.now(),
    }
  }

  if (!lockedDocs || lockedDocs.length === 0) {
    setCachedLockedDocs(userId, new Set(), null)
    return {
      disallowedIds: new Set<string>(),
      earliestLeaseExpiresAtMs: null,
      cachedAt: Date.now(),
    }
  }

  const lockedIds = (lockedDocs as Array<{ id: string }>).map((d) => d.id).filter(Boolean)
  const { activeDocIds, earliestExpiresAtMs } = await getActiveBiometricLeaseDocIds(
    userId,
    lockedIds
  )

  const disallowedIds = new Set(lockedIds.filter((id) => !activeDocIds.has(id)))
  setCachedLockedDocs(userId, disallowedIds, earliestExpiresAtMs)
  return {
    disallowedIds,
    earliestLeaseExpiresAtMs: earliestExpiresAtMs,
    cachedAt: Date.now(),
  }
}

/**
 * Returns the subset of document IDs that are currently locked and lack an active biometric lease.
 */
async function getDisallowedLockedDocIds(
  supabase: SupabaseClient,
  docIds: string[],
  userId?: string | null,
  preloadedDisallowed?: Set<string>
): Promise<Set<string>> {
  const uniqueIds = Array.from(new Set(docIds.filter(Boolean)))
  if (uniqueIds.length === 0) return new Set()

  if (preloadedDisallowed) {
    const subset = new Set<string>()
    for (const id of uniqueIds) {
      if (preloadedDisallowed.has(id)) subset.add(id)
    }
    return subset
  }

  const resolvedUserId = await resolveUserId(supabase, userId ?? undefined)
  if (resolvedUserId) {
    const state = await resolveUserLockedDocState(supabase, resolvedUserId)
    const subset = new Set<string>()
    for (const id of uniqueIds) {
      if (state.disallowedIds.has(id)) subset.add(id)
    }
    return subset
  }

  return new Set()
}

/**
 * Loads and briefly caches the user's completed documents that have not finished
 * vector indexing yet (excluding Free Tier storage-only uploads).
 */
async function getUnindexedDocsSnapshot(
  supabase: SupabaseClient,
  userId: string | null,
  filterDocId: string | null
): Promise<UnindexedDocsSnapshot> {
  if (userId && !filterDocId) {
    const cached = getCachedUnindexedDocs(userId)
    if (cached) return cached
  }

  let q = supabase
    .from('documents')
    .select('id, filename, doc_category, is_locked, page_count')
    .eq('status', 'completed')
    .neq('embedding_status', 'completed')
    .not('tags', 'cs', '{"Free Tier"}')

  if (filterDocId) {
    q = q.eq('id', filterDocId)
  }

  const { data, error } = await q
  if (error) {
    console.warn('[Search] Unindexed documents lookup failed:', error.message)
  }

  const docIds: string[] = []
  const smallDocIds: string[] = []
  const largeDocIds: string[] = []
  const metaById = new Map<
    string,
    { id: string; filename: string; doc_category?: string; is_locked: boolean }
  >()

  if (Array.isArray(data)) {
    for (const row of data as Array<{
      id: string
      filename?: string | null
      doc_category?: string | null
      is_locked?: boolean | null
      page_count?: number | null
    }>) {
      if (!row?.id || isVideoDocument(row.doc_category, row.filename)) continue
      docIds.push(row.id)
      if (typeof row.page_count === 'number' && row.page_count > LARGE_UNINDEXED_PAGE_THRESHOLD) {
        largeDocIds.push(row.id)
      } else {
        smallDocIds.push(row.id)
      }
      metaById.set(row.id, {
        id: row.id,
        filename: row.filename || 'Document',
        doc_category: row.doc_category ?? undefined,
        is_locked: Boolean(row.is_locked),
      })
    }
  }

  const snapshot: UnindexedDocsSnapshot = {
    docIds,
    smallDocIds,
    largeDocIds,
    metaById,
    cachedAt: Date.now(),
  }

  if (userId && !filterDocId && !error && Array.isArray(data)) {
    setCachedUnindexedDocs(userId, snapshot)
  }

  return snapshot
}

/**
 * Retrieves explicit page candidates (`pageNum` plus +/-1 neighbor pages) across either
 * the targeted document or unlocked completed documents containing that page number.
 */
async function fetchExplicitPageCandidates(
  supabase: SupabaseClient,
  pageNum: number,
  cleanQuery: string,
  filterDocId: string | null,
  disallowedIds: Set<string>
): Promise<SearchResultItem[]> {
  try {
    let targetDoc: { id: string; filename: string; doc_category?: string } | null = null

    if (filterDocId) {
      if (disallowedIds.has(filterDocId)) {
        return []
      }
      const { data: docInfo } = await supabase
        .from('documents')
        .select('id, filename, doc_category, status')
        .eq('id', filterDocId)
        .maybeSingle()

      if (
        !docInfo ||
        docInfo.status !== 'completed' ||
        isVideoDocument(docInfo.doc_category, docInfo.filename)
      ) {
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

      const keywords = extractSearchKeywords(cleanQuery)
      const scoredHits = pageHits
        .filter((r) => !disallowedIds.has(r.document_id as string))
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
        .filter(
          (
            item
          ): item is {
            docMeta: { id: string; filename: string; doc_category?: string; updated_at?: string }
            kwScore: number
            updatedAtMs: number
          } => Boolean(item && item.docMeta?.id)
        )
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
 * Searches extracted `document_pages` via indexed Migration 23 FTS RPC when present,
 * falling back cleanly to parallel document-scoped `ILIKE` scans for unindexed docs
 * (avoiding slow cross-table `!inner` RLS joins).
 */
async function fetchDocumentPagesLexicalCandidates(
  supabase: SupabaseClient,
  cleanQuery: string,
  intent: QueryIntent,
  filterDocId: string | null,
  limit: number,
  unindexedSnapshot: UnindexedDocsSnapshot,
  disallowedIds: Set<string>,
  options: { onlyUnindexed?: boolean } = {}
): Promise<LexicalCandidate[]> {
  const keywords = extractSearchKeywords(cleanQuery)
    .map((k) => k.replace(/[%_,()]/g, ''))
    .filter(Boolean)
  if (keywords.length === 0) return []

  const onlyUnindexed = options.onlyUnindexed ?? true

  // Fast indexed path when Migration 23 (GIN FTS + pg_trgm on document_pages) is active
  if (getMigration23RpcSupport() !== false) {
    const { data: rpcRows, error: rpcErr } = await supabase.rpc('search_document_pages_lexical', {
      p_query_text: cleanQuery,
      p_match_count: Math.max(limit * 2, 24),
      p_filter_document_id: filterDocId,
      p_only_unindexed: onlyUnindexed,
    })

    if (!rpcErr && Array.isArray(rpcRows)) {
      setMigration23RpcSupport(true)
      const lowerClean = cleanQuery.toLowerCase()
      return (rpcRows as Array<{
        document_id: string
        filename?: string
        doc_category?: string
        page_number: number
        extracted_text: string
        rank_score?: number
        is_exact_match?: boolean
      }>)
        .flatMap((row, idx) => {
          if (disallowedIds.has(row.document_id)) return []
          if (isVideoDocument(row.doc_category, row.filename)) return []
          const text = row.extracted_text || ''
          if (!text.trim()) return []
          const hitCount = keywords.filter((k) => containsWholeToken(text, k)).length
          const exactPhrase = Boolean(row.is_exact_match) || containsWholeToken(text, lowerClean)
          const isExact =
            exactPhrase ||
            (keywords.length >= 2 && hitCount >= 2) ||
            (keywords.length === 1 && hitCount === 1)
          if (hitCount === 0 && !isExact) return []

          return [
            {
              chunk_id: `page_${row.document_id}_${row.page_number}`,
              document_id: row.document_id,
              filename: row.filename || 'Document',
              doc_category: row.doc_category ?? undefined,
              page_start: row.page_number,
              page_end: row.page_number,
              chunk_index: idx,
              content: text,
              rank_score: exactPhrase ? 0.9 : Math.max(row.rank_score ?? 0, 0.1 + hitCount * 0.15),
              is_exact_match: isExact,
            },
          ]
        })
        .sort((a, b) => (b.rank_score ?? 0) - (a.rank_score ?? 0))
        .slice(0, limit)
    }

    if (isMissingRpcError(rpcErr)) {
      setMigration23RpcSupport(false)
    }
  }

  // Legacy pre-Migration 23 fallback: scope strictly to eligible unindexed IDs when available
  // so already-indexed PDFs never cause redundant table scans, and avoid nested `!inner` joins.
  const eligibleSmallIds = unindexedSnapshot.smallDocIds.filter((id) => !disallowedIds.has(id))
  const eligibleLargeIds = unindexedSnapshot.largeDocIds.filter((id) => !disallowedIds.has(id))

  type RawPageRow = {
    document_id: string
    page_number: number
    extracted_text: string
  }

  const queries: Array<PromiseLike<RawPageRow[]>> = []

  if (eligibleSmallIds.length > 0) {
    const orFilter = keywords.map((k) => `extracted_text.ilike.%${k}%`).join(',')
    queries.push(
      supabase
        .from('document_pages')
        .select('document_id, page_number, extracted_text')
        .in('document_id', eligibleSmallIds)
        .or(orFilter)
        .order('page_number', { ascending: true })
        .limit(Math.max(limit * 3, 24))
        .then((r) => (Array.isArray(r.data) ? (r.data as RawPageRow[]) : []))
    )
  }

  if (eligibleLargeIds.length > 0) {
    // For huge unindexed books (>80 pages), require top keywords with AND when multi-word
    // so early generic terms don't exhaust limits and sequential scans stay bounded.
    let largeQuery = supabase
      .from('document_pages')
      .select('document_id, page_number, extracted_text')
      .in('document_id', eligibleLargeIds)

    if (keywords.length >= 2 && !intent.isBibliographic) {
      for (const term of keywords.slice(0, Math.min(3, keywords.length))) {
        largeQuery = largeQuery.ilike('extracted_text', `%${term}%`)
      }
    } else {
      const orFilter = keywords.map((k) => `extracted_text.ilike.%${k}%`).join(',')
      largeQuery = largeQuery.or(orFilter)
    }

    queries.push(
      largeQuery
        .order('page_number', { ascending: true })
        .limit(Math.max(limit * 2, 16))
        .then((r) => (Array.isArray(r.data) ? (r.data as RawPageRow[]) : []))
    )
  }

  if (queries.length === 0 && !onlyUnindexed) {
    const orFilter = keywords.map((k) => `extracted_text.ilike.%${k}%`).join(',')
    let fallbackQ = supabase
      .from('document_pages')
      .select('document_id, page_number, extracted_text')
      .or(orFilter)
      .order('page_number', { ascending: true })
      .limit(Math.max(limit * 2, 20))
    if (filterDocId) {
      fallbackQ = fallbackQ.eq('document_id', filterDocId)
    }
    queries.push(
      fallbackQ.then((r) => (Array.isArray(r.data) ? (r.data as RawPageRow[]) : []))
    )
  }

  if (queries.length === 0) return []

  const batches = await Promise.all(queries)
  const collected = new Map<string, RawPageRow>()
  for (const batch of batches) {
    for (const row of batch) {
      const key = `${row.document_id}:${row.page_number}`
      if (!collected.has(key)) {
        collected.set(key, row)
      }
    }
  }

  if (collected.size === 0) return []

  // Resolve metadata for any rows not already cached in unindexedSnapshot
  const missingMetaDocIds = Array.from(
    new Set(
      Array.from(collected.values())
        .map((r) => r.document_id)
        .filter((id) => !unindexedSnapshot.metaById.has(id) && !disallowedIds.has(id))
    )
  )
  const extraMeta = new Map<string, { filename: string; doc_category?: string; status?: string }>()
  if (missingMetaDocIds.length > 0) {
    const { data: docRows } = await supabase
      .from('documents')
      .select('id, filename, doc_category, status')
      .in('id', missingMetaDocIds)
    if (Array.isArray(docRows)) {
      for (const d of docRows as Array<{
        id: string
        filename?: string
        doc_category?: string
        status?: string
      }>) {
        extraMeta.set(d.id, {
          filename: d.filename || 'Document',
          doc_category: d.doc_category ?? undefined,
          status: d.status ?? undefined,
        })
      }
    }
  }

  const lowerClean = cleanQuery.toLowerCase()
  return Array.from(collected.values())
    .flatMap((row, idx) => {
      if (disallowedIds.has(row.document_id)) return []
      const cachedMeta = unindexedSnapshot.metaById.get(row.document_id)
      const fetchedMeta = extraMeta.get(row.document_id)
      if (fetchedMeta && fetchedMeta.status && fetchedMeta.status !== 'completed') return []
      const filename = cachedMeta?.filename || fetchedMeta?.filename || 'Document'
      const docCategory = cachedMeta?.doc_category || fetchedMeta?.doc_category
      if (isVideoDocument(docCategory, filename)) return []

      const text = row.extracted_text || ''
      if (!text.trim()) return []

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
          filename,
          doc_category: docCategory,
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
 * media files and exact filenames remain searchable.
 */
async function fetchDocumentMetadataKeywordCandidates(
  supabase: SupabaseClient,
  cleanQuery: string,
  filterDocId: string | null,
  limit: number,
  userId: string | null,
  disallowedIds: Set<string>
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

  // Only perform an extra lock check for docs not covered by resolved user disallowedIds
  let effectiveDisallowed = disallowedIds
  if (!userId) {
    const docIds = docs.map((d) => d.id as string)
    effectiveDisallowed = await getDisallowedLockedDocIds(supabase, docIds, null)
  }

  const candidates: LexicalCandidate[] = []
  for (const rawDoc of docs as Array<DocumentMetadataRecord & { id: string; is_locked?: boolean }>) {
    if (effectiveDisallowed.has(rawDoc.id)) continue
    if (isVideoDocument(rawDoc.doc_category, rawDoc.filename)) continue

    const normalizedFilename = (rawDoc.filename || '').replace(/[_-]+/g, ' ')
    const tagsText = Array.isArray(rawDoc.tags) ? rawDoc.tags.join(' ') : ''
    const formattedMeta = formatExtractedDataEvidence(rawDoc) || ''
    const combinedMeta = `${normalizedFilename} ${rawDoc.doc_category || ''} ${tagsText} ${formattedMeta}`.trim()

    const hitCount = keywords.filter((k) => containsWholeToken(combinedMeta, k)).length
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
  intent: QueryIntent,
  filterDocId: string | null,
  hasExistingCandidates: boolean,
  requestedExplicitPage: number | null,
  limit: number,
  userId: string | null,
  disallowedIds: Set<string>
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

  let effectiveDisallowed = disallowedIds
  if (!userId) {
    effectiveDisallowed = await getDisallowedLockedDocIds(
      supabase,
      docs.map((d) => d.id as string),
      null
    )
  }

  const unlockedDocs = (docs as Array<DocumentMetadataRecord & { id: string }>).filter(
    (d) => !effectiveDisallowed.has(d.id) && !isVideoDocument(d.doc_category, d.filename)
  )

  if (unlockedDocs.length === 0) {
    return []
  }

  const targetDocs = filterDocId ? unlockedDocs : unlockedDocs.slice(0, 2)
  const frontMatterEndPage = intent.isOverview ? 20 : 10
  const cap = filterDocId ? limit : Math.min(4, limit)

  const pageBatches = await Promise.all(
    targetDocs.map((doc) =>
      supabase
        .from('document_pages')
        .select('page_number, extracted_text')
        .eq('document_id', doc.id)
        .lte('page_number', frontMatterEndPage)
        .order('page_number', { ascending: true })
        .then((r) => (Array.isArray(r.data) ? r.data : []))
    )
  )

  targetDocs.forEach((doc, idx) => {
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

    const introPages = pageBatches[idx]
    if (introPages.length > 0) {
      const meaningfulPages = introPages.filter(
        (p) => !isBoilerplateFrontMatter(p.extracted_text)
      )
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
  })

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

async function runLexicalChunkRpc(
  supabase: SupabaseClient,
  cleanQuery: string,
  filterDocId: string | null
): Promise<LexicalCandidate[]> {
  const { data: lexData, error: lexError } = await supabase.rpc('search_document_chunks_lexical', {
    p_query_text: cleanQuery,
    p_match_count: CANDIDATE_LIMIT,
    p_filter_document_id: filterDocId,
  })

  if (!lexError && Array.isArray(lexData) && lexData.length > 0) {
    return sanitizeSqlLexicalCandidates(lexData as LexicalCandidate[], cleanQuery)
  }
  if (lexError) {
    console.warn('[Search] search_document_chunks_lexical RPC error:', lexError.message)
  }

  const strippedQuery = stripConversationalWrapper(cleanQuery)
  if (strippedQuery && strippedQuery.length >= 3 && strippedQuery !== cleanQuery) {
    const { data: retryLexData } = await supabase.rpc('search_document_chunks_lexical', {
      p_query_text: strippedQuery,
      p_match_count: CANDIDATE_LIMIT,
      p_filter_document_id: filterDocId,
    })
    if (Array.isArray(retryLexData) && retryLexData.length > 0) {
      return sanitizeSqlLexicalCandidates(retryLexData as LexicalCandidate[], strippedQuery)
    }
  }

  return []
}

async function runSemanticVectorSearch(
  supabase: SupabaseClient,
  cleanQuery: string,
  filterDocId: string | null,
  options: HybridSearchOptions
): Promise<{
  candidates: SemanticCandidate[]
  queryEmbedding: number[] | null
  embeddingProvider: 'nvidia' | 'gemini'
  effectiveMinSimilarity: number
}> {
  let embeddingProvider = resolveEffectiveEmbeddingProvider(options.apiKey).provider
  let effectiveMinSimilarity =
    options.minSimilarity !== undefined
      ? options.minSimilarity
      : embeddingProvider === 'nvidia'
        ? NVIDIA_SEMANTIC_SIMILARITY_THRESHOLD
        : DEFAULT_SEMANTIC_SIMILARITY_THRESHOLD

  if (options.enableSemantic === false) {
    return {
      candidates: [],
      queryEmbedding: null,
      embeddingProvider,
      effectiveMinSimilarity,
    }
  }

  let queryEmbedding: number[] | null = null
  try {
    queryEmbedding = await embedSearchQuery(cleanQuery, options.apiKey, {
      ...options.telemetry,
      feature: options.telemetry?.feature || 'semantic_search_embedding',
      documentId: options.telemetry?.documentId ?? filterDocId,
      _deferTelemetry: options.telemetry?._deferTelemetry ?? true,
    })
    embeddingProvider = resolveEffectiveEmbeddingProvider(options.apiKey).provider
    if (options.minSimilarity === undefined) {
      effectiveMinSimilarity =
        embeddingProvider === 'nvidia'
          ? NVIDIA_SEMANTIC_SIMILARITY_THRESHOLD
          : DEFAULT_SEMANTIC_SIMILARITY_THRESHOLD
    }
  } catch (err) {
    console.warn('[Search] Semantic query embedding failed, falling back to lexical-only:', err)
  }

  if (!queryEmbedding) {
    return {
      candidates: [],
      queryEmbedding: null,
      embeddingProvider,
      effectiveMinSimilarity,
    }
  }

  const { data, error } = await supabase.rpc('match_document_chunks', {
    p_query_embedding: JSON.stringify(queryEmbedding),
    p_match_count: CANDIDATE_LIMIT,
    p_similarity_threshold: effectiveMinSimilarity,
    p_filter_document_id: filterDocId,
  })

  if (error) {
    console.warn('[Search] match_document_chunks RPC error:', error.message)
    return {
      candidates: [],
      queryEmbedding,
      embeddingProvider,
      effectiveMinSimilarity,
    }
  }

  return {
    candidates: Array.isArray(data) ? (data as SemanticCandidate[]) : [],
    queryEmbedding,
    embeddingProvider,
    effectiveMinSimilarity,
  }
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

  const filterDocId = options.documentId || null
  const requestedPage =
    options.explicitPageNumber !== undefined
      ? options.explicitPageNumber
      : extractExplicitPageNumber(cleanQuery)
  const intent = detectQueryIntent(cleanQuery)
  const resultLimit = options.limit || 8

  // 1. Resolve userId, locked doc state, and unindexed doc snapshot in parallel (cached fast-paths)
  const userId = await resolveUserId(supabase, options.userId)
  const [lockedState, scopedDocRes, unindexedSnapshot] = await Promise.all([
    resolveUserLockedDocState(supabase, userId),
    filterDocId
      ? supabase
          .from('documents')
          .select('filename, doc_category')
          .eq('id', filterDocId)
          .maybeSingle()
      : Promise.resolve({ data: null }),
    requestedPage === null
      ? getUnindexedDocsSnapshot(supabase, userId, filterDocId)
      : Promise.resolve<UnindexedDocsSnapshot>({
          docIds: [],
          smallDocIds: [],
          largeDocIds: [],
          metaById: new Map(),
          cachedAt: Date.now(),
        }),
  ])

  const disallowedIds = lockedState.disallowedIds

  if (filterDocId) {
    if (disallowedIds.has(filterDocId)) {
      return []
    }
    const scopedDoc = scopedDocRes.data as { filename?: string; doc_category?: string } | null
    if (scopedDoc && isVideoDocument(scopedDoc.doc_category, scopedDoc.filename)) {
      return []
    }
  }

  // 2. Explicit page requests resolve cleanly before full hybrid retrieval when standalone
  let explicitPageCandidates: SearchResultItem[] = []
  if (requestedPage !== null) {
    explicitPageCandidates = await fetchExplicitPageCandidates(
      supabase,
      requestedPage,
      cleanQuery,
      filterDocId,
      disallowedIds
    )
    if (explicitPageCandidates.length > 0 && !hasTopicTermsBeyondPageRef(cleanQuery)) {
      return explicitPageCandidates.slice(0, resultLimit)
    }
  }

  // 3. Fire semantic vector pipeline and shared lexical/metadata/unindexed-page retrieval in parallel
  const semanticPromise = runSemanticVectorSearch(supabase, cleanQuery, filterDocId, options)

  const computeLexical = async (): Promise<LexicalCandidate[]> => {
    const lexicalRpcPromise = runLexicalChunkRpc(supabase, cleanQuery, filterDocId)
    const metadataKwPromise =
      requestedPage === null
        ? fetchDocumentMetadataKeywordCandidates(
            supabase,
            cleanQuery,
            filterDocId,
            resultLimit,
            userId,
            disallowedIds
          ).catch((err) => {
            console.warn('[Search] document metadata keyword search failed:', err)
            return [] as LexicalCandidate[]
          })
        : Promise.resolve<LexicalCandidate[]>([])

    const pageFallbackPromise =
      unindexedSnapshot.docIds.length > 0
        ? fetchDocumentPagesLexicalCandidates(
            supabase,
            cleanQuery,
            intent,
            filterDocId,
            Math.max(12, resultLimit),
            unindexedSnapshot,
            disallowedIds,
            { onlyUnindexed: true }
          ).catch((err) => {
            console.warn('[Search] document_pages lexical fallback failed:', err)
            return [] as LexicalCandidate[]
          })
        : Promise.resolve<LexicalCandidate[]>([])

    const eagerFrontMatterPromise =
      requestedPage === null && (intent.isBibliographic || intent.isOverview)
        ? fetchMetadataAndFrontMatterCandidates(
            supabase,
            intent,
            filterDocId,
            false,
            requestedPage,
            resultLimit,
            userId,
            disallowedIds
          ).catch((err) => {
            console.warn('[Search] metadata/front-matter enrichment failed:', err)
            return [] as LexicalCandidate[]
          })
        : Promise.resolve<LexicalCandidate[]>([])

    const [chunkLexical, metadataKwHits, pageFallbackHits, eagerFrontMatterHits] =
      await Promise.all([
        lexicalRpcPromise,
        metadataKwPromise,
        pageFallbackPromise,
        eagerFrontMatterPromise,
      ])

    return mergeLexicalCandidates(
      chunkLexical,
      mergeLexicalCandidates(
        pageFallbackHits,
        mergeLexicalCandidates(metadataKwHits, eagerFrontMatterHits)
      )
    )
  }

  const lexicalPromise =
    userId && requestedPage === null
      ? getOrComputeLexicalCandidates(
          {
            userId,
            query: cleanQuery,
            documentId: filterDocId,
            limit: resultLimit,
          },
          computeLexical
        )
      : computeLexical()

  const [semanticOut, combinedLexical] = await Promise.all([semanticPromise, lexicalPromise])

  let semanticCandidates = semanticOut.candidates
  let lexicalCandidates = combinedLexical

  // Secondary sparse-page fallback only if primary parallel wave returned almost nothing
  if (
    semanticCandidates.length === 0 &&
    lexicalCandidates.length === 0 &&
    unindexedSnapshot.docIds.length === 0
  ) {
    try {
      const sparsePageHits = await fetchDocumentPagesLexicalCandidates(
        supabase,
        cleanQuery,
        intent,
        filterDocId,
        Math.max(12, resultLimit),
        unindexedSnapshot,
        disallowedIds,
        { onlyUnindexed: false }
      )
      lexicalCandidates = mergeLexicalCandidates(lexicalCandidates, sparsePageHits)
    } catch (sparseErr) {
      console.warn('[Search] sparse page fallback failed:', sparseErr)
    }
  }

  // Single-document fallback when no matches existed yet
  if (
    requestedPage === null &&
    semanticCandidates.length === 0 &&
    lexicalCandidates.length === 0 &&
    filterDocId
  ) {
    const docIntroHits = await fetchMetadataAndFrontMatterCandidates(
      supabase,
      intent,
      filterDocId,
      false,
      requestedPage,
      resultLimit,
      userId,
      disallowedIds
    ).catch(() => [] as LexicalCandidate[])
    lexicalCandidates = mergeLexicalCandidates(lexicalCandidates, docIntroHits)
  }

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

    let resolvedFallbackChunks: Array<Record<string, unknown>> | null =
      docFallbackChunks as Array<Record<string, unknown>> | null
    if (
      docFallbackErr &&
      (docFallbackErr.code === '42703' || docFallbackErr.message?.includes('column'))
    ) {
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
        original_page_number:
          typeof c.original_page_number === 'number'
            ? c.original_page_number
            : Number(c.page_start),
        original_page_index:
          typeof c.original_page_index === 'number'
            ? c.original_page_index
            : Math.max(0, Number(c.page_start) - 1),
        start_char_offset: typeof c.start_char_offset === 'number' ? c.start_char_offset : null,
        end_char_offset: typeof c.end_char_offset === 'number' ? c.end_char_offset : null,
        block_id: typeof c.block_id === 'string' ? c.block_id : null,
        source_locations: Array.isArray(c.source_locations) ? c.source_locations : undefined,
        bounding_boxes: Array.isArray(c.bounding_boxes) ? c.bounding_boxes : undefined,
        extraction_method: typeof c.extraction_method === 'string' ? c.extraction_method : null,
      }))
    }
  }

  // Final strict lock & video filter using pre-resolved disallowedIds (plus user-less fallback if needed)
  const effectiveDisallowed =
    userId !== null
      ? disallowedIds
      : await getDisallowedLockedDocIds(
          supabase,
          [
            ...semanticCandidates.map((c) => c.document_id),
            ...lexicalCandidates.map((c) => c.document_id),
          ],
          null
        )

  semanticCandidates = semanticCandidates.filter(
    (c) => !effectiveDisallowed.has(c.document_id) && !isVideoDocument(c.doc_category, c.filename)
  )
  lexicalCandidates = lexicalCandidates.filter(
    (c) => !effectiveDisallowed.has(c.document_id) && !isVideoDocument(c.doc_category, c.filename)
  )

  if (
    requestedPage !== null &&
    explicitPageCandidates.length === 0 &&
    !hasTopicTermsBeyondPageRef(cleanQuery)
  ) {
    return []
  }

  let documentResults = fuseAndFilterSearchResults(
    semanticCandidates,
    lexicalCandidates,
    cleanQuery,
    { ...options, minSimilarity: semanticOut.effectiveMinSimilarity }
  )

  // Two-pass conceptual relaxation only within a user-selected document (`filterDocId`)
  if (
    Boolean(filterDocId) &&
    documentResults.length === 0 &&
    semanticOut.queryEmbedding &&
    options.minSimilarity === undefined &&
    explicitPageCandidates.length === 0
  ) {
    const RELAXED_THRESHOLD =
      semanticOut.embeddingProvider === 'nvidia' ? NVIDIA_RELAXED_SIMILARITY_THRESHOLD : 0.52
    const { data: relaxedData, error: relaxedErr } = await supabase.rpc('match_document_chunks', {
      p_query_embedding: JSON.stringify(semanticOut.queryEmbedding),
      p_match_count: CANDIDATE_LIMIT,
      p_similarity_threshold: RELAXED_THRESHOLD,
      p_filter_document_id: filterDocId,
    })

    if (!relaxedErr && Array.isArray(relaxedData) && relaxedData.length > 0) {
      const filteredRelaxed = (relaxedData as SemanticCandidate[]).filter(
        (c) => !effectiveDisallowed.has(c.document_id)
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
