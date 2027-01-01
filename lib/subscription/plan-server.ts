import 'server-only'
import { createClient as createSupabaseAdminClient } from '@supabase/supabase-js'
import {
  PlanTier,
  PLAN_CONFIGS,
  STORAGE_PACKS,
  getUserPlanTier,
  calculateUserEntitlements,
  computeUsagePercent,
  UserEntitlements,
  PlanUserMetadataContainer,
} from './plans'
import { getLivePlanConfigs } from './dynamic-plans'
import { isExpiryActiveOrLifetime } from './grant-status'
import {
  hasDuplicateSubscriptionPayment,
  hasDuplicateStoragePackPurchase,
} from '@/lib/payments/verify-payment-core'

export function getSubscriptionAdminClient() {
  const supabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL
  const serviceRoleKey = process.env.SUPABASE_SERVICE_ROLE_KEY

  if (!supabaseUrl || !serviceRoleKey) {
    throw new Error('Supabase admin credentials missing (NEXT_PUBLIC_SUPABASE_URL or SUPABASE_SERVICE_ROLE_KEY).')
  }

  return createSupabaseAdminClient(supabaseUrl, serviceRoleKey, {
    auth: {
      autoRefreshToken: false,
      persistSession: false,
    },
  })
}

const TIER_RANK: Record<PlanTier, number> = {
  free: 0,
  pro: 1,
  elite: 2,
}

function highestTier(a: PlanTier, b: PlanTier): PlanTier {
  return TIER_RANK[a] >= TIER_RANK[b] ? a : b
}

const ENTITLEMENTS_CACHE_TTL_MS = 20_000
const ENTITLEMENTS_CACHE_MAX = 500
const GLOBAL_ENTITLEMENTS_CACHE_KEY = '__filemindUserEntitlementsCache'

interface EntitlementsCacheEntry {
  entitlements: UserEntitlements
  cachedAt: number
}

function getEntitlementsCache(): Map<string, EntitlementsCacheEntry> {
  const g = globalThis as unknown as Record<string, Map<string, EntitlementsCacheEntry> | undefined>
  if (!g[GLOBAL_ENTITLEMENTS_CACHE_KEY]) {
    g[GLOBAL_ENTITLEMENTS_CACHE_KEY] = new Map()
  }
  return g[GLOBAL_ENTITLEMENTS_CACHE_KEY]!
}

export function invalidateUserEntitlementsCache(userId?: string | null): void {
  const cache = getEntitlementsCache()
  if (!userId) {
    cache.clear()
    return
  }
  cache.delete(`${userId}:true`)
  cache.delete(`${userId}:false`)
}

export async function isServerUserPro(
  user?: PlanUserMetadataContainer | null
): Promise<boolean> {
  if (!user) return false
  const tier = await getServerUserTier(user)
  return tier === 'pro' || tier === 'elite'
}

/**
 * Authoritatively resolves a user's subscription tier on the server.
 * NEVER trusts client-writable `user_metadata`.
 * Combines:
 * 1. `public.admin_subscription_grants` table (active & non-expired)
 * 2. `public.user_subscriptions` table (if applied & non-expired)
 * 3. Server-controlled `auth.users.app_metadata` fetched fresh from Supabase Admin API
 */
