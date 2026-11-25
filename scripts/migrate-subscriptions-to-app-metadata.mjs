import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { createClient } from '@supabase/supabase-js'

const DEFAULT_ADMIN_ALLOWLIST = new Set([
  ...(process.env.ADMIN_EMAILS || process.env.ADMIN_EMAIL || '')
    .split(/[,;]/)
    .map((e) => e.trim().toLowerCase())
    .filter(Boolean),
  'jitendarswami63@gmail.com',
])

const STRIP_USER_META_KEYS = [
  'tier',
  'plan_tier',
  'plan',
  'subscription',
  'is_pro',
  'manual_grant',
  'additional_storage_bytes',
  'byok_gemini_key',
  'ai_usage',
]

function stableEquals(a, b) {
  return JSON.stringify(a) === JSON.stringify(b)
}

/**
 * Pure, deterministic, idempotent migration planner for a single Supabase user.
 * Re-running on an already-migrated user yields `changed: false` and identical tier.
 */
export function computeBackfillPlan(u, nowMs = Date.now(), adminAllowlist = DEFAULT_ADMIN_ALLOWLIST) {
  const um = u.user_metadata || {}
  const am = u.app_metadata || {}

  const umBilling = Array.isArray(um.billing_history) ? um.billing_history : []
  const amBilling = Array.isArray(am.billing_history) ? am.billing_history : []
  const billingHistory = amBilling.length >= umBilling.length ? amBilling : umBilling

  const umPacks = Array.isArray(um.purchased_storage_packs) ? um.purchased_storage_packs : []
  const amPacks = Array.isArray(am.purchased_storage_packs) ? am.purchased_storage_packs : []
  const purchasedPacks = amPacks.length >= umPacks.length ? amPacks : umPacks

  const rawGrant =
    am.manual_grant && typeof am.manual_grant === 'object'
      ? am.manual_grant
      : um.manual_grant && typeof um.manual_grant === 'object'
      ? um.manual_grant
      : null

  const hasVerifiedPayment = billingHistory.some(
    (tx) => tx && tx.paymentId && (tx.status === 'paid' || tx.status === 'captured' || !tx.status)
  )

  const hasVerifiedAdminGrant = Boolean(
    rawGrant &&
      (!rawGrant.granted_by_email ||
        adminAllowlist.size === 0 ||
        adminAllowlist.has(String(rawGrant.granted_by_email).toLowerCase()))
  )

  const isGrantExpired = Boolean(
    rawGrant?.expires_at && !Number.isNaN(new Date(rawGrant.expires_at).getTime()) && new Date(rawGrant.expires_at).getTime() <= nowMs
  )

  const renewalStr = typeof am.plan_renewal_date === 'string' ? am.plan_renewal_date : um.plan_renewal_date
  const isRenewalExpired = Boolean(
    renewalStr && !Number.isNaN(new Date(renewalStr).getTime()) && new Date(renewalStr).getTime() <= nowMs
  )

  const hasExistingAppTier = am.tier === 'pro' || am.tier === 'elite'
  const hasAdditionalStorage = Number(am.additional_storage_bytes || um.additional_storage_bytes || 0) > 0
  const hasByok = Boolean(am.byok_gemini_key || um.byok_gemini_key)

  if (!hasExistingAppTier && !hasVerifiedPayment && !hasVerifiedAdminGrant && !hasByok && !hasAdditionalStorage) {
    return {
      action: um.tier || um.plan || um.is_pro ? 'skip_unverified' : 'noop',
      changed: false,
      resolvedTier: 'free',
      hasVerifiedPayment: false,
      hasActiveGrant: false,
      nextAppMeta: am,
      cleanedUserMeta: um,
    }
  }

  // Derive paid subscription baseline from billingHistory if present
  const latestPaidSub = billingHistory.find(
    (tx) => tx && (tx.type === 'subscription' || !tx.packId) && (tx.status === 'paid' || tx.status === 'captured' || !tx.status)
  )
  let paidFallbackTier = null
  let paidFallbackRenewal = typeof am.paid_renewal_date === 'string' ? am.paid_renewal_date : null

  if (latestPaidSub) {
    const rawSubTier = String(latestPaidSub.planTier || am.paid_tier || '').toLowerCase()
    if (rawSubTier === 'elite' || rawSubTier === 'pro') {
      paidFallbackTier = rawSubTier
    } else if (am.tier === 'elite' || am.tier === 'pro') {
      paidFallbackTier = am.tier
    } else {
      const legacyTier = String(um.tier || um.plan_tier || um.plan || 'pro').toLowerCase()
      paidFallbackTier = legacyTier === 'elite' ? 'elite' : 'pro'
    }

    if (!paidFallbackRenewal && latestPaidSub.date) {
      const subMs = new Date(latestPaidSub.date).getTime()
      if (!Number.isNaN(subMs)) {
        paidFallbackRenewal = new Date(subMs + 30 * 24 * 60 * 60 * 1000).toISOString()
      }
    }
  }

  const isPaidFallbackActive = Boolean(
    paidFallbackTier && (!paidFallbackRenewal || new Date(paidFallbackRenewal).getTime() > nowMs)
  )

  let resolvedTier = 'free'
  if (hasVerifiedAdminGrant && !isGrantExpired) {
    const grantTier = String(rawGrant.tier || am.tier || um.tier || 'pro').toLowerCase()
    resolvedTier = grantTier === 'elite' ? 'elite' : grantTier === 'pro' ? 'pro' : 'free'
  } else if (hasVerifiedPayment && !isRenewalExpired) {
    const candidate = String(am.tier || um.tier || um.plan_tier || um.plan || paidFallbackTier || 'pro').toLowerCase()
    resolvedTier = candidate === 'elite' ? 'elite' : 'pro'
  } else if (isPaidFallbackActive) {
    resolvedTier = paidFallbackTier
  } else if (hasExistingAppTier && !isGrantExpired && !isRenewalExpired) {
    resolvedTier = am.tier
  }

  const nextAppMeta = {
    ...am,
    tier: resolvedTier,
    plan_tier: resolvedTier,
    plan: resolvedTier,
    is_pro: resolvedTier === 'pro' || resolvedTier === 'elite',
  }

  const planName = am.plan_name || um.plan_name
  if (planName) nextAppMeta.plan_name = planName
  const activatedAt = am.plan_activated_at || um.plan_activated_at
  if (activatedAt) nextAppMeta.plan_activated_at = activatedAt
  if (renewalStr) nextAppMeta.plan_renewal_date = renewalStr

  if (paidFallbackTier && paidFallbackRenewal) {
    nextAppMeta.paid_tier = paidFallbackTier
    nextAppMeta.paid_renewal_date = paidFallbackRenewal
  }

  if (hasVerifiedAdminGrant && !isGrantExpired) {
    nextAppMeta.manual_grant = rawGrant
  } else if (isGrantExpired) {
    nextAppMeta.manual_grant = null
    if (!isPaidFallbackActive) {
      nextAppMeta.plan_renewal_date = null
    }
  }

  if (billingHistory.length > 0) nextAppMeta.billing_history = billingHistory
  if (purchasedPacks.length > 0) nextAppMeta.purchased_storage_packs = purchasedPacks

  const addBytes = Number(am.additional_storage_bytes ?? um.additional_storage_bytes ?? 0)
  if (addBytes > 0) nextAppMeta.additional_storage_bytes = addBytes

  const aiUsage = am.ai_usage || um.ai_usage
  if (aiUsage) nextAppMeta.ai_usage = aiUsage

  const byokKey = am.byok_gemini_key || um.byok_gemini_key
  if (byokKey) {
    nextAppMeta.byok_gemini_key = byokKey
    nextAppMeta.byok_configured = true
  }

  const cleanedUserMeta = { ...um }
  for (const k of STRIP_USER_META_KEYS) {
    delete cleanedUserMeta[k]
  }

  const changed = !stableEquals(am, nextAppMeta) || !stableEquals(um, cleanedUserMeta)
  const action = !changed
    ? 'unchanged'
    : isGrantExpired || isRenewalExpired
    ? 'expired_to_free'
    : 'migrate'

  return {
    action,
    changed,
    resolvedTier,
    hasVerifiedPayment,
    hasActiveGrant: Boolean(hasVerifiedAdminGrant && !isGrantExpired),
    manualGrant: hasVerifiedAdminGrant && !isGrantExpired ? rawGrant : null,
    additionalStorageBytes: addBytes,
    expiresAt: hasVerifiedAdminGrant && !isGrantExpired ? rawGrant.expires_at || null : paidFallbackRenewal || renewalStr || null,
    activatedAt: activatedAt || null,
    nextAppMeta,
    cleanedUserMeta,
  }
}

