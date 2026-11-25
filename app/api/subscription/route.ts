import { NextResponse } from 'next/server'
import { createClient } from '@/lib/supabase/server'
import {
  getServerUserEntitlements,
  getServerUserTier,
  downgradeUserToFree,
  getAuthoritativeBillingContext,
  getSubscriptionAdminClient,
} from '@/lib/subscription/plan-server'
import { PLAN_CONFIGS } from '@/lib/subscription/plans'
import { isSameOrigin } from '@/lib/validation/origin'

export const dynamic = 'force-dynamic'
export const revalidate = 0

export async function GET() {
  try {
    const supabase = await createClient()
    const {
      data: { user },
    } = await supabase.auth.getUser()

    if (!user) {
      const response = NextResponse.json({
        success: true,
        is_pro: false,
        is_elite: false,
        tier: 'free',
        plan: 'free',
        planName: 'Free Tier',
        entitlements: null,
        user_id: null,
      })
      response.cookies.delete('filemind_plan')
      response.cookies.set('filemind_plan', '', { path: '/', expires: new Date(0) })
      return response
    }

    const [tier, entitlements, billingContext] = await Promise.all([
      getServerUserTier(user),
      getServerUserEntitlements(user.id, null),
      getAuthoritativeBillingContext(user.id),
    ])

    const response = NextResponse.json({
      success: true,
      is_pro: tier === 'pro' || tier === 'elite',
      is_elite: tier === 'elite',
      tier,
      plan: tier,
      planName: PLAN_CONFIGS[tier]?.name || 'Free Tier',
      user_id: user.id,
      email: user.email,
      entitlements,
      billing_history: billingContext.billingHistory,
      purchased_storage_packs: billingContext.purchasedStoragePacks,
      byok_configured: billingContext.byokConfigured,
      renewal_date: entitlements.renewalDate,
      activated_at: entitlements.activatedAt,
    })

    response.cookies.delete('filemind_plan')
    response.cookies.set('filemind_plan', '', { path: '/', expires: new Date(0) })

    return response
  } catch (error: unknown) {
    console.error('[Subscription API GET Error]:', error)
    return NextResponse.json(
      { error: 'Error checking subscription status' },
      { status: 500 }
    )
  }
}

export async function POST(req: Request) {
  if (!isSameOrigin(req)) {
    return NextResponse.json({ error: 'Invalid origin' }, { status: 403 })
  }

  try {
    const supabase = await createClient()
    const {
      data: { user },
    } = await supabase.auth.getUser()

    if (!user) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
    }

    const body = await req.json().catch(() => ({}))
    const { action } = body

    if (action === 'downgrade_to_free') {
      const success = await downgradeUserToFree(user.id)
      if (!success) {
        return NextResponse.json({ error: 'Failed to downgrade plan' }, { status: 500 })
      }
      return NextResponse.json({
        success: true,
        message: 'Successfully switched to Free Tier. All your existing documents are safely preserved.',
      })
    }

    if (action === 'save_byok') {
      const { apiKey } = body
      if (typeof apiKey !== 'string' || apiKey.trim().length < 10 || apiKey.trim().length > 200) {
        return NextResponse.json({ error: 'Invalid Gemini API key provided' }, { status: 400 })
      }

      const admin = getSubscriptionAdminClient()
      const { data: freshUser } = await admin.auth.admin.getUserById(user.id)
      const currentAppMeta = (freshUser?.user?.app_metadata || {}) as Record<string, unknown>

      await admin.auth.admin.updateUserById(user.id, {
        app_metadata: {
          ...currentAppMeta,
          byok_gemini_key: apiKey.trim(),
          byok_configured: true,
          byok_updated_at: new Date().toISOString(),
        },
      })

      return NextResponse.json({
        success: true,
        message: 'Gemini BYOK key configured securely for your account.',
      })
    }

    if (action === 'remove_byok') {
      const admin = getSubscriptionAdminClient()
      const { data: freshUser } = await admin.auth.admin.getUserById(user.id)
      const currentAppMeta = (freshUser?.user?.app_metadata || {}) as Record<string, unknown>
      const updatedAppMeta = { ...currentAppMeta }
      delete updatedAppMeta.byok_gemini_key
      delete updatedAppMeta.byok_configured
      delete updatedAppMeta.byok_updated_at

      const currentUserMeta = (freshUser?.user?.user_metadata || {}) as Record<string, unknown>
      const cleanedUserMeta = { ...currentUserMeta }
      delete cleanedUserMeta.byok_gemini_key
      delete cleanedUserMeta.byok_updated_at

      await admin.auth.admin.updateUserById(user.id, {
        app_metadata: updatedAppMeta,
        user_metadata: cleanedUserMeta,
      })

      return NextResponse.json({
        success: true,
        message: 'BYOK Gemini key removed.',
      })
    }

    return NextResponse.json({ error: 'Unknown action' }, { status: 400 })
  } catch (error: unknown) {
    console.error('[Subscription API POST Error]:', error)
    return NextResponse.json(
      { error: 'Failed to update subscription' },
      { status: 500 }
    )
  }
}
