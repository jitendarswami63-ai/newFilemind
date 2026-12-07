import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import {
  EXTRACTION_VERCEL_TIMEOUT_MS,
  EXTRACTION_LOCAL_TIMEOUT_MS,
  STALE_EXTRACTION_LOCK_MS,
  STALLED_EXTRACTION_UI_MS,
  getExtractionTimeoutMs,
  getPausedCheckpointPageCount,
  isExtractionLockExpired,
  isExtractionStalledForUi,
  isPausedCheckpointStage,
  shouldAutoResumeExtraction,
} from '../lib/ai/extraction-budget.ts'
import {
  getAdminDocumentStatusDisplay,
  isFreeTierStorageDocument,
  shouldAutoResumeIndexing,
} from '../lib/ai/indexing-budget.ts'
import { categorizeDocumentError } from '../lib/ai/pdf-page-validator.ts'

console.log('==========================================================')
console.log('🧪 FILEMIND STALLED EXTRACTION & RECITATION RECOVERY SUITE')
console.log('==========================================================\n')

let passed = 0
let total = 0

function test(name, fn) {
  total++
  try {
    fn()
    console.log(`✅ PASS: ${name}`)
    passed++
  } catch (err) {
    console.error(`❌ FAIL: ${name}`)
    console.error(err)
  }
}

test('Scenario 1: Serverless extraction timeout maintains safety margin below Vercel 60s kill', () => {
  const vercelTimeout = getExtractionTimeoutMs(true)
  const localTimeout = getExtractionTimeoutMs(false)
  assert.equal(vercelTimeout, EXTRACTION_VERCEL_TIMEOUT_MS)
  assert.equal(localTimeout, EXTRACTION_LOCAL_TIMEOUT_MS)
  assert.ok(vercelTimeout <= 45_000, 'Vercel timeout must leave >= 15s headroom below 60s hard limit')
})

test('Scenario 2: NULL-locked paused and retrying rows count as expired & auto-resumable', () => {
  const now = Date.parse('2026-12-03T17:00:00Z')
  assert.equal(isExtractionLockExpired(null, now), true)
  assert.equal(isExtractionLockExpired(undefined, now), true)
  assert.equal(isExtractionLockExpired('2026-12-03T16:59:30Z', now), false)
  assert.equal(
    isExtractionLockExpired(new Date(now - STALE_EXTRACTION_LOCK_MS).toISOString(), now),
    true
  )

  // Real regression case: retrying_after_timeout with processing_locked_at = null from 16h ago
  assert.equal(
    shouldAutoResumeExtraction({
      status: 'processing',
      processingStage: 'retrying_after_timeout',
      processingAttempts: 2,
      processingLockedAt: null,
      updatedAt: '2026-12-03T00:12:21.299316Z',
      nowMs: now,
    }),
    true
  )

  // Recently locked active document must NOT be doubly claimed
  assert.equal(
    shouldAutoResumeExtraction({
      status: 'processing',
      processingStage: 'segment_1_of_2',
      processingAttempts: 1,
      processingLockedAt: '2026-12-03T16:59:20Z',
      updatedAt: '2026-12-03T16:59:21Z',
      nowMs: now,
    }),
    false
  )

  // Stalled segment_1_of_2 locked > 2 minutes ago must be reclaimed automatically
  assert.equal(
    shouldAutoResumeExtraction({
      status: 'processing',
      processingStage: 'segment_1_of_2',
      processingAttempts: 1,
      processingLockedAt: '2026-12-03T16:56:23Z',
      updatedAt: '2026-12-03T16:56:26Z',
      nowMs: now,
    }),
    true
  )
})

test('Scenario 3: Paused page checkpoint stage helpers parse page counts safely', () => {
  assert.equal(isPausedCheckpointStage('paused_at_page_15'), true)
  assert.equal(getPausedCheckpointPageCount('paused_at_page_15'), 15)
  assert.equal(isPausedCheckpointStage('retrying_after_timeout'), false)
  assert.equal(getPausedCheckpointPageCount('retrying_after_timeout'), null)
  assert.equal(isPausedCheckpointStage('segment_1_of_2'), false)
})

test('Scenario 4: Stalled UI detection covers both expired locks and NULL-locked zombies', () => {
  const now = Date.parse('2026-12-03T17:00:00Z')

  assert.equal(
    isExtractionStalledForUi({
      status: 'processing',
      processingStage: 'retrying_after_timeout',
      processingLockedAt: null,
      updatedAt: '2026-12-03T00:12:21Z',
      nowMs: now,
    }),
    true
  )

  assert.equal(
    isExtractionStalledForUi({
      status: 'processing',
      processingStage: 'segment_1_of_2',
      processingLockedAt: new Date(now - STALLED_EXTRACTION_UI_MS).toISOString(),
      updatedAt: new Date(now - STALLED_EXTRACTION_UI_MS).toISOString(),
      nowMs: now,
    }),
    true
  )

  assert.equal(
    isExtractionStalledForUi({
      status: 'processing',
      processingStage: 'segment_1_of_2',
      processingLockedAt: new Date(now - 20_000).toISOString(),
      updatedAt: new Date(now - 20_000).toISOString(),
      nowMs: now,
    }),
    false
  )

  assert.equal(
    isExtractionStalledForUi({
      status: 'completed',
      processingLockedAt: null,
      updatedAt: '2026-12-01T00:00:00Z',
      nowMs: now,
    }),
    false
  )
})

