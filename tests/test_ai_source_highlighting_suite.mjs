import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import {
  buildParagraphBlocksFromText,
  computeChunkLocationMetadata,
  extractBestSupportingExcerpt,
  findBestPassageRanges,
  findKeywordMatchRanges,
  normalizeTextWithOffsetMap,
} from '../lib/ai/source-location.ts'
import { chunkDocumentPages } from '../lib/ai/chunker.ts'
import { verifyCitationsAgainstEvidence } from '../lib/ai/citation-verifier.ts'
import {
  buildReaderEvidenceHref,
  resolveEvidenceTargetsFromRecords,
} from '../lib/ai/evidence-resolver.ts'
import { fuseAndFilterSearchResults } from '../lib/search/search-fusion.ts'
import { remapSegmentPagesToOriginal } from '../lib/ai/pdf-splitter.ts'

console.log('==================================================================')
console.log('🧪 FILEMIND #10 AI SOURCE HIGHLIGHTING & EVIDENCE NAVIGATION SUITE')
console.log('==================================================================\n')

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
    process.exitCode = 1
  }
}

// ---------------------------------------------------------------------------
// Acceptance Test 1 & 2: Multiple Ask AI citations -> distinct source locations
// ---------------------------------------------------------------------------
test('Acceptance 1 & 2: Clicking multiple Ask AI citations navigates to distinct passages & offsets', () => {
  const page4Text =
    'Overview section introduces architecture. The cache eviction policy uses a 500-entry LRU map to bound latency.\n\n' +
    'Later in the same section, authentication requires hardware passkeys for locked vault items.'

  const page9Text =
    'Compliance Retention Schedule: Financial audit logs are retained for seven years under immutable storage.'

  const evidence = [
    {
      document_id: 'doc-100',
      filename: 'architecture.pdf',
      chunk_id: 'chk-p4-a',
      page_start: 4,
      page_end: 4,
      matching_pages: [4],
      content: page4Text,
      snippet: page4Text,
      original_page_number: 4,
      original_page_index: 3,
      start_char_offset: 0,
      end_char_offset: page4Text.length,
      block_id: 'p4_b0',
    },
    {
      document_id: 'doc-100',
      filename: 'architecture.pdf',
      chunk_id: 'chk-p9',
      page_start: 9,
      page_end: 9,
      matching_pages: [9],
      content: page9Text,
      snippet: page9Text,
      original_page_number: 9,
      original_page_index: 8,
      start_char_offset: 0,
      end_char_offset: page9Text.length,
      block_id: 'p9_b0',
    },
  ]

  const aiAnswer =
    'First, cache size is capped using a 500-entry LRU map [Document: "architecture.pdf", Page: 4]. ' +
    'Second, hardware passkeys guard locked vault files [Document: "architecture.pdf", Page: 4]. ' +
    'Third, financial audit logs stay archived for seven years [Document: "architecture.pdf", Page: 9].'

  const verification = verifyCitationsAgainstEvidence(aiAnswer, evidence)
  assert.equal(verification.citations.length, 3)
  assert.ok(verification.citations.every((c) => c.verified))

  const [cit1, cit2, cit3] = verification.citations
  assert.equal(cit1.citationId, 'cit_1')
  assert.equal(cit2.citationId, 'cit_2')
  assert.equal(cit3.citationId, 'cit_3')

  // Citations 1 and 2 on the same page MUST resolve to distinct offsets & excerpts
  assert.equal(cit1.pageStart, 4)
  assert.equal(cit2.pageStart, 4)
  assert.notEqual(cit1.startCharOffset, cit2.startCharOffset)
  assert.ok(cit1.excerpt.toLowerCase().includes('500-entry lru'))
  assert.ok(cit2.excerpt.toLowerCase().includes('passkeys'))

  // Citation 3 navigates to page 9
  assert.equal(cit3.pageStart, 9)
  assert.ok(cit3.excerpt.toLowerCase().includes('seven years'))

  const href1 = buildReaderEvidenceHref({
    documentId: cit1.matchedDocumentId,
    page: cit1.originalPageNumber,
    mode: 'citation',
    citationId: cit1.citationId,
    chunkId: cit1.matchedChunkId,
    offset: cit1.startCharOffset,
    anchor: cit1.excerpt,
  })
  const href2 = buildReaderEvidenceHref({
    documentId: cit2.matchedDocumentId,
    page: cit2.originalPageNumber,
    mode: 'citation',
    citationId: cit2.citationId,
    chunkId: cit2.matchedChunkId,
    offset: cit2.startCharOffset,
    anchor: cit2.excerpt,
  })
  assert.notEqual(href1, href2)

  // Selecting cit_2 in server evidence resolver activates cit_2 cleanly
  const resolved = resolveEvidenceTargetsFromRecords({
    documentId: 'doc-100',
    mode: 'citation',
    requestedPage: 4,
    requestedCitationId: 'cit_2',
    pages: [
      { page_number: 4, extracted_text: page4Text, original_page_index: 3 },
      { page_number: 9, extracted_text: page9Text, original_page_index: 8 },
    ],
    messageCitations: verification.citations,
  })
  assert.equal(resolved.targets.length, 3)
  assert.equal(resolved.activeTargetIndex, 1)
  assert.equal(resolved.targets[1].citationId, 'cit_2')
  assert.equal(resolved.targets[1].mappingAvailable, true)
})

