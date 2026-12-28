import crypto from 'node:crypto'

export interface RazorpayOrderRecord {
  id?: string
  amount?: number | string
  currency?: string
  notes?: Record<string, string | number | null | undefined> | null
}

export interface RazorpayPaymentRecord {
  id?: string
  order_id?: string | null
  amount?: number | string
  currency?: string
  status?: string
  captured?: boolean
  method?: string
}

export interface PaymentClaimRequest {
  userId: string
  orderId: string
  paymentId: string
  itemType: 'subscription' | 'storage_pack'
  planTier: 'pro' | 'elite' | null
  packId: 'pack_1gb' | 'pack_5gb' | 'pack_10gb' | null
  amountPaise: number
  currency: 'INR'
  gatewayStatus: 'captured'
}

export type PaymentClaimOutcome =
  | { outcome: 'claimed'; claimToken: string; attempts: number }
  | { outcome: 'already_completed' }
  | { outcome: 'in_progress' }
  | { outcome: 'owner_mismatch' }

export interface VerifyPaymentDependencies {
  secret: string
  authenticatedUser: {
    id: string
    email?: string | null
    phone?: string | null
    user_metadata?: Record<string, unknown> | null
  }
  getAuthoritativePricePaise: (
    itemType: 'subscription' | 'storage_pack',
    planTier: 'pro' | 'elite' | null,
    packId: string | null
  ) => Promise<number>
  fetchOrder: (orderId: string) => Promise<RazorpayOrderRecord | null>
  fetchPayment: (paymentId: string) => Promise<RazorpayPaymentRecord | null>
  claimPayment: (req: PaymentClaimRequest) => Promise<PaymentClaimOutcome>
  completePaymentClaim: (paymentId: string, claimToken: string, gatewayStatus: string) => Promise<boolean>
  releasePaymentClaim: (paymentId: string, claimToken: string, errorMessage: string) => Promise<boolean>
  provisionSubscription: (
    userId: string,
    tier: 'pro' | 'elite',
    metadataExtra: Record<string, unknown>
  ) => Promise<boolean>
  provisionStoragePack: (
    userId: string,
    packId: 'pack_1gb' | 'pack_5gb' | 'pack_10gb',
    metadataExtra: Record<string, unknown>
  ) => Promise<boolean>
}

export interface VerifyPaymentResult {
  status: number
  clearPlanCookie?: boolean
  body: Record<string, unknown>
}

export function verifyRazorpaySignature(
  orderId: string,
  paymentId: string,
  signature: string,
  secret: string
): boolean {
  if (!orderId || !paymentId || !signature || !secret) {
    return false
  }
  const payload = `${orderId}|${paymentId}`
  const expectedSignature = crypto
    .createHmac('sha256', secret)
    .update(payload)
    .digest('hex')

  const expectedBuf = Buffer.from(expectedSignature, 'utf8')
  const providedBuf = Buffer.from(signature, 'utf8')
  return (
    expectedBuf.length === providedBuf.length &&
    crypto.timingSafeEqual(expectedBuf, providedBuf)
  )
}

export function isCapturedRazorpayPayment(
  payment: RazorpayPaymentRecord | null | undefined
): boolean {
  return Boolean(
    payment &&
      payment.status === 'captured' &&
      payment.captured === true
  )
}

function toTrimmedId(value: unknown): string {
  return typeof value === 'string' ? value.trim() : ''
}

export function hasDuplicateSubscriptionPayment(
  billingHistory: ReadonlyArray<Record<string, unknown>>,
  paymentId: unknown,
  orderId?: unknown
): boolean {
  const targetPaymentId = toTrimmedId(paymentId)
  const targetOrderId = toTrimmedId(orderId)
  if (!targetPaymentId && !targetOrderId) {
    return false
  }
  return billingHistory.some((entry) => {
    const entryPaymentId = toTrimmedId(entry?.paymentId)
    const entryOrderId = toTrimmedId(entry?.orderId)
    if (targetPaymentId && entryPaymentId && entryPaymentId === targetPaymentId) {
      return true
    }
    if (targetOrderId && entryOrderId && entryOrderId === targetOrderId) {
      return true
    }
    return false
  })
}

export function hasDuplicateStoragePackPurchase(
  billingHistory: ReadonlyArray<Record<string, unknown>>,
  purchasedStoragePacks: ReadonlyArray<Record<string, unknown>>,
  paymentId: unknown,
  orderId?: unknown
): boolean {
  return (
    hasDuplicateSubscriptionPayment(billingHistory, paymentId, orderId) ||
    hasDuplicateSubscriptionPayment(purchasedStoragePacks, paymentId, orderId)
  )
}

