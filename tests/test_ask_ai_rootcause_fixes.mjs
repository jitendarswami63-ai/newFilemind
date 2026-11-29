import fs from 'node:fs'
import assert from 'node:assert/strict'
import {
  buildFollowUpRetrievalQuery,
  detectQueryIntent,
  extractExplicitPageNumber,
  extractSearchKeywords,
  formatExtractedDataEvidence,
  hasTopicTermsBeyondPageRef,
  isBoilerplateFrontMatter,
} from '../lib/search/query-helpers.ts'
import {
  CANDIDATE_NVIDIA_MODELS,
  DEFAULT_NVIDIA_MODEL,
  DEFAULT_NVIDIA_EMBEDDING_MODEL,
  getActiveEmbeddingProvider,
  getActiveEmbeddingModelName,
  normalizeNvidiaModel,
} from '../lib/ai/providers/provider-utils.ts'
import { verifyCitationsAgainstEvidence } from '../lib/ai/citation-verifier.ts'
import { estimateChunkTokens, scopeContentHashToModel } from '../lib/ai/chunker.ts'
import { computeSegmentPlan, expandOcrSegments } from '../lib/ai/pdf-splitter.ts'
import {
  DEFAULT_SEMANTIC_SIMILARITY_THRESHOLD,
  NVIDIA_SEMANTIC_SIMILARITY_THRESHOLD,
  NVIDIA_RELAXED_SIMILARITY_THRESHOLD,
  containsWholeToken,
  createBoundedSnippet,
  fuseAndFilterSearchResults,
  isVideoDocument,
  isVideoSearchQuery,
} from '../lib/search/search-fusion.ts'
import {
  STALE_INDEXING_LOCK_MS,
  computeRemainingIndexingBudgetMs,
  getIndexingCooldownRequirement,
  isIndexingLockExpired,
  shouldAutoResumeIndexing,
} from '../lib/ai/indexing-budget.ts'

console.log('====================================================')
console.log('🧪 FILEMIND ASK AI ROOT-CAUSE FIXES VERIFICATION')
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
    console.error(`❌ FAIL: ${name}`)
    console.error('  ', err)
  }
}

test('Scenario 1: Explicit page parsing handles natural and inverted phrasings', () => {
  assert.equal(extractExplicitPageNumber('At 100 page what is tell in my document'), 100)
  assert.equal(extractExplicitPageNumber('What is on page 100?'), 100)
  assert.equal(extractExplicitPageNumber('Explain pg. 42 in detail'), 42)
  assert.equal(extractExplicitPageNumber('Read the 15th page of this book'), 15)
  assert.equal(extractExplicitPageNumber('Writer of This Book'), null)
  assert.equal(extractExplicitPageNumber('What is on page 0?'), null)
})

test('Scenario 2: Pure explicit page queries reject off-page filler fallback noise', () => {
  assert.equal(hasTopicTermsBeyondPageRef('At 100 page what is tell in my document'), false)
  assert.equal(hasTopicTermsBeyondPageRef('Summarize page 100'), false)
  assert.equal(hasTopicTermsBeyondPageRef('What does page 100 say about eigenvalues?'), true)
})

test('Scenario 3: Bibliographic queries expand stop-worded "Writer of This Book" into author/publisher synonyms', () => {
  const intent = detectQueryIntent('Writer of This Book')
  assert.equal(intent.isBibliographic, true)

  const keywords = extractSearchKeywords('Writer of This Book')
  assert.ok(keywords.includes('writer'))
  assert.ok(keywords.includes('author'))
  assert.ok(keywords.includes('publisher'))
  assert.ok(!keywords.includes('book'))
  assert.ok(!keywords.includes('this'))
})

test('Scenario 4: Overview queries are classified cleanly even when body words are stop words', () => {
  const intent = detectQueryIntent('Summarize this book')
  assert.equal(intent.isOverview, true)
})