// ---------------------------------------------------------------------------
// Acceptance Test 3 & 4: Keyword vs Semantic search highlighting distinction
// ---------------------------------------------------------------------------
test('Acceptance 3 & 4: Keyword highlights terms whereas Semantic highlights retrieved passage', () => {
  const kwChunk =
    'Quarterly revenue grew 18% due to enterprise cloud subscriptions and recurring renewals.'
  const semChunk =
    'Annual infrastructure expenditure dropped substantially after container migration finished in November.'

  const fused = fuseAndFilterSearchResults(
    [
      {
        chunk_id: 'chk-sem',
        document_id: 'doc-fin',
        filename: 'report.pdf',
        page_start: 12,
        page_end: 12,
        content: semChunk,
        similarity: 0.86,
        original_page_number: 12,
        original_page_index: 11,
      },
    ],
    [
      {
        chunk_id: 'chk-kw',
        document_id: 'doc-rev',
        filename: 'growth.pdf',
        page_start: 3,
        page_end: 3,
        content: kwChunk,
        rank_score: 0.9,
        is_exact_match: true,
        original_page_number: 3,
        original_page_index: 2,
      },
    ],
    'cloud subscriptions cost reduction',
    { deduplicateByDocument: false }
  )

  const kwResult = fused.find((r) => r.document_id === 'doc-rev')
  const semResult = fused.find((r) => r.document_id === 'doc-fin')
  assert.equal(kwResult.match_mode, 'keyword')
  assert.equal(semResult.match_mode, 'semantic')

  // Keyword mode finds exact term ranges inside text
  const kwResolved = resolveEvidenceTargetsFromRecords({
    documentId: 'doc-rev',
    mode: 'keyword',
    query: 'cloud subscriptions',
    requestedPage: 3,
    pages: [{ page_number: 3, extracted_text: kwChunk, original_page_index: 2 }],
  })
  assert.equal(kwResolved.targets[0].mode, 'keyword')
  assert.ok(kwResolved.targets[0].terms.includes('cloud'))
  assert.equal(kwResolved.targets[0].mappingAvailable, true)

  const kwRanges = findKeywordMatchRanges(kwChunk, 'cloud subscriptions')
  assert.equal(kwRanges.length, 1)
  assert.equal(kwRanges[0].matchedText.toLowerCase(), 'cloud subscriptions')

  const multiTermRanges = findKeywordMatchRanges(kwChunk, 'cloud renewals')
  assert.ok(multiTermRanges.length >= 2)

  // Semantic mode targets the entire retrieved supporting sentence even without keyword match
  const semResolved = resolveEvidenceTargetsFromRecords({
    documentId: 'doc-fin',
    mode: 'semantic',
    query: 'infrastructure spending after cluster move',
    requestedPage: 12,
    chunk: {
      id: 'chk-sem',
      document_id: 'doc-fin',
      chunk_index: 4,
      page_start: 12,
      page_end: 12,
      content: semChunk,
    },
    pages: [{ page_number: 12, extracted_text: semChunk, original_page_index: 11 }],
  })
  assert.equal(semResolved.targets[0].mode, 'semantic')
  assert.equal(semResolved.targets[0].mappingAvailable, true)
  assert.ok(semResolved.targets[0].excerpt.includes('container migration'))
})

