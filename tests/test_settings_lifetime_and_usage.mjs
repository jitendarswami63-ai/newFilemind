import assert from 'node:assert/strict'
import {
  calculateUserEntitlements,
  computeUsagePercent,
  getUserPlanTier,
} from '../lib/subscription/plans.ts'

console.log('====================================================')
console.log('FILEMIND SETTINGS LIFETIME & USAGE AUDIT TESTS')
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

const GB = 1024 * 1024 * 1024
const currentMonth = new Date().toISOString().slice(0, 7)

test('[Real Exec] 1. Lifetime Elite user with older recurring renewalDate shows Lifetime Access & No Expiry', () => {
  const ent = calculateUserEntitlements(
    {
      id: 'u-lifetime',
      app_metadata: {
        tier: 'elite',
        plan_renewal_date: '2027-01-08T00:00:00.000Z',
        manual_grant: { tier: 'elite', expires_at: null, granted_at: '2026-11-01T00:00:00.000Z' },
        additional_storage_bytes: 11 * GB,
        ai_usage: { month: currentMonth, count: 63 },
      },
    },
    185.1 * 1024 * 1024
  )
  assert.equal(ent.tier, 'elite')
  assert.equal(ent.isLifetime, true)
  assert.equal(ent.entitlementSource, 'lifetime_grant')
  assert.equal(ent.renewalDate, null)
  assert.equal(ent.totalStorageBytes, 21 * GB)
  assert.equal(ent.includedStorageBytes, 10 * GB)
  assert.equal(ent.additionalStorageBytes, 11 * GB)
  assert.equal(ent.aiUsagePercent, 2.52)
})

test('[Real Exec] 2. Active monthly Elite subscriber keeps recurring source & renewal date', () => {
  const future = new Date(Date.now() + 20 * 86400 * 1000).toISOString()
  const ent = calculateUserEntitlements({
    id: 'u-monthly',
    app_metadata: {
      tier: 'elite',
      plan_renewal_date: future,
    },
  })
  assert.equal(ent.tier, 'elite')
  assert.equal(ent.isLifetime, false)
  assert.equal(ent.entitlementSource, 'recurring_subscription')
  assert.equal(ent.renewalDate, future)
})

test('[Real Exec] 3. Expired Elite subscriber reverts to free with no renewal date', () => {
  const past = new Date(Date.now() - 2 * 86400 * 1000).toISOString()
  const tier = getUserPlanTier({
    id: 'u-exp',
    app_metadata: { tier: 'elite', plan_renewal_date: past },
  })
  const ent = calculateUserEntitlements({
    id: 'u-exp',
    app_metadata: { tier: 'elite', plan_renewal_date: past },
  })
  assert.equal(tier, 'free')
  assert.equal(ent.entitlementSource, 'free')
  assert.equal(ent.isLifetime, false)
  assert.equal(ent.renewalDate, null)
})

test('[Real Exec] 4. Expired manual grant falls back to active paid subscription if valid', () => {
  const past = new Date(Date.now() - 86400 * 1000).toISOString()
  const future = new Date(Date.now() + 15 * 86400 * 1000).toISOString()
  const tier = getUserPlanTier({
    id: 'u-fallback',
    app_metadata: {
      manual_grant: { tier: 'elite', expires_at: past },
      paid_tier: 'pro',
      paid_renewal_date: future,
    },
  })
  assert.equal(tier, 'pro')
})

test('[Real Exec] 5. computeUsagePercent handles 63/2500 (2.52%), zero limits, and capping cleanly', () => {
  assert.equal(computeUsagePercent(63, 2500), 2.52)
  assert.equal(computeUsagePercent(0, 2500), 0)
  assert.equal(computeUsagePercent(50, 0), 0)
  assert.equal(computeUsagePercent(3000, 2500), 100)
})

console.log(`\nResults: ${passed} passed, ${failed} failed`)
if (failed > 0) process.exit(1)
