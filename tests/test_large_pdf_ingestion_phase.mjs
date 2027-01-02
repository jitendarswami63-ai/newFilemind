import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import {
  parseRetryAfterMs,
  computeAdaptiveBackoffMs,
  classifyEmbeddingFailure,
  planTokenBudgetedBatches,
  selectNextBatchSize,
} from '../lib/ai/embedding-scheduler.ts'
import {
  getIndexingCooldownRequirement,
  isIndexingLockExpired,
  shouldAutoResumeIndexing,
  STALE_INDEXING_LOCK_MS,
} from '../lib/ai/indexing-budget.ts'

console.log('====================================================')
console.log('FILEMIND LARGE-PDF INGESTION & AUTO-RESUME TESTS')
console.log('====================================================\n')

let passed = 0
let failed = 0

function test(name, fn) {
  try {
    fn()
    console.log(`PASS: ${name}`)
    passed++
  } catch (err) {
    console.error(`FAIL: ${name}`)
    console.error(`  ${err.message}`)
    failed++
  }
}

const estimateTokens = (text) => Math.max(1, Math.ceil(text.length / 4))

// --- 1. Adaptive rate-limit & Retry-After parsing (Actual module execution) ---
test('[Real Exec] parseRetryAfterMs extracts numeric seconds, provider strings, and HTTP dates', () => {
  assert.equal(parseRetryAfterMs(42), 42_000)
  assert.equal(parseRetryAfterMs('35'), 35_000)
  assert.equal(parseRetryAfterMs('Quota exceeded. Please retry in 28.4s.'), 28_400)
  assert.equal(parseRetryAfterMs({ headers: { get: () => '15' } }), 15_000)
  assert.equal(parseRetryAfterMs('random error without hint'), null)
  const futureDate = new Date(Date.now() + 20_000).toUTCString()
  const ms = parseRetryAfterMs(futureDate)
  assert.ok(ms >= 18_000 && ms <= 21_000)
})

test('[Real Exec] computeAdaptiveBackoffMs honors Retry-After and applies bounded exponential backoff', () => {
  assert.equal(
    computeAdaptiveBackoffMs({ attempt: 0, retryAfterMs: 30_000, jitterRatio: 0.2, randomFn: () => 0 }),
    30_000
  )
  const b0 = computeAdaptiveBackoffMs({ attempt: 0, baseDelayMs: 1_000, maxDelayMs: 60_000, jitterRatio: 0 })
  const b1 = computeAdaptiveBackoffMs({ attempt: 1, baseDelayMs: 1_000, maxDelayMs: 60_000, jitterRatio: 0 })
  const b2 = computeAdaptiveBackoffMs({ attempt: 2, baseDelayMs: 1_000, maxDelayMs: 60_000, jitterRatio: 0 })
  assert.equal(b0, 1_000)
  assert.equal(b1, 2_000)
  assert.equal(b2, 4_000)
})

test('[Real Exec] classifyEmbeddingFailure separates minute rate limit, daily quota, transient, and permanent errors', () => {
  assert.equal(classifyEmbeddingFailure(new Error('429 RESOURCE_EXHAUSTED tokens per minute retry in 40s')).kind, 'rate_limit_minute')
  assert.equal(classifyEmbeddingFailure(new Error('429 RESOURCE_EXHAUSTED retry in 40s')).retryAfterMs, 40_000)
  assert.equal(classifyEmbeddingFailure(new Error('Daily limit exceeded for embed_content_free_tier_requests')).kind, 'quota_daily')
  assert.equal(classifyEmbeddingFailure(new Error('503 Service Unavailable ECONNRESET')).kind, 'transient')
  assert.equal(classifyEmbeddingFailure(new Error('400 Invalid argument: bad input')).kind, 'permanent')
  assert.equal(classifyEmbeddingFailure(new Error('401 API_KEY_INVALID')).kind, 'permanent')
})

test('[Real Exec] selectNextBatchSize halves on rate limit and grows gently on success', () => {
  assert.equal(selectNextBatchSize(20, 'rate_limit', 2, 20), 10)
  assert.equal(selectNextBatchSize(2, 'rate_limit', 2, 20), 2)
  assert.equal(selectNextBatchSize(10, 'success', 2, 20), 12)
  assert.equal(selectNextBatchSize(20, 'success', 2, 20), 20)
})

// --- 2. Cooldown & Auto-Resume scheduling (Actual module execution) ---
test('[Real Exec] getIndexingCooldownRequirement honors explicit wait seconds in persisted message', () => {
  const custom = getIndexingCooldownRequirement('Paused for Gemini 1-minute rate limit (296/925 chunks saved). Ready to resume after ~38s.')
  assert.equal(custom.needsRateCooldown, true)
  assert.equal(custom.requiredGapMs, 38_000)

  const defaultCooldown = getIndexingCooldownRequirement('Cooling down for TPM limit')
  assert.equal(defaultCooldown.needsRateCooldown, true)
  assert.equal(defaultCooldown.requiredGapMs, 65_000)

  const fast = getIndexingCooldownRequirement('Time-budgeted wave saved')
  assert.equal(fast.needsRateCooldown, false)
  assert.equal(fast.requiredGapMs, 3_000)
})

