import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import {
  resolveGrantStatus,
  isExpiryActiveOrLifetime,
  getRemainingDays,
  formatUtcExpiryDate,
} from '../lib/subscription/grant-status.ts'

console.log('====================================================')
console.log('FILEMIND SUBSCRIPTION EXPIRY & STATUS AUDIT TESTS')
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

// Fixed reference UTC time: Dec 29, 2026 12:00:00 UTC
const NOW = Date.parse('2026-12-29T12:00:00.000Z')

test('[Real Exec] 1. Expiry yesterday -> expired (even if stored status is active)', () => {
  const yesterday = '2026-12-28T12:00:00.000Z'
  assert.equal(resolveGrantStatus({ status: 'active', expiresAt: yesterday, durationDays: 30, nowMs: NOW }), 'expired')
  assert.equal(isExpiryActiveOrLifetime(yesterday, NOW), false)
  assert.equal(getRemainingDays(yesterday, NOW), 0)
})

test('[Real Exec] 2. Expiry today / exact current timestamp -> expired', () => {
  const exactNow = '2026-12-29T12:00:00.000Z'
  assert.equal(resolveGrantStatus({ status: 'active', expiresAt: exactNow, durationDays: 30, nowMs: NOW }), 'expired')
  assert.equal(isExpiryActiveOrLifetime(exactNow, NOW), false)
  assert.equal(getRemainingDays(exactNow, NOW), 0)
})

test('[Real Exec] 3. Expiry tomorrow -> active with 1 day remaining', () => {
  const tomorrow = '2026-12-30T12:00:00.000Z'
  assert.equal(resolveGrantStatus({ status: 'active', expiresAt: tomorrow, durationDays: 30, nowMs: NOW }), 'active')
  assert.equal(isExpiryActiveOrLifetime(tomorrow, NOW), true)
  assert.equal(getRemainingDays(tomorrow, NOW), 1)
})

test('[Real Exec] 4. Lifetime grant (null expiresAt & null durationDays) -> active', () => {
  assert.equal(resolveGrantStatus({ status: 'active', expiresAt: null, durationDays: null, nowMs: NOW }), 'active')
  assert.equal(isExpiryActiveOrLifetime(null, NOW), true)
  assert.equal(getRemainingDays(null, NOW), null)
  assert.equal(formatUtcExpiryDate(null), 'Lifetime')
})

test('[Real Exec] 5. Revoked grant with future expiry -> revoked', () => {
  assert.equal(
    resolveGrantStatus({ status: 'revoked', expiresAt: '2027-11-20T00:00:00.000Z', durationDays: 365, nowMs: NOW }),
    'revoked'
  )
})

test('[Real Exec] 6. Revoked grant with past expiry -> revoked (revoked takes precedence over expired)', () => {
  assert.equal(
    resolveGrantStatus({ status: 'revoked', expiresAt: '2026-12-05T00:00:00.000Z', durationDays: 30, nowMs: NOW }),
    'revoked'
  )
})

test('[Real Exec] 7. Invalid expiry date -> expired / fail closed (never treated as lifetime)', () => {
  assert.equal(resolveGrantStatus({ status: 'active', expiresAt: 'not-a-real-date', durationDays: 30, nowMs: NOW }), 'expired')
  assert.equal(isExpiryActiveOrLifetime('not-a-real-date', NOW), false)
  assert.equal(getRemainingDays('not-a-real-date', NOW), 0)
  assert.equal(formatUtcExpiryDate('not-a-real-date'), 'Invalid date')
  // Finite durationDays with missing expiresAt also fails closed
  assert.equal(resolveGrantStatus({ status: 'active', expiresAt: null, durationDays: 30, nowMs: NOW }), 'expired')
})

test('[Real Exec] 8. Timezone boundary cases (UTC vs IST +05:30)', () => {
  // 2026-12-29T17:29:59+05:30 === 2026-12-29T11:59:59Z (1s before NOW -> expired)
  assert.equal(
    resolveGrantStatus({ status: 'active', expiresAt: '2026-12-29T17:29:59+05:30', durationDays: 30, nowMs: NOW }),
    'expired'
  )
  // 2026-12-29T17:30:01+05:30 === 2026-12-29T12:00:01Z (1s after NOW -> active)
  assert.equal(
    resolveGrantStatus({ status: 'active', expiresAt: '2026-12-29T17:30:01+05:30', durationDays: 30, nowMs: NOW }),
    'active'
  )
  // Bare YYYY-MM-DD evaluated strictly as UTC midnight
  assert.equal(formatUtcExpiryDate('2026-12-09'), 'Dec 9, 2026 UTC')
})

test('[Static] plan-server.ts and plans.ts enforce fail-closed isExpiryActiveOrLifetime()', () => {
  const planServerSrc = fs.readFileSync(path.join(process.cwd(), 'lib/subscription/plan-server.ts'), 'utf8')
  const plansSrc = fs.readFileSync(path.join(process.cwd(), 'lib/subscription/plans.ts'), 'utf8')
  assert.match(planServerSrc, /isExpiryActiveOrLifetime\(/)
  assert.match(plansSrc, /isExpiryActiveOrLifetime\(/)
  assert.doesNotMatch(plansSrc, /!Number\.isNaN\(expires\) && expires <= Date\.now\(\)/)
})

console.log(`\nResults: ${passed} passed, ${failed} failed`)
if (failed > 0) process.exit(1)