export async function verifyAndProvisionPayment(
  rawBody: Record<string, unknown>,
  deps: VerifyPaymentDependencies
): Promise<VerifyPaymentResult> {
  const orderId =
    typeof rawBody.razorpay_order_id === 'string'
      ? rawBody.razorpay_order_id.trim()
      : typeof rawBody.order_id === 'string'
        ? rawBody.order_id.trim()
        : ''
  const paymentId =
    typeof rawBody.razorpay_payment_id === 'string'
      ? rawBody.razorpay_payment_id.trim()
      : typeof rawBody.payment_id === 'string'
        ? rawBody.payment_id.trim()
        : ''
  const signature =
    typeof rawBody.razorpay_signature === 'string'
      ? rawBody.razorpay_signature.trim()
      : typeof rawBody.signature === 'string'
        ? rawBody.signature.trim()
        : ''

  if (!orderId || !paymentId || !signature) {
    return {
      status: 400,
      body: { error: 'Missing required parameters: order_id, payment_id, signature' },
    }
  }

  if (!deps.secret) {
    return {
      status: 500,
      body: { error: 'Server configuration error: missing Razorpay secret' },
    }
  }

  if (!verifyRazorpaySignature(orderId, paymentId, signature, deps.secret)) {
    return {
      status: 400,
      body: { success: false, error: 'Cryptographic payment signature mismatch' },
    }
  }

  const [order, payment] = await Promise.all([
    deps.fetchOrder(orderId).catch(() => null),
    deps.fetchPayment(paymentId).catch(() => null),
  ])

  if (!order) {
    return {
      status: 404,
      body: { error: 'Order record not found on payment gateway' },
    }
  }

  if (!payment) {
    return {
      status: 404,
      body: { error: 'Payment record not found on payment gateway' },
    }
  }

  if (payment.order_id && payment.order_id !== orderId) {
    return {
      status: 400,
      body: { error: 'Payment ID does not correspond to the specified Order ID' },
    }
  }

  if (!isCapturedRazorpayPayment(payment)) {
    const paymentStatus = String(payment.status || 'unknown')
    const isPendingAuthorization = paymentStatus === 'authorized' || paymentStatus === 'created'
    return {
      status: isPendingAuthorization ? 409 : 400,
      body: {
        success: false,
        code: 'PAYMENT_NOT_CAPTURED',
        pending: isPendingAuthorization,
        paymentStatus,
        error: isPendingAuthorization
          ? 'Payment has not been captured yet. Entitlements will only activate after Razorpay confirms capture.'
          : `Payment cannot be processed. Gateway status: ${paymentStatus}`,
      },
    }
  }

  const authenticatedUserId = deps.authenticatedUser.id
  const orderNotes = (order.notes || {}) as Record<string, string | number | null | undefined>
  if (!orderNotes.userId || String(orderNotes.userId) !== authenticatedUserId) {
    return {
      status: 403,
      body: { error: 'Payment order does not belong to the authenticated user' },
    }
  }

  if (
    String(order.currency || '').toUpperCase() !== 'INR' ||
    String(payment.currency || '').toUpperCase() !== 'INR'
  ) {
    return {
      status: 400,
      body: { error: 'Invalid payment currency mismatch' },
    }
  }

  const paidAmountPaise = Number(payment.amount)
  const orderAmountPaise = Number(order.amount)
  if (
    !Number.isFinite(paidAmountPaise) ||
    !Number.isFinite(orderAmountPaise) ||
    paidAmountPaise < orderAmountPaise
  ) {
    return {
      status: 400,
      body: { error: 'Paid amount is less than the order amount' },
    }
  }

  const itemType = String(orderNotes.type || '').trim()
  const rawPlanTier = orderNotes.planTier ? String(orderNotes.planTier).trim().toLowerCase() : ''
  const rawPackId = orderNotes.packId ? String(orderNotes.packId).trim().toLowerCase() : ''

  let normalizedItemType: 'subscription' | 'storage_pack'
  let planTier: 'pro' | 'elite' | null = null
  let packId: 'pack_1gb' | 'pack_5gb' | 'pack_10gb' | null = null

  if (
    itemType === 'storage_pack' &&
    (rawPackId === 'pack_1gb' || rawPackId === 'pack_5gb' || rawPackId === 'pack_10gb')
  ) {
    normalizedItemType = 'storage_pack'
    packId = rawPackId
  } else if (itemType === 'subscription' && (rawPlanTier === 'pro' || rawPlanTier === 'elite')) {
    normalizedItemType = 'subscription'
    planTier = rawPlanTier
  } else {
    return {
      status: 400,
      body: { error: 'Unrecognized or untrusted order item specification' },
    }
  }

  const expectedAmountPaise = await deps.getAuthoritativePricePaise(
    normalizedItemType,
    planTier,
    packId
  )

  if (expectedAmountPaise < 100 || paidAmountPaise < expectedAmountPaise) {
    return {
      status: 400,
      body: {
        error: 'Payment amount does not satisfy the authoritative price for this item.',
        expectedAmountPaise,
        paidAmountPaise,
      },
    }
  }

  let claim: PaymentClaimOutcome
  try {
    claim = await deps.claimPayment({
      userId: authenticatedUserId,
      orderId,
      paymentId,
      itemType: normalizedItemType,
      planTier,
      packId,
      amountPaise: paidAmountPaise,
      currency: 'INR',
      gatewayStatus: 'captured',
    })
  } catch (claimErr) {
    console.error('[PaymentIdempotency] Atomic claim failed:', claimErr)
    return {
      status: 503,
      body: {
        success: false,
        code: 'PAYMENT_IDEMPOTENCY_UNAVAILABLE',
        error: 'Unable to verify payment processing lock. Please retry shortly.',
      },
    }
  }

  if (claim.outcome === 'owner_mismatch') {
    return {
      status: 403,
      body: { error: 'Payment order does not belong to the authenticated user' },
    }
  }

  if (claim.outcome === 'already_completed') {
    return {
      status: 200,
      clearPlanCookie: true,
      body: {
        success: true,
        message: 'Payment verified and confirmed successfully (already processed)',
        itemType: normalizedItemType,
        planTier: normalizedItemType === 'subscription' ? planTier : undefined,
        packId: normalizedItemType === 'storage_pack' ? packId : undefined,
        order_id: orderId,
        payment_id: paymentId,
        alreadyProcessed: true,
      },
    }
  }

  if (claim.outcome === 'in_progress') {
    return {
      status: 409,
      body: {
        success: false,
        code: 'PAYMENT_ALREADY_PROCESSING',
        error: 'This payment is currently being processed. Please wait a moment and check your account.',
      },
    }
  }

  const userMeta = deps.authenticatedUser.user_metadata || {}
  const registeredName = String(
    userMeta.full_name || userMeta.name || orderNotes.customerName || 'FileMind User'
  ).trim()
  const registeredEmail = deps.authenticatedUser.email || String(orderNotes.customerEmail || '')
  const registeredPhone = String(
    deps.authenticatedUser.phone || userMeta.phone || orderNotes.customerPhone || ''
  ).trim()

  const metadataExtra = {
    razorpay_order_id: orderId,
    razorpay_payment_id: paymentId,
    transaction_status: 'captured',
    customer_name: registeredName,
    customer_email: registeredEmail,
    customer_phone: registeredPhone,
    payment_method: payment.method || 'online',
    amount_paid_inr: paidAmountPaise / 100,
    skip_ledger_upsert: true,
  }

  try {
    const provisioned =
      normalizedItemType === 'storage_pack' && packId
        ? await deps.provisionStoragePack(authenticatedUserId, packId, metadataExtra)
        : planTier
          ? await deps.provisionSubscription(authenticatedUserId, planTier, metadataExtra)
          : false

    if (!provisioned) {
      await deps
        .releasePaymentClaim(paymentId, claim.claimToken, 'Entitlement provisioning returned false')
        .catch(() => {})
      return {
        status: 500,
        body: {
          success: false,
          code: 'PROVISIONING_FAILED',
          error:
            normalizedItemType === 'storage_pack'
              ? 'Failed to provision storage pack. Please retry verification.'
              : 'Failed to activate subscription plan. Please retry verification.',
        },
      }
    }

    const completed = await deps.completePaymentClaim(paymentId, claim.claimToken, 'captured')
    if (!completed) {
      console.error('[PaymentIdempotency] Failed to finalize claim after provisioning:', paymentId)
      return {
        status: 500,
        body: {
          success: false,
          code: 'PROVISIONING_FINALIZE_FAILED',
          error: 'Entitlement applied, but failed to finalize payment record. Please refresh or retry.',
        },
      }
    }

    return {
      status: 200,
      clearPlanCookie: true,
      body: {
        success: true,
        message: 'Payment verified and confirmed successfully',
        itemType: normalizedItemType,
        planTier: normalizedItemType === 'subscription' ? planTier : undefined,
        packId: normalizedItemType === 'storage_pack' ? packId : undefined,
        order_id: orderId,
        payment_id: paymentId,
        transaction_status: 'captured',
        customer_email: registeredEmail,
      },
    }
  } catch (provErr) {
    const message = provErr instanceof Error ? provErr.message : 'Unexpected provisioning error'
    await deps.releasePaymentClaim(paymentId, claim.claimToken, message).catch(() => {})
    return {
      status: 500,
      body: {
        success: false,
        code: 'PROVISIONING_FAILED',
        error: 'Payment captured but entitlement provisioning failed. Safe to retry verification.',
      },
    }
  }
}
