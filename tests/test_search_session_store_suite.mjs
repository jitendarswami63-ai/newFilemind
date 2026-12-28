import assert from 'node:assert'
import {
  clearActiveSearch,
  commitSearchResults,
  compactSearchResultItem,
  consumePendingFreshSearch,
  getSearchStoreSnapshot,
  getServerSearchStoreSnapshot,
  markPendingFreshSearch,
  normalizeSearchQueryKey,
  removeSearchEntry,
  resetInMemorySearchCacheForTests,
  resolveSearchEntry,
  subscribeSearchStore,
  updateSearchScroll,
} from '../lib/search/search-session-store.ts'

function createMockStorage(options = {}) {
  const store = new Map()
  return {
    getItem(key) {
      if (options.throwOnRead) throw new Error('Storage read error')
      return store.has(key) ? store.get(key) : null
    },
    setItem(key, value) {
      if (options.maxBytes && value.length > options.maxBytes) {
        throw new Error('QuotaExceededError')
      }
      store.set(key, String(value))
    },
    removeItem(key) {
      store.delete(key)
    },
    _dump() {
      return Object.fromEntries(store.entries())
    },
  }
}

function makeSampleResult(idx, overrides = {}) {
  return {
    document_id: `doc-${idx}`,
    filename: `contract-${idx}.pdf`,
    doc_category: 'Legal',
    chunk_id: `chunk-${idx}`,
    page_start: idx,
    page_end: idx,
    matching_pages: [idx, idx + 1],
    snippet: `Matched clause ${idx} regarding invoice obligations.`,
    score: 0.085 - idx * 0.001,
    content: 'HUGE RAW CONTENT '.repeat(200),
    original_page_number: idx,
    original_page_index: idx - 1,
    start_char_offset: idx * 100,
    end_char_offset: idx * 100 + 48,
    block_id: `block-${idx}`,
    bounding_boxes: [{ page: idx, x: 0.1, y: 0.2, width: 0.5, height: 0.05 }],
    source_locations: [{ pageNumber: idx, pageIndex: idx - 1, startChar: 0, endChar: 20 }],
    extraction_method: 'pdfjs_text',
    match_mode: 'hybrid',
    excerpt: `Matched clause ${idx}`,
    ...overrides,
  }
}

