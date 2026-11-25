import assert from 'node:assert/strict'
import { computeBackfillPlan } from '../scripts/migrate-subscriptions-to-app-metadata.mjs'
import { getUserPlanTier, calculateUserEntitlements } from '../lib/subscription/plans.ts'

console.log('=== PRE-DEPLOYMENT BACKFILL IDEMPOTENCY & PRIVILEGE PRESERVATION TESTS ===\n')

const nowMs = new Date('2026-11-25T23:30:00Z').getTime()
const allowlist = new Set(['jitendarswami63@gmail.com', 'jitendarswami316@gmail.com'])

const mockUsers = [
  // 1. Paid Pro + Active Manual Elite Grant (expires Dec 1)
  {
    id: '4304b45c-test',
    app_metadata: { provider: 'google' },
    user_metadata: {
      tier: 'elite',
      plan: 'elite',
      is_pro: true,
      plan_renewal_date: '2026-12-01T05:44:46.366Z',
      manual_grant: {
        tier: 'elite',
        expires_at: '2026-12-01T05:44:46.366Z',
        granted_at: '2026-11-24T05:44:46.366Z',
        granted_by_email: 'jitendarswami63@gmail.com',
      },
      billing_history: [{ planTier: 'pro', paymentId: 'pay_1', status: 'captured', date: '2026-11-24T05:39:35.626Z' }],
    },
  },
  // 2. Paid + Active 1-yr Manual Elite Grant
  {
    id: '7350f84c-test',
    app_metadata: { provider: 'email' },
    user_metadata: {
      tier: 'elite',
      plan: 'elite',
      is_pro: true,
      plan_renewal_date: '2027-11-20T14:28:20.228Z',
      manual_grant: {
        tier: 'elite',
        expires_at: '2027-11-20T14:28:20.228Z',
        granted_at: '2026-11-20T14:28:20.228Z',
        granted_by_email: 'jitendarswami63@gmail.com',
      },
      billing_history: [{ paymentId: 'pay_2', status: 'paid', date: '2026-11-20T14:23:28.385Z' }],
    },
  },
  // 3. Active Manual Elite Grant (expires Nov 27)
  {
    id: 'c07c43b1-test',
    app_metadata: { provider: 'email' },
    user_metadata: {
      tier: 'elite',
      plan: 'elite',
      is_pro: true,
      plan_renewal_date: '2026-11-27T18:49:41.405Z',
      manual_grant: {
        tier: 'elite',
        expires_at: '2026-11-27T18:49:41.405Z',
        granted_at: '2026-11-20T18:49:41.405Z',
        granted_by_email: 'jitendarswami63@gmail.com',
      },
    },
  },
  // 4. Active Manual Elite Grant (expires Dec 20)
  {
    id: '6e1f13b5-test',
    app_metadata: { provider: 'email' },
    user_metadata: {
      tier: 'elite',
      plan: 'elite',
      is_pro: true,
      plan_renewal_date: '2026-12-20T19:01:10.180Z',
      manual_grant: {
        tier: 'elite',
        expires_at: '2026-12-20T19:01:10.180Z',
        granted_at: '2026-11-20T19:01:10.180Z',
        granted_by_email: 'jitendarswami63@gmail.com',
      },
    },
  },
  // 5. Lifetime Manual Elite Grant + Paid Elite
  {
    id: 'b701cdbf-test',
    app_metadata: { provider: 'google' },
    user_metadata: {
      tier: 'elite',
      plan: 'elite',
      is_pro: true,
      plan_renewal_date: '2026-12-13T16:22:10.518Z',
      manual_grant: {
        tier: 'elite',
        expires_at: null,
        granted_at: '2026-11-11T17:23:51.702Z',
        granted_by_email: 'jitendarswami63@gmail.com',
      },
      billing_history: [{ planTier: 'elite', paymentId: 'pay_5', status: 'paid', date: '2026-11-13T16:22:10.518Z' }],
    },
  },
  // 6. Lifetime Manual Elite Grant + Paid
  {
    id: 'ee4c816b-test',
    app_metadata: { provider: 'email' },
    user_metadata: {
      tier: 'elite',
      plan: 'elite',
      is_pro: true,
      manual_grant: {
        tier: 'elite',
        expires_at: null,
        granted_at: '2026-11-13T10:26:41.602Z',
        granted_by_email: 'jitendarswami63@gmail.com',
      },
      billing_history: [{ paymentId: 'pay_6', status: 'paid', date: '2026-11-20T19:16:15.894Z' }],
    },
  },
  // 7. Expired Manual Grant (Nov 20)
  {
    id: '41b115fc-test',
    app_metadata: { provider: 'email' },
    user_metadata: {
      tier: 'elite',
      plan: 'elite',
      is_pro: true,
      plan_renewal_date: '2026-11-20T16:28:35.808Z',
      manual_grant: {
        tier: 'elite',
        expires_at: '2026-11-20T16:28:35.808Z',
        granted_at: '2026-11-13T16:28:35.808Z',
        granted_by_email: 'jitendarswami63@gmail.com',
      },
    },
  },
  // 8. Unverified Legacy / Tampered user_metadata without billing or admin grant
  {
    id: '413fee90-test',
    app_metadata: { provider: 'google' },
    user_metadata: {
      plan: 'pro',
      is_pro: true,
    },
  },
]

