import type { SearchResultItem } from '../../types/document'

const STORAGE_KEY_PREFIX = 'filemind_search_state_v1:'
const FRESH_TRIGGER_STORAGE_KEY = 'filemind_search_fresh_trigger_v1'
const FRESH_TRIGGER_TTL_MS = 30_000
const MAX_CACHED_QUERIES = 6
const MAX_CACHED_RESULTS_PER_QUERY = 50

export interface SearchSessionEntry {
  query: string
  submittedQuery: string
  results: SearchResultItem[]
  searched: boolean
  scrollY: number
  page?: number
  limit?: number
  updatedAt: number
}

export interface SearchSessionStoreSnapshot {
  version: 1
  userId: string
  activeKey: string | null
  entries: Record<string, SearchSessionEntry>
  order: string[]
}

export interface StorageLike {
  getItem(key: string): string | null
  setItem(key: string, value: string): void
  removeItem(key: string): void
}

const memorySnapshots = new Map<string, SearchSessionStoreSnapshot>()
const listeners = new Set<() => void>()
let inMemoryFreshTrigger: { queryKey: string; createdAt: number } | null = null

export function normalizeSearchQueryKey(query: string): string {
  return query.trim().toLowerCase()
}

function getStorageKey(userId: string): string {
  return `${STORAGE_KEY_PREFIX}${userId || 'anonymous'}`
}

function getDefaultStorage(overrideStorage?: StorageLike | null): StorageLike | null {
  if (overrideStorage !== undefined) return overrideStorage
  if (typeof window === 'undefined') return null
  try {
    return window.sessionStorage
  } catch {
    return null
  }
}

export function compactSearchResultItem(item: SearchResultItem): SearchResultItem {
  return {
    document_id: item.document_id,
    filename: item.filename,
    doc_category: item.doc_category,
    chunk_id: item.chunk_id,
    page_start: item.page_start,
    page_end: item.page_end,
    matching_pages: Array.isArray(item.matching_pages) ? item.matching_pages.slice(0, 20) : undefined,
    snippet: item.snippet,
    score: item.score,
    original_page_number: item.original_page_number,
    original_page_index: item.original_page_index,
    start_char_offset: item.start_char_offset,
    end_char_offset: item.end_char_offset,
    block_id: item.block_id,
    extraction_method: item.extraction_method,
    match_mode: item.match_mode,
    excerpt: item.excerpt,
  }
}

function createEmptySnapshot(userId: string): SearchSessionStoreSnapshot {
  return {
    version: 1,
    userId,
    activeKey: null,
    entries: {},
    order: [],
  }
}

function isValidEntry(value: unknown): value is SearchSessionEntry {
  if (!value || typeof value !== 'object') return false
  const v = value as Partial<SearchSessionEntry>
  return (
    typeof v.query === 'string' &&
    typeof v.submittedQuery === 'string' &&
    Array.isArray(v.results) &&
    typeof v.searched === 'boolean' &&
    typeof v.scrollY === 'number' &&
    typeof v.updatedAt === 'number'
  )
}

function parseSnapshotFromStorage(
  userId: string,
  storage: StorageLike | null
): SearchSessionStoreSnapshot {
  if (!storage) return createEmptySnapshot(userId)

  try {
    const raw = storage.getItem(getStorageKey(userId))
    if (!raw) return createEmptySnapshot(userId)

    const parsed = JSON.parse(raw) as Partial<SearchSessionStoreSnapshot> | null
    if (!parsed || parsed.version !== 1 || parsed.userId !== userId || !parsed.entries || typeof parsed.entries !== 'object') {
      return createEmptySnapshot(userId)
    }

    const sanitizedEntries: Record<string, SearchSessionEntry> = {}
    const rawOrder = Array.isArray(parsed.order) ? parsed.order : Object.keys(parsed.entries)
    const sanitizedOrder: string[] = []

    for (const key of rawOrder) {
      if (typeof key !== 'string' || !key) continue
      const candidate = (parsed.entries as Record<string, unknown>)[key]
      if (!isValidEntry(candidate)) continue
      sanitizedEntries[key] = {
        query: candidate.query,
        submittedQuery: candidate.submittedQuery,
        results: candidate.results.slice(0, MAX_CACHED_RESULTS_PER_QUERY).map(compactSearchResultItem),
        searched: candidate.searched,
        scrollY: Math.max(0, Math.round(candidate.scrollY)),
        page: typeof candidate.page === 'number' ? candidate.page : undefined,
        limit: typeof candidate.limit === 'number' ? candidate.limit : undefined,
        updatedAt: candidate.updatedAt,
      }
      sanitizedOrder.push(key)
    }

    const trimmedOrder = sanitizedOrder.slice(-MAX_CACHED_QUERIES)
    const trimmedSet = new Set(trimmedOrder)
    for (const existingKey of Object.keys(sanitizedEntries)) {
      if (!trimmedSet.has(existingKey)) {
        delete sanitizedEntries[existingKey]
      }
    }

    const activeKey =
      typeof parsed.activeKey === 'string' && sanitizedEntries[parsed.activeKey]
        ? parsed.activeKey
        : null

    return {
      version: 1,
      userId,
      activeKey,
      entries: sanitizedEntries,
      order: trimmedOrder,
    }
  } catch {
    return createEmptySnapshot(userId)
  }
}

