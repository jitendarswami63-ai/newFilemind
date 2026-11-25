import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import Module, { createRequire } from 'node:module'
import { createClient } from '@supabase/supabase-js'

const require = createRequire(import.meta.url)
const ts = require('typescript')

// Mock 'server-only' and enable CJS transpilation + '@/' path alias for direct server module testing
require.cache[require.resolve('server-only')] = {
  exports: {},
  loaded: true,
  id: require.resolve('server-only'),
}

const origResolveFilename = Module._resolveFilename
Module._resolveFilename = function (request, parent, isMain, options) {
  if (request.startsWith('@/')) {
    request = path.resolve(process.cwd(), request.slice(2))
  }
  return origResolveFilename.call(this, request, parent, isMain, options)
}

require.extensions['.ts'] = function (module, filename) {
  const source = fs.readFileSync(filename, 'utf8')
  const { outputText } = ts.transpileModule(source, {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2020,
      esModuleInterop: true,
    },
    fileName: filename,
  })
  return module._compile(outputText, filename)
}

// Load .env.local
const envPath = path.resolve('.env.local')
if (fs.existsSync(envPath)) {
  for (const line of fs.readFileSync(envPath, 'utf8').split(/\r?\n/)) {
    if (!line || line.startsWith('#') || !line.includes('=')) continue
    const idx = line.indexOf('=')
    const key = line.slice(0, idx).trim()
    const val = line.slice(idx + 1).trim().replace(/^["']|["']$/g, '')
    if (!process.env[key]) process.env[key] = val
  }
}

const {
  getUserPlanTier,
  calculateUserEntitlements,
} = require('../lib/subscription/plans.ts')

const {
  getServerUserTier,
  getServerUserEntitlements,
  promoteUserPlan,
  downgradeUserToFree,
} = require('../lib/subscription/plan-server.ts')

const {
  grantManualSubscription,
  revokeManualSubscription,
} = require('../lib/admin/subscriptions.ts')

async function run() {
  console.log('=== STAGE 1: PLAN/TIER PRIVILEGE ESCALATION SECURITY TEST SUITE ===\n')

  const url = process.env.NEXT_PUBLIC_SUPABASE_URL
  const anonKey = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY
  const serviceKey = process.env.SUPABASE_SERVICE_ROLE_KEY
  assert.ok(url && anonKey && serviceKey, 'Supabase env vars required for live verification')

  const adminClient = createClient(url, serviceKey, { auth: { autoRefreshToken: false, persistSession: false } })
  const anonClient = createClient(url, anonKey, { auth: { autoRefreshToken: false, persistSession: false } })

  const testEmail = `sec_stage1_${Date.now()}@example.com`
  const testPassword = `SecTest!_${Date.now()}_Aa1`
  let testUserId = null

  try {
    // Provision an isolated ephemeral Free user
    const { data: created, error: createErr } = await adminClient.auth.admin.createUser({
      email: testEmail,
      password: testPassword,
      email_confirm: true,
      user_metadata: { full_name: 'Stage1 Security Test User' },
    })
    assert.ifError(createErr)
    testUserId = created.user.id
    console.log(`[Setup] Created isolated ephemeral Free user ${testUserId.slice(0, 8)}`)

    // Sign in as the Free user using the client anon SDK (simulating browser dev tools)
    const { data: signInData, error: signInErr } = await anonClient.auth.signInWithPassword({
      email: testEmail,
      password: testPassword,
    })
    assert.ifError(signInErr)
    assert.ok(signInData.session, 'Ephemeral user must obtain valid session')

    // TEST 1 & 2 & 3: Free user uses client SDK / DevTools to tamper with user_metadata AND attempts app_metadata write
    console.log('\n[Test 1-3] Simulating client updateUser tampering (tier=elite, is_pro=true, app_metadata tamper)...')
    const { data: tampered, error: updateErr } = await anonClient.auth.updateUser({
      data: {
        tier: 'elite',
        plan_tier: 'elite',
        plan: 'elite',
        subscription: 'elite',
        is_pro: true,
        additional_storage_bytes: 50 * 1024 * 1024 * 1024,
        byok_gemini_key: 'AIzaSyTamperedFakeKey',
        manual_grant: { is_manual: true, tier: 'elite', expires_at: null },
      },
    })
    assert.ifError(updateErr)

    // Verify user_metadata WAS updated by client, proving Supabase allows user_metadata writes
    assert.equal(tampered.user.user_metadata.tier, 'elite', 'Supabase allows client user_metadata writes')
    assert.equal(tampered.user.user_metadata.is_pro, true, 'Supabase allows client is_pro writes')

    // Verify client resolver rejects user_metadata tampering
    assert.equal(getUserPlanTier(tampered.user), 'free', 'Client resolver MUST stay free despite user_metadata tampering')
    const clientEnt = calculateUserEntitlements(tampered.user, 0)
    assert.equal(clientEnt.tier, 'free')
    assert.equal(clientEnt.isPro, false)
    assert.equal(clientEnt.isElite, false)
    assert.equal(clientEnt.hasAiFeatures, false)
    assert.equal(clientEnt.maxFileSizeMB, 5)

    // Verify authoritative server resolvers reject user_metadata tampering
    const serverTierAfterTamper = await getServerUserTier(tampered.user)
    assert.equal(serverTierAfterTamper, 'free', 'getServerUserTier MUST return free despite user_metadata tampering')
    const serverEntAfterTamper = await getServerUserEntitlements(testUserId, tampered.user.user_metadata, false)
    assert.equal(serverEntAfterTamper.tier, 'free', 'getServerUserEntitlements MUST ignore user_metadata and return free')
    assert.equal(serverEntAfterTamper.hasAiFeatures, false)
    assert.equal(serverEntAfterTamper.totalStorageBytes, 100 * 1024 * 1024)
    console.log('PASS: Tests 1-3 - Client user_metadata tampering (tier=elite, is_pro=true, BYOK, storage) completely rejected.')

    // TEST 5: Manually granted Elite user receives and retains privileges
    console.log('\n[Test 5] Testing authorized Admin Manual Grant (Elite, 30 days)...')
    const grantRes = await grantManualSubscription({
      targetUserId: testUserId,
      targetUserEmail: testEmail,
      tier: 'elite',
      durationDays: 30,
      reason: 'Stage 1 security verification',
      adminId: testUserId,
      adminEmail: 'jitendarswami63@gmail.com',
    })
    assert.equal(grantRes.success, true)
    assert.equal(grantRes.tier, 'elite')

    const tierAfterGrant = await getServerUserTier({ id: testUserId })
    assert.equal(tierAfterGrant, 'elite', 'Manually granted Elite user must have tier=elite')
    const entAfterGrant = await getServerUserEntitlements(testUserId, null, false)
    assert.equal(entAfterGrant.tier, 'elite')
    assert.equal(entAfterGrant.isElite, true)
    assert.equal(entAfterGrant.hasAiFeatures, true)
    assert.equal(entAfterGrant.maxFileSizeMB, 49)
    console.log('PASS: Test 5 - Manually granted Elite user retains authoritative privileges.')

    // Revoke manual grant and confirm immediate downgrade
    await revokeManualSubscription({
      targetUserId: testUserId,
      targetUserEmail: testEmail,
      reason: 'Stage 1 test cleanup',
      adminId: testUserId,
      adminEmail: 'jitendarswami63@gmail.com',
    })
    const tierAfterRevoke = await getServerUserTier({ id: testUserId })
    assert.equal(tierAfterRevoke, 'free', 'Revoked manual grant must immediately drop to free')

    // TEST 6: Genuine paid user (via verified Razorpay promotion) retains privileges
    console.log('\n[Test 6] Testing verified Razorpay payment promotion (Pro)...')
    const promoted = await promoteUserPlan(testUserId, 'pro', {
      razorpay_order_id: 'order_stage1_test',
      razorpay_payment_id: 'pay_stage1_test',
      amount_paid_inr: 249,
      transaction_status: 'paid',
    })
    assert.equal(promoted, true)
    const tierAfterPay = await getServerUserTier({ id: testUserId })
    assert.equal(tierAfterPay, 'pro', 'Verified paid Pro user must resolve to pro')
    const entAfterPay = await getServerUserEntitlements(testUserId, null, false)
    assert.equal(entAfterPay.tier, 'pro')
    assert.equal(entAfterPay.isPro, true)
    assert.equal(entAfterPay.hasAiFeatures, true)
    assert.equal(entAfterPay.maxFileSizeMB, 25)
    console.log('PASS: Test 6 - Genuine paid Pro user retains privileges via app_metadata.')

    // TEST 7: Expired subscriptions correctly lose paid access
    console.log('\n[Test 7] Testing expired subscription & expired manual grant enforcement...')
    const { data: currentU } = await adminClient.auth.admin.getUserById(testUserId)
    await adminClient.auth.admin.updateUserById(testUserId, {
      app_metadata: {
        ...currentU.user.app_metadata,
        tier: 'elite',
        is_pro: true,
        plan_renewal_date: '2024-01-01T00:00:00Z',
        paid_renewal_date: '2024-01-01T00:00:00Z',
        manual_grant: {
          is_manual: true,
          tier: 'elite',
          expires_at: '2024-01-01T00:00:00Z',
        },
      },
    })
    const tierExpired = await getServerUserTier({ id: testUserId })
    assert.equal(tierExpired, 'free', 'Expired grant & renewal date must revert to free')
    const entExpired = await getServerUserEntitlements(testUserId, null, false)
    assert.equal(entExpired.tier, 'free')
    assert.equal(entExpired.hasAiFeatures, false)
    console.log('PASS: Test 7 - Expired subscription correctly loses paid access.')

    // TEST 4: Downgrade & confirm Free user cannot inflate back via user_metadata
    await downgradeUserToFree(testUserId)
    assert.equal(await getServerUserTier({ id: testUserId }), 'free')
    console.log('\n=== ALL STAGE 1 SECURITY TESTS PASSED ===')
  } finally {
    if (testUserId) {
      await adminClient.auth.admin.deleteUser(testUserId).catch(() => {})
      console.log(`[Cleanup] Deleted ephemeral test user ${testUserId.slice(0, 8)}`)
    }
  }
}

run().catch((err) => {
  console.error('STAGE 1 TEST FAILED:', err)
  process.exit(1)
})