test('Scenario 5: Follow-up retrieval query preserves pronouns without hijacking explicit page numbers', () => {
  const history = [
    { role: 'user', content: 'Look at page 2 first' },
    { role: 'assistant', content: 'Page 2 introduces Pearson...' },
  ]

  const explicit = buildFollowUpRetrievalQuery(
    'At 100 page what is tell in my document',
    history,
    100
  )
  assert.equal(explicit, 'At 100 page what is tell in my document')
  assert.equal(extractExplicitPageNumber(explicit), 100)

  const pronounFollowUp = buildFollowUpRetrievalQuery('What are its main formulas?', history, null)
  assert.ok(pronounFollowUp.includes('Look at page 2 first'))
  assert.ok(pronounFollowUp.includes('What are its main formulas?'))
})

test('Scenario 6: formatExtractedDataEvidence supports both legacy array and object metadata schemas', () => {
  const arrayMeta = formatExtractedDataEvidence({
    id: 'doc-1',
    filename: 'pearson_mathematics.pdf',
    doc_category: 'Textbook',
    page_count: 1665,
    tags: ['Matrices', 'Calculus'],
    extracted_data: [
      { key: 'title', value_string: 'Engineering Mathematics' },
      { key: 'author', value_string: 'P. Sivaramakrishna Das and C. Vijayakumari' },
    ],
  })
  assert.ok(arrayMeta && arrayMeta.includes('P. Sivaramakrishna Das and C. Vijayakumari'))
  assert.ok(arrayMeta.includes('Total Pages: 1665'))

  const objectMeta = formatExtractedDataEvidence({
    id: 'doc-2',
    filename: 'pearson_mathematics.pdf',
    extracted_data: {
      smart_title: 'Pearson Mathematics',
      summary: 'Comprehensive textbook covering algebra and calculus.',
      metadata: [{ key: 'publisher', value_string: 'Pearson India' }],
    },
  })
  assert.ok(objectMeta && objectMeta.includes('Title: Pearson Mathematics'))
  assert.ok(objectMeta.includes('publisher: Pearson India'))

  const emptyMeta = formatExtractedDataEvidence({
    id: 'doc-3',
    filename: 'blank.pdf',
    extracted_data: null,
  })
  assert.equal(emptyMeta, null)
})

test('Scenario 7: Active NVIDIA NIM model defaults & legacy alias normalization exclude EOL models', () => {
  assert.equal(DEFAULT_NVIDIA_MODEL, 'nvidia/nemotron-3.5-lightning-30b-a3b')
  assert.equal(normalizeNvidiaModel('nemotron-3.5--30b-a3blightning'), 'nvidia/nemotron-3.5-lightning-30b-a3b')
  assert.ok(!CANDIDATE_NVIDIA_MODELS.includes('nvidia/llama-3.1-nemotron-70b-instruct'))
  assert.ok(!CANDIDATE_NVIDIA_MODELS.includes('meta/llama-3.3-70b-instruct'))
  assert.ok(!CANDIDATE_NVIDIA_MODELS.includes('meta/llama-3.1-70b-instruct'))
})

test('Scenario 8: Citation verifier verifies bibliographic metadata/page citations cleanly', () => {
  const evidence = [
    {
      document_id: '0e56e72f-63b0-4d14-82ac-5682274fb52e',
      filename: 'pearson_mathematics.pdf',
      page_start: 4,
      page_end: 4,
      matching_pages: [4],
    },
  ]
  const answer =
    'The authors are P. Sivaramakrishna Das and C. Vijayakumari [Document: "pearson_mathematics.pdf", Page: 4].'
  const verified = verifyCitationsAgainstEvidence(answer, evidence)
  assert.equal(verified.citations.length, 1)
  assert.equal(verified.citations[0].verified, true)
  assert.ok(!verified.annotatedText.includes('Unverified Citation'))
})

test('Scenario 9: Boilerplate front-matter filter strips blank notices while keeping author & TOC pages', () => {
  assert.equal(isBoilerplateFrontMatter('This page is intentionally left blank'), true)
  assert.equal(isBoilerplateFrontMatter('Dedicated to Our Beloved Parents'), true)
  assert.equal(isBoilerplateFrontMatter(''), true)
  assert.equal(
    isBoilerplateFrontMatter('Engineering Mathematics\nP. Sivaramakrishna Das\nProfessor of Mathematics'),
    false
  )
})

