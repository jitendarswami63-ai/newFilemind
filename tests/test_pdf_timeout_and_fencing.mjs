import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import {
  getExtractionTimeoutMs,
  EXTRACTION_LOCAL_TIMEOUT_MS,
  EXTRACTION_VERCEL_TIMEOUT_MS,
} from '../lib/ai/extraction-budget.ts'
import { categorizeDocumentError } from '../lib/ai/pdf-page-validator.ts'

console.log('====================================================')
console.log('FILEMIND PDF TIMEOUT & FENCING SAFETY TESTS')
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

function withEnv(overrides, fn) {
  const keys = Object.keys(overrides)
  const backup = {}
  for (const k of keys) {
    backup[k] = process.env[k]
    if (overrides[k] === undefined) delete process.env[k]
    else process.env[k] = overrides[k]
  }
  try {
    return fn()
  } finally {
    for (const k of keys) {
      if (backup[k] === undefined) delete process.env[k]
      else process.env[k] = backup[k]
    }
  }
}

test('[Real Exec] Local extraction timeout is 300s (not 52s) and bounded', () => {
  assert.equal(EXTRACTION_LOCAL_TIMEOUT_MS, 300_000)
  withEnv({ VERCEL: undefined, EXTRACTION_LOCAL_TIMEOUT_MS: undefined }, () => {
    assert.equal(getExtractionTimeoutMs(false), 300_000)
  })
  withEnv({ EXTRACTION_LOCAL_TIMEOUT_MS: '9999999' }, () => {
    assert.equal(getExtractionTimeoutMs(false), 600_000)
  })
})

test('[Real Exec] Vercel extraction timeout stays safely below 60s hard kill', () => {
  assert.equal(EXTRACTION_VERCEL_TIMEOUT_MS, 42_000)
  withEnv({ EXTRACTION_VERCEL_TIMEOUT_MS: undefined }, () => {
    assert.equal(getExtractionTimeoutMs(true), 42_000)
  })
  withEnv({ EXTRACTION_VERCEL_TIMEOUT_MS: '120000' }, () => {
    assert.equal(getExtractionTimeoutMs(true), 55_000)
  })
})

test('[Real Exec] Serverless extraction timeout is NOT mislabeled as AI analysis timeout', () => {
  const msg = categorizeDocumentError(
    'Serverless processing timeout (52s reached). Operation halted before container termination.'
  )
  assert.match(msg, /Document extraction paused/i)
  assert.doesNotMatch(msg, /AI analysis timed out/i)
})

test('[Real Exec] Storage/download error is accurately categorized', () => {
  const msg = categorizeDocumentError('Failed to retrieve document from storage.')
  assert.equal(msg, 'Failed to retrieve document from storage.')
})

test('[Real Exec] Checkpoint/fencing conflict is accurately categorized', () => {
  const msg = categorizeDocumentError('Fencing token mismatch during checkpoint save')
  assert.match(msg, /interrupted by another worker/i)
})

test('[Real Exec] Actual AI timeout still reports AI analysis timed out', () => {
  const msg = categorizeDocumentError('Gemini generateContent request timed out after 20000ms')
  assert.equal(msg, 'AI analysis timed out. Click to retry.')
})

test('[Static] processor.ts aborts in-flight extraction & skips checkpoint writes after timeout', () => {
  const src = fs.readFileSync(path.join(process.cwd(), 'lib/ai/processor.ts'), 'utf8')
  assert.match(src, /new AbortController\(\)/)
  assert.match(src, /abortController\.abort\(\)/)
  assert.match(src, /abortController\.signal\.aborted/)
  assert.match(src, /stage=checkpoint status=aborted_after_timeout/)
  assert.match(src, /fencingToken:\s*token/)
})

console.log(`\nResults: ${passed} passed, ${failed} failed`)
if (failed > 0) process.exit(1)