export async function getServerUserTier(
  user?: PlanUserMetadataContainer | null
): Promise<PlanTier> {
  if (!user) return 'free'

  if (!user.id) {
    return getUserPlanTier({ app_metadata: user.app_metadata })
  }

  let resolvedTier: PlanTier = 'free'

  try {
    const admin = getSubscriptionAdminClient()

    const [freshUserRes, grantRes, subRes] = await Promise.all([
      admin.auth.admin.getUserById(user.id),
      admin
        .from('admin_subscription_grants')
        .select('tier, expires_at, status')
        .eq('user_id', user.id)
        .eq('status', 'active')
        .order('created_at', { ascending: false })
        .limit(1)
        .maybeSingle()
        .then((r) => r, () => ({ data: null, error: null })),
      admin
        .from('user_subscriptions')
        .select('tier, expires_at')
        .eq('user_id', user.id)
        .maybeSingle()
        .then((r) => r, () => ({ data: null, error: null })),
    ])

    if (freshUserRes.data?.user) {
      const appTier = getUserPlanTier({ app_metadata: freshUserRes.data.user.app_metadata })
      resolvedTier = highestTier(resolvedTier, appTier)
    } else if (user.app_metadata) {
      const appTier = getUserPlanTier({ app_metadata: user.app_metadata })
      resolvedTier = highestTier(resolvedTier, appTier)
    }

    const activeGrant = grantRes?.data as { tier?: string; expires_at?: string | null; status?: string } | null
    if (activeGrant) {
      const isGrantActive = isExpiryActiveOrLifetime(activeGrant.expires_at)
      if (isGrantActive) {
        const grantTier = String(activeGrant.tier || '').toLowerCase()
        if (grantTier === 'elite' || grantTier === 'pro') {
          resolvedTier = highestTier(resolvedTier, grantTier as PlanTier)
        }
      }
    }

    const dbSub = subRes?.data as { tier?: string; expires_at?: string | null } | null
    if (dbSub) {
      const isSubActive = isExpiryActiveOrLifetime(dbSub.expires_at)
      if (isSubActive) {
        const dbTier = String(dbSub.tier || '').toLowerCase()
        if (dbTier === 'elite' || dbTier === 'pro') {
          resolvedTier = highestTier(resolvedTier, dbTier as PlanTier)
        }
      }
    }
  } catch (err) {
    console.warn('[getServerUserTier] Authoritative lookup warning:', err)
    return getUserPlanTier({ app_metadata: user.app_metadata })
  }

  return resolvedTier
}

/**
 * Authoritatively computes complete user entitlements on the server.
 * `_ignoredUserMetadata` is retained only for backwards parameter compatibility and is NEVER trusted.
 */
