import assert from 'node:assert/strict'
import {
  detectChaptersFromPages,
  buildPageRangeDigest,
  buildExtractiveQuickSummary,
  normalizeTopicKey,
} from '../lib/ai/hierarchical-summary-utils.ts'

let passed = 0
let failed = 0

function test(name, fn) {
  try {
    fn()
    console.log(`PASS: ${name}`)
    passed++
  } catch (err) {
    console.error(`FAIL: ${name}`)
    console.error(err)
    failed++
  }
}

console.log('====================================================')
console.log('HIERARCHICAL SUMMARY & PROGRESS VERIFICATION TESTS')
console.log('====================================================\n')

test('Small PDF (15 pages) without headings creates grounded fallback section', () => {
  const pages = Array.from({ length: 15 }, (_, i) => ({
    page_number: i + 1,
    extracted_text: `Introduction notes on linear algebra and vector spaces page ${i + 1}.`,
  }))
  const chapters = detectChaptersFromPages(pages)
  assert.equal(chapters.length, 1)
  assert.equal(chapters[0].startPage, 1)
  assert.equal(chapters[0].endPage, 15)
})

test('Medium PDF (200 pages) detects real Chapter headings and skips TOC dot-leader pages', () => {
  const pages = Array.from({ length: 200 }, (_, i) => {
    const p = i + 1
    if (p === 2) {
      return {
        page_number: p,
        extracted_text: 'Chapter 1: Intro ..... 5\nChapter 2: Matrices ..... 40\nChapter 3: Calculus ..... 100',
      }
    }
    if (p === 5) return { page_number: p, extracted_text: 'Chapter 1: Differential Equations\nFirst order ODEs...' }
    if (p === 40) return { page_number: p, extracted_text: 'Chapter 2: Linear Algebra & Matrices\nEigenvalues...' }
    if (p === 100) return { page_number: p, extracted_text: 'Chapter 3: Multivariable Calculus\nPartial derivatives...' }
    return { page_number: p, extracted_text: `Body content on page ${p}.` }
  })
  const chapters = detectChaptersFromPages(pages)
  assert.equal(chapters.length, 3)
  assert.equal(chapters[0].startPage, 5)
  assert.equal(chapters[0].endPage, 39)
  assert.equal(chapters[1].startPage, 40)
  assert.equal(chapters[1].endPage, 99)
  assert.equal(chapters[2].startPage, 100)
  assert.equal(chapters[2].endPage, 200)
})

test('Large PDF (1665 pages) detects chapters and stays within digest char budget', () => {
  const pages = Array.from({ length: 1665 }, (_, i) => {
    const p = i + 1
    if (p % 250 === 1) {
      const unitNum = Math.floor(p / 250) + 1
      return {
        page_number: p,
        extracted_text: `Unit ${unitNum}: Engineering Mathematics Topic ${unitNum}\n` + 'Theorem and formula content. '.repeat(40),
      }
    }
    return { page_number: p, extracted_text: `Worked examples on page ${p}. `.repeat(30) }
  })
  const chapters = detectChaptersFromPages(pages)
  assert.equal(chapters.length, 7)
  assert.equal(chapters[0].startPage, 1)
  assert.equal(chapters[chapters.length - 1].endPage, 1665)

  const digest = buildPageRangeDigest(pages, chapters[0].startPage, chapters[0].endPage, 5_000)
  assert.ok(digest.length > 0 && digest.length <= 5_000)
  assert.ok(digest.includes('[Page 1]'))
})

test('normalizeTopicKey normalizes case and whitespace cleanly', () => {
  assert.equal(normalizeTopicKey('  Laplace   Transform  '), 'laplace transform')
})

test('buildExtractiveQuickSummary returns grounded zero-cost summary without API calls', () => {
  const pages = [
    {
      page_number: 1,
      extracted_text:
        'Engineering Mathematics covers linear algebra, differential equations, and multivariable calculus for undergraduate engineering students. Each chapter includes worked examples and practice exercises.',
    },
    {
      page_number: 2,
      extracted_text:
        'Copyright 2026 All rights reserved. Matrices and eigenvalues form the foundation of modern numerical methods and systems analysis.',
    },
  ]
  const summary = buildExtractiveQuickSummary('pearson_mathematics.pdf', pages, [
    { index: 1, title: 'Chapter 1: Differential Equations', startPage: 5, endPage: 40 },
  ])
  assert.ok(summary.includes('pearson mathematics'))
  assert.ok(summary.includes('Chapter 1: Differential Equations'))
  assert.ok(summary.includes('linear algebra'))
  assert.ok(!summary.toLowerCase().includes('copyright'))
})

console.log(`\nResults: ${passed} passed, ${failed} failed`)
if (failed > 0) process.exit(1)
