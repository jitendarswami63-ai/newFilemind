import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import {
  storeChallenge,
  verifyChallengeToken,
  consumeChallenge,
  validateRequestOriginConsistency,
} from '../lib/auth/webauthn.ts'

console.log('====================================================')
console.log('FILEMIND WEBAUTHN REPLAY PROTECTION — PHASE 2.2E')
console.log('====================================================\n')

let passed = 0
let failed = 0

async function test(name, fn) {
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

async function withEnv(overrides, fn) {
  const keys = Object.keys(overrides)
  const backup = {}
  for (const k of keys) {
    backup[k] = process.env[k]
    if (overrides[k] === undefined) delete process.env[k]
    else process.env[k] = overrides[k]
  }
  try {
    return await fn()
  } finally {
    for (const k of keys) {
      if (backup[k] === undefined) delete process.env[k]
      else process.env[k] = backup[k]
    }
  }
}

const ENV = {
  NODE_ENV: 'production',
  NEXT_PUBLIC_APP_URL: 'https://staging.filemind.example.com',
  WEBAUTHN_CHALLENGE_SECRET: 'w'.repeat(48),
}

// Simulated shared DB table matching public.webauthn_challenges + consume_webauthn_challenge RPC
function createSharedMockDb() {
  const table = new Map()
  return {
    table,
    client() {
      return {
        from(name) {
          assert.equal(name, 'webauthn_challenges')
          return {
            async insert(row) {
              if (table.has(row.jti)) {
                return { error: { message: 'duplicate key value violates unique constraint' } }
              }
              table.set(row.jti, { ...row, consumed_at: null })
              return { error: null }
            },
          }
        },
        async rpc(fnName, params) {
          assert.equal(fnName, 'consume_webauthn_challenge')
          const row = table.get(params.p_jti)
          if (!row) return { data: [], error: null }
          if (row.user_id !== params.p_user_id) return { data: [], error: null }
          if ((row.document_id ?? null) !== (params.p_document_id ?? null)) return { data: [], error: null }
          if (row.consumed_at !== null) return { data: [], error: null }
          if (Date.parse(row.expires_at) <= Date.now()) return { data: [], error: null }
          row.consumed_at = new Date().toISOString()
          return { data: [{ ...row }], error: null }
        },
      }
    },
  }
}

await withEnv(ENV, async () => {
  await test('[Mocked DB] Successful first consumption returns metadata', async () => {
    const db = createSharedMockDb()
    const token = await storeChallenge('u1', 'ch-1', 'doc-1', {
      purpose: 'authenticate',
      supabaseClient: db.client(),
    })
    const res = await consumeChallenge(token, 'u1', {
      expectedPurpose: 'authenticate',
      expectedDocumentId: 'doc-1',
      supabaseClient: db.client(),
    })
    assert.deepEqual(res, {
      challenge: 'ch-1',
      userId: 'u1',
      documentId: 'doc-1',
      purpose: 'authenticate',
    })
  })

  await test('[Mocked DB] Second consumption is rejected', async () => {
    const db = createSharedMockDb()
    const token = await storeChallenge('u1', 'ch-2', 'doc-1', {
      purpose: 'authenticate',
      supabaseClient: db.client(),
    })
    const first = await consumeChallenge(token, 'u1', { supabaseClient: db.client() })
    const second = await consumeChallenge(token, 'u1', { supabaseClient: db.client() })
    assert.ok(first)
    assert.equal(second, null)
  })

  await test('[Real Exec] Expired challenge is rejected before DB consume', async () => {
    const db = createSharedMockDb()
    const payload = Buffer.from(
      JSON.stringify({
        jti: crypto.randomUUID(),
        userId: 'u1',
        challenge: 'ch-exp',
        documentId: null,
        purpose: 'authenticate',
        expiresAt: Date.now() - 1000,
      }),
      'utf8'
    ).toString('base64url')
    const sig = crypto
      .createHmac('sha256', ENV.WEBAUTHN_CHALLENGE_SECRET)
      .update(payload)
      .digest('base64url')
    assert.equal(verifyChallengeToken(`${payload}.${sig}`), null)
    const res = await consumeChallenge(`${payload}.${sig}`, 'u1', { supabaseClient: db.client() })
    assert.equal(res, null)
  })

  await test('[Mocked DB] Wrong user is rejected', async () => {
    const db = createSharedMockDb()
    const token = await storeChallenge('u1', 'ch-3', 'doc-1', { supabaseClient: db.client() })
    const res = await consumeChallenge(token, 'u2', { supabaseClient: db.client() })
    assert.equal(res, null)
  })

  await test('[Mocked DB] Unknown/wrong JTI is rejected', async () => {
    const db = createSharedMockDb()
    const jti = crypto.randomUUID()
    const payload = Buffer.from(
      JSON.stringify({
        jti,
        userId: 'u1',
        challenge: 'ch-unknown',
        documentId: null,
        purpose: 'authenticate',
        expiresAt: Date.now() + 60000,
      }),
      'utf8'
    ).toString('base64url')
    const sig = crypto
      .createHmac('sha256', ENV.WEBAUTHN_CHALLENGE_SECRET)
      .update(payload)
      .digest('base64url')
    const res = await consumeChallenge(`${payload}.${sig}`, 'u1', { supabaseClient: db.client() })
    assert.equal(res, null)
  })

  await test('[Mocked DB] Document ID mismatch is rejected', async () => {
    const db = createSharedMockDb()
    const token = await storeChallenge('u1', 'ch-4', 'doc-A', { supabaseClient: db.client() })
    const res = await consumeChallenge(token, 'u1', {
      expectedDocumentId: 'doc-B',
      supabaseClient: db.client(),
    })
    assert.equal(res, null)
  })

  await test('[Real Exec] Invalid HMAC signature is rejected', async () => {
    const db = createSharedMockDb()
    const token = await storeChallenge('u1', 'ch-5', 'doc-1', { supabaseClient: db.client() })
    const [p] = token.split('.')
    const tampered = `${p}.${'A'.repeat(43)}`
    assert.equal(verifyChallengeToken(tampered), null)
    assert.equal(await consumeChallenge(tampered, 'u1', { supabaseClient: db.client() }), null)
  })

  await test('[Mocked DB] Database unavailable fails closed', async () => {
    const downClient = {
      async rpc() {
        return { data: null, error: { message: 'connection refused' } }
      },
    }
    const db = createSharedMockDb()
    const token = await storeChallenge('u1', 'ch-6', 'doc-1', { supabaseClient: db.client() })
    const res = await consumeChallenge(token, 'u1', { supabaseClient: downClient })
    assert.equal(res, null)
  })

  await test('[Mocked DB] RPC timeout fails closed', async () => {
    const slowClient = {
      rpc() {
        return new Promise(() => {})
      },
    }
    const db = createSharedMockDb()
    const token = await storeChallenge('u1', 'ch-7', 'doc-1', { supabaseClient: db.client() })
    const res = await consumeChallenge(token, 'u1', {
      supabaseClient: slowClient,
      timeoutMs: 30,
    })
    assert.equal(res, null)
  })

  await test('[Mocked DB] Challenge persistence failure throws (never returns usable token)', async () => {
    const failInsertClient = {
      from() {
        return {
          async insert() {
            return { error: { message: 'insert failed' } }
          },
        }
      },
    }
    await assert.rejects(
      () => storeChallenge('u1', 'ch-8', 'doc-1', { supabaseClient: failInsertClient }),
      /Failed to persist WebAuthn challenge/i
    )
  })

  await test('[Mocked DB] Concurrent consumption by 2 independent client instances allows exactly 1', async () => {
    const db = createSharedMockDb()
    const instanceA = db.client()
    const instanceB = db.client()
    const token = await storeChallenge('u1', 'ch-race', 'doc-1', { supabaseClient: instanceA })
    const [r1, r2] = await Promise.all([
      consumeChallenge(token, 'u1', { supabaseClient: instanceA }),
      consumeChallenge(token, 'u1', { supabaseClient: instanceB }),
    ])
    const successes = [r1, r2].filter(Boolean)
    assert.equal(successes.length, 1)
  })

  await test('[Real Exec] Origin mismatch does not consume a legitimate challenge', async () => {
    const db = createSharedMockDb()
    const token = await storeChallenge('u1', 'ch-orig', 'doc-1', { supabaseClient: db.client() })
    const badReq = new Request('https://staging.filemind.example.com/api/auth/webauthn/authenticate/verify', {
      method: 'POST',
      headers: {
        host: 'staging.filemind.example.com',
        origin: 'https://evil.example.com',
      },
    })
    const check = validateRequestOriginConsistency(badReq)
    assert.equal(check.ok, false)
    // Legitimate request afterward still succeeds because bad origin stopped before consumeChallenge
    const res = await consumeChallenge(token, 'u1', { supabaseClient: db.client() })
    assert.ok(res)
  })

  await test('[Static] No in-memory replay Map remains in lib/auth/webauthn.ts', async () => {
    const src = fs.readFileSync(path.join(process.cwd(), 'lib/auth/webauthn.ts'), 'utf8')
    assert.doesNotMatch(src, /consumedChallengeJtis/)
    assert.doesNotMatch(src, /pruneConsumedJtis/)
    assert.match(src, /consume_webauthn_challenge/)
  })

  await test('[Static] Migration 27 uses atomic conditional UPDATE ... RETURNING and locks down privileges', async () => {
    const sql = fs.readFileSync(
      path.join(process.cwd(), 'supabase/migrations/27_webauthn_challenges_replay_protection.sql'),
      'utf8'
    )
    assert.match(sql, /CREATE TABLE IF NOT EXISTS public\.webauthn_challenges/)
    assert.match(sql, /ENABLE ROW LEVEL SECURITY/)
    assert.match(sql, /REVOKE ALL ON public\.webauthn_challenges FROM PUBLIC, anon, authenticated/)
    assert.match(sql, /UPDATE public\.webauthn_challenges AS wc/)
    assert.match(sql, /consumed_at IS NULL/)
    assert.match(sql, /RETURNING/)
    assert.match(sql, /REVOKE EXECUTE ON FUNCTION public\.consume_webauthn_challenge/)
  })
})

console.log(`\nResults: ${passed} passed, ${failed} failed`)
if (failed > 0) process.exit(1)
