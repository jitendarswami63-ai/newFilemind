import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import {
  isNvidiaEmbeddingUnavailableError,
  isNvidiaContentFilterError,
} from '../lib/ai/providers/provider-utils.ts'
import {
  buildSearchResultCacheKey,
  getCachedLockedDocs,
  getCachedSearchResult,
  getCachedUnindexedDocs,
  getOrComputeLexicalCandidates,
  invalidateUserSearchCache,
  setCachedLockedDocs,
  setCachedSearchResult,
  setCachedUnindexedDocs,
} from '../lib/search/search-cache.ts'

console.log('====================================================')
console.log('🧪 FILEMIND SEARCH PERFORMANCE & CACHING SUITE')
console.log('====================================================\n')

let passed = 0
let total = 0

function test(name, fn) {
  total++
  try {
    fn()
    console.log(`✅ PASS: ${name}`)
    passed++
  } catch (err) {
    console.error(`❌ FAIL: ${name}:`, err.message)
    process.exitCode = 1
  }
}

async function testAsync(name, fn) {
  total++
  try {
    await fn()
    console.log(`✅ PASS: ${name}`)
    passed++
  } catch (err) {
    console.error(`❌ FAIL: ${name}:`, err.message)
    process.exitCode = 1
  }
}

test('Scenario 1: NVIDIA timeout/abort/network errors trigger fast unavailability failover while 422 content filter stays distinct', () => {
  const timeoutErr = new Error('The operation was aborted due to timeout')
  timeoutErr.name = 'TimeoutError'
  assert.equal(isNvidiaEmbeddingUnavailableError(timeoutErr), true)

  const abortErr = new Error('This operation was aborted')
  abortErr.name = 'AbortError'
  assert.equal(isNvidiaEmbeddingUnavailableError(abortErr), true)

  const http400 = new Error('NVIDIA embedding error (400): DEGRADED function cannot be invoked')
  assert.equal(isNvidiaEmbeddingUnavailableError(http400), true)

  const contentErr = new Error('NVIDIA embedding error (422): input rejected by content moderation')
  assert.equal(isNvidiaContentFilterError(contentErr), true)
  assert.equal(isNvidiaEmbeddingUnavailableError(contentErr), false)
})

test('Scenario 2: Search cache enforces strict multi-tenant user isolation & invalidation', () => {
  invalidateUserSearchCache('user-a')
  invalidateUserSearchCache('user-b')

  const keyA = buildSearchResultCacheKey({
    userId: 'user-a',
    mode: 'keyword',
    query: '  Short   Note ',
    limit: 20,
    semanticEnabled: false,
  })
  const keyB = buildSearchResultCacheKey({
    userId: 'user-b',
    mode: 'keyword',
    query: 'short note',
    limit: 20,
    semanticEnabled: false,
  })

  assert.notEqual(keyA, keyB)

  setCachedSearchResult(keyA, {
    results: [
      {
        document_id: 'doc-secret-a',
        filename: 'secret-a.pdf',
        chunk_id: 'chk-a',
        page_start: 1,
        page_end: 1,
        matching_pages: [1],
        snippet: 'confidential A',
        score: 0.9,
      },
    ],
    semanticSearchGated: false,
    planTier: 'pro',
    earliestLeaseExpiresAtMs: null,
  })

  assert.equal(getCachedSearchResult(keyB), null, 'User B must never hit User A search cache')
  assert.equal(getCachedSearchResult(keyA)?.results[0].document_id, 'doc-secret-a')

  invalidateUserSearchCache('user-a')
  assert.equal(getCachedSearchResult(keyA), null, 'Cache must clear immediately on invalidation')
})

