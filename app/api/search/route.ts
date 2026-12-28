import { after, NextRequest, NextResponse } from 'next/server'
import { createClient } from '@/lib/supabase/server'
import { executeHybridSearch, resolveUserLockedDocState } from '@/lib/search/hybrid-search'
import { verifyVaultAccess } from '@/lib/auth/vault-mfa'
import { getServerUserEntitlements } from '@/lib/subscription/plan-server'
import { reconcileUserAiQuota, reserveUserAiQuota } from '@/lib/ai/telemetry/quota'
import { createTelemetryRequestId } from '@/lib/ai/telemetry/recorder'
import { hasCachedQueryEmbedding } from '@/lib/ai/embeddings'
import { enforceRateLimit, rateLimitErrorResponse } from '@/lib/security/rate-limit'
import { getUserByokKey } from '@/lib/security/byok-store'
import {
  buildSearchResultCacheKey,
  getCachedSearchResult,
  setCachedSearchResult,
  type SearchApiMode,
} from '@/lib/search/search-cache'

export const dynamic = 'force-dynamic'

const MAX_QUERY_LENGTH = 500
const MAX_LIMIT = 50

function parseSearchMode(rawMode: string | null): SearchApiMode {
  if (rawMode === 'keyword') return 'keyword'
  if (rawMode === 'semantic') return 'semantic'
  return 'hybrid'
}

export async function GET(request: NextRequest) {
  try {
    const supabase = await createClient()

    const auth = await verifyVaultAccess(supabase, undefined, { fastClaims: true })
    if (!auth.authorized) {
      return NextResponse.json(
        { error: auth.error, code: auth.code, mfaRequired: auth.code === 'MFA_REQUIRED' },
        { status: auth.status }
      )
    }

    const user = auth.user!

    const rateLimit = await enforceRateLimit('search', 'user', user.id)
    if (!rateLimit.allowed) {
      return rateLimitErrorResponse(rateLimit)
    }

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

    const mode = parseSearchMode(searchParams.get('mode'))
    const limitParam = searchParams.get('limit')
    const parsedLimit = limitParam ? parseInt(limitParam, 10) : 20
    const limit =
      Number.isInteger(parsedLimit) && parsedLimit > 0 ? Math.min(parsedLimit, MAX_LIMIT) : 20
    const docIdParam = searchParams.get('documentId') || undefined

    // Fast cached path for keyword-only searches doesn't need to wait for entitlements
    if (mode === 'keyword') {
      const kwCacheKey = buildSearchResultCacheKey({
        userId: user.id,
        mode: 'keyword',
        query: trimmedQuery,
        documentId: docIdParam,
        limit,
        semanticEnabled: false,
      })
      const kwCached = getCachedSearchResult(kwCacheKey)
      if (kwCached) {
        return NextResponse.json({
          success: true,
          query: trimmedQuery,
          mode: 'keyword',
          cached: true,
          results: kwCached.results,
          semanticSearchGated: kwCached.semanticSearchGated,
          planTier: kwCached.planTier,
        })
      }

      const [results, lockedState, entitlements] = await Promise.all([
        executeHybridSearch(supabase, trimmedQuery, {
          limit,
          documentId: docIdParam,
          userId: user.id,
          enableSemantic: false,
        }),
        resolveUserLockedDocState(supabase, user.id).catch(() => ({
          disallowedIds: new Set<string>(),
          earliestLeaseExpiresAtMs: null,
          cachedAt: Date.now(),
        })),
        getServerUserEntitlements(user.id, user.user_metadata, false),
      ])

      const semanticSearchGated = !entitlements.hasAiFeatures
      setCachedSearchResult(kwCacheKey, {
        results,
        semanticSearchGated,
        planTier: entitlements.tier,
        earliestLeaseExpiresAtMs: lockedState.earliestLeaseExpiresAtMs,
      })

      return NextResponse.json({
        success: true,
        query: trimmedQuery,
        mode: 'keyword',
        cached: false,
        results,
        semanticSearchGated,
        planTier: entitlements.tier,
      })
    }

    const entitlements = await getServerUserEntitlements(user.id, user.user_metadata, false)

    const byokApiKey = await getUserByokKey(user.id)

    const requestedSemantic = entitlements.hasAiFeatures
    const cacheKey = buildSearchResultCacheKey({
      userId: user.id,
      mode,
      query: trimmedQuery,
      documentId: docIdParam,
      limit,
      semanticEnabled: requestedSemantic,
    })

    const cachedPayload = getCachedSearchResult(cacheKey)
    if (cachedPayload) {
      return NextResponse.json({
        success: true,
        query: trimmedQuery,
        mode,
        cached: true,
        results: cachedPayload.results,
        semanticSearchGated: cachedPayload.semanticSearchGated,
        planTier: cachedPayload.planTier,
      })
    }

    const isStrictFreeByok = !entitlements.isPaidPlan && Boolean(byokApiKey)
    let effectiveEnableSemantic = requestedSemantic
    let semanticQuotaBlocked = false
    const telemetryTotals = { tokens: 0, costUsd: 0 }
    const pendingTelemetry: Array<Promise<unknown>> = []
    let reservationId: string | null = null
    const requestId = createTelemetryRequestId()

    const queryEmbeddingAlreadyCached =
      effectiveEnableSemantic && hasCachedQueryEmbedding(trimmedQuery, byokApiKey)

    // Keyword-only searches and warm-vector cache hits require 0 external AI calls.
    // Enforce server-side quota reservation when an uncached embedding generation will run.
    if (effectiveEnableSemantic && !queryEmbeddingAlreadyCached) {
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

    const [results, lockedState] = await Promise.all([
      executeHybridSearch(supabase, trimmedQuery, {
        limit,
        documentId: docIdParam,
        userId: user.id,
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
              _deferTelemetry: true,
              _pendingTelemetry: pendingTelemetry,
            }
          : undefined,
      }),
      resolveUserLockedDocState(supabase, user.id).catch(() => ({
        disallowedIds: new Set<string>(),
        earliestLeaseExpiresAtMs: null,
        cachedAt: Date.now(),
      })),
    ])

    const semanticSearchGated = !entitlements.hasAiFeatures || semanticQuotaBlocked

    if (!semanticQuotaBlocked) {
      setCachedSearchResult(cacheKey, {
        results,
        semanticSearchGated,
        planTier: entitlements.tier,
        earliestLeaseExpiresAtMs: lockedState.earliestLeaseExpiresAtMs,
      })
    }

    // Flush deferred embedding telemetry and reconcile AI quota without blocking search response
    if (pendingTelemetry.length > 0 || reservationId || telemetryTotals.tokens > 0) {
      after(async () => {
        try {
          if (pendingTelemetry.length > 0) {
            await Promise.allSettled(pendingTelemetry)
          }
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
        } catch (bgErr) {
          console.warn('[Search] Deferred telemetry/quota settlement failed:', bgErr)
        }
      })
    }

    return NextResponse.json({
      success: true,
      query: trimmedQuery,
      mode,
      cached: false,
      results,
      semanticSearchGated,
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