export async function getServerUserEntitlements(
  userId: string,
  _ignoredUserMetadata?: Record<string, unknown> | null,
  includeStorage: boolean = true
): Promise<UserEntitlements> {
  const cacheKey = `${userId}:${includeStorage}`
  const cache = getEntitlementsCache()
  const cached = cache.get(cacheKey)
  if (cached && Date.now() - cached.cachedAt < ENTITLEMENTS_CACHE_TTL_MS) {
    cache.delete(cacheKey)
    cache.set(cacheKey, cached)
    return cached.entitlements
  }

  let totalUsedBytes = 0
  let effectiveAppMeta: Record<string, unknown> = {}
  const monthlyKey = new Date().toISOString().slice(0, 7)

  const admin = getSubscriptionAdminClient()

  const [
    freshUserRes,
    grantRes,
    subRes,
    storageRes,
    liveConfigs,
    userOverrideRes,
    monCounterRes,
  ] = await Promise.all([
    admin.auth.admin.getUserById(userId).catch(() => ({ data: { user: null }, error: null })),
    admin
      .from('admin_subscription_grants')
      .select('tier, expires_at, status, starts_at')
      .eq('user_id', userId)
      .eq('status', 'active')
      .order('created_at', { ascending: false })
      .limit(1)
      .maybeSingle()
      .then((r) => r, () => ({ data: null, error: null })),
    admin
      .from('user_subscriptions')
      .select('tier, additional_storage_bytes, activated_at, expires_at, ai_usage_month, ai_usage_count')
      .eq('user_id', userId)
      .maybeSingle()
      .then((r) => r, () => ({ data: null, error: null })),
    includeStorage
      ? admin
          .from('documents')
          .select('file_size')
          .eq('user_id', userId)
          .then((r) => r, () => ({ data: null, error: null }))
      : Promise.resolve({ data: null, error: null }),
    getLivePlanConfigs().catch(() => null),
    admin
      .from('ai_user_limits')
      .select('monthly_request_limit')
      .eq('user_id', userId)
      .maybeSingle()
      .then((r) => r, () => ({ data: null, error: null })),
    admin
      .from('ai_usage_period_counters')
      .select('confirmed_requests')
      .eq('user_id', userId)
      .eq('period_type', 'monthly')
      .eq('period_key', monthlyKey)
      .maybeSingle()
      .then((r) => r, () => ({ data: null, error: null })),
  ])

  try {
    if (freshUserRes.data?.user?.app_metadata) {
      effectiveAppMeta = { ...freshUserRes.data.user.app_metadata }
    }

    let authoritativeTier = getUserPlanTier({ app_metadata: effectiveAppMeta })

    const activeGrant = grantRes?.data as {
      tier?: string
      expires_at?: string | null
      starts_at?: string | null
    } | null

    if (activeGrant) {
      const isGrantActive = isExpiryActiveOrLifetime(activeGrant.expires_at)
      if (isGrantActive) {
        const grantTier = String(activeGrant.tier || '').toLowerCase()
        if (grantTier === 'elite' || grantTier === 'pro') {
          authoritativeTier = highestTier(authoritativeTier, grantTier as PlanTier)
          effectiveAppMeta.manual_grant = {
            tier: grantTier,
            expires_at: activeGrant.expires_at || null,
            granted_at: activeGrant.starts_at || null,
          }
          // Lifetime manual grant takes precedence over any older recurring renewal date in-memory
          // (original DB subscription and payment history remain completely untouched).
          if (!activeGrant.expires_at) {
            effectiveAppMeta.plan_renewal_date = null
          } else if (!effectiveAppMeta.plan_renewal_date) {
            effectiveAppMeta.plan_renewal_date = activeGrant.expires_at
          }
        }
      }
    }

    const dbSub = subRes?.data as {
      tier?: string
      additional_storage_bytes?: number
      activated_at?: string | null
      expires_at?: string | null
      ai_usage_month?: string | null
      ai_usage_count?: number
    } | null

    if (dbSub) {
      const isSubActive = isExpiryActiveOrLifetime(dbSub.expires_at)
      if (isSubActive) {
        const dbTier = String(dbSub.tier || '').toLowerCase()
        if (dbTier === 'elite' || dbTier === 'pro') {
          authoritativeTier = highestTier(authoritativeTier, dbTier as PlanTier)
        }
      }
      if (typeof dbSub.additional_storage_bytes === 'number') {
        effectiveAppMeta.additional_storage_bytes = Math.max(
          Number(effectiveAppMeta.additional_storage_bytes) || 0,
          dbSub.additional_storage_bytes
        )
      }
      if (dbSub.ai_usage_month && typeof dbSub.ai_usage_count === 'number') {
        effectiveAppMeta.ai_usage = {
          month: dbSub.ai_usage_month,
          count: dbSub.ai_usage_count,
        }
      }
      if (dbSub.activated_at && !effectiveAppMeta.plan_activated_at) {
        effectiveAppMeta.plan_activated_at = dbSub.activated_at
      }
      if (dbSub.expires_at && !effectiveAppMeta.plan_renewal_date) {
        effectiveAppMeta.plan_renewal_date = dbSub.expires_at
      }
    }

    if (authoritativeTier !== 'free') {
      effectiveAppMeta.tier = authoritativeTier
      effectiveAppMeta.plan_tier = authoritativeTier
      effectiveAppMeta.plan = authoritativeTier
      effectiveAppMeta.is_pro = true
    } else {
      effectiveAppMeta.tier = 'free'
      effectiveAppMeta.plan_tier = 'free'
      effectiveAppMeta.plan = 'free'
      effectiveAppMeta.is_pro = false
    }

    if (includeStorage && !storageRes.error && Array.isArray(storageRes.data)) {
      totalUsedBytes = storageRes.data.reduce((acc, row) => acc + (Number(row.file_size) || 0), 0)
    }
  } catch (err) {
    console.error('[getServerUserEntitlements] Error resolving entitlements:', err)
  }

  let entitlements = calculateUserEntitlements(
    { id: userId, app_metadata: effectiveAppMeta },
    totalUsedBytes,
    liveConfigs?.plans || PLAN_CONFIGS
  )

  try {
    const userOverride = userOverrideRes?.data as { monthly_request_limit?: number | null } | null
    const monCounter = monCounterRes?.data as { confirmed_requests?: number | null } | null

    const effectiveAllowance =
      userOverride?.monthly_request_limit != null
        ? Number(userOverride.monthly_request_limit)
        : entitlements.monthlyAiAllowance
    const effectiveUsed =
      monCounter?.confirmed_requests != null
        ? Math.max(entitlements.usedAiCount, Number(monCounter.confirmed_requests))
        : entitlements.usedAiCount

    if (effectiveAllowance !== entitlements.monthlyAiAllowance || effectiveUsed !== entitlements.usedAiCount) {
      entitlements = {
        ...entitlements,
        monthlyAiAllowance: effectiveAllowance,
        usedAiCount: effectiveUsed,
        remainingAiCount: entitlements.hasByok ? 999999 : Math.max(0, effectiveAllowance - effectiveUsed),
        aiUsagePercent: entitlements.hasByok ? 0 : computeUsagePercent(effectiveUsed, effectiveAllowance),
      }
    }
  } catch {}

  if (cache.size >= ENTITLEMENTS_CACHE_MAX && !cache.has(cacheKey)) {
    const oldest = cache.keys().next().value
    if (oldest) cache.delete(oldest)
  }
  cache.set(cacheKey, { entitlements, cachedAt: Date.now() })

  return entitlements
}