// ---------------------------------------------------------------------------
// Acceptance Test 5: Repeated phrases resolve using stored offset preference
// ---------------------------------------------------------------------------
test('Acceptance 5: Repeated phrases navigate to exact offset rather than always picking first occurrence', () => {
  const repeatedPhrase = 'the termination clause requires thirty days notice'
  const pageText =
    `Section 1 intro: ${repeatedPhrase} for trial accounts.\n\n` +
    'Filler commentary explaining onboarding service levels and SLA uptime commitments.\n\n' +
    `Section 9 enterprise addendum: ${repeatedPhrase} with board approval.`

  const secondOccurrenceIdx = pageText.lastIndexOf(repeatedPhrase)
  assert.ok(secondOccurrenceIdx > 80)

  const firstRes = findBestPassageRanges(pageText, repeatedPhrase, 10)
  const secondRes = findBestPassageRanges(pageText, repeatedPhrase, secondOccurrenceIdx)

  assert.ok(firstRes.ranges.length > 0 && secondRes.ranges.length > 0)
  assert.ok(firstRes.ranges[0].start < 50)
  assert.ok(secondRes.ranges[0].start >= secondOccurrenceIdx - 5)
})

// ---------------------------------------------------------------------------
// Acceptance Test 6: Multi-page passage highlights across page boundaries
// ---------------------------------------------------------------------------
test('Acceptance 6: Multi-page passages preserve spanning sourceLocations across pages', () => {
  const page1 = 'First part of the multi-page clause states that collateral valuation occurs quarterly.'
  const page2 = 'Continuation of the multi-page clause mandates independent third-party audit confirmation.'

  const pages = [
    {
      page_number: 1,
      original_page_index: 0,
      extraction_method: 'pdf_native_pdfjs',
      text: `${page1}\n\n${page1}`,
      text_blocks: buildParagraphBlocksFromText(`${page1}\n\n${page1}`, 1, 0),
    },
    {
      page_number: 2,
      original_page_index: 1,
      extraction_method: 'pdf_native_pdfjs',
      text: `${page2}\n\nSummary notes.`,
      text_blocks: buildParagraphBlocksFromText(`${page2}\n\nSummary notes.`, 2, 1),
    },
  ]

  const meta = computeChunkLocationMetadata(
    `${page1}\n\n${page2}`,
    1,
    2,
    pages
  )

  assert.equal(meta.original_page_number, 1)
  assert.equal(meta.original_page_index, 0)
  assert.equal(meta.source_locations.length, 2)
  assert.equal(meta.source_locations[0].page_number, 1)
  assert.equal(meta.source_locations[1].page_number, 2)

  // Chunker preserves multi-page spans too without altering content_hash stability
  const chunks = chunkDocumentPages('doc-multi', [
    { page_number: 1, text: page1.repeat(30), original_page_index: 0, extraction_method: 'pdf_native_pdfjs' },
    { page_number: 2, text: page2.repeat(30), original_page_index: 1, extraction_method: 'pdf_native_pdfjs' },
  ])
  assert.ok(chunks.some((c) => typeof c.original_page_number === 'number' && c.original_page_index !== undefined))

  const resolvedMulti = resolveEvidenceTargetsFromRecords({
    documentId: 'doc-multi',
    mode: 'citation',
    requestedPage: 1,
    chunk: {
      id: 'chk-mp',
      document_id: 'doc-multi',
      chunk_index: 0,
      page_start: 1,
      page_end: 2,
      content: `${page1}\n\n${page2}`,
      source_locations: meta.source_locations,
    },
    pages: pages.map((p) => ({
      page_number: p.page_number,
      extracted_text: p.text,
      original_page_index: p.original_page_index,
      text_blocks: p.text_blocks,
    })),
  })
  assert.equal(resolvedMulti.targets.length, 2)
  assert.deepEqual(
    resolvedMulti.targets.map((t) => t.pageNumber),
    [1, 2]
  )
})

// ---------------------------------------------------------------------------
// Acceptance Test 7: Internally split PDFs retain original page references
// ---------------------------------------------------------------------------
test('Acceptance 7: Split PDF segments remap back to exact original page numbers & indices', () => {
  const remapped = remapSegmentPagesToOriginal(
    [
      { page_number: 1, text: 'Segment page 1 is original page 41.' },
      { page_number: 2, text: 'Segment page 2 is original page 42.' },
      { page_number: 3, text: 'Segment page 3 is original page 43.' },
    ],
    41,
    43
  )
  assert.deepEqual(
    remapped.map((p) => p.page_number),
    [41, 42, 43]
  )

  const page42Blocks = buildParagraphBlocksFromText(remapped[1].text, 42, 41)
  const meta = computeChunkLocationMetadata(remapped[1].text, 42, 42, [
    {
      page_number: 42,
      original_page_index: 41,
      extraction_method: 'gemini_ocr_segment',
      text: remapped[1].text,
      text_blocks: page42Blocks,
    },
  ])
  assert.equal(meta.original_page_number, 42)
  assert.equal(meta.original_page_index, 41)
  assert.equal(meta.extraction_method, 'gemini_ocr_segment')
})

