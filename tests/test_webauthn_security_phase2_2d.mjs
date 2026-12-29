import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import {
  getTrustedWebAuthnConfig,
  getRpConfig,
  getAllowedOrigins,
  getAllowedRPIDs,
  validateRequestOriginConsistency,
  storeChallenge,
  consumeChallenge,
} from '../lib/auth/webauthn.ts'

console.log('====================================================')
console.log('FILEMIND WEBAUTHN SECURITY REMEDIATION — PHASE 2.2D')
console.log('====================================================\n')

let passed = 0
let failed = 0

const queue = []

function test(name, fn) {
  queue.push({ name, fn })
}

async function withEnv(overrides, fn) {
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
    return await fn()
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

const STAGING_ENV = {
  NODE_ENV: 'production',
  NEXT_PUBLIC_APP_URL: 'https://staging.filemind.example.com',
  WEBAUTHN_CHALLENGE_SECRET: 's'.repeat(40),
  SUPABASE_SERVICE_ROLE_KEY: 'r'.repeat(40),
  CRON_SECRET: 'c'.repeat(40),
}

const PROD_ENV = {
  NODE_ENV: 'production',
  NEXT_PUBLIC_APP_URL: 'https://www.filemindhub.xyz',
  WEBAUTHN_CHALLENGE_SECRET: 'p'.repeat(40),
}

function makeReq(headers = {}) {
  return new Request('https://internal.local/api/auth/webauthn/authenticate/verify', {
    method: 'POST',
    headers,
  })
}

// --- Actual module execution: origin & RP ID trust boundary ---
test('[Real Exec] Spoofed Host header is rejected and cannot expand allowlist', () => {
  withEnv(STAGING_ENV, () => {
    const req = makeReq({ host: 'evil.example.com' })
    const res = validateRequestOriginConsistency(req)
    assert.equal(res.ok, false)
    assert.deepEqual(getAllowedOrigins('https://evil.example.com'), ['https://staging.filemind.example.com'])
    assert.deepEqual(getAllowedRPIDs('evil.example.com'), ['staging.filemind.example.com'])
    assert.equal(getRpConfig(req).rpID, 'staging.filemind.example.com')
  })
})

test('[Real Exec] Spoofed X-Forwarded-Host header is rejected', () => {
  withEnv(STAGING_ENV, () => {
    const req = makeReq({ 'x-forwarded-host': 'filemindhub.xyz' })
    const res = validateRequestOriginConsistency(req)
    assert.equal(res.ok, false)
    assert.ok(!res.config.allowedOrigins.includes('https://filemindhub.xyz'))
    assert.ok(!res.config.allowedRPIDs.includes('filemindhub.xyz'))
  })
})

test('[Real Exec] Spoofed X-Forwarded-Proto header is rejected', () => {
  withEnv(STAGING_ENV, () => {
    const req = makeReq({
      host: 'staging.filemind.example.com',
      'x-forwarded-proto': 'http',
    })
    const res = validateRequestOriginConsistency(req)
    assert.equal(res.ok, false)
  })
})

test('[Real Exec] Arbitrary Origin header is rejected', () => {
  withEnv(STAGING_ENV, () => {
    const req = makeReq({
      origin: 'https://attacker.example.com',
      host: 'staging.filemind.example.com',
    })
    const res = validateRequestOriginConsistency(req)
    assert.equal(res.ok, false)
  })
})

test('[Real Exec] Production Origin against staging configuration is rejected', () => {
  withEnv(STAGING_ENV, () => {
    const req = makeReq({
      origin: 'https://www.filemindhub.xyz',
      host: 'staging.filemind.example.com',
    })
    const res = validateRequestOriginConsistency(req)
    assert.equal(res.ok, false)
  })
})

test('[Real Exec] Staging Origin against production configuration is rejected', () => {
  withEnv(PROD_ENV, () => {
    const req = makeReq({
      origin: 'https://staging.filemind.example.com',
      host: 'www.filemindhub.xyz',
    })
    const res = validateRequestOriginConsistency(req)
    assert.equal(res.ok, false)
    assert.ok(res.config.allowedOrigins.includes('https://www.filemindhub.xyz'))
    assert.ok(res.config.allowedOrigins.includes('https://filemindhub.xyz'))
    assert.ok(!res.config.allowedOrigins.includes('https://staging.filemind.example.com'))
  })
})

test('[Real Exec] Missing or malformed NEXT_PUBLIC_APP_URL fails closed in non-dev', () => {
  withEnv({ ...STAGING_ENV, NEXT_PUBLIC_APP_URL: undefined }, () => {
    assert.throws(() => getTrustedWebAuthnConfig(), /NEXT_PUBLIC_APP_URL is not configured/i)
  })
  withEnv({ ...STAGING_ENV, NEXT_PUBLIC_APP_URL: 'not-a-valid-url' }, () => {
    assert.throws(() => getTrustedWebAuthnConfig(), /malformed/i)
  })
  withEnv({ ...STAGING_ENV, NEXT_PUBLIC_APP_URL: 'http://staging.filemind.example.com' }, () => {
    assert.throws(() => getTrustedWebAuthnConfig(), /https:\/\//i)
  })
})

test('[Real Exec] Invalid RP ID passed by caller cannot enter trusted allowlist', () => {
  withEnv(STAGING_ENV, () => {
    assert.deepEqual(getAllowedRPIDs('unrelated-domain.test'), ['staging.filemind.example.com'])
  })
})

test('[Real Exec] Missing or short WEBAUTHN_CHALLENGE_SECRET fails closed (no fallback)', async () => {
  await withEnv({ ...STAGING_ENV, WEBAUTHN_CHALLENGE_SECRET: undefined }, async () => {
    await assert.rejects(
      () => storeChallenge('user-1', 'challenge-1'),
      /WEBAUTHN_CHALLENGE_SECRET is not configured/i
    )
  })
  await withEnv({ ...STAGING_ENV, WEBAUTHN_CHALLENGE_SECRET: 'too-short' }, async () => {
    await assert.rejects(
      () => storeChallenge('user-1', 'challenge-1'),
      /at least 32 characters/i
    )
  })
})

test('[Mocked DB] Replay is rejected via atomic DB consume (no in-memory Map)', async () => {
  const rows = new Map()
  const mockSupabase = {
    from() {
      return {
        async insert(row) {
          rows.set(row.jti, { ...row, consumed_at: null })
          return { error: null }
        },
      }
    },
    async rpc(name, params) {
      assert.equal(name, 'consume_webauthn_challenge')
      const r = rows.get(params.p_jti)
      if (!r || r.consumed_at !== null || r.user_id !== params.p_user_id) {
        return { data: [], error: null }
      }
      r.consumed_at = new Date().toISOString()
      return { data: [{ ...r }], error: null }
    },
  }
  await withEnv(STAGING_ENV, async () => {
    const token = await storeChallenge('user-1', 'challenge-abc', 'doc-123', {
      purpose: 'authenticate',
      supabaseClient: mockSupabase,
    })
    const first = await consumeChallenge(token, 'user-1', {
      expectedPurpose: 'authenticate',
      supabaseClient: mockSupabase,
    })
    assert.ok(first)
    assert.equal(first.userId, 'user-1')
    assert.equal(first.challenge, 'challenge-abc')
    assert.equal(first.documentId, 'doc-123')
    const replay = await consumeChallenge(token, 'user-1', {
      expectedPurpose: 'authenticate',
      supabaseClient: mockSupabase,
    })
    assert.equal(replay, null)
  })
})

// --- Static assertions: route handlers ---
test('[Static] authenticate/options & authenticate/verify require userVerification', () => {
  const optsSrc = fs.readFileSync(
    path.join(process.cwd(), 'app/api/auth/webauthn/authenticate/options/route.ts'),
    'utf8'
  )
  const verifySrc = fs.readFileSync(
    path.join(process.cwd(), 'app/api/auth/webauthn/authenticate/verify/route.ts'),
    'utf8'
  )
  assert.match(optsSrc, /userVerification:\s*'required'/)
  assert.match(verifySrc, /requireUserVerification:\s*true/)
  assert.doesNotMatch(verifySrc, /requireUserVerification:\s*false/)
})

test('[Static] authenticate/verify rejects challenge-bound documentId override', () => {
  const verifySrc = fs.readFileSync(
    path.join(process.cwd(), 'app/api/auth/webauthn/authenticate/verify/route.ts'),
    'utf8'
  )
  assert.match(verifySrc, /Document ID does not match the issued challenge/)
  assert.match(verifySrc, /Challenge is not bound to a document ID/)
  assert.match(verifySrc, /const targetDocId = challengeData\.documentId/)
  assert.doesNotMatch(verifySrc, /documentId \|\| challengeData\.documentId/)
})

test('[Static] All 4 WebAuthn routes validate request origin consistency before using config', () => {
  const routes = [
    'app/api/auth/webauthn/register/options/route.ts',
    'app/api/auth/webauthn/register/verify/route.ts',
    'app/api/auth/webauthn/authenticate/options/route.ts',
    'app/api/auth/webauthn/authenticate/verify/route.ts',
  ]
  for (const rel of routes) {
    const src = fs.readFileSync(path.join(process.cwd(), rel), 'utf8')
    assert.match(src, /validateRequestOriginConsistency\(request\)/, rel)
    assert.match(src, /status:\s*403/, rel)
  }
})

for (const { name, fn } of queue) {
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
console.log(`\nResults: ${passed} passed, ${failed} failed`)
if (failed > 0) process.exit(1)
