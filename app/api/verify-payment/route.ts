import { NextResponse } from 'next/server'
import { createClient } from '@/lib/supabase/server'
import {
  promoteUserPlan,
  addStoragePackToUser,
  getSubscriptionAdminClient,
} from '@/lib/subscription/plan-server'
import { getRazorpayClient } from '@/lib/payments/razorpay'
import { PLAN_CONFIGS, STORAGE_PACKS } from '@/lib/subscription/plans'
import { getLivePlanConfigs } from '@/lib/subscription/dynamic-plans'
import { isSameOrigin } from '@/lib/validation/origin'
import { enforceRateLimit, rateLimitErrorResponse } from '@/lib/security/rate-limit'
import {
  verifyAndProvisionPayment,
  type PaymentClaimOutcome,
  type PaymentClaimRequest,
  type RazorpayOrderRecord,
  type RazorpayPaymentRecord,
} from '@/lib/payments/verify-payment-core'

export const dynamic = 'force-dynamic'

export async function POST(req: Request) {
  if (!isSameOrigin(req)) {
    return NextResponse.json({ error: 'Invalid origin' }, { status: 403 })
  }

  try {
    const supabase = await createClient()
    const {
      data: { user },
      error: authError,
    } = await supabase.auth.getUser()

    if (authError || !user) {
      return NextResponse.json(
        {
          error: 'Authentication required. Please sign in to verify your payment.',
          code: 'AUTH_REQUIRED',
        },
        { status: 401 }
      )
    }

    const rateLimit = await enforceRateLimit('payment_verify', 'user', user.id)
    if (!rateLimit.allowed) {
      return rateLimitErrorResponse(rateLimit)
    }

    const body = (await req.json().catch(() => ({}))) as Record<string, unknown>
    const secret = (process.env.RAZORPAY_KEY_SECRET || '').replace(/^["']|["']$/g, '').trim()
    const razorpay = getRazorpayClient()
    const admin = getSubscriptionAdminClient()

    const result = await verifyAndProvisionPayment(body, {
      secret,
      authenticatedUser: {
        id: user.id,
        email: user.email,
        phone: user.phone,
        user_metadata: user.user_metadata || {},
      },
      getAuthoritativePricePaise: async (itemType, planTier, packId) => {
        const liveConfig = await getLivePlanConfigs().catch(() => null)
        const activePlans = liveConfig?.plans || PLAN_CONFIGS
        const activePacks = liveConfig?.storagePacks || STORAGE_PACKS
        if (itemType === 'storage_pack' && packId && activePacks[packId]) {
          return Math.round(activePacks[packId].priceINR * 100)
        }
        if (itemType === 'subscription' && (planTier === 'pro' || planTier === 'elite')) {
          return Math.round(activePlans[planTier].priceINR * 100)
        }
        return 0
      },
      fetchOrder: async (orderId) => {
        const order = await razorpay.orders.fetch(orderId)
        return (order as unknown as RazorpayOrderRecord) || null
      },
      fetchPayment: async (paymentId) => {
        const payment = await razorpay.payments.fetch(paymentId)
        return (payment as unknown as RazorpayPaymentRecord) || null
      },
      claimPayment: async (claimReq: PaymentClaimRequest): Promise<PaymentClaimOutcome> => {
        const { data, error } = await admin.rpc('claim_verified_payment', {
          p_user_id: claimReq.userId,
          p_razorpay_order_id: claimReq.orderId,
          p_razorpay_payment_id: claimReq.paymentId,
          p_item_type: claimReq.itemType,
          p_plan_tier: claimReq.planTier,
          p_pack_id: claimReq.packId,
          p_amount_paise: claimReq.amountPaise,
          p_currency: claimReq.currency,
          p_gateway_status: claimReq.gatewayStatus,
        })

        if (error || !Array.isArray(data) || data.length !== 1) {
          throw new Error(error?.message || 'claim_verified_payment RPC returned unexpected response')
        }

        const row = data[0] as { outcome?: string; claim_token?: string | null; attempts?: number }
        if (row.outcome === 'claimed' && row.claim_token) {
          return {
            outcome: 'claimed',
            claimToken: String(row.claim_token),
            attempts: Number(row.attempts) || 1,
          }
        }
        if (row.outcome === 'already_completed') {
          return { outcome: 'already_completed' }
        }
        if (row.outcome === 'owner_mismatch') {
          return { outcome: 'owner_mismatch' }
        }
        return { outcome: 'in_progress' }
      },
      completePaymentClaim: async (paymentId, claimToken, gatewayStatus) => {
        const { data, error } = await admin.rpc('complete_verified_payment', {
          p_razorpay_payment_id: paymentId,
          p_claim_token: claimToken,
          p_gateway_status: gatewayStatus,
        })
        if (error) {
          console.error('[Razorpay Verify] complete_verified_payment error:', error)
          return false
        }
        return Boolean(data)
      },
      releasePaymentClaim: async (paymentId, claimToken, errorMessage) => {
        const { data, error } = await admin.rpc('release_verified_payment_claim', {
          p_razorpay_payment_id: paymentId,
          p_claim_token: claimToken,
          p_error: errorMessage,
        })
        if (error) {
          console.error('[Razorpay Verify] release_verified_payment_claim error:', error)
          return false
        }
        return Boolean(data)
      },
      provisionSubscription: promoteUserPlan,
      provisionStoragePack: addStoragePackToUser,
    })

    const response = NextResponse.json(result.body, { status: result.status })
    if (result.clearPlanCookie) {
      response.cookies.delete('filemind_plan')
      response.cookies.set('filemind_plan', '', { path: '/', expires: new Date(0) })
    }
    return response
  } catch (error: unknown) {
    console.error('[Razorpay Verify Error]:', error)
    return NextResponse.json(
      { error: 'Payment signature verification error' },
      { status: 500 }
    )
  }
}