test('[Real Exec] shouldAutoResumeIndexing reclaims expired locks and respects cooldown gaps', () => {
  const now = Date.now()
  // Active lock -> do NOT reclaim
  assert.equal(
    shouldAutoResumeIndexing({
      status: 'completed',
      embeddingStatus: 'processing',
      embeddingLockedAt: new Date(now - 10_000).toISOString(),
      nowMs: now,
    }),
    false
  )
  // Expired lock -> reclaim
  assert.equal(isIndexingLockExpired(new Date(now - STALE_INDEXING_LOCK_MS - 1_000).toISOString(), now), true)
  assert.equal(
    shouldAutoResumeIndexing({
      status: 'completed',
      embeddingStatus: 'processing',
      embeddingLockedAt: new Date(now - STALE_INDEXING_LOCK_MS - 1_000).toISOString(),
      nowMs: now,
    }),
    true
  )
  // Rate-limit paused 20s ago (needs ~38s) -> wait
  assert.equal(
    shouldAutoResumeIndexing({
      status: 'completed',
      embeddingStatus: 'processing',
      embeddingLockedAt: null,
      embeddingError: 'Paused for Gemini 1-minute rate limit. Ready to resume after ~38s.',
      updatedAt: new Date(now - 20_000).toISOString(),
      nowMs: now,
    }),
    false
  )
  // Rate-limit paused 40s ago (needs ~38s) -> resume!
  assert.equal(
    shouldAutoResumeIndexing({
      status: 'completed',
      embeddingStatus: 'processing',
      embeddingLockedAt: null,
      embeddingError: 'Paused for Gemini 1-minute rate limit. Ready to resume after ~38s.',
      updatedAt: new Date(now - 40_000).toISOString(),
      nowMs: now,
    }),
    true
  )
})

// --- 3. Pearson Mathematics checkpoint preservation simulation (Mocked DB) ---
test('[Mocked Checkpoint] pearson_mathematics.pdf (925 chunks, 296 saved) resumes strictly from chunk 297 with 0 duplicates', () => {
  const totalChunks = 925
  const chunks = Array.from({ length: totalChunks }, (_, idx) => ({
    chunk_index: idx + 1,
    content: 'x'.repeat(2400), // ~600 est tokens/chunk
    content_hash: `hash-${idx + 1}`,
  }))
  const savedCheckpoints = new Map()
  for (let i = 1; i <= 296; i++) {
    savedCheckpoints.set(i, { content_hash: `hash-${i}` })
  }

  const processed = []
  let waveCount = 0
  while (savedCheckpoints.size < totalChunks) {
    const pending = chunks.filter((c) => {
      const cp = savedCheckpoints.get(c.chunk_index)
      return !cp || cp.content_hash !== c.content_hash
    })
    const planned = planTokenBudgetedBatches(pending, {
      maxChunksPerBatch: 20,
      maxTokensPerBatch: 12_000,
      maxWaveTokens: 28_000,
      estimateTokens,
    })
    assert.ok(planned.batches.length > 0)
    waveCount++
    for (const batch of planned.batches) {
      for (const c of batch) {
        assert.ok(!savedCheckpoints.has(c.chunk_index), `Duplicate chunk ${c.chunk_index}`)
        savedCheckpoints.set(c.chunk_index, { content_hash: c.content_hash })
        processed.push(c.chunk_index)
      }
    }
  }

  assert.equal(processed.length, 629)
  assert.equal(processed[0], 297)
  assert.equal(processed[processed.length - 1], 925)
  assert.equal(savedCheckpoints.size, 925)
  assert.ok(waveCount > 0 && waveCount <= 15, `Expected <= 15 waves, got ${waveCount}`)
})

// --- 4. Synthetic planning benchmark across 100 / 500 / 1,000 / 1,665 / 5,000 pages ---
test('[Real Exec Benchmark] Token-budgeted batch planner scales cleanly up to 5,000 synthetic pages', () => {
  const pageSizes = [100, 500, 1000, 1665, 5000]
  console.log('\n  Synthetic Batch-Planning Benchmark (no live API calls):')
  for (const pages of pageSizes) {
    const estChunks = Math.ceil(pages * 0.56) // ~925 chunks for 1,665 pages
    const synthetic = Array.from({ length: estChunks }, (_, idx) => ({
      chunk_index: idx + 1,
      content: 'a'.repeat(2400), // ~600 est tokens
    }))
    const t0 = performance.now()
    const planned = planTokenBudgetedBatches(synthetic, {
      maxChunksPerBatch: 20,
      maxTokensPerBatch: 12_000,
      maxWaveTokens: 10_000_000, // measure total requests for full doc
      estimateTokens,
    })
    const dtMs = (performance.now() - t0).toFixed(2)
    const memMb = (process.memoryUsage().heapUsed / (1024 * 1024)).toFixed(1)
    assert.equal(planned.totalChunks, estChunks)
    console.log(
      `    pages=${String(pages).padEnd(4)} chunks=${String(estChunks).padEnd(4)} apiBatches=${String(planned.batches.length).padEnd(3)} (vs ${estChunks} naive) planMs=${dtMs}ms heap=${memMb}MB`
    )
  }
  console.log('')
})

// --- 5. Static safety assertions ---
test('[Static] index-document preserves model-scoped content hashing and uses token-budgeted batching', () => {
  const src = fs.readFileSync(path.join(process.cwd(), 'lib/ai/index-document.ts'), 'utf8')
  assert.match(src, /planTokenBudgetedBatches/)
  assert.match(src, /scopeContentHashToModel/)
  assert.match(src, /classifyEmbeddingFailure/)
  assert.match(src, /saveEmbeddedChunkWave/)
})

test('[Static] vercel.json declares cron schedule for /api/cron/process-queue', () => {
  const cfgPath = path.join(process.cwd(), 'vercel.json')
  assert.equal(fs.existsSync(cfgPath), true)
  const cfg = JSON.parse(fs.readFileSync(cfgPath, 'utf8'))
  assert.ok(Array.isArray(cfg.crons) && cfg.crons.some((c) => c.path === '/api/cron/process-queue'))
})

console.log(`Results: ${passed} passed, ${failed} failed`)
if (failed > 0) process.exit(1)
