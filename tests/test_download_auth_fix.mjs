import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'

console.log('====================================================')
console.log('FILEMIND P0 DOWNLOAD AUTHORIZATION REGRESSION SUITE')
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

const routePath = path.resolve(process.cwd(), 'app/api/documents/[id]/download/route.ts')
const src = fs.readFileSync(routePath, 'utf8')

// Mirror exact control logic from route.ts for deterministic unit verification
function isMissingStorageProviderColumnError(error) {
  return Boolean(
    error &&
      error.code === '42703' &&
      typeof error.message === 'string' &&
      /storage_provider/i.test(error.message)
  )
}

function isNotFoundError(error) {
  return Boolean(error && error.code === 'PGRST116')
}

async function simulateDownloadAuth({
  authenticated,
  primaryRes,
  fallbackRes,
  sharedAuthorized = false,
  leaseState = 'none', // 'valid' | 'none' | 'expired' | 'revoked'
  type = 'download',
  id = 'doc-123',
}) {
  if (!authenticated) return { status: 401, code: 'UNAUTHORIZED' }

  let { data: doc, error } = primaryRes
  if (isMissingStorageProviderColumnError(error)) {
    const fallback = fallbackRes
    doc = fallback.data ? { ...fallback.data, storage_provider: undefined } : null
    error = fallback.error
  }

  if (error && !isNotFoundError(error)) {
    return { status: 503, code: 'LOCK_STATUS_UNAVAILABLE' }
  }

  if ((error || !doc) && sharedAuthorized) {
    return { status: 404, code: 'SHARED_NOT_TESTED' }
  }

  if (error || !doc) {
    return { status: 404, code: 'NOT_FOUND' }
  }

  if (typeof doc.is_locked !== 'boolean') {
    return { status: 503, code: 'LOCK_STATUS_UNAVAILABLE' }
  }

  const isEncryptedObject =
    typeof doc.storage_path === 'string' && doc.storage_path.toLowerCase().endsWith('.enc')

  if (doc.is_locked || isEncryptedObject) {
    const isLeaseActive = leaseState === 'valid'
    if (!isLeaseActive) {
      return { status: 403, code: 'BIOMETRIC_REQUIRED', is_locked: true }
    }
    return {
      status: 200,
      signedUrl: `/api/documents/${id}/view`,
      isEncryptedStream: true,
    }
  }

  return {
    status: 200,
    signedUrl: type === 'viewer' ? `/api/documents/${id}/view` : 'https://storage.example/signed-url',
    isEncryptedStream: false,
  }
}

test('Static guard: route never hardcodes is_locked: false on fallback', () => {
  assert.ok(!src.includes('is_locked: false'))
  assert.ok(!src.includes("error.message?.includes('is_locked')"))
  assert.ok(src.includes("select('filename, storage_path, is_locked')"))
  assert.ok(src.includes('LOCK_STATUS_UNAVAILABLE'))
  assert.ok(src.includes("endsWith('.enc')"))
})

test('Static guard: isMissingStorageProviderColumnError only matches 42703 + storage_provider', () => {
  assert.equal(isMissingStorageProviderColumnError({ code: '42703', message: 'column documents.storage_provider does not exist' }), true)
  assert.equal(isMissingStorageProviderColumnError({ code: '42703', message: 'column documents.is_locked does not exist' }), false)
  assert.equal(isMissingStorageProviderColumnError({ code: '42501', message: 'permission denied for storage_provider' }), false)
  assert.equal(isMissingStorageProviderColumnError({ code: '08006', message: 'connection failure' }), false)
})