test('Scenario 10: Vector space integrity excludes incompatible embedding models from fallback chain', () => {
  const src = fs.readFileSync(new URL('../lib/ai/embeddings.ts', import.meta.url), 'utf8')
  const match = src.match(/export const FALLBACK_EMBEDDING_MODELS[\s\S]*?\)\s*\)/)
  assert.ok(match, 'FALLBACK_EMBEDDING_MODELS definition must exist')
  assert.ok(!match[0].includes("'gemini-embedding-001'\n"), 'Must not fall back to incompatible gemini-embedding-001 space')
  assert.ok(match[0].includes("!== 'gemini-embedding-001'"))
})

test('Scenario 11: Conservative chunk token estimation prevents math-heavy 30k TPM burst', () => {
  const denseChunk = 'Matrices ■ 1.63 Choosing x1 = 1, x2 = 1 ⎡ ⎣ ⎢ ⎤ ⎦ ⎥ '.repeat(60)
  const est = estimateChunkTokens(denseChunk)
  assert.ok(est > Math.ceil(denseChunk.length / 3.5), 'Conservative estimator must exceed legacy 3.5 char/token ratio')
  assert.ok(est >= Math.ceil(denseChunk.length / 2.2))
})

test('Scenario 12: expandOcrSegments caps heavy scanned slices at <= 5 pages with contiguous coverage', () => {
  const plan = computeSegmentPlan(42, 19 * 1024 * 1024)
  const ocrSegments = expandOcrSegments(plan.segments, 5)
  assert.ok(ocrSegments.length >= 9)
  assert.equal(ocrSegments[0].pageStart, 1)
  assert.equal(ocrSegments[ocrSegments.length - 1].pageEnd, 42)

  let covered = 0
  for (let i = 0; i < ocrSegments.length; i++) {
    assert.ok(ocrSegments[i].pageCount <= 5, 'Every OCR call must process <= 5 pages')
    assert.equal(ocrSegments[i].segmentIndex, i + 1)
    assert.equal(ocrSegments[i].totalSegments, ocrSegments.length)
    if (i > 0) {
      assert.equal(ocrSegments[i].pageStart, ocrSegments[i - 1].pageEnd + 1)
    }
    covered += ocrSegments[i].pageCount
  }
  assert.equal(covered, 42)
})

test('Scenario 13: Whole-token matcher rejects substring false positives like "attendance" for "dance"', () => {
  assert.equal(
    containsWholeToken('2. Hall ticket and signing the attendance sheet.', 'dance'),
    false,
    '"attendance" must not match whole word "dance"'
  )
  assert.equal(
    containsWholeToken('Conducted strictly in accordance with rules and guidance.', 'dance'),
    false,
    '"guidance" must not match whole word "dance"'
  )
  assert.equal(
    containsWholeToken('Annual Dance Festival 2026 Video Recording', 'dance'),
    true,
    'Standalone "Dance" must match'
  )
  assert.equal(
    containsWholeToken('Invoice Reference Number: INV-2026-990X.', 'INV-2026-990X'),
    true,
    'Hyphenated identifier must match cleanly on token boundaries'
  )
})

test('Scenario 14: Search fusion does not award Exact Match boost to substring hits or slice snippets around them', () => {
  const attendanceDoc = {
    chunk_id: 'noc-1',
    document_id: 'doc-noc',
    filename: 'NOC26GE83S1281125017 (1).pdf',
    doc_category: 'Form',
    page_start: 1,
    page_end: 1,
    content: 'A'.repeat(220) + ' Hall ticket and signing the attendance sheet: Candidates must verify ID card.',
    similarity: 0.5329,
  }

  const semanticOnlyNoise = fuseAndFilterSearchResults([attendanceDoc], [], 'dance video')
  assert.equal(semanticOnlyNoise.length, 0, 'Unrelated 0.5329 exam ticket must be discarded for "dance video"')

  const snippet = createBoundedSnippet(attendanceDoc.content, 'dance video', 200)
  assert.ok(!snippet.includes('signing the attendance sheet'), 'Snippet must not jump to substring "atten-dance"')
})

