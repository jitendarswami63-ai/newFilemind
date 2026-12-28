import type { LexicalCandidate, SearchResultItem } from './search-fusion'

export type SearchApiMode = 'hybrid' | 'keyword' | 'semantic'

export interface LexicalCachePayload {
  candidates: LexicalCandidate[]
  cachedAt: number
}

export interface CachedSearchPayload {
  results: SearchResultItem[]
  semanticSearchGated: boolean
  planTier: string
  earliestLeaseExpiresAtMs: number | null
  cachedAt: number
}

export interface UnindexedDocsSnapshot {
  docIds: string[]
  smallDocIds: string[]
  largeDocIds: string[]
  metaById: Map<string, { id: string; filename: string; doc_category?: string; is_locked: boolean }>
  cachedAt: number
}

export interface LockedDocsSnapshot {
  disallowedIds: Set<string>
  earliestLeaseExpiresAtMs: number | null
  cachedAt: number
}

interface SearchGlobalCacheState {
  results: Map<string, CachedSearchPayload>
  lexicalCandidates: Map<string, LexicalCachePayload>
  inFlightLexical: Map<string, Promise<LexicalCandidate[]>>
  userVersions: Map<string, number>
  unindexedDocs: Map<string, UnindexedDocsSnapshot>
  lockedDocs: Map<string, LockedDocsSnapshot>
  migration23Support: { supported: boolean; checkedAt: number } | null
}

const SEARCH_RESULT_TTL_MS = 30_000
const SEARCH_RESULT_CAPACITY = 300
const LEXICAL_CACHE_TTL_MS = 15_000
const LEXICAL_CACHE_CAPACITY = 200
const UNINDEXED_DOCS_TTL_MS = 30_000
const LOCKED_DOCS_TTL_MS = 10_000
const MIGRATION23_CHECK_TTL_MS = 5 * 60 * 1000

const GLOBAL_KEY = '__filemindSearchRuntimeCaches'

function getCacheState(): SearchGlobalCacheState {
  const g = globalThis as unknown as Record<string, SearchGlobalCacheState | undefined>
  if (!g[GLOBAL_KEY]) {
    g[GLOBAL_KEY] = {
      results: new Map(),
      lexicalCandidates: new Map(),
      inFlightLexical: new Map(),
      userVersions: new Map(),
      unindexedDocs: new Map(),
      lockedDocs: new Map(),
      migration23Support: null,
    }
  }
  return g[GLOBAL_KEY]!
}

export function getUserSearchCacheVersion(userId: string): number {
  return getCacheState().userVersions.get(userId) ?? 0
}

export function invalidateUserSearchCache(userId?: string | null): void {
  const state = getCacheState()
  if (!userId) {
    state.results.clear()
    state.unindexedDocs.clear()
    state.lockedDocs.clear()
    state.userVersions.clear()
    return
  }

  state.userVersions.set(userId, (state.userVersions.get(userId) ?? 0) + 1)
  state.unindexedDocs.delete(userId)
  state.lockedDocs.delete(userId)

  const prefix = `${userId}:`
  for (const key of state.results.keys()) {
    if (key.startsWith(prefix)) {
      state.results.delete(key)
    }
  }
  for (const key of state.lexicalCandidates.keys()) {
    if (key.startsWith(prefix)) {
      state.lexicalCandidates.delete(key)
    }
  }
}

export async function getOrComputeLexicalCandidates(
  params: {
    userId: string
    query: string
    documentId: string | null
    limit: number
  },
  compute: () => Promise<LexicalCandidate[]>
): Promise<LexicalCandidate[]> {
  const state = getCacheState()
  const ver = getUserSearchCacheVersion(params.userId)
  const normQuery = params.query.trim().toLowerCase().replace(/\s+/g, ' ')
  const key = `${params.userId}:v${ver}:${params.documentId || 'all'}:${params.limit}:${normQuery}`

  const existing = state.lexicalCandidates.get(key)
  if (existing && Date.now() - existing.cachedAt < LEXICAL_CACHE_TTL_MS) {
    return existing.candidates
  }

  const inflight = state.inFlightLexical.get(key)
  if (inflight) {
    return inflight
  }

  const promise = (async () => {
    try {
      const candidates = await compute()
      if (state.lexicalCandidates.size >= LEXICAL_CACHE_CAPACITY && !state.lexicalCandidates.has(key)) {
        const oldest = state.lexicalCandidates.keys().next().value
        if (oldest) state.lexicalCandidates.delete(oldest)
      }
      state.lexicalCandidates.set(key, { candidates, cachedAt: Date.now() })
      return candidates
    } finally {
      state.inFlightLexical.delete(key)
    }
  })()

  state.inFlightLexical.set(key, promise)
  return promise
}

