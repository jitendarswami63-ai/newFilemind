import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import {
  buildSafeOAuthRedirectUrl,
  getTrustedCallbackOrigin,
  sanitizeCallbackNextPath,
} from '../lib/auth/oauth-redirect.ts'
import {
  buildByokKeyHint,
  decryptByokKey,
  encryptByokKey,
  isByokEncryptionConfigured,
} from '../lib/security/byok-crypto.ts'

let passed = 0
async function test(name, fn) {
  await fn()
  passed += 1
  console.log(`PASS: ${name}`)
}

function withEnv(overrides, fn) {
  const prev = {}
  for (const [k, v] of Object.entries(overrides)) {
    prev[k] = process.env[k]
    if (v === undefined) delete process.env[k]
    else process.env[k] = v
  }
  try {
    return fn()
  } finally {
    for (const [k, v] of Object.entries(prev)) {
      if (v === undefined) delete process.env[k]
      else process.env[k] = v
    }
  }
}

console.log('==============================================================')
console.log('FILEMIND SEC-05 + SEC-06 — OAUTH & BYOK REGRESSION SUITE')
console.log('==============================================================\n')

await test('[Real Exec] SEC-05.1: Valid OAuth callback path resolves against trusted NEXT_PUBLIC_APP_URL', () => {
  withEnv(
    { NODE_ENV: 'production', NEXT_PUBLIC_APP_URL: 'https://www.filemindhub.xyz' },
    () => {
      assert.equal(getTrustedCallbackOrigin(), 'https://www.filemindhub.xyz')
      assert.equal(
        buildSafeOAuthRedirectUrl('/dashboard?tab=files'),
        'https://www.filemindhub.xyz/dashboard?tab=files'
      )
    }
  )
})

await test('[Real Exec] SEC-05.2: callback route never trusts X-Forwarded-Host or Host header', () => {
  const callbackSrc = fs.readFileSync(path.resolve('app/auth/callback/route.ts'), 'utf8')
  assert.ok(!callbackSrc.includes('x-forwarded-host'), 'Must not read x-forwarded-host')
  assert.ok(!callbackSrc.includes('forwardedHost'), 'Must not construct redirects from forwardedHost')
  assert.ok(callbackSrc.includes('buildSafeOAuthRedirectUrl'), 'Must use buildSafeOAuthRedirectUrl')
  assert.ok(callbackSrc.includes('sanitizeCallbackNextPath'), 'Must use sanitizeCallbackNextPath')
})

await test('[Real Exec] SEC-05.3: External redirect destinations are rejected back to /', () => {
  assert.equal(sanitizeCallbackNextPath('https://evil.example/phish'), '/')
  assert.equal(sanitizeCallbackNextPath('http://evil.example'), '/')
  assert.equal(sanitizeCallbackNextPath('javascript:alert(1)'), '/')
})

await test('[Real Exec] SEC-05.4: Protocol-relative and backslash redirects are rejected', () => {
  assert.equal(sanitizeCallbackNextPath('//evil.example/steal'), '/')
  assert.equal(sanitizeCallbackNextPath('/\\evil.example/steal'), '/')
  assert.equal(sanitizeCallbackNextPath('/dashboard\\evil'), '/')
})

await test('[Real Exec] SEC-05.5: Localhost works in development but fails closed in production', () => {
  withEnv({ NODE_ENV: 'development', NEXT_PUBLIC_APP_URL: undefined }, () => {
    assert.equal(getTrustedCallbackOrigin(), 'http://localhost:3000')
    assert.equal(buildSafeOAuthRedirectUrl('/ask'), 'http://localhost:3000/ask')
  })
  withEnv({ NODE_ENV: 'production', NEXT_PUBLIC_APP_URL: 'http://localhost:3000' }, () => {
    assert.throws(() => getTrustedCallbackOrigin(), /not permitted outside local development/)
  })
  withEnv({ NODE_ENV: 'production', NEXT_PUBLIC_APP_URL: undefined }, () => {
    assert.throws(() => getTrustedCallbackOrigin(), /not configured/)
  })
})

const TEST_BYOK_SECRET = 'sec06_dedicated_test_secret_at_least_32_characters_long'

