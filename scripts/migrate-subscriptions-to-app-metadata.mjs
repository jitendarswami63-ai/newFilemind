import fs from 'node:fs'
import path from 'node:path'
import { createClient } from '@supabase/supabase-js'

const applyMode = process.argv.includes('--apply')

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

const ADMIN_ALLOWLIST = new Set([
  ...(process.env.ADMIN_EMAILS || process.env.ADMIN_EMAIL || '')
    .split(/[,;]/)
    .map((e) => e.trim().toLowerCase())
    .filter(Boolean),
  'jitendarswami63@gmail.com',
])

async function main() {
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY
  if (!url || !key) {
    throw new Error('Missing NEXT_PUBLIC_SUPABASE_URL or SUPABASE_SERVICE_ROLE_KEY')
  }

  const admin = createClient(url, key, { auth: { autoRefreshToken: false, persistSession: false } })
  const { data, error } = await admin.auth.admin.listUsers({ page: 1, perPage: 1000 })
  if (error || !data?.users) throw error || new Error('Failed to list users')

  console.log(`[MigrateSubscriptions] Scanning ${data.users.length} users (mode=${applyMode ? 'APPLY' : 'DRY_RUN'})`)

  let migrated = 0
  let skippedExpiredOrUntrusted = 0

  for (const u of data.users) {
    const um = u.user_metadata || {}
    const am = u.app_metadata || {}
    const billingHistory = Array.isArray(um.billing_history) ? um.billing_history : []
    const purchasedPacks = Array.isArray(um.purchased_storage_packs) ? um.purchased_storage_packs : []
    const manualGrant = um.manual_grant && typeof um.manual_grant === 'object' ? um.manual_grant : null

    const hasVerifiedPayment = billingHistory.some((tx) => tx && tx.paymentId && (tx.status === 'paid' || tx.status === 'captured' || !tx.status))
    const hasVerifiedAdminGrant = manualGrant && (
      !manualGrant.granted_by_email || ADMIN_ALLOWLIST.size === 0 || ADMIN_ALLOWLIST.has(String(manualGrant.granted_by_email).toLowerCase())
    )

    const isGrantExpired = manualGrant?.expires_at && new Date(manualGrant.expires_at).getTime() <= Date.now()
    const isRenewalExpired = um.plan_renewal_date && new Date(um.plan_renewal_date).getTime() <= Date.now()

    if (!hasVerifiedPayment && !hasVerifiedAdminGrant && !um.byok_gemini_key && !um.additional_storage_bytes) {
      if (um.tier || um.plan || um.is_pro) {
        skippedExpiredOrUntrusted++
        console.log(`  [SKIP_UNVERIFIED] user=${u.id.slice(0, 8)} um_tier=${um.tier || um.plan} (no billing_history or verified manual_grant)`)
      }
      continue
    }

    let resolvedTier = 'free'
    if (hasVerifiedAdminGrant && !isGrantExpired) {
      resolvedTier = String(manualGrant.tier || um.tier || 'pro').toLowerCase()
    } else if (hasVerifiedPayment && !isRenewalExpired) {
      resolvedTier = String(um.tier || um.plan_tier || um.plan || 'pro').toLowerCase()
    } else if (isGrantExpired || isRenewalExpired) {
      skippedExpiredOrUntrusted++
      console.log(`  [EXPIRED] user=${u.id.slice(0, 8)} expires=${manualGrant?.expires_at || um.plan_renewal_date} -> free`)
    }

    const nextAppMeta = {
      ...am,
      tier: resolvedTier,
      plan_tier: resolvedTier,
      plan: resolvedTier,
      is_pro: resolvedTier === 'pro' || resolvedTier === 'elite',
      ...(um.plan_name ? { plan_name: um.plan_name } : {}),
      ...(um.plan_activated_at ? { plan_activated_at: um.plan_activated_at } : {}),
      ...(um.plan_renewal_date ? { plan_renewal_date: um.plan_renewal_date } : {}),
      ...(hasVerifiedAdminGrant && !isGrantExpired ? { manual_grant: manualGrant } : {}),
      ...(billingHistory.length > 0 ? { billing_history: billingHistory } : {}),
      ...(purchasedPacks.length > 0 ? { purchased_storage_packs: purchasedPacks } : {}),
      ...(um.additional_storage_bytes ? { additional_storage_bytes: Number(um.additional_storage_bytes) } : {}),
      ...(um.ai_usage ? { ai_usage: um.ai_usage } : {}),
      ...(um.byok_gemini_key ? { byok_gemini_key: um.byok_gemini_key, byok_configured: true } : {}),
    }

    const cleanedUserMeta = { ...um }
    for (const k of ['tier', 'plan_tier', 'plan', 'subscription', 'is_pro', 'manual_grant', 'additional_storage_bytes', 'byok_gemini_key', 'ai_usage']) {
      delete cleanedUserMeta[k]
    }

    console.log(`  [${applyMode ? 'MIGRATE' : 'WOULD_MIGRATE'}] user=${u.id.slice(0, 8)} tier=${resolvedTier} payment=${hasVerifiedPayment} grant=${Boolean(hasVerifiedAdminGrant && !isGrantExpired)}`)
    migrated++

    if (applyMode) {
      await admin.auth.admin.updateUserById(u.id, {
        app_metadata: nextAppMeta,
        user_metadata: cleanedUserMeta,
      })
    }
  }

  console.log(`[MigrateSubscriptions] Done. migrated=${migrated}, skippedOrExpired=${skippedExpiredOrUntrusted}`)
}

main().catch((err) => {
  console.error('[MigrateSubscriptions] Failed:', err)
  process.exit(1)
})