// ---------------------------------------------------------------------------
// Acceptance Test 8: OCR-derived passages use stored bbox coordinates
// ---------------------------------------------------------------------------
test('Acceptance 8: OCR passages preserve and surface stored normalized bounding boxes', () => {
  const ocrBBox = {
    page_number: 7,
    page_index: 6,
    x: 0.12,
    y: 0.44,
    w: 0.72,
    h: 0.06,
  }

  const resolved = resolveEvidenceTargetsFromRecords({
    documentId: 'doc-ocr',
    mode: 'citation',
    requestedPage: 7,
    chunk: {
      id: 'chk-ocr',
      document_id: 'doc-ocr',
      chunk_index: 2,
      page_start: 7,
      page_end: 7,
      content: 'Scanned Invoice Total: $4,250.00',
      bounding_boxes: [ocrBBox],
      extraction_method: 'gemini_ocr_segment',
    },
    // Simulate a scanned PDF with no embedded text layer yet stored OCR bboxes exist
    pages: [{ page_number: 7, extracted_text: '', original_page_index: 6 }],
  })

  assert.equal(resolved.targets.length, 1)
  assert.equal(resolved.targets[0].mappingAvailable, true)
  assert.deepEqual(resolved.targets[0].bboxes, [ocrBBox])
})

// ---------------------------------------------------------------------------
// Acceptance Test 9: Unauthorized users cannot access highlighted source passages
// ---------------------------------------------------------------------------
test('Acceptance 9: Security guards & ownership enforcement on evidence API', () => {
  const evidenceRoutePath = path.resolve(
    process.cwd(),
    'app/api/documents/[id]/evidence/route.ts'
  )
  const routeSrc = fs.readFileSync(evidenceRoutePath, 'utf8')

  assert.ok(routeSrc.includes('verifyVaultAccess(supabase)'))
  assert.ok(routeSrc.includes(".eq('user_id', user.id)"))
  assert.ok(routeSrc.includes('checkRestrictedDocumentAccess('))
  assert.ok(routeSrc.includes('hasActiveBiometricLease(user.id, documentId)'))
  assert.ok(routeSrc.includes(".eq('document_id', documentId)"))
  assert.ok(routeSrc.includes("'Cache-Control': 'private, no-store'"))

  // Verify untrusted anchor query parameter NOT present in DB doc text is never echoed blindly
  const dbText = 'Authorized confidential financial summary inside FileMind vault.'
  const injectedAnchor = 'FAKE_EXFILTRATED_TEXT_FROM_OTHER_TENANT'
  const resolved = resolveEvidenceTargetsFromRecords({
    documentId: 'doc-auth-only',
    mode: 'citation',
    requestedPage: 1,
    requestedAnchor: injectedAnchor,
    pages: [{ page_number: 1, extracted_text: dbText, original_page_index: 0 }],
  })
  assert.ok(!resolved.targets[0].excerpt.includes(injectedAnchor))
  assert.ok(resolved.targets[0].excerpt.includes('Authorized confidential'))
})

// ---------------------------------------------------------------------------
// Acceptance Test 10: Missing location metadata does not fabricate fake highlights
// ---------------------------------------------------------------------------
test('Acceptance 10: Missing text & coordinates set mappingAvailable=false without fake bboxes', () => {
  const resolved = resolveEvidenceTargetsFromRecords({
    documentId: 'doc-unmapped',
    mode: 'keyword',
    query: 'unindexed phrase',
    requestedPage: 15,
    pages: [{ page_number: 15, extracted_text: '', original_page_index: 14 }],
  })

  assert.equal(resolved.targets.length, 1)
  assert.equal(resolved.targets[0].pageNumber, 15)
  assert.equal(resolved.targets[0].mappingAvailable, false)
  assert.equal(resolved.targets[0].bboxes, undefined)
  assert.equal(resolved.targets[0].startCharOffset, null)
  assert.equal(resolved.targets[0].endCharOffset, null)

  // Normalized offset mapper sanity check for PDF line breaks / ligatures / whitespace
  const sample = 'Line-\nbreak   whitespace\u00A0preservation checks ﬁnance.'
  const mapped = normalizeTextWithOffsetMap(sample)
  assert.ok(mapped.normalizedLower.includes('linebreak'))
  assert.ok(mapped.normalizedLower.includes('finance'))
  const best = extractBestSupportingExcerpt('whitespace preservation finance', sample)
  assert.ok(best.matchScore > 0)
})

console.log('\n==================================================================')
console.log(`Highlight Suite Summary: ${passed} / ${total} passed`)
console.log('==================================================================')
if (passed !== total) {
  process.exit(1)
}