function runTests() {
  console.log('Testing FileMind Search Session State Persistence Suite...')

  resetInMemorySearchCacheForTests()
  assert.strictEqual(getServerSearchStoreSnapshot(), null, 'SSR snapshot must be null')
  assert.strictEqual(normalizeSearchQueryKey('  Quarterly Revenue  '), 'quarterly revenue')

  // 1. Store & restore search results on back navigation
  const storage = createMockStorage()
  const sampleResults = [makeSampleResult(1), makeSampleResult(2), makeSampleResult(3)]
  let notifications = 0
  const unsub = subscribeSearchStore(() => {
    notifications += 1
  })

  const snap1 = commitSearchResults(
    'user-1',
    { query: '  Quarterly Revenue ', results: sampleResults, page: 2, limit: 20 },
    storage
  )
  assert.strictEqual(notifications, 1, 'Commit should notify listeners once')
  assert.strictEqual(snap1.activeKey, 'quarterly revenue')
  assert.strictEqual(snap1.entries['quarterly revenue'].query, 'Quarterly Revenue')
  assert.strictEqual(snap1.entries['quarterly revenue'].results.length, 3)
  assert.strictEqual(snap1.entries['quarterly revenue'].page, 2)
  assert.strictEqual(snap1.entries['quarterly revenue'].scrollY, 0)

  // Bulky content and bounding boxes should be stripped cleanly while preserving evidence link metadata
  const compact = compactSearchResultItem(sampleResults[0])
  assert.strictEqual('content' in compact, false)
  assert.strictEqual('bounding_boxes' in compact, false)
  assert.strictEqual(compact.chunk_id, 'chunk-1')
  assert.strictEqual(compact.start_char_offset, 100)
  assert.strictEqual(compact.excerpt, 'Matched clause 1')
  console.log('PASS: Search state committed and compacted cleanly')

  // 2. Scroll capture does not trigger React re-render listeners, and restores from storage across remount
  updateSearchScroll('user-1', 'Quarterly Revenue', 942.7, storage)
  assert.strictEqual(notifications, 1, 'Scroll updates must not trigger re-renders')

  // Simulate page remount / browser back after module reload
  resetInMemorySearchCacheForTests()
  const rehydrated = getSearchStoreSnapshot('user-1', storage)
  assert.strictEqual(
    getSearchStoreSnapshot('user-1', storage),
    rehydrated,
    'useSyncExternalStore snapshot reference must remain stable between reads'
  )

  const resolvedFromBackWithUrl = resolveSearchEntry(rehydrated, 'Quarterly Revenue')
  assert.ok(resolvedFromBackWithUrl)
  assert.strictEqual(resolvedFromBackWithUrl.submittedQuery, 'Quarterly Revenue')
  assert.strictEqual(resolvedFromBackWithUrl.results.length, 3)
  assert.strictEqual(resolvedFromBackWithUrl.scrollY, 943)

  const resolvedFromSidebarWithoutUrl = resolveSearchEntry(rehydrated, '')
  assert.ok(resolvedFromSidebarWithoutUrl)
  assert.strictEqual(resolvedFromSidebarWithoutUrl.submittedQuery, 'Quarterly Revenue')
  assert.strictEqual(resolvedFromSidebarWithoutUrl.scrollY, 943)
  console.log('PASS: Back navigation & sidebar revisit restore query, results, pagination, and scrollY')

  // 3. Multi-user isolation
  const user2Snap = getSearchStoreSnapshot('user-2', storage)
  assert.strictEqual(resolveSearchEntry(user2Snap, 'Quarterly Revenue'), null)
  assert.strictEqual(resolveSearchEntry(user2Snap, ''), null)
  console.log('PASS: Strict user isolation in session storage verified')

  // 4. Multi-query history + LRU eviction (max 6 queries) + URL switching
  for (let i = 1; i <= 7; i++) {
    commitSearchResults('user-1', { query: `topic-${i}`, results: [makeSampleResult(i)] }, storage)
  }
  const afterLru = getSearchStoreSnapshot('user-1', storage)
  assert.strictEqual(afterLru.order.length, 6, 'LRU must cap cached queries at 6')
  assert.strictEqual(resolveSearchEntry(afterLru, 'topic-1'), null, 'Oldest query must be evicted')
  assert.strictEqual(resolveSearchEntry(afterLru, 'Quarterly Revenue'), null)
  assert.ok(resolveSearchEntry(afterLru, 'topic-2'), 'Recent query must still be cached')
  assert.ok(resolveSearchEntry(afterLru, 'topic-7'), 'Latest query must be cached')
  assert.strictEqual(resolveSearchEntry(afterLru, 'brand-new-query'), null)
  console.log('PASS: LRU eviction and per-query lookup verified')

  // 5. Explicit clear and failed search removal
  clearActiveSearch('user-1', storage)
  const afterClear = getSearchStoreSnapshot('user-1', storage)
  assert.strictEqual(resolveSearchEntry(afterClear, ''), null, 'Clear must clear active search on bare /search')

  removeSearchEntry('user-1', 'topic-7', storage)
  assert.strictEqual(resolveSearchEntry(getSearchStoreSnapshot('user-1', storage), 'topic-7'), null)
  console.log('PASS: Clear active search & failed entry removal verified')

  // 6. Fresh search one-shot trigger (WorkspaceSearchBar)
  markPendingFreshSearch('Budget 2026', storage)
  assert.strictEqual(consumePendingFreshSearch('other', storage), false)
  markPendingFreshSearch('Budget 2026', storage)
  assert.strictEqual(consumePendingFreshSearch('budget 2026', storage), true)
  assert.strictEqual(consumePendingFreshSearch('budget 2026', storage), false, 'Trigger must only consume once')
  console.log('PASS: One-shot fresh search trigger verified')

  // 7. Corrupted storage & quota overflow resilience
  resetInMemorySearchCacheForTests()
  const badStorage = createMockStorage()
  badStorage.setItem('filemind_search_state_v1:user-bad', '{not-valid-json')
  const recoveredSnap = getSearchStoreSnapshot('user-bad', badStorage)
  assert.deepStrictEqual(recoveredSnap.entries, {})

  const tinyStorage = createMockStorage({ maxBytes: 1500 })
  for (let i = 1; i <= 4; i++) {
    commitSearchResults('user-quota', { query: `q-${i}`, results: [makeSampleResult(i)] }, tinyStorage)
  }
  const quotaSnap = getSearchStoreSnapshot('user-quota', tinyStorage)
  assert.ok(quotaSnap.activeKey === 'q-4', 'Memory snapshot must still stay usable under storage quota pressure')
  console.log('PASS: Corrupted storage & quota overflow handled safely')

  unsub()
  console.log('ALL SEARCH SESSION PERSISTENCE TESTS PASSED.')
}

runTests()
