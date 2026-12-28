import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import ts from 'typescript'

function loadRateLimitModule() {
  const source = fs.readFileSync(path.resolve('lib/security/rate-limit.ts'), 'utf8')
  const transpiled = ts.transpileModule(source, {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2020,
      esModuleInterop: true,
    },
  }).outputText

  const mod = { exports: {} }
  const fn = new Function('require', 'module', 'exports', transpiled)
  fn(
    (specifier) => {
      if (specifier === 'node:crypto') return crypto
      if (specifier === '@supabase/supabase-js') {
        return { createClient: () => { throw new Error('Mock store should be injected in unit tests') } }
      }
      if (specifier === 'next/server') {
        return {
          NextResponse: {
            json: (body, init = {}) => new Response(JSON.stringify(body), {
              status: init.status || 200,
              headers: {
                'content-type': 'application/json',
                ...(init.headers || {}),
              },
            }),
          },
        }
      }
      throw new Error(`Unexpected import: ${specifier}`)
    },
    mod,
    mod.exports
  )
  return mod.exports
}

const {
  RATE_LIMIT_POLICIES,
  enforceRateLimit,
  extractTrustedClientIp,
  hashRateLimitKey,
  rateLimitErrorResponse,
} = loadRateLimitModule()

function createSharedMockStore() {
  const buckets = new Map()
  return {
    buckets,
    async consume({ bucketKey, policy, limit, windowSeconds }) {
      const now = Date.now()
      const windowMs = windowSeconds * 1000
      const existing = buckets.get(bucketKey)
      if (!existing || existing.expiresAt <= now) {
        const entry = {
          policy,
          count: 1,
          expiresAt: now + windowMs,
        }
        buckets.set(bucketKey, entry)
        return {
          allowed: 1 <= limit,
          currentCount: 1,
          remaining: Math.max(0, limit - 1),
          retryAfterSeconds: 1 <= limit ? 0 : windowSeconds,
          resetAtIso: new Date(entry.expiresAt).toISOString(),
        }
      }
      existing.count += 1
      const allowed = existing.count <= limit
      const retryAfterSeconds = allowed
        ? 0
        : Math.max(1, Math.ceil((existing.expiresAt - now) / 1000))
      return {
        allowed,
        currentCount: existing.count,
        remaining: Math.max(0, limit - existing.count),
        retryAfterSeconds,
        resetAtIso: new Date(existing.expiresAt).toISOString(),
      }
    },
  }
}

let passed = 0
async function test(name, fn) {
  await fn()
  passed += 1
  console.log(`PASS: ${name}`)
}

console.log('==============================================================')
console.log('FILEMIND SEC-03 — DISTRIBUTED RATE LIMITING REGRESSION SUITE')
console.log('==============================================================\n')

await test('[Mocked Store] 1. Requests below limits succeed with decreasing remaining count', async () => {
  const store = createSharedMockStore()
  const limit = RATE_LIMIT_POLICIES.payment_create_order.limit
  const r1 = await enforceRateLimit('payment_create_order', 'user', 'user-1', store)
  const r2 = await enforceRateLimit('payment_create_order', 'user', 'user-1', store)
  assert.equal(r1.allowed, true)
  assert.equal(r1.unavailable, false)
  assert.equal(r1.remaining, limit - 1)
  assert.equal(r2.allowed, true)
  assert.equal(r2.remaining, limit - 2)
})

await test('[Mocked Store] 2 & 3. Exceeding limit returns HTTP 429 with valid Retry-After & X-RateLimit headers', async () => {
  const store = createSharedMockStore()
  const limit = RATE_LIMIT_POLICIES.auth_mfa_unlock.limit
  for (let i = 0; i < limit; i++) {
    const r = await enforceRateLimit('auth_mfa_unlock', 'user', 'user-mfa', store)
    assert.equal(r.allowed, true)
  }
  const blocked = await enforceRateLimit('auth_mfa_unlock', 'user', 'user-mfa', store)
  assert.equal(blocked.allowed, false)
  assert.equal(blocked.unavailable, false)
  assert.ok(blocked.retryAfterSeconds >= 1 && blocked.retryAfterSeconds <= 300)

  const response = rateLimitErrorResponse(blocked)
  assert.equal(response.status, 429)
  assert.equal(Number(response.headers.get('Retry-After')), blocked.retryAfterSeconds)
  assert.equal(Number(response.headers.get('X-RateLimit-Limit')), limit)
  assert.equal(Number(response.headers.get('X-RateLimit-Remaining')), 0)
  assert.ok(response.headers.get('X-RateLimit-Reset'))
  const body = await response.json()
  assert.equal(body.code, 'RATE_LIMITED')
})

await test('[Mocked Store] 4. Concurrent requests respect shared limit atomically', async () => {
  const store = createSharedMockStore()
  const limit = RATE_LIMIT_POLICIES.payment_create_order.limit
  const totalRequests = limit + 5
  const results = await Promise.all(
    Array.from({ length: totalRequests }, () =>
      enforceRateLimit('payment_create_order', 'user', 'user-burst', store)
    )
  )
  const allowedCount = results.filter((r) => r.allowed).length
  const blockedCount = results.filter((r) => !r.allowed).length
  assert.equal(allowedCount, limit)
  assert.equal(blockedCount, 5)
})

