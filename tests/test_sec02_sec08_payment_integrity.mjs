import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import {
  verifyAndProvisionPayment,
  isCapturedRazorpayPayment,
  verifyRazorpaySignature,
  hasDuplicateSubscriptionPayment,
  hasDuplicateStoragePackPurchase,
} from '../lib/payments/verify-payment-core.ts'

const TEST_SECRET = 'test_rzp_secret_for_unit_tests_only_123456'

function sign(orderId, paymentId, secret = TEST_SECRET) {
  return crypto
    .createHmac('sha256', secret)
    .update(`${orderId}|${paymentId}`)
    .digest('hex')
}

function createInMemoryPaymentLedger() {
  const rows = new Map()
  return {
    rows,
    async claimPayment(req) {
      const existing = rows.get(req.paymentId)
      if (!existing) {
        const token = crypto.randomUUID()
        rows.set(req.paymentId, {
          ...req,
          processing_state: 'processing',
          claim_token: token,
          claimed_at: Date.now(),
          attempts: 1,
          last_error: null,
        })
        return { outcome: 'claimed', claimToken: token, attempts: 1 }
      }
      if (existing.userId !== req.userId) {
        return { outcome: 'owner_mismatch' }
      }
      if (existing.processing_state === 'completed') {
        return { outcome: 'already_completed' }
      }
      if (existing.processing_state === 'failed') {
        const token = crypto.randomUUID()
        existing.processing_state = 'processing'
        existing.claim_token = token
        existing.claimed_at = Date.now()
        existing.attempts += 1
        existing.last_error = null
        return { outcome: 'claimed', claimToken: token, attempts: existing.attempts }
      }
      return { outcome: 'in_progress' }
    },
    async completePaymentClaim(paymentId, claimToken, status) {
      const row = rows.get(paymentId)
      if (!row || row.claim_token !== claimToken || row.processing_state !== 'processing') {
        return false
      }
      row.processing_state = 'completed'
      row.gatewayStatus = status
      row.completed_at = Date.now()
      return true
    },
    async releasePaymentClaim(paymentId, claimToken, errorMessage) {
      const row = rows.get(paymentId)
      if (!row || row.claim_token !== claimToken || row.processing_state !== 'processing') {
        return false
      }
      row.processing_state = 'failed'
      row.claim_token = null
      row.last_error = errorMessage
      return true
    },
  }
}