test('Scenario 15: Video queries and video media documents consistently return no search results', () => {
  assert.equal(isVideoSearchQuery('video'), true)
  assert.equal(isVideoSearchQuery('vedio'), true)
  assert.equal(isVideoSearchQuery('dance video'), true)
  assert.equal(isVideoSearchQuery('show me my dance vedio'), true)
  assert.equal(isVideoSearchQuery('WhatsApp Video 2026.mp4'), true)
  assert.equal(isVideoSearchQuery('evidence report'), false)
  assert.equal(isVideoSearchQuery('Ravi notes'), false)

  assert.equal(isVideoDocument('Video', 'Screen Recording.mp4'), true)
  assert.equal(isVideoDocument('Other', 'clip.mov'), true)
  assert.equal(isVideoDocument('Textbook', 'lecture.pdf'), false)

  const presentationHit = {
    chunk_id: 'pres-12',
    document_id: 'doc-pres',
    filename: 'FileMind_Project_Presentation_Final.pdf',
    doc_category: 'Presentation',
    page_start: 12,
    page_end: 12,
    content: 'Live demo: Semantic search & snippet matching.',
    similarity: 0.661,
  }
  const mp4Hit = {
    chunk_id: 'filemeta_vid1',
    document_id: 'doc-vid1',
    filename: 'Screen Recording 2026-07-24 000405.mp4',
    doc_category: 'Video',
    page_start: 1,
    page_end: 1,
    content: 'Video file: Screen Recording 2026-07-24 000405.mp4',
    rank_score: 0.9,
    is_exact_match: true,
  }

  assert.equal(fuseAndFilterSearchResults([presentationHit], [], 'video').length, 0)
  assert.equal(fuseAndFilterSearchResults([presentationHit], [], 'vedio').length, 0)
  assert.equal(fuseAndFilterSearchResults([presentationHit], [], 'dance video').length, 0)
  assert.equal(fuseAndFilterSearchResults([], [mp4Hit], 'Screen Recording').length, 0)
})

test('Scenario 16: Active embedding provider defaults to NVIDIA nemotron-3.5-embed-1b when NVIDIA_API_KEY is configured and respects EMBEDDING_PROVIDER override', () => {
  const prevKey = process.env.NVIDIA_API_KEY
  const prevOverride = process.env.EMBEDDING_PROVIDER
  try {
    delete process.env.EMBEDDING_PROVIDER
    process.env.NVIDIA_API_KEY = 'nvapi-test-key'
    assert.equal(getActiveEmbeddingProvider(), 'nvidia')
    assert.equal(getActiveEmbeddingModelName(), DEFAULT_NVIDIA_EMBEDDING_MODEL)

    process.env.EMBEDDING_PROVIDER = 'gemini'
    assert.equal(getActiveEmbeddingProvider(), 'gemini')
    assert.equal(getActiveEmbeddingModelName(), 'gemini-embedding-2')

    delete process.env.EMBEDDING_PROVIDER
    delete process.env.NVIDIA_API_KEY
    delete process.env.NVIDIA_NIM_API_KEY
    assert.equal(getActiveEmbeddingProvider(), 'gemini')
  } finally {
    if (prevKey !== undefined) process.env.NVIDIA_API_KEY = prevKey
    else delete process.env.NVIDIA_API_KEY
    if (prevOverride !== undefined) process.env.EMBEDDING_PROVIDER = prevOverride
    else delete process.env.EMBEDDING_PROVIDER
  }
})

test('Scenario 17: NVIDIA similarity threshold calibration preserves real semantic matches while rejecting noise', () => {
  assert.equal(DEFAULT_SEMANTIC_SIMILARITY_THRESHOLD, 0.65)
  assert.equal(NVIDIA_SEMANTIC_SIMILARITY_THRESHOLD, 0.32)
  assert.equal(NVIDIA_RELAXED_SIMILARITY_THRESHOLD, 0.24)

  const candidates = [
    {
      chunk_id: 'dsa-1',
      document_id: 'doc-dsa',
      filename: 'DSA unit 1.pdf',
      doc_category: 'Textbook',
      page_start: 1,
      page_end: 1,
      content: 'Data structure is a collection of elements.',
      similarity: 0.4946,
    },
    {
      chunk_id: 'noise-1',
      document_id: 'doc-noise',
      filename: 'Random.pdf',
      doc_category: 'Other',
      page_start: 5,
      page_end: 5,
      content: 'Irrelevant appendix page.',
      similarity: 0.1005,
    },
  ]

  const results = fuseAndFilterSearchResults(candidates, [], 'linear structures', {
    minSimilarity: NVIDIA_SEMANTIC_SIMILARITY_THRESHOLD,
  })
  assert.equal(results.length, 1)
  assert.equal(results[0].document_id, 'doc-dsa')
})