test('Scenario 5: RECITATION and content safety errors categorize cleanly without mislabeling as transient 503', () => {
  const recErr = categorizeDocumentError('Gemini model blocked output: recitation filter triggered', 1700)
  assert.ok(recErr.toLowerCase().includes('recitation'))
  assert.ok(!recErr.toLowerCase().includes('busy'))

  const safetyErr = categorizeDocumentError('Document blocked by AI content safety filter (SAFETY).', 1700)
  assert.ok(safetyErr.toLowerCase().includes('safety'))
})

test('Scenario 6: Migration 21 SQL fixes NULL processing_locked_at reclaim and retry cap', () => {
  const sql = fs.readFileSync(
    path.resolve('supabase/migrations/21_fix_queue_null_lock_and_retry_caps.sql'),
    'utf8'
  )
  assert.match(sql, /processing_locked_at IS NULL[\s\S]*processing_locked_at </i)
  assert.match(sql, /NOT LIKE 'paused_at_page_%'/i)
  assert.match(sql, /LIKE 'paused_at_page_%'/i)
  assert.match(sql, /CREATE OR REPLACE FUNCTION public\.claim_next_pending_document/)
  assert.match(sql, /CREATE OR REPLACE FUNCTION public\.claim_next_system_pending_document/)
  assert.match(sql, /CREATE OR REPLACE FUNCTION public\.acquire_document_processing/)
})

test('Scenario 7: Processor and DocumentList include RECITATION paraphrase fallback & UI auto-resume', () => {
  const processorSrc = fs.readFileSync(path.resolve('lib/ai/processor.ts'), 'utf8')
  const listSrc = fs.readFileSync(path.resolve('components/documents/DocumentList.tsx'), 'utf8')
  const cardSrc = fs.readFileSync(path.resolve('components/documents/DocumentCard.tsx'), 'utf8')

  assert.match(processorSrc, /finishReason === 'RECITATION'/)
  assert.match(processorSrc, /buildParaphraseFallbackPrompt/)
  assert.match(processorSrc, /ContentFilterBlockedError/)
  assert.match(listSrc, /shouldAutoResumeExtraction/)
  assert.match(cardSrc, /isExtractionStalledForUi/)
  assert.match(cardSrc, /Retry/)
})

test('Scenario 8: Free Tier storage documents never trigger indexing auto-resume or false Generating embeddings UI', () => {
  const freeDocTags = ['Free Tier']
  const freeExtracted = { notice: 'Free Tier storage - AI document understanding available on Pro & Elite' }

  assert.equal(
    isFreeTierStorageDocument({ tags: freeDocTags, extractedData: null }),
    true
  )
  assert.equal(
    isFreeTierStorageDocument({ tags: null, extractedData: freeExtracted }),
    true
  )
  assert.equal(
    isFreeTierStorageDocument({ tags: ['Invoice'], extractedData: { summary: 'Paid invoice' } }),
    false
  )

  // Regression case: Free Tier upload completed storage without running embeddings (embedding_status: 'pending')
  assert.equal(
    shouldAutoResumeIndexing({
      status: 'completed',
      embeddingStatus: 'pending',
      tags: freeDocTags,
      extractedData: freeExtracted,
    }),
    false
  )

  // Paid document with pending/stalled embeddings still resumes cleanly
  assert.equal(
    shouldAutoResumeIndexing({
      status: 'completed',
      embeddingStatus: 'pending',
      tags: ['Finance'],
      extractedData: { summary: 'Annual financial statement' },
    }),
    true
  )

  const freeAdminStatus = getAdminDocumentStatusDisplay({
    status: 'completed',
    embeddingStatus: 'pending',
    tags: freeDocTags,
    extractedData: freeExtracted,
  })
  assert.equal(freeAdminStatus.label, 'Stored (Free Tier · No AI)')

  const stalledAdminStatus = getAdminDocumentStatusDisplay({
    status: 'completed',
    embeddingStatus: 'processing',
    tags: ['Research'],
    extractedData: { summary: 'Paid paper' },
  })
  assert.equal(stalledAdminStatus.label, 'Completed · Embedding In Progress')
  assert.equal(stalledAdminStatus.tone, 'warning')
})

test('Scenario 9: Free Tier upload routes set embedding_status completed and Migration 22 backfills pending Free Tier rows', () => {
  const confirmSrc = fs.readFileSync(path.resolve('app/api/documents/confirm-upload/route.ts'), 'utf8')
  const queueSrc = fs.readFileSync(path.resolve('app/api/documents/process-queue/route.ts'), 'utf8')
  const sql22 = fs.readFileSync(
    path.resolve('supabase/migrations/22_fix_free_tier_embedding_status.sql'),
    'utf8'
  )

  assert.match(confirmSrc, /embedding_status:\s*'completed'/)
  assert.match(queueSrc, /embedding_status:\s*'completed'/)
  assert.match(sql22, /Free Tier/)
  assert.match(sql22, /acquire_document_indexing/)
  assert.match(sql22, /75 seconds/)
})

console.log('\n==========================================================')
console.log(`Test Summary: ${passed} / ${total} passed`)
console.log('==========================================================')
if (passed !== total) process.exit(1)