function buildDeps(overrides = {}) {
  const ledger = overrides.ledger || createInMemoryPaymentLedger()
  const provisioned = []
  return {
    ledger,
    provisioned,
    deps: {
      secret: TEST_SECRET,
      authenticatedUser: {
        id: 'user-a',
        email: 'usera@example.com',
        user_metadata: { full_name: 'User A' },
      },
      getAuthoritativePricePaise: async (itemType, planTier, packId) => {
        if (itemType === 'subscription' && planTier === 'pro') return 24900
        if (itemType === 'subscription' && planTier === 'elite') return 49900
        if (itemType === 'storage_pack' && packId === 'pack_1gb') return 4900
        return 0
      },
      fetchOrder: async (orderId) => ({
        id: orderId,
        amount: 24900,
        currency: 'INR',
        notes: {
          userId: 'user-a',
          type: 'subscription',
          planTier: 'pro',
        },
      }),
      fetchPayment: async (paymentId) => ({
        id: paymentId,
        order_id: 'order_123',
        amount: 24900,
        currency: 'INR',
        status: 'captured',
        captured: true,
        method: 'upi',
      }),
      claimPayment: ledger.claimPayment.bind(ledger),
      completePaymentClaim: ledger.completePaymentClaim.bind(ledger),
      releasePaymentClaim: ledger.releasePaymentClaim.bind(ledger),
      provisionSubscription: async (userId, tier) => {
        provisioned.push({ kind: 'subscription', userId, tier })
        return true
      },
      provisionStoragePack: async (userId, packId) => {
        provisioned.push({ kind: 'storage_pack', userId, packId })
        return true
      },
      ...overrides.deps,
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
console.log('FILEMIND SEC-02 + SEC-08 — PAYMENT INTEGRITY REGRESSION SUITE')
console.log('==============================================================\n')

await test('[Real Exec] 1. Captured payment (status=captured & captured=true) grants entitlement', async () => {
  const { deps, provisioned, ledger } = buildDeps()
  const res = await verifyAndProvisionPayment(
    {
      razorpay_order_id: 'order_123',
      razorpay_payment_id: 'pay_cap_1',
      razorpay_signature: sign('order_123', 'pay_cap_1'),
    },
    deps
  )
  assert.equal(res.status, 200)
  assert.equal(res.body.success, true)
  assert.equal(provisioned.length, 1)
  assert.deepEqual(provisioned[0], { kind: 'subscription', userId: 'user-a', tier: 'pro' })
  assert.equal(ledger.rows.get('pay_cap_1').processing_state, 'completed')
})

await test('[Real Exec] 2. Authorized payment (status=authorized, captured=false) grants NOTHING', async () => {
  const { deps, provisioned, ledger } = buildDeps({
    deps: {
      fetchPayment: async (paymentId) => ({
        id: paymentId,
        order_id: 'order_123',
        amount: 24900,
        currency: 'INR',
        status: 'authorized',
        captured: false,
      }),
    },
  })
  const res = await verifyAndProvisionPayment(
    {
      razorpay_order_id: 'order_123',
      razorpay_payment_id: 'pay_auth_1',
      razorpay_signature: sign('order_123', 'pay_auth_1'),
      status: 'captured',
      captured: true,
    },
    deps
  )
  assert.equal(res.status, 409)
  assert.equal(res.body.success, false)
  assert.equal(res.body.code, 'PAYMENT_NOT_CAPTURED')
  assert.equal(res.body.pending, true)
  assert.equal(provisioned.length, 0)
  assert.equal(ledger.rows.size, 0)
})

await test('[Real Exec] 2b. status=captured with captured=false is rejected', async () => {
  assert.equal(isCapturedRazorpayPayment({ status: 'captured', captured: false }), false)
  assert.equal(isCapturedRazorpayPayment({ status: 'captured', captured: undefined }), false)
  assert.equal(isCapturedRazorpayPayment({ status: 'captured', captured: true }), true)
})

await test('[Real Exec] 3. Failed / created / refunded payments grant NOTHING', async () => {
  for (const badStatus of ['failed', 'created', 'refunded']) {
    const { deps, provisioned } = buildDeps({
      deps: {
        fetchPayment: async (paymentId) => ({
          id: paymentId,
          order_id: 'order_123',
          amount: 24900,
          currency: 'INR',
          status: badStatus,
          captured: false,
        }),
      },
    })
    const res = await verifyAndProvisionPayment(
      {
        razorpay_order_id: 'order_123',
        razorpay_payment_id: `pay_${badStatus}`,
        razorpay_signature: sign('order_123', `pay_${badStatus}`),
      },
      deps
    )
    assert.equal(res.body.success, false)
    assert.equal(res.body.code, 'PAYMENT_NOT_CAPTURED')
    assert.equal(provisioned.length, 0, `${badStatus} must never provision`)
  }
})

await test('[Real Exec] 4. Invalid HMAC signature grants NOTHING', async () => {
  const { deps, provisioned, ledger } = buildDeps()
  assert.equal(verifyRazorpaySignature('order_123', 'pay_bad', 'deadbeef', TEST_SECRET), false)
  const res = await verifyAndProvisionPayment(
    {
      razorpay_order_id: 'order_123',
      razorpay_payment_id: 'pay_bad',
      razorpay_signature: sign('order_123', 'pay_bad', 'wrong_secret'),
    },
    deps
  )
  assert.equal(res.status, 400)
  assert.equal(res.body.success, false)
  assert.equal(provisioned.length, 0)
  assert.equal(ledger.rows.size, 0)
})

await test('[Real Exec] 5. Payment belonging to another user grants NOTHING', async () => {
  const { deps, provisioned, ledger } = buildDeps({
    deps: {
      fetchOrder: async (orderId) => ({
        id: orderId,
        amount: 24900,
        currency: 'INR',
        notes: {
          userId: 'user-b',
          type: 'subscription',
          planTier: 'elite',
        },
      }),
    },
  })
  const res = await verifyAndProvisionPayment(
    {
      razorpay_order_id: 'order_123',
      razorpay_payment_id: 'pay_other_user',
      razorpay_signature: sign('order_123', 'pay_other_user'),
    },
    deps
  )
  assert.equal(res.status, 403)
  assert.equal(provisioned.length, 0)
  assert.equal(ledger.rows.size, 0)
})

await test('[Mocked DB] 6. Repeated verification grants entitlement ONLY ONCE', async () => {
  const { deps, provisioned } = buildDeps()
  const payload = {
    razorpay_order_id: 'order_123',
    razorpay_payment_id: 'pay_repeat_1',
    razorpay_signature: sign('order_123', 'pay_repeat_1'),
  }
  const first = await verifyAndProvisionPayment(payload, deps)
  const second = await verifyAndProvisionPayment(payload, deps)
  assert.equal(first.status, 200)
  assert.equal(first.body.alreadyProcessed, undefined)
  assert.equal(second.status, 200)
  assert.equal(second.body.alreadyProcessed, true)
  assert.equal(provisioned.length, 1)
})

await test('[Mocked DB] 7. Concurrent requests for the same storage pack grant entitlement ONLY ONCE', async () => {
  let activeCalls = 0
  let maxConcurrentProvisions = 0
  const { deps, provisioned } = buildDeps({
    deps: {
      fetchOrder: async (orderId) => ({
        id: orderId,
        amount: 4900,
        currency: 'INR',
        notes: {
          userId: 'user-a',
          type: 'storage_pack',
          packId: 'pack_1gb',
        },
      }),
      fetchPayment: async (paymentId) => ({
        id: paymentId,
        order_id: 'order_pack_1',
        amount: 4900,
        currency: 'INR',
        status: 'captured',
        captured: true,
      }),
      provisionStoragePack: async (userId, packId) => {
        activeCalls += 1
        maxConcurrentProvisions = Math.max(maxConcurrentProvisions, activeCalls)
        await new Promise((r) => setTimeout(r, 30))
        provisioned.push({ kind: 'storage_pack', userId, packId })
        activeCalls -= 1
        return true
      },
    },
  })

  const payload = {
    razorpay_order_id: 'order_pack_1',
    razorpay_payment_id: 'pay_concurrent_1',
    razorpay_signature: sign('order_pack_1', 'pay_concurrent_1'),
  }

  const [r1, r2] = await Promise.all([
    verifyAndProvisionPayment(payload, deps),
    verifyAndProvisionPayment(payload, deps),
  ])

  const statuses = [r1.status, r2.status].sort()
  assert.deepEqual(statuses, [200, 409])
  assert.equal(maxConcurrentProvisions, 1)
  assert.equal(provisioned.length, 1)
})

await test('[Mocked DB] 8. Failed provisioning releases claim so retry succeeds without double credit', async () => {
  let attempt = 0
  const { deps, provisioned, ledger } = buildDeps({
    deps: {
      provisionSubscription: async (userId, tier) => {
        attempt += 1
        if (attempt === 1) {
          throw new Error('Transient Supabase outage')
        }
        provisioned.push({ kind: 'subscription', userId, tier })
        return true
      },
    },
  })

  const payload = {
    razorpay_order_id: 'order_123',
    razorpay_payment_id: 'pay_retry_1',
    razorpay_signature: sign('order_123', 'pay_retry_1'),
  }

  const first = await verifyAndProvisionPayment(payload, deps)
  assert.equal(first.status, 500)
  assert.equal(first.body.code, 'PROVISIONING_FAILED')
  assert.equal(ledger.rows.get('pay_retry_1').processing_state, 'failed')
  assert.equal(provisioned.length, 0)

  const second = await verifyAndProvisionPayment(payload, deps)
  assert.equal(second.status, 200)
  assert.equal(ledger.rows.get('pay_retry_1').processing_state, 'completed')
  assert.equal(ledger.rows.get('pay_retry_1').attempts, 2)
  assert.equal(provisioned.length, 1)

  const third = await verifyAndProvisionPayment(payload, deps)
  assert.equal(third.status, 200)
  assert.equal(third.body.alreadyProcessed, true)
  assert.equal(provisioned.length, 1)
})

await test('[Mocked DB] 9. Database claim outage fails closed with 503 (never falls back to in-memory)', async () => {
  const { deps, provisioned } = buildDeps({
    deps: {
      claimPayment: async () => {
        throw new Error('RPC unavailable')
      },
    },
  })
  const res = await verifyAndProvisionPayment(
    {
      razorpay_order_id: 'order_123',
      razorpay_payment_id: 'pay_db_down',
      razorpay_signature: sign('order_123', 'pay_db_down'),
    },
    deps
  )
  assert.equal(res.status, 503)
  assert.equal(res.body.code, 'PAYMENT_IDEMPOTENCY_UNAVAILABLE')
  assert.equal(provisioned.length, 0)
})

await test('[Static] 10. Migration 28 and rollback enforce atomic DB lock & strict service_role grants', () => {
  const migSql = fs.readFileSync(
    path.resolve('supabase/migrations/28_atomic_payment_idempotency.sql'),
    'utf8'
  )
  const rollbackSql = fs.readFileSync(
    path.resolve('supabase/migrations/rollbacks/28_atomic_payment_idempotency_rollback.sql'),
    'utf8'
  )
  assert.ok(migSql.includes('ON CONFLICT (razorpay_payment_id) DO NOTHING'))
  assert.ok(migSql.includes('FOR UPDATE'))
  assert.ok(migSql.includes("SET search_path = ''"))
  assert.ok(migSql.includes('REVOKE EXECUTE ON FUNCTION public.claim_verified_payment'))
  assert.ok(migSql.includes('GRANT EXECUTE ON FUNCTION public.claim_verified_payment'))
  assert.ok(rollbackSql.includes('DROP FUNCTION IF EXISTS public.claim_verified_payment'))
  assert.ok(rollbackSql.includes('DROP COLUMN IF EXISTS processing_state'))
})

await test('[Real Exec] 11. Duplicate subscription payment detected (no renewal/activation reset) while new payment allowed', () => {
  const originalActivatedAt = '2026-12-01T00:00:00.000Z'
  const originalRenewalDate = '2026-12-31T00:00:00.000Z'
  const billingHistory = [
    {
      id: 'tx_1',
      type: 'subscription',
      planTier: 'pro',
      paymentId: 'pay_sub_001',
      orderId: 'order_sub_001',
      date: originalActivatedAt,
    },
  ]

  assert.equal(hasDuplicateSubscriptionPayment(billingHistory, 'pay_sub_001', 'order_other'), true)
  assert.equal(hasDuplicateSubscriptionPayment(billingHistory, 'pay_other', 'order_sub_001'), true)
  assert.equal(hasDuplicateSubscriptionPayment(billingHistory, 'pay_sub_002', 'order_sub_002'), false)
  assert.equal(hasDuplicateSubscriptionPayment(billingHistory, undefined, undefined), false)

  const state = {
    plan_activated_at: originalActivatedAt,
    paid_renewal_date: originalRenewalDate,
    additional_storage_bytes: 0,
  }

  const applySubIfNew = (paymentId, orderId, newNowIso, newRenewalIso) => {
    if (hasDuplicateSubscriptionPayment(billingHistory, paymentId, orderId)) {
      return { skipped: true }
    }
    state.plan_activated_at = newNowIso
    state.paid_renewal_date = newRenewalIso
    billingHistory.unshift({ type: 'subscription', paymentId, orderId, date: newNowIso })
    return { skipped: false }
  }

  const dupResult = applySubIfNew('pay_sub_001', 'order_sub_001', '2026-12-15T00:00:00.000Z', '2027-01-14T00:00:00.000Z')
  assert.equal(dupResult.skipped, true)
  assert.equal(state.plan_activated_at, originalActivatedAt)
  assert.equal(state.paid_renewal_date, originalRenewalDate)

  const renewResult = applySubIfNew('pay_sub_002', 'order_sub_002', '2027-01-01T00:00:00.000Z', '2027-01-31T00:00:00.000Z')
  assert.equal(renewResult.skipped, false)
  assert.equal(state.plan_activated_at, '2027-01-01T00:00:00.000Z')
  assert.equal(state.paid_renewal_date, '2027-01-31T00:00:00.000Z')
})

await test('[Real Exec] 12. Duplicate storage purchase detected in billing_history AND beyond 50-entry truncation', () => {
  const recentHistory = Array.from({ length: 50 }, (_, idx) => ({
    id: `tx_recent_${idx}`,
    type: 'storage_pack',
    paymentId: `pay_recent_${idx}`,
    orderId: `order_recent_${idx}`,
  }))

  const purchasedPacks = [
    {
      packId: 'pack_1gb',
      paymentId: 'pay_old_000',
      orderId: 'order_old_000',
      storageBytes: 1024 * 1024 * 1024,
    },
    ...recentHistory.map((r) => ({
      packId: 'pack_1gb',
      paymentId: r.paymentId,
      orderId: r.orderId,
      storageBytes: 1024 * 1024 * 1024,
    })),
  ]

  assert.equal(hasDuplicateStoragePackPurchase(recentHistory, purchasedPacks, 'pay_recent_5', 'order_x'), true)
  assert.equal(hasDuplicateStoragePackPurchase(recentHistory, [], 'pay_old_000', 'order_old_000'), false)
  assert.equal(hasDuplicateStoragePackPurchase(recentHistory, purchasedPacks, 'pay_old_000', 'order_x'), true)
  assert.equal(hasDuplicateStoragePackPurchase(recentHistory, purchasedPacks, 'pay_x', 'order_old_000'), true)
  assert.equal(hasDuplicateStoragePackPurchase(recentHistory, purchasedPacks, 'pay_brand_new', 'order_brand_new'), false)

  let additionalStorageBytes = 51 * 1024 * 1024 * 1024
  const ONE_GB = 1024 * 1024 * 1024

  const applyPackIfNew = (paymentId, orderId) => {
    if (hasDuplicateStoragePackPurchase(recentHistory, purchasedPacks, paymentId, orderId)) {
      return { skipped: true }
    }
    additionalStorageBytes += ONE_GB
    purchasedPacks.push({ packId: 'pack_1gb', paymentId, orderId, storageBytes: ONE_GB })
    recentHistory.unshift({ id: `tx_${paymentId}`, type: 'storage_pack', paymentId, orderId })
    return { skipped: false }
  }

  const dupOld = applyPackIfNew('pay_old_000', 'order_old_000')
  assert.equal(dupOld.skipped, true)
  assert.equal(additionalStorageBytes, 51 * ONE_GB)

  const newBuy = applyPackIfNew('pay_brand_new', 'order_brand_new')
  assert.equal(newBuy.skipped, false)
  assert.equal(additionalStorageBytes, 52 * ONE_GB)
})

await test('[Static] 13. plan-server.ts wires both early-return duplicate guards', () => {
  const planServerSrc = fs.readFileSync(
    path.resolve('lib/subscription/plan-server.ts'),
    'utf8'
  )
  assert.ok(planServerSrc.includes('hasDuplicateSubscriptionPayment'))
  assert.ok(planServerSrc.includes('hasDuplicateStoragePackPurchase'))
  assert.ok(planServerSrc.includes('return true'))
})

console.log(`\nSummary: ${passed} / ${passed} passed`)