test('Scenario 18: Checkpoint hash scoping prevents mixing partial Gemini chunks with NVIDIA vectors', () => {
  const baseHash = 'a'.repeat(64)
  assert.equal(scopeContentHashToModel(baseHash, 'gemini-embedding-2'), baseHash)

  const nvidiaHash = scopeContentHashToModel(baseHash, 'nvidia/nemotron-3.5-embed-1b')
  assert.equal(nvidiaHash.length, 64)
  assert.notEqual(nvidiaHash, baseHash)

  const nvidia8bHash = scopeContentHashToModel(baseHash, 'nvidia/nemotron-3.5-embed-8b')
  assert.equal(nvidia8bHash.length, 64)
  assert.notEqual(nvidia8bHash, nvidiaHash)
})

test('Scenario 19: Remaining serverless indexing budget skips unsafe inline wave near 60s timeout', () => {
  // Non-Vercel local execution retains generous wave budget
  assert.equal(computeRemainingIndexingBudgetMs(45_000, false), 120_000)

  // Fast extraction (5s elapsed on Vercel) leaves 35s capped inline wave budget
  assert.equal(computeRemainingIndexingBudgetMs(5_000, true), 35_000)

  // Slow extraction (42s elapsed on Vercel) only has 6s before hard stop (<10s min) -> clean handoff (0)
  assert.equal(computeRemainingIndexingBudgetMs(42_000, true), 0)

  // Moderate extraction (25s elapsed on Vercel) leaves 23s - 4s margin = 19s inline budget
  assert.equal(computeRemainingIndexingBudgetMs(25_000, true), 19_000)
})

test('Scenario 20: Stale indexing lock reclamation and auto-resume handle pending and stale-locked docs', () => {
  const now = Date.UTC(2026, 10, 29, 12, 0, 0)
  const freshLockIso = new Date(now - 30_000).toISOString()
  const staleLockIso = new Date(now - STALE_INDEXING_LOCK_MS - 1000).toISOString()
  const recentUpdateIso = new Date(now - 5_000).toISOString()

  assert.equal(isIndexingLockExpired(freshLockIso, now), false)
  assert.equal(isIndexingLockExpired(staleLockIso, now), true)
  assert.equal(isIndexingLockExpired(null, now), true)

  // Unlocked pending doc after Phase 1A handoff resumes immediately
  assert.equal(
    shouldAutoResumeIndexing({
      status: 'completed',
      embeddingStatus: 'pending',
      embeddingLockedAt: null,
      updatedAt: recentUpdateIso,
      nowMs: now,
    }),
    true
  )

  // Active lock < 75s does not double-trigger
  assert.equal(
    shouldAutoResumeIndexing({
      status: 'completed',
      embeddingStatus: 'processing',
      embeddingLockedAt: freshLockIso,
      updatedAt: freshLockIso,
      nowMs: now,
    }),
    false
  )

  // Crashed lock >= 75s auto-resumes cleanly
  assert.equal(
    shouldAutoResumeIndexing({
      status: 'completed',
      embeddingStatus: 'processing',
      embeddingLockedAt: staleLockIso,
      updatedAt: staleLockIso,
      nowMs: now,
    }),
    true
  )

  // NVIDIA wave pause uses 3s fast gap, whereas rate-limit pause uses 65s cooldown
  assert.deepEqual(getIndexingCooldownRequirement('Time-budgeted wave saved (300/1200 chunks).'), {
    needsRateCooldown: false,
    requiredGapMs: 3_000,
  })
  assert.deepEqual(getIndexingCooldownRequirement('Paused for Gemini 1-minute rate limit.'), {
    needsRateCooldown: true,
    requiredGapMs: 65_000,
  })
})

console.log(`\nTest Summary: ${passed} / ${total} passed`)
if (passed !== total) {
  process.exit(1)
}