test('Scenario 3: Search and lock caches expire immediately when a biometric lease expires', () => {
  invalidateUserSearchCache('user-lease')

  const pastExpiry = Date.now() - 50
  const expiredKey = buildSearchResultCacheKey({
    userId: 'user-lease',
    mode: 'hybrid',
    query: 'locked contract',
    limit: 20,
    semanticEnabled: true,
  })

  setCachedSearchResult(expiredKey, {
    results: [],
    semanticSearchGated: false,
    planTier: 'elite',
    earliestLeaseExpiresAtMs: pastExpiry,
  })
  assert.equal(getCachedSearchResult(expiredKey), null, 'Search entry with expired biometric lease must miss')

  setCachedLockedDocs('user-lease', new Set(['doc-locked-1']), pastExpiry)
  assert.equal(getCachedLockedDocs('user-lease'), null, 'Locked-doc snapshot must expire when lease expires')

  const validFutureExpiry = Date.now() + 60_000
  setCachedLockedDocs('user-lease', new Set(['doc-locked-1']), validFutureExpiry)
  assert.equal(getCachedLockedDocs('user-lease')?.disallowedIds.has('doc-locked-1'), true)

  setCachedUnindexedDocs('user-lease', {
    docIds: ['d1'],
    smallDocIds: ['d1'],
    largeDocIds: [],
    metaById: new Map([['d1', { id: 'd1', filename: 'unindexed.pdf', is_locked: false }]]),
  })
  assert.equal(getCachedUnindexedDocs('user-lease')?.smallDocIds[0], 'd1')
  invalidateUserSearchCache('user-lease')
  assert.equal(getCachedUnindexedDocs('user-lease'), null)
  assert.equal(getCachedLockedDocs('user-lease'), null)
})

await testAsync('Scenario 4: Concurrent keyword & semantic searches coalesce shared Postgres lexical execution', async () => {
  invalidateUserSearchCache('user-coalesce')
  let executions = 0
  const compute = async () => {
    executions++
    await new Promise((r) => setTimeout(r, 25))
    return [
      {
        chunk_id: 'c1',
        document_id: 'd1',
        filename: 'notes.pdf',
        page_start: 1,
        page_end: 1,
        content: 'short note summary',
        rank_score: 0.8,
        is_exact_match: true,
      },
    ]
  }

  const [res1, res2] = await Promise.all([
    getOrComputeLexicalCandidates({ userId: 'user-coalesce', query: 'short note', documentId: null, limit: 20 }, compute),
    getOrComputeLexicalCandidates({ userId: 'user-coalesce', query: '  SHORT   NOTE ', documentId: null, limit: 20 }, compute),
  ])

  assert.equal(executions, 1, 'Concurrent lexical queries for same user+query must run DB computation once')
  assert.equal(res1.length, 1)
  assert.equal(res2.length, 1)
})

test('Scenario 5: Migration 23 SQL includes GIN FTS, pg_trgm, STABLE RLS helpers, HNSW tuning, and rollback', () => {
  const migPath = path.join(process.cwd(), 'supabase', 'migrations', '23_search_performance_optimization.sql')
  const rollbackPath = path.join(process.cwd(), 'supabase', 'migrations', 'rollbacks', '23_search_performance_optimization_rollback.sql')
  assert.ok(fs.existsSync(migPath), 'Migration 23 must exist')
  assert.ok(fs.existsSync(rollbackPath), 'Rollback 23 must exist')

  const sql = fs.readFileSync(migPath, 'utf8')
  assert.ok(sql.includes('CREATE EXTENSION IF NOT EXISTS pg_trgm'))
  assert.ok(sql.includes('document_pages_fts_idx'))
  assert.ok(sql.includes('document_chunks_content_trgm_idx'))
  assert.ok(sql.includes("set_config('hnsw.ef_search'"))
  assert.ok(sql.includes('STABLE'))
  assert.ok(sql.includes('search_document_pages_lexical'))
})

test('Scenario 6: Search route & SearchClient enforce fast claims, deferred telemetry, debounce, and progressive rendering', () => {
  const routeSrc = fs.readFileSync(path.join(process.cwd(), 'app', 'api', 'search', 'route.ts'), 'utf8')
  assert.ok(routeSrc.includes('verifyVaultAccess'))
  assert.ok(routeSrc.includes('fastClaims: true'))
  assert.ok(routeSrc.includes('reserveUserAiQuota'))
  assert.ok(routeSrc.includes('after('))
  assert.ok(routeSrc.includes("mode === 'keyword'"))

  const clientSrc = fs.readFileSync(path.join(process.cwd(), 'components', 'search', 'SearchClient.tsx'), 'utf8')
  assert.ok(clientSrc.includes('SEARCH_DEBOUNCE_MS = 175'))
  assert.ok(clientSrc.includes('AbortController'))
  assert.ok(clientSrc.includes("keywordOnly: true"))
  assert.ok(clientSrc.includes("Enhancing with semantic AI matches"))
})

console.log(`\nTest Summary: ${passed} / ${total} passed`)
if (passed !== total) {
  process.exit(1)
}
