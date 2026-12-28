import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import {
  getR2BucketName,
  isR2Configured,
  getR2Client,
} from '../lib/storage/r2-client.ts'
import {
  getAllowedOrigins,
  getAllowedRPIDs,
} from '../lib/auth/webauthn.ts'

console.log('====================================================')
console.log('FILEMIND STAGING ISOLATION HARDENING — PHASE 2.2B')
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
    if (overrides[k] === undefined) {
      delete process.env[k]
    } else {
      process.env[k] = overrides[k]
    }
  }
  try {
    return fn()
  } finally {
    for (const k of keys) {
      if (backup[k] === undefined) {
        delete process.env[k]
      } else {
        process.env[k] = backup[k]
      }
    }
  }
}

const BASE_R2_ENV = {
  CLOUDFLARE_ACCOUNT_ID: '00000000000000000000000000000000',
  R2_ACCESS_KEY_ID: 'test-access-key-placeholder',
  R2_SECRET_ACCESS_KEY: 'test-secret-key-placeholder',
  R2_ENDPOINT: undefined,
}

// --- 1. R2 bucket fail-closed tests ---
test('R2: missing R2_BUCKET_NAME => isR2Configured() is false', () => {
  withEnv({ ...BASE_R2_ENV, R2_BUCKET_NAME: undefined }, () => {
    assert.equal(isR2Configured(), false)
  })
})

test('R2: whitespace-only R2_BUCKET_NAME => isR2Configured() is false', () => {
  withEnv({ ...BASE_R2_ENV, R2_BUCKET_NAME: '   ' }, () => {
    assert.equal(isR2Configured(), false)
  })
})

test('R2: getR2BucketName() throws without defaulting to filemind-documents', () => {
  withEnv({ ...BASE_R2_ENV, R2_BUCKET_NAME: undefined }, () => {
    assert.throws(
      () => getR2BucketName(),
      /R2_BUCKET_NAME is not configured/i
    )
  })
})

test('R2: getR2Client() fails closed when R2_BUCKET_NAME is missing and reveals no secrets', () => {
  withEnv({ ...BASE_R2_ENV, R2_BUCKET_NAME: undefined }, () => {
    let caught = null
    try {
      getR2Client()
    } catch (err) {
      caught = err
    }
    assert.ok(caught, 'Expected getR2Client() to throw')
    assert.doesNotMatch(caught.message, /test-secret-key-placeholder/)
    assert.doesNotMatch(caught.message, /test-access-key-placeholder/)
  })
})

test('R2: explicit staging bucket => configured when other required settings exist', () => {
  withEnv({ ...BASE_R2_ENV, R2_BUCKET_NAME: 'filemind-documents-staging' }, () => {
    assert.equal(isR2Configured(), true)
    assert.equal(getR2BucketName(), 'filemind-documents-staging')
  })
})

test('R2: missing R2 configuration in prepare-upload fails closed without Supabase fallback', () => {
  const src = fs.readFileSync(
    path.join(process.cwd(), 'app/api/documents/prepare-upload/route.ts'),
    'utf8'
  )
  assert.match(src, /isR2Enabled\(\)/)
  assert.match(src, /R2_STORAGE_UNAVAILABLE/)
  assert.match(src, /503/)
  assert.doesNotMatch(src, /supabase\.storage\.from\(['"]documents['"]\)\.upload/)
})

// --- 2. WebAuthn environment-isolation tests ---
test('WebAuthn: staging accepts configured staging origin/RP ID and excludes prod & localhost', () => {
  withEnv(
    {
      NODE_ENV: 'production',
      NEXT_PUBLIC_APP_URL: 'https://staging.filemind.example.com',
    },
    () => {
      const origins = getAllowedOrigins('https://staging.filemind.example.com')
      assert.deepEqual(origins, ['https://staging.filemind.example.com'])
      assert.ok(!origins.includes('https://filemindhub.xyz'))
      assert.ok(!origins.includes('https://www.filemindhub.xyz'))
      assert.ok(!origins.includes('http://localhost:3000'))

      const rpIds = getAllowedRPIDs('staging.filemind.example.com')
      assert.deepEqual(rpIds, ['staging.filemind.example.com'])
      assert.ok(!rpIds.includes('filemindhub.xyz'))
      assert.ok(!rpIds.includes('www.filemindhub.xyz'))
      assert.ok(!rpIds.includes('localhost'))
    }
  )
})

test('WebAuthn: production preserves filemindhub.xyz & www and excludes localhost', () => {
  withEnv(
    {
      NODE_ENV: 'production',
      NEXT_PUBLIC_APP_URL: 'https://www.filemindhub.xyz',
    },
    () => {
      const origins = getAllowedOrigins('https://www.filemindhub.xyz')
      assert.ok(origins.includes('https://www.filemindhub.xyz'))
      assert.ok(origins.includes('https://filemindhub.xyz'))
      assert.ok(!origins.includes('http://localhost:3000'))

      const rpIds = getAllowedRPIDs('filemindhub.xyz')
      assert.ok(rpIds.includes('filemindhub.xyz'))
      assert.ok(rpIds.includes('www.filemindhub.xyz'))
      assert.ok(!rpIds.includes('localhost'))
    }
  )
})

test('WebAuthn: development accepts localhost and excludes production origins', () => {
  withEnv(
    {
      NODE_ENV: 'development',
      NEXT_PUBLIC_APP_URL: 'http://localhost:3000',
    },
    () => {
      const origins = getAllowedOrigins('http://localhost:3000')
      assert.ok(origins.includes('http://localhost:3000'))
      assert.ok(!origins.includes('https://filemindhub.xyz'))
      assert.ok(!origins.includes('https://www.filemindhub.xyz'))

      const rpIds = getAllowedRPIDs('localhost')
      assert.ok(rpIds.includes('localhost'))
      assert.ok(!rpIds.includes('filemindhub.xyz'))
      assert.ok(!rpIds.includes('www.filemindhub.xyz'))
    }
  )
})

console.log(`\nResults: ${passed} passed, ${failed} failed`)
if (failed > 0) process.exit(1)