export async function getAuthoritativeBillingContext(userId: string): Promise<{
  appMeta: Record<string, unknown>
  billingHistory: Array<Record<string, unknown>>
  purchasedStoragePacks: Array<Record<string, unknown>>
  byokConfigured: boolean
  byokApiKey?: string
}> {
  try {
    const admin = getSubscriptionAdminClient()
    const { data } = await admin.auth.admin.getUserById(userId)
    const appMeta = (data?.user?.app_metadata || {}) as Record<string, unknown>
    const billingHistory = Array.isArray(appMeta.billing_history)
      ? (appMeta.billing_history as Array<Record<string, unknown>>)
      : []
    const purchasedStoragePacks = Array.isArray(appMeta.purchased_storage_packs)
      ? (appMeta.purchased_storage_packs as Array<Record<string, unknown>>)
      : []
    const rawKey = typeof appMeta.byok_gemini_key === 'string' && appMeta.byok_gemini_key.trim()
      ? appMeta.byok_gemini_key.trim()
      : undefined
    return {
      appMeta,
      billingHistory,
      purchasedStoragePacks,
      byokConfigured: Boolean(appMeta.byok_configured || rawKey),
      byokApiKey: rawKey,
    }
  } catch {
    return {
      appMeta: {},
      billingHistory: [],
      purchasedStoragePacks: [],
      byokConfigured: false,
    }
  }
}