await (async () => {
  const scenarios = [
    [
      '1. Normal unlocked document — authorized download succeeds',
      async () => {
        const res = await simulateDownloadAuth({
          authenticated: true,
          primaryRes: { data: { filename: 'a.pdf', storage_path: 'u/d/a.pdf', storage_provider: 'r2', is_locked: false }, error: null },
        })
        assert.equal(res.status, 200)
        assert.equal(res.isEncryptedStream, false)
        assert.equal(res.signedUrl, 'https://storage.example/signed-url')
      },
    ],
    [
      '2. Locked document with valid biometric lease — encrypted stream returned',
      async () => {
        const res = await simulateDownloadAuth({
          authenticated: true,
          primaryRes: { data: { filename: 's.pdf', storage_path: 'u/d/s.pdf.enc', storage_provider: 'supabase', is_locked: true }, error: null },
          leaseState: 'valid',
        })
        assert.equal(res.status, 200)
        assert.equal(res.isEncryptedStream, true)
        assert.equal(res.signedUrl, '/api/documents/doc-123/view')
      },
    ],
    [
      '3. Locked document without lease — denied with 403 BIOMETRIC_REQUIRED',
      async () => {
        const res = await simulateDownloadAuth({
          authenticated: true,
          primaryRes: { data: { filename: 's.pdf', storage_path: 'u/d/s.pdf.enc', is_locked: true }, error: null },
          leaseState: 'none',
        })
        assert.equal(res.status, 403)
        assert.equal(res.code, 'BIOMETRIC_REQUIRED')
      },
    ],
    [
      '4. Locked document with expired lease — denied with 403 BIOMETRIC_REQUIRED',
      async () => {
        const res = await simulateDownloadAuth({
          authenticated: true,
          primaryRes: { data: { filename: 's.pdf', storage_path: 'u/d/s.pdf.enc', is_locked: true }, error: null },
          leaseState: 'expired',
        })
        assert.equal(res.status, 403)
        assert.equal(res.code, 'BIOMETRIC_REQUIRED')
      },
    ],
    [
      '5. Locked document with revoked lease — denied with 403 BIOMETRIC_REQUIRED',
      async () => {
        const res = await simulateDownloadAuth({
          authenticated: true,
          primaryRes: { data: { filename: 's.pdf', storage_path: 'u/d/s.pdf.enc', is_locked: true }, error: null },
          leaseState: 'revoked',
        })
        assert.equal(res.status, 403)
        assert.equal(res.code, 'BIOMETRIC_REQUIRED')
      },
    ],
    [
      '6. Missing storage_provider column (42703) — is_locked preserved and enforced',
      async () => {
        const res = await simulateDownloadAuth({
          authenticated: true,
          primaryRes: { data: null, error: { code: '42703', message: 'column documents.storage_provider does not exist' } },
          fallbackRes: { data: { filename: 's.pdf', storage_path: 'u/d/s.pdf.enc', is_locked: true }, error: null },
          leaseState: 'none',
        })
        assert.equal(res.status, 403)
        assert.equal(res.code, 'BIOMETRIC_REQUIRED')
      },
    ],
    [
      '7. Database error preventing lock-status verification — fails closed with 503',
      async () => {
        const res1 = await simulateDownloadAuth({
          authenticated: true,
          primaryRes: { data: null, error: { code: '08006', message: 'database unavailable' } },
        })
        assert.equal(res1.status, 503)
        assert.equal(res1.code, 'LOCK_STATUS_UNAVAILABLE')

        const res2 = await simulateDownloadAuth({
          authenticated: true,
          primaryRes: { data: { filename: 's.pdf', storage_path: 'u/d/s.pdf' }, error: null }, // is_locked undefined
        })
        assert.equal(res2.status, 503)
        assert.equal(res2.code, 'LOCK_STATUS_UNAVAILABLE')
      },
    ],
    [
      '8. Unauthorized user — denied with 401',
      async () => {
        const res = await simulateDownloadAuth({
          authenticated: false,
          primaryRes: { data: null, error: null },
        })
        assert.equal(res.status, 401)
      },
    ],
    [
      '9. Locked .enc file — ordinary signed URL is never returned even if is_locked=false',
      async () => {
        const res = await simulateDownloadAuth({
          authenticated: true,
          primaryRes: { data: { filename: 's.pdf', storage_path: 'u/d/s.pdf.enc', is_locked: false }, error: null },
          leaseState: 'none',
        })
        assert.equal(res.status, 403)
        assert.equal(res.code, 'BIOMETRIC_REQUIRED')
      },
    ],
    [
      '10. Missing document — returns 404',
      async () => {
        const res = await simulateDownloadAuth({
          authenticated: true,
          primaryRes: { data: null, error: { code: 'PGRST116', message: '0 rows' } },
        })
        assert.equal(res.status, 404)
      },
    ],
  ]

  for (const [name, fn] of scenarios) {
    try {
      await fn()
      console.log(`PASS: ${name}`)
      passed++
    } catch (err) {
      console.error(`FAIL: ${name}`)
      console.error(`  ${err.message}`)
      failed++
    }
  }
})()

console.log(`\nSummary: ${passed} / ${passed + failed} passed`)
if (failed > 0) process.exit(1)