await test('[Real Exec] SEC-06.1 & 5: Encrypt/decrypt round trip works and binds AAD to userId', () => {
  withEnv({ BYOK_ENCRYPTION_SECRET: TEST_BYOK_SECRET }, () => {
    const fakeKey = 'DUMMY_GEMINI_KEY_FOR_TESTING_9876'
    const enc = encryptByokKey(fakeKey, 'user-owner-1', 1)
    assert.notEqual(enc.ciphertext, fakeKey)
    assert.ok(!enc.ciphertext.includes('9876'))
    assert.equal(enc.key_hint, '••••9876')
    assert.equal(buildByokKeyHint(fakeKey), '••••9876')
    assert.equal(decryptByokKey(enc, 'user-owner-1'), fakeKey)
    assert.throws(() => decryptByokKey(enc, 'user-attacker-2'), /Unsupported state|unable to authenticate/i)
  })
})

await test('[Real Exec] SEC-06.6: Missing or short BYOK_ENCRYPTION_SECRET fails closed', () => {
  withEnv(
    {
      BYOK_ENCRYPTION_SECRET: undefined,
      SUPABASE_SERVICE_ROLE_KEY: 'must_never_be_used_as_byok_fallback_secret_123456',
    },
    () => {
      assert.equal(isByokEncryptionConfigured(), false)
      assert.throws(() => encryptByokKey('DUMMY_GEMINI_KEY_12345', 'user-1'), /BYOK_ENCRYPTION_SECRET/)
    }
  )
  withEnv({ BYOK_ENCRYPTION_SECRET: 'too-short' }, () => {
    assert.equal(isByokEncryptionConfigured(), false)
    assert.throws(() => encryptByokKey('DUMMY_GEMINI_KEY_12345', 'user-1'), /at least 32/)
  })
})

await test('[Static] SEC-06.2 & 3: subscription route never writes or returns plaintext byok_gemini_key', () => {
  const subSrc = fs.readFileSync(path.resolve('app/api/subscription/route.ts'), 'utf8')
  assert.ok(!subSrc.includes('byok_gemini_key'), 'subscription route must not reference plaintext byok_gemini_key')
  assert.ok(subSrc.includes('saveUserByokKey'), 'must delegate saves to encrypted BYOK store')
  assert.ok(subSrc.includes('deleteUserByokKey'), 'must delegate deletes to encrypted BYOK store')
  assert.ok(subSrc.includes('byok_key_hint'), 'must expose only masked hint metadata')
})

await test('[Static] SEC-06.4: Migration 30 locks down user_byok_keys strictly to service_role', () => {
  const migSql = fs.readFileSync(
    path.resolve('supabase/migrations/30_encrypted_byok_keys.sql'),
    'utf8'
  )
  const rollbackSql = fs.readFileSync(
    path.resolve('supabase/migrations/rollbacks/30_encrypted_byok_keys_rollback.sql'),
    'utf8'
  )
  assert.ok(migSql.includes('ENABLE ROW LEVEL SECURITY'))
  assert.ok(migSql.includes('REVOKE ALL ON public.user_byok_keys FROM anon'))
  assert.ok(migSql.includes('REVOKE ALL ON public.user_byok_keys FROM authenticated'))
  assert.ok(migSql.includes('GRANT ALL ON public.user_byok_keys TO service_role'))
  assert.ok(rollbackSql.includes('DROP TABLE IF EXISTS public.user_byok_keys'))
})

await test('[Static] SEC-06.7: byok-store preserves legacy keys safely if migration or secret is unavailable', () => {
  const storeSrc = fs.readFileSync(path.resolve('lib/security/byok-store.ts'), 'utf8')
  assert.ok(storeSrc.includes('isByokEncryptionConfigured()'))
  assert.ok(storeSrc.includes('Deferred legacy key migration'))
  const saveFnBody = storeSrc.slice(storeSrc.indexOf('export async function saveUserByokKey'))
  assert.ok(
    saveFnBody.indexOf("from('user_byok_keys').upsert") <
      saveFnBody.indexOf('stripLegacyPlaintextByokFromAuthMetadata'),
    'Plaintext legacy key must only be stripped AFTER encrypted DB upsert succeeds'
  )
})

console.log(`\nSummary: ${passed} / ${passed} passed`)