export async function promoteUserPlan(
  userId: string,
  tier: 'pro' | 'elite',
  metadataExtra: Record<string, unknown> = {}
): Promise<boolean> {
  try {
    const admin = getSubscriptionAdminClient()
    const [{ data: userData, error: getUserError }, liveConfigs] = await Promise.all([
      admin.auth.admin.getUserById(userId),
      getLivePlanConfigs().catch(() => null),
    ])
    if (getUserError || !userData?.user) {
      console.error('[promoteUserPlan] User lookup failed:', getUserError)
      return false
    }

    const activePlans = liveConfigs?.plans || PLAN_CONFIGS
    const activePlan = activePlans[tier] || PLAN_CONFIGS[tier]
    const currentAppMeta = (userData.user.app_metadata || {}) as Record<string, unknown>
    const currentUserMeta = (userData.user.user_metadata || {}) as Record<string, unknown>
    const now = new Date()
    const renewalDate = new Date(now.getTime() + 30 * 24 * 60 * 60 * 1000).toISOString()

    const billingHistory = Array.isArray(currentAppMeta.billing_history)
      ? [...(currentAppMeta.billing_history as Array<Record<string, unknown>>)]
      : []

    if (
      hasDuplicateSubscriptionPayment(
        billingHistory,
        metadataExtra.razorpay_payment_id,
        metadataExtra.razorpay_order_id
      )
    ) {
      return true
    }

    if (metadataExtra.razorpay_payment_id) {
      billingHistory.unshift({
        id: `tx_${Date.now()}`,
        type: 'subscription',
        planTier: tier,
        planName: activePlan.name,
        amountINR: metadataExtra.amount_paid_inr || activePlan.priceINR,
        date: now.toISOString(),
        orderId: metadataExtra.razorpay_order_id,
        paymentId: metadataExtra.razorpay_payment_id,
        status: metadataExtra.transaction_status || 'paid',
        customerName: metadataExtra.customer_name || currentUserMeta.full_name || 'FileMind User',
        customerEmail: metadataExtra.customer_email || userData.user.email || '',
        customerPhone: metadataExtra.customer_phone || userData.user.phone || currentUserMeta.phone || '',
      })
    }

    const { skip_ledger_upsert: skipLedgerUpsert, ...cleanMetadataExtra } = metadataExtra
    const updatedAppMeta: Record<string, unknown> = {
      ...currentAppMeta,
      tier,
      plan_tier: tier,
      plan: tier,
      is_pro: true,
      paid_tier: tier,
      paid_renewal_date: renewalDate,
      plan_name: activePlan.name,
      plan_activated_at: now.toISOString(),
      plan_renewal_date: renewalDate,
      billing_history: billingHistory.slice(0, 50),
      ...cleanMetadataExtra,
    }

    // Strip any legacy client-writable entitlement keys from user_metadata
    const cleanedUserMeta = { ...currentUserMeta }
    delete cleanedUserMeta.tier
    delete cleanedUserMeta.plan_tier
    delete cleanedUserMeta.plan
    delete cleanedUserMeta.subscription
    delete cleanedUserMeta.is_pro
    delete cleanedUserMeta.manual_grant

    const { error: updateError } = await admin.auth.admin.updateUserById(userId, {
      app_metadata: updatedAppMeta,
      user_metadata: cleanedUserMeta,
    })

    if (updateError) {
      console.error('[promoteUserPlan] Metadata update failed:', updateError)
      return false
    }

    // Best-effort authoritative DB ledger write (if migration 15 is applied)
    try {
      await admin.from('user_subscriptions').upsert(
        {
          user_id: userId,
          tier,
          source: 'razorpay',
          additional_storage_bytes: Number(updatedAppMeta.additional_storage_bytes) || 0,
          activated_at: now.toISOString(),
          expires_at: renewalDate,
          updated_at: now.toISOString(),
        },
        { onConflict: 'user_id' }
      )
      if (!skipLedgerUpsert && metadataExtra.razorpay_payment_id) {
        await admin.from('verified_payments').upsert(
          {
            user_id: userId,
            razorpay_order_id: String(metadataExtra.razorpay_order_id || ''),
            razorpay_payment_id: String(metadataExtra.razorpay_payment_id),
            item_type: 'subscription',
            plan_tier: tier,
            amount_paise: Math.round((Number(metadataExtra.amount_paid_inr) || activePlan.priceINR) * 100),
            currency: 'INR',
            status: String(metadataExtra.transaction_status || 'paid'),
          },
          { onConflict: 'razorpay_payment_id' }
        )
      }
    } catch {}

    invalidateUserEntitlementsCache(userId)
    return true
  } catch (error) {
    console.error('[promoteUserPlan] Unexpected error:', error)
    return false
  }
}

export async function promoteUserToPro(userId: string, metadataExtra: Record<string, unknown> = {}) {
  return promoteUserPlan(userId, 'pro', metadataExtra)
}