export function buildSearchResultCacheKey(params: {
  userId: string
  mode: SearchApiMode
  query: string
  documentId?: string
  limit: number
  semanticEnabled: boolean
}): string {
  const ver = getUserSearchCacheVersion(params.userId)
  const normQuery = params.query.trim().toLowerCase().replace(/\s+/g, ' ')
  return `${params.userId}:v${ver}:${params.mode}:${params.documentId || 'all'}:${params.limit}:${params.semanticEnabled ? 'sem' : 'kw'}:${normQuery}`
}

export function getCachedSearchResult(key: string): CachedSearchPayload | null {
  const state = getCacheState()
  const entry = state.results.get(key)
  if (!entry) return null

  const now = Date.now()
  if (now - entry.cachedAt > SEARCH_RESULT_TTL_MS) {
    state.results.delete(key)
    return null
  }
  if (entry.earliestLeaseExpiresAtMs !== null && now >= entry.earliestLeaseExpiresAtMs) {
    state.results.delete(key)
    return null
  }

  // Refresh LRU recency
  state.results.delete(key)
  state.results.set(key, entry)
  return entry
}

export function setCachedSearchResult(key: string, payload: Omit<CachedSearchPayload, 'cachedAt'>): void {
  const state = getCacheState()
  if (state.results.size >= SEARCH_RESULT_CAPACITY && !state.results.has(key)) {
    const oldest = state.results.keys().next().value
    if (oldest) state.results.delete(oldest)
  }
  state.results.delete(key)
  state.results.set(key, {
    ...payload,
    cachedAt: Date.now(),
  })
}

export function getCachedUnindexedDocs(userId: string): UnindexedDocsSnapshot | null {
  const entry = getCacheState().unindexedDocs.get(userId)
  if (!entry) return null
  if (Date.now() - entry.cachedAt > UNINDEXED_DOCS_TTL_MS) {
    getCacheState().unindexedDocs.delete(userId)
    return null
  }
  return entry
}

export function setCachedUnindexedDocs(
  userId: string,
  snapshot: Omit<UnindexedDocsSnapshot, 'cachedAt'>
): void {
  getCacheState().unindexedDocs.set(userId, {
    ...snapshot,
    cachedAt: Date.now(),
  })
}

export function getCachedLockedDocs(userId: string): LockedDocsSnapshot | null {
  const state = getCacheState()
  const entry = state.lockedDocs.get(userId)
  if (!entry) return null
  const now = Date.now()
  if (now - entry.cachedAt > LOCKED_DOCS_TTL_MS) {
    state.lockedDocs.delete(userId)
    return null
  }
  if (entry.earliestLeaseExpiresAtMs !== null && now >= entry.earliestLeaseExpiresAtMs) {
    state.lockedDocs.delete(userId)
    return null
  }
  return entry
}

export function setCachedLockedDocs(
  userId: string,
  disallowedIds: Set<string>,
  earliestLeaseExpiresAtMs: number | null
): void {
  getCacheState().lockedDocs.set(userId, {
    disallowedIds: new Set(disallowedIds),
    earliestLeaseExpiresAtMs,
    cachedAt: Date.now(),
  })
}

export function getMigration23RpcSupport(): boolean | null {
  const entry = getCacheState().migration23Support
  if (!entry) return null
  if (Date.now() - entry.checkedAt > MIGRATION23_CHECK_TTL_MS) {
    getCacheState().migration23Support = null
    return null
  }
  return entry.supported
}

export function setMigration23RpcSupport(supported: boolean): void {
  getCacheState().migration23Support = {
    supported,
    checkedAt: Date.now(),
  }
}