function persistSnapshot(
  snapshot: SearchSessionStoreSnapshot,
  storage: StorageLike | null
): SearchSessionStoreSnapshot {
  if (!storage) return snapshot

  let current = snapshot
  const key = getStorageKey(snapshot.userId)

  for (let attempt = 0; attempt <= snapshot.order.length; attempt++) {
    try {
      storage.setItem(key, JSON.stringify(current))
      return current
    } catch {
      if (current.order.length <= 1) {
        break
      }
      const [oldestKey, ...remainingOrder] = current.order
      const nextEntries = { ...current.entries }
      delete nextEntries[oldestKey]
      current = {
        ...current,
        entries: nextEntries,
        order: remainingOrder,
        activeKey: current.activeKey === oldestKey ? null : current.activeKey,
      }
    }
  }

  return current
}

function emitStoreChange() {
  for (const listener of listeners) {
    try {
      listener()
    } catch {}
  }
}

export function subscribeSearchStore(listener: () => void): () => void {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

export function getServerSearchStoreSnapshot(): SearchSessionStoreSnapshot | null {
  return null
}

export function getSearchStoreSnapshot(
  userId: string,
  overrideStorage?: StorageLike | null
): SearchSessionStoreSnapshot {
  const effectiveUserId = userId || 'anonymous'
  const cached = memorySnapshots.get(effectiveUserId)
  if (cached) {
    return cached
  }

  const storage = getDefaultStorage(overrideStorage)
  const hydrated = parseSnapshotFromStorage(effectiveUserId, storage)
  memorySnapshots.set(effectiveUserId, hydrated)
  return hydrated
}

export function commitSearchResults(
  userId: string,
  payload: {
    query: string
    results: SearchResultItem[]
    page?: number
    limit?: number
  },
  overrideStorage?: StorageLike | null
): SearchSessionStoreSnapshot {
  const effectiveUserId = userId || 'anonymous'
  const trimmedQuery = payload.query.trim()
  const key = normalizeSearchQueryKey(trimmedQuery)
  const storage = getDefaultStorage(overrideStorage)
  const current = getSearchStoreSnapshot(effectiveUserId, storage)

  if (!key) {
    return current
  }

  const compactResults = (payload.results || [])
    .slice(0, MAX_CACHED_RESULTS_PER_QUERY)
    .map(compactSearchResultItem)

  const nextEntry: SearchSessionEntry = {
    query: trimmedQuery,
    submittedQuery: trimmedQuery,
    results: compactResults,
    searched: true,
    scrollY: 0,
    page: payload.page,
    limit: payload.limit,
    updatedAt: Date.now(),
  }

  const filteredOrder = current.order.filter((k) => k !== key)
  filteredOrder.push(key)

  const nextEntries: Record<string, SearchSessionEntry> = {
    ...current.entries,
    [key]: nextEntry,
  }

  while (filteredOrder.length > MAX_CACHED_QUERIES) {
    const evicted = filteredOrder.shift()
    if (evicted && evicted !== key) {
      delete nextEntries[evicted]
    }
  }

  const candidate: SearchSessionStoreSnapshot = {
    version: 1,
    userId: effectiveUserId,
    activeKey: key,
    entries: nextEntries,
    order: filteredOrder,
  }

  const persisted = persistSnapshot(candidate, storage)
  memorySnapshots.set(effectiveUserId, persisted)
  emitStoreChange()
  return persisted
}

export function updateSearchScroll(
  userId: string,
  queryOrKey: string,
  scrollY: number,
  overrideStorage?: StorageLike | null
): void {
  const effectiveUserId = userId || 'anonymous'
  const key = normalizeSearchQueryKey(queryOrKey)
  if (!key) return

  const storage = getDefaultStorage(overrideStorage)
  const current = getSearchStoreSnapshot(effectiveUserId, storage)
  const existing = current.entries[key]
  if (!existing) return

  const nextScrollY = Math.max(0, Math.round(scrollY))
  if (existing.scrollY === nextScrollY && current.activeKey === key) {
    return
  }

  const nextSnapshot: SearchSessionStoreSnapshot = {
    ...current,
    activeKey: key,
    entries: {
      ...current.entries,
      [key]: {
        ...existing,
        scrollY: nextScrollY,
      },
    },
  }

  const persisted = persistSnapshot(nextSnapshot, storage)
  memorySnapshots.set(effectiveUserId, persisted)
  // Intentionally do not notify listeners on passive scroll writes so
  // scrolling or link-click capture never triggers unnecessary React re-renders.
}

export function clearActiveSearch(
  userId: string,
  overrideStorage?: StorageLike | null
): SearchSessionStoreSnapshot {
  const effectiveUserId = userId || 'anonymous'
  const storage = getDefaultStorage(overrideStorage)
  const current = getSearchStoreSnapshot(effectiveUserId, storage)

  const nextSnapshot: SearchSessionStoreSnapshot = {
    ...current,
    activeKey: null,
  }

  const persisted = persistSnapshot(nextSnapshot, storage)
  memorySnapshots.set(effectiveUserId, persisted)
  emitStoreChange()
  return persisted
}

export function removeSearchEntry(
  userId: string,
  queryOrKey: string,
  overrideStorage?: StorageLike | null
): SearchSessionStoreSnapshot {
  const effectiveUserId = userId || 'anonymous'
  const key = normalizeSearchQueryKey(queryOrKey)
  const storage = getDefaultStorage(overrideStorage)
  const current = getSearchStoreSnapshot(effectiveUserId, storage)

  if (!key || !current.entries[key]) {
    return current
  }

  const nextEntries = { ...current.entries }
  delete nextEntries[key]

  const nextSnapshot: SearchSessionStoreSnapshot = {
    ...current,
    activeKey: current.activeKey === key ? null : current.activeKey,
    entries: nextEntries,
    order: current.order.filter((k) => k !== key),
  }

  const persisted = persistSnapshot(nextSnapshot, storage)
  memorySnapshots.set(effectiveUserId, persisted)
  emitStoreChange()
  return persisted
}

export function resolveSearchEntry(
  snapshot: SearchSessionStoreSnapshot | null | undefined,
  urlQuery?: string | null
): SearchSessionEntry | null {
  if (!snapshot) return null
  const trimmedUrlQuery = (urlQuery || '').trim()
  if (trimmedUrlQuery) {
    const key = normalizeSearchQueryKey(trimmedUrlQuery)
    return snapshot.entries[key] || null
  }
  if (snapshot.activeKey && snapshot.entries[snapshot.activeKey]) {
    return snapshot.entries[snapshot.activeKey]
  }
  return null
}

export function markPendingFreshSearch(
  query: string,
  overrideStorage?: StorageLike | null
): void {
  const queryKey = normalizeSearchQueryKey(query)
  if (!queryKey) return
  const payload = { queryKey, createdAt: Date.now() }
  inMemoryFreshTrigger = payload

  const storage = getDefaultStorage(overrideStorage)
  if (!storage) return
  try {
    storage.setItem(FRESH_TRIGGER_STORAGE_KEY, JSON.stringify(payload))
  } catch {}
}

export function consumePendingFreshSearch(
  query: string,
  overrideStorage?: StorageLike | null
): boolean {
  const queryKey = normalizeSearchQueryKey(query)
  if (!queryKey) return false

  const storage = getDefaultStorage(overrideStorage)
  let candidate = inMemoryFreshTrigger
  inMemoryFreshTrigger = null

  if (storage) {
    try {
      const raw = storage.getItem(FRESH_TRIGGER_STORAGE_KEY)
      if (raw) {
        storage.removeItem(FRESH_TRIGGER_STORAGE_KEY)
        const parsed = JSON.parse(raw) as { queryKey?: string; createdAt?: number } | null
        if (parsed && typeof parsed.queryKey === 'string' && typeof parsed.createdAt === 'number') {
          candidate = { queryKey: parsed.queryKey, createdAt: parsed.createdAt }
        }
      }
    } catch {}
  }

  if (!candidate) return false
  if (Date.now() - candidate.createdAt > FRESH_TRIGGER_TTL_MS) return false
  return candidate.queryKey === queryKey
}

export function resetInMemorySearchCacheForTests(): void {
  memorySnapshots.clear()
  inMemoryFreshTrigger = null
}