// Pass 1 assertions
const afterPass1 = []
for (let i = 0; i < 6; i++) {
  const plan1 = computeBackfillPlan(mockUsers[i], nowMs, allowlist)
  assert.equal(plan1.action, 'migrate', `User ${i + 1} must migrate`)
  assert.equal(plan1.resolvedTier, 'elite', `Active Elite user ${i + 1} must resolve to elite`)
  const migratedUser = {
    id: mockUsers[i].id,
    app_metadata: plan1.nextAppMeta,
    user_metadata: plan1.cleanedUserMeta,
  }
  assert.equal(getUserPlanTier(migratedUser), 'elite', `Post-migration getUserPlanTier for user ${i + 1} must be elite`)
  const ent = calculateUserEntitlements(migratedUser, 0)
  assert.equal(ent.isElite, true)
  assert.equal(ent.maxFileSizeMB, 49)
  assert.equal(ent.monthlyAiAllowance, 2500)
  afterPass1.push(migratedUser)
}

// Verify 4304b45c keeps Pro fallback after Dec 1 grant expiry
const postDec2Ms = new Date('2026-12-02T00:00:00Z').getTime()
const u1AfterExpiry = {
  ...afterPass1[0],
  app_metadata: {
    ...afterPass1[0].app_metadata,
    manual_grant: { ...afterPass1[0].app_metadata.manual_grant, expires_at: '2026-12-01T05:44:46.366Z' },
  },
}
assert.equal(computeBackfillPlan(u1AfterExpiry, postDec2Ms, allowlist).resolvedTier, 'pro', '4304b45c falls back to paid Pro after Dec 1 grant expires')

// Expired user -> free
const expPlan = computeBackfillPlan(mockUsers[6], nowMs, allowlist)
assert.equal(expPlan.action, 'expired_to_free')
assert.equal(expPlan.resolvedTier, 'free')

// Unverified user -> skipped & resolves to free
const unvPlan = computeBackfillPlan(mockUsers[7], nowMs, allowlist)
assert.equal(unvPlan.action, 'skip_unverified')
assert.equal(unvPlan.resolvedTier, 'free')

// Pass 2 (Idempotency check): Re-running on ALL 6 already-migrated Elite users MUST be unchanged & stay Elite!
for (let i = 0; i < 6; i++) {
  const plan2 = computeBackfillPlan(afterPass1[i], nowMs, allowlist)
  assert.equal(plan2.changed, false, `Re-run Pass 2 for Elite user ${i + 1} MUST be changed=false`)
  assert.equal(plan2.action, 'unchanged', `Re-run Pass 2 for Elite user ${i + 1} MUST be unchanged`)
  assert.equal(plan2.resolvedTier, 'elite', `Re-run Pass 2 for Elite user ${i + 1} MUST NOT downgrade from elite`)
}

console.log('PASS: All 6 active Elite users migrate to app_metadata and preserve Elite privileges.')
console.log('PASS: Expired manual grant (41b115fc) reverts to free; unverified metadata (413fee90) is rejected.')
console.log('PASS: Pro payment + temporary Elite grant (4304b45c) safely retains paid_tier=pro fallback.')
console.log('PASS: Second-pass re-run is 100% idempotent (changed=false, zero Elite->Pro downgrade).')