export async function downgradeUserToFree(userId: string): Promise<boolean> {
  try {
    const admin = getSubscriptionAdminClient()
    const { data: userData, error: getUserError } = await admin.auth.admin.getUserById(userId)
    if (getUserError || !userData?.user) {
      console.error('[downgradeUserToFree] User lookup failed:', getUserError)
      return false
    }

    const currentAppMeta = (userData.user.app_metadata || {}) as Record<string, unknown>
    const currentUserMeta = (userData.user.user_metadata || {}) as Record<string, unknown>

    const updatedAppMeta = {
      ...currentAppMeta,
      tier: 'free',
      plan_tier: 'free',
      plan: 'free',
      is_pro: false,
      paid_tier: null,
      paid_renewal_date: null,
      manual_grant: null,
      plan_name: PLAN_CONFIGS.free.name,
      plan_downgraded_at: new Date().toISOString(),
      plan_renewal_date: null,
    }

    const cleanedUserMeta = { ...currentUserMeta }
    delete cleanedUserMeta.tier
    delete cleanedUserMeta.plan_tier
    delete cleanedUserMeta.plan
    delete cleanedUserMeta.subscription
    delete cleanedUserMeta.is_pro
    delete cleanedUserMeta.manual_grant

    const { error: updateError } = await admin.auth.admin.updateUserById(userId, {
      app_metadata: updatedAppMeta,
      user_metadata: cleanedUserMeta,
    })

    if (updateError) {
      console.error('[downgradeUserToFree] Update failed:', updateError)
      return false
    }

    try {
      await admin
        .from('admin_subscription_grants')
        .update({ status: 'revoked', revoked_at: new Date().toISOString() })
        .eq('user_id', userId)
        .eq('status', 'active')

      await admin.from('user_subscriptions').upsert(
        {
          user_id: userId,
          tier: 'free',
          source: 'free',
          expires_at: null,
          updated_at: new Date().toISOString(),
        },
        { onConflict: 'user_id' }
      )
    } catch {}

    invalidateUserEntitlementsCache(userId)
    return true
  } catch (error) {
    console.error('[downgradeUserToFree] Unexpected error:', error)
    return false
  }
}

export async function addStoragePackToUser(
  userId: string,
  packId: 'pack_1gb' | 'pack_5gb' | 'pack_10gb',
  metadataExtra: Record<string, unknown> = {}
): Promise<boolean> {
  const liveConfigs = await getLivePlanConfigs().catch(() => null)
  const activePacks = liveConfigs?.storagePacks || STORAGE_PACKS
  const pack = activePacks[packId] || STORAGE_PACKS[packId]
  if (!pack) {
    console.error('[addStoragePackToUser] Unknown pack ID:', packId)
    return false
  }

  try {
    const admin = getSubscriptionAdminClient()
    const { data: userData, error: getUserError } = await admin.auth.admin.getUserById(userId)
    if (getUserError || !userData?.user) {
      console.error('[addStoragePackToUser] User lookup failed:', getUserError)
      return false
    }

    const currentAppMeta = (userData.user.app_metadata || {}) as Record<string, unknown>
    const currentUserMeta = (userData.user.user_metadata || {}) as Record<string, unknown>
    const currentAdditional = Number(currentAppMeta.additional_storage_bytes) || 0

    const billingHistory = Array.isArray(currentAppMeta.billing_history)
      ? [...(currentAppMeta.billing_history as Array<Record<string, unknown>>)]
      : []

    const purchasedPacks = Array.isArray(currentAppMeta.purchased_storage_packs)
      ? [...(currentAppMeta.purchased_storage_packs as Array<Record<string, unknown>>)]
      : []

    if (
      hasDuplicateStoragePackPurchase(
        billingHistory,
        purchasedPacks,
        metadataExtra.razorpay_payment_id,
        metadataExtra.razorpay_order_id
      )
    ) {
      return true
    }

    const newAdditional = currentAdditional + pack.storageBytes

    const now = new Date().toISOString()
    purchasedPacks.push({
      packId: pack.id,
      packName: pack.name,
      storageBytes: pack.storageBytes,
      priceINR: pack.priceINR,
      purchasedAt: now,
      orderId: metadataExtra.razorpay_order_id,
      paymentId: metadataExtra.razorpay_payment_id,
    })

    billingHistory.unshift({
      id: `tx_${Date.now()}`,
      type: 'storage_pack',
      packId: pack.id,
      packName: pack.name,
      amountINR: metadataExtra.amount_paid_inr || pack.priceINR,
      date: now,
      orderId: metadataExtra.razorpay_order_id,
      paymentId: metadataExtra.razorpay_payment_id,
      status: metadataExtra.transaction_status || 'paid',
      customerName: metadataExtra.customer_name || currentUserMeta.full_name || 'FileMind User',
      customerEmail: metadataExtra.customer_email || userData.user.email || '',
      customerPhone: metadataExtra.customer_phone || userData.user.phone || currentUserMeta.phone || '',
    })

    const { skip_ledger_upsert: skipLedgerUpsert, ...cleanMetadataExtra } = metadataExtra
    const updatedAppMeta = {
      ...currentAppMeta,
      additional_storage_bytes: newAdditional,
      purchased_storage_packs: purchasedPacks,
      billing_history: billingHistory.slice(0, 50),
      ...cleanMetadataExtra,
    }

    const { error: updateError } = await admin.auth.admin.updateUserById(userId, {
      app_metadata: updatedAppMeta,
    })

    if (updateError) {
      console.error('[addStoragePackToUser] Metadata update failed:', updateError)
      return false
    }

    try {
      await admin.from('user_subscriptions').upsert(
        {
          user_id: userId,
          tier: getUserPlanTier({ app_metadata: updatedAppMeta }),
          additional_storage_bytes: newAdditional,
          updated_at: now,
        },
        { onConflict: 'user_id' }
      )
      if (!skipLedgerUpsert && metadataExtra.razorpay_payment_id) {
        await admin.from('verified_payments').upsert(
          {
            user_id: userId,
            razorpay_order_id: String(metadataExtra.razorpay_order_id || ''),
            razorpay_payment_id: String(metadataExtra.razorpay_payment_id),
            item_type: 'storage_pack',
            pack_id: pack.id,
            amount_paise: Math.round((Number(metadataExtra.amount_paid_inr) || pack.priceINR) * 100),
            currency: 'INR',
            status: String(metadataExtra.transaction_status || 'paid'),
          },
          { onConflict: 'razorpay_payment_id' }
        )
      }
    } catch {}

    invalidateUserEntitlementsCache(userId)
    return true
  } catch (error) {
    console.error('[addStoragePackToUser] Unexpected error:', error)
    return false
  }
}

