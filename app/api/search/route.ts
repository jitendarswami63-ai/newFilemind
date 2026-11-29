import { NextRequest, NextResponse } from 'next/server'
import { createClient } from '@/lib/supabase/server'
import { executeHybridSearch } from '@/lib/search/hybrid-search'
import { verifyVaultAccess } from '@/lib/auth/vault-mfa'
import { getServerUserEntitlements } from '@/lib/subscription/plan-server'
import { reconcileUserAiQuota, reserveUserAiQuota } from '@/lib/ai/telemetry/quota'
import { createTelemetryRequestId } from '@/lib/ai/telemetry/recorder'

export const dynamic = 'force-dynamic'

const MAX_QUERY_LENGTH = 500
const MAX_LIMIT = 50

export async function GET(request: NextRequest) {
  try {
    const supabase = await createClient()

    const auth = await verifyVaultAccess(supabase)
    if (!auth.authorized) {
      return NextResponse.json(
        { error: auth.error, code: auth.code, mfaRequired: auth.code === 'MFA_REQUIRED' },
        { status: auth.status }
      )
    }

    const user = auth.user!
    const entitlements = await getServerUserEntitlements(user.id, user.user_metadata, false)

    const searchParams = request.nextUrl.searchParams
    const rawQuery = searchParams.get('q')

    if (!rawQuery || rawQuery.trim().length === 0) {
      return NextResponse.json(
        { error: 'Search query is required' },
        { status: 400 }
      )
    }

    const trimmedQuery = rawQuery.trim()

    if (trimmedQuery.length > MAX_QUERY_LENGTH) {
      return NextResponse.json(
        { error: `Search query exceeds maximum length of ${MAX_QUERY_LENGTH} characters` },
        { status: 400 }
      )
    }

    const limitParam = searchParams.get('limit')
    const parsedLimit = limitParam ? parseInt(limitParam, 10) : 20
    const limit = Number.isInteger(parsedLimit) && parsedLimit > 0 ? Math.min(parsedLimit, MAX_LIMIT) : 20

    const docIdParam = searchParams.get('documentId') || undefined

    const byokApiKey =
      typeof user.app_metadata?.byok_gemini_key === 'string' && user.app_metadata.byok_gemini_key.trim()
        ? user.app_metadata.byok_gemini_key.trim()
        : undefined

    const isStrictFreeByok = !entitlements.isPaidPlan && Boolean(byokApiKey)
    let effectiveEnableSemantic = entitlements.hasAiFeatures
    let semanticQuotaBlocked = false
    const telemetryTotals = { tokens: 0, costUsd: 0 }
    let reservationId: string | null = null
    const requestId = createTelemetryRequestId()

    if (effectiveEnableSemantic) {
      const reservation = await reserveUserAiQuota({
        userId: user.id,
        requestId,
        feature: 'semantic_search_embedding',
        tier: entitlements.tier,
        estimatedTokens: 64,
        skipHardLimits: isStrictFreeByok,
      })

      if (!reservation.allowed) {
        effectiveEnableSemantic = false
        semanticQuotaBlocked = true
      } else {
        reservationId = reservation.reservationId
      }
    }

    let results
    try {
      results = await executeHybridSearch(supabase, trimmedQuery, {
        limit,
        documentId: docIdParam,
        enableSemantic: effectiveEnableSemantic,
        apiKey: byokApiKey,
        telemetry: effectiveEnableSemantic
          ? {
              requestId,
              userId: user.id,
              documentId: docIdParam || null,
              feature: 'semantic_search_embedding',
              triggerSource: 'search_api',
              billingTier: entitlements.tier,
              isByok: Boolean(byokApiKey),
              _totals: telemetryTotals,
            }
          : undefined,
      })
    } finally {
      if (reservationId || telemetryTotals.tokens > 0) {
        await reconcileUserAiQuota({
          reservationId,
          userId: user.id,
          actualTokens: telemetryTotals.tokens,
          actualCostUsd: telemetryTotals.costUsd,
          countRequest: telemetryTotals.tokens > 0,
          syncAskCounter: false,
          tier: entitlements.tier,
        })
      }
    }

    return NextResponse.json({
      success: true,
      query: trimmedQuery,
      results,
      semanticSearchGated: !entitlements.hasAiFeatures || semanticQuotaBlocked,
      planTier: entitlements.tier,
    })
  } catch (error: unknown) {
    console.error('[Search] Internal API error:', error)
    return NextResponse.json(
      { error: 'Search operation failed. Please try again.' },
      { status: 500 }
    )
  }
}