await test('[Mocked Store] 5. Two simulated serverless instances share the exact same limit', async () => {
  const sharedStore = createSharedMockStore()
  const limit = RATE_LIMIT_POLICIES.payment_create_order.limit
  const half = Math.floor(limit / 2)

  for (let i = 0; i < half; i++) {
    const r = await enforceRateLimit('payment_create_order', 'user', 'shared-user', sharedStore)
    assert.equal(r.allowed, true)
  }
  for (let i = half; i < limit; i++) {
    const r = await enforceRateLimit('payment_create_order', 'user', 'shared-user', sharedStore)
    assert.equal(r.allowed, true)
  }
  const overFromInstanceB = await enforceRateLimit('payment_create_order', 'user', 'shared-user', sharedStore)
  assert.equal(overFromInstanceB.allowed, false)
})

await test('[Mocked Store] 6. Authenticated users are isolated from one another', async () => {
  const store = createSharedMockStore()
  const limit = RATE_LIMIT_POLICIES.auth_mfa_unlock.limit
  for (let i = 0; i < limit; i++) {
    await enforceRateLimit('auth_mfa_unlock', 'user', 'user-alpha', store)
  }
  const alphaBlocked = await enforceRateLimit('auth_mfa_unlock', 'user', 'user-alpha', store)
  const betaAllowed = await enforceRateLimit('auth_mfa_unlock', 'user', 'user-beta', store)
  assert.equal(alphaBlocked.allowed, false)
  assert.equal(betaAllowed.allowed, true)
})

await test('[Real Exec] 7. Unauthenticated IP extraction prefers trusted edge header & rejects invalid values', () => {
  const reqVercel = new Request('https://www.filemindhub.xyz/api/share/abc', {
    headers: {
      'x-vercel-forwarded-for': '203.0.113.10',
      'x-forwarded-for': '198.51.100.99',
    },
  })
  assert.equal(extractTrustedClientIp(reqVercel), '203.0.113.10')

  const reqInvalid = new Request('https://www.filemindhub.xyz/api/share/abc', {
    headers: {
      'x-vercel-forwarded-for': 'not-an-ip',
      'x-forwarded-for': '999.999.999.999',
      'x-real-ip': '2001:db8::1',
    },
  })
  assert.equal(extractTrustedClientIp(reqInvalid), '2001:db8::1')

  const reqNone = new Request('https://www.filemindhub.xyz/api/share/abc')
  assert.equal(extractTrustedClientIp(reqNone), 'unknown')
})

await test('[Real Exec] 7b. Hashed bucket keys never expose raw user IDs or IP addresses', () => {
  const keyUser = hashRateLimitKey('ask_ai', 'user', 'secret-user-uuid-123')
  const keyIp = hashRateLimitKey('share_public', 'ip', '203.0.113.10')
  assert.equal(keyUser.length, 64)
  assert.ok(!keyUser.includes('secret-user-uuid-123'))
  assert.ok(!keyIp.includes('203.0.113.10'))
})

await test('[Mocked Store] 8. Distributed store outage fails closed with HTTP 503 RATE_LIMIT_UNAVAILABLE', async () => {
  const brokenStore = {
    async consume() {
      throw new Error('PostgreSQL connection refused')
    },
  }
  const result = await enforceRateLimit('ask_ai', 'user', 'user-1', brokenStore)
  assert.equal(result.allowed, false)
  assert.equal(result.unavailable, true)

  const response = rateLimitErrorResponse(result)
  assert.equal(response.status, 503)
  assert.equal(response.headers.get('Retry-After'), '30')
  const body = await response.json()
  assert.equal(body.code, 'RATE_LIMIT_UNAVAILABLE')
})

await test('[Static] 9. All protected routes wire enforceRateLimit & Migration 29 locks down privileges', () => {
  const routes = [
    'app/api/ask/route.ts',
    'app/api/search/route.ts',
    'app/api/documents/prepare-upload/route.ts',
    'app/api/create-order/route.ts',
    'app/api/verify-payment/route.ts',
    'app/api/audio/synthesize/route.ts',
    'app/api/audio/transcribe/route.ts',
    'app/api/auth/mfa/unlock/route.ts',
    'app/api/auth/webauthn/authenticate/verify/route.ts',
  ]
  for (const relPath of routes) {
    const src = fs.readFileSync(path.resolve(relPath), 'utf8')
    assert.ok(src.includes('enforceRateLimit'), `${relPath} must call enforceRateLimit`)
    assert.ok(src.includes('rateLimitErrorResponse'), `${relPath} must return rateLimitErrorResponse`)
  }

  const shareService = fs.readFileSync(path.resolve('lib/sharing/share-service.ts'), 'utf8')
  assert.ok(shareService.includes("enforceRateLimit('share_public', 'ip', clientIp)"))

  const migSql = fs.readFileSync(
    path.resolve('supabase/migrations/29_distributed_rate_limiting.sql'),
    'utf8'
  )
  const rollbackSql = fs.readFileSync(
    path.resolve('supabase/migrations/rollbacks/29_distributed_rate_limiting_rollback.sql'),
    'utf8'
  )
  assert.ok(migSql.includes('ON CONFLICT (bucket_key) DO UPDATE'))
  assert.ok(migSql.includes("SET search_path = ''"))
  assert.ok(migSql.includes('REVOKE ALL ON public.rate_limit_buckets FROM anon'))
  assert.ok(migSql.includes('GRANT EXECUTE ON FUNCTION public.consume_rate_limit'))
  assert.ok(rollbackSql.includes('DROP FUNCTION IF EXISTS public.consume_rate_limit'))
})

console.log(`\nSummary: ${passed} / ${passed} passed`)