export async function incrementUserAiUsage(userId: string): Promise<{ allowed: boolean; remaining: number }> {
  try {
    const admin = getSubscriptionAdminClient()
    const [{ data: userData, error: getUserError }, liveConfigs] = await Promise.all([
      admin.auth.admin.getUserById(userId),
      getLivePlanConfigs().catch(() => null),
    ])
    if (getUserError || !userData?.user) {
      return { allowed: false, remaining: 0 }
    }

    const appMeta = (userData.user.app_metadata || {}) as Record<string, unknown>
    const tier = await getServerUserTier(userData.user)
    const activePlans = liveConfigs?.plans || PLAN_CONFIGS
    const plan = activePlans[tier] || PLAN_CONFIGS[tier]

    if (appMeta.byok_configured || appMeta.byok_gemini_key) {
      return { allowed: true, remaining: 999999 }
    }

    if (!plan.hasAiFeatures) {
      return { allowed: false, remaining: 0 }
    }

    const currentMonthKey = new Date().toISOString().slice(0, 7)
    const aiUsageMeta = appMeta.ai_usage as { month?: string; count?: number } | undefined
    const currentUsage = aiUsageMeta?.month === currentMonthKey ? Number(aiUsageMeta.count) || 0 : 0

    if (currentUsage >= plan.monthlyAiAllowance) {
      return { allowed: false, remaining: 0 }
    }

    const nextCount = currentUsage + 1
    const nowIso = new Date().toISOString()
    await admin.auth.admin.updateUserById(userId, {
      app_metadata: {
        ...appMeta,
        ai_usage: {
          month: currentMonthKey,
          count: nextCount,
          last_used_at: nowIso,
        },
      },
    })

    try {
      await admin.from('user_subscriptions').upsert(
        {
          user_id: userId,
          tier,
          ai_usage_month: currentMonthKey,
          ai_usage_count: nextCount,
          updated_at: nowIso,
        },
        { onConflict: 'user_id' }
      )
    } catch {}

    return { allowed: true, remaining: plan.monthlyAiAllowance - nextCount }
  } catch (err) {
    console.error('[incrementUserAiUsage] Error:', err)
    return { allowed: false, remaining: 0 }
  }
}
