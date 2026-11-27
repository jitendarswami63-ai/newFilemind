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
  normalizeNvidiaModel,
} from '../lib/ai/providers/provider-utils.ts'
import { verifyCitationsAgainstEvidence } from '../lib/ai/citation-verifier.ts'
import { estimateChunkTokens } from '../lib/ai/chunker.ts'
import { computeSegmentPlan, expandOcrSegments } from '../lib/ai/pdf-splitter.ts'
import {
  containsWholeToken,
  createBoundedSnippet,
  fuseAndFilterSearchResults,
} from '../lib/search/search-fusion.ts'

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

console.log(`\nTest Summary: ${passed} / ${total} passed`)
if (passed !== total) {
  process.exit(1)
}