async function listAllUsers(admin) {
  const all = []
  let page = 1
  while (true) {
    const { data, error } = await admin.auth.admin.listUsers({ page, perPage: 1000 })
    if (error) throw error
    const batch = data?.users || []
    all.push(...batch)
    if (batch.length < 1000) break
    page++
  }
  return all
}

async function main() {
  const applyMode = process.argv.includes('--apply')
  const restoreArg = process.argv.find((a) => a.startsWith('--restore='))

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

  const url = process.env.NEXT_PUBLIC_SUPABASE_URL
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY
  if (!url || !key) {
    throw new Error('Missing NEXT_PUBLIC_SUPABASE_URL or SUPABASE_SERVICE_ROLE_KEY')
  }

  const admin = createClient(url, key, { auth: { autoRefreshToken: false, persistSession: false } })

  if (restoreArg) {
    const backupFile = path.resolve(restoreArg.slice('--restore='.length))
    const snapshot = JSON.parse(fs.readFileSync(backupFile, 'utf8'))
    console.log(`[RestoreSubscriptions] Loaded ${snapshot.length} user records from ${backupFile} (apply=${applyMode})`)
    let restored = 0
    for (const entry of snapshot) {
      if (applyMode) {
        const { error } = await admin.auth.admin.updateUserById(entry.id, {
          app_metadata: entry.app_metadata || {},
          user_metadata: entry.user_metadata || {},
        })
        if (error) throw error
      }
      restored++
    }
    console.log(`[RestoreSubscriptions] ${applyMode ? 'Restored' : 'Would restore'} ${restored} users.`)
    return
  }

  const users = await listAllUsers(admin)
  console.log(`[MigrateSubscriptions] Scanning ${users.length} users (mode=${applyMode ? 'APPLY' : 'DRY_RUN'})`)

  let migrated = 0
  let unchanged = 0
  let skippedOrExpired = 0
  const rollbackSnapshot = []

  for (const u of users) {
    const plan = computeBackfillPlan(u)
    if (plan.action === 'noop') continue

    if (plan.action === 'skip_unverified') {
      skippedOrExpired++
      console.log(`  [SKIP_UNVERIFIED] user=${u.id.slice(0, 8)} (no billing_history or verified manual_grant)`)
      continue
    }

    if (plan.action === 'unchanged') {
      unchanged++
      console.log(`  [UNCHANGED] user=${u.id.slice(0, 8)} tier=${plan.resolvedTier}`)
      continue
    }

    if (plan.action === 'expired_to_free') {
      skippedOrExpired++
    }

    console.log(
      `  [${applyMode ? 'MIGRATE' : 'WOULD_MIGRATE'}] user=${u.id.slice(0, 8)} action=${plan.action} tier=${plan.resolvedTier} payment=${plan.hasVerifiedPayment} grant=${plan.hasActiveGrant}`
    )
    migrated++

    if (applyMode) {
      rollbackSnapshot.push({
        id: u.id,
        app_metadata: u.app_metadata || {},
        user_metadata: u.user_metadata || {},
      })
    }
  }

  if (applyMode && rollbackSnapshot.length > 0) {
    fs.mkdirSync(path.resolve('backups'), { recursive: true })
    const snapPath = path.resolve('backups', `pre_backfill_${Date.now()}.json`)
    fs.writeFileSync(snapPath, JSON.stringify(rollbackSnapshot, null, 2))
    console.log(`[MigrateSubscriptions] Pre-backfill restore snapshot saved to ${snapPath}`)

    for (const u of users) {
      const plan = computeBackfillPlan(u)
      if (!plan.changed || plan.action === 'skip_unverified' || plan.action === 'noop') continue

      const { error: updErr } = await admin.auth.admin.updateUserById(u.id, {
        app_metadata: plan.nextAppMeta,
        user_metadata: plan.cleanedUserMeta,
      })
      if (updErr) throw updErr

      // Best-effort sync to authoritative Postgres tables if migrations 10 & 15 are applied
      try {
        await admin.from('user_subscriptions').upsert(
          {
            user_id: u.id,
            tier: plan.resolvedTier,
            source: plan.hasActiveGrant ? 'admin_grant' : plan.hasVerifiedPayment ? 'razorpay' : 'migration',
            additional_storage_bytes: plan.additionalStorageBytes || 0,
            activated_at: plan.activatedAt,
            expires_at: plan.expiresAt,
            updated_at: new Date().toISOString(),
          },
          { onConflict: 'user_id' }
        )

        if (plan.hasActiveGrant && plan.manualGrant) {
          const { data: existingGrants } = await admin
            .from('admin_subscription_grants')
            .select('id')
            .eq('user_id', u.id)
            .eq('status', 'active')
            .limit(1)
          if (!existingGrants || existingGrants.length === 0) {
            await admin.from('admin_subscription_grants').insert({
              user_id: u.id,
              user_email: u.email || 'unknown',
              granted_by_id: plan.manualGrant.granted_by_id || null,
              granted_by_email: plan.manualGrant.granted_by_email || 'admin',
              tier: plan.resolvedTier === 'elite' ? 'elite' : 'pro',
              duration_days: plan.manualGrant.duration_days || null,
              starts_at: plan.manualGrant.granted_at || new Date().toISOString(),
              expires_at: plan.manualGrant.expires_at || null,
              reason: plan.manualGrant.reason || 'Migrated administrative grant',
              status: 'active',
            })
          }
        }
      } catch {}
    }
  }

  console.log(`[MigrateSubscriptions] Done. migrated=${migrated}, unchanged=${unchanged}, skippedOrExpired=${skippedOrExpired}`)
}

const isEntrypoint = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url))
if (isEntrypoint) {
  main().catch((err) => {
    console.error('[MigrateSubscriptions] Failed:', err)
    process.exit(1)
  })
}
