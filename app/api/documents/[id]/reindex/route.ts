import { NextRequest, NextResponse, after } from 'next/server'
import { createClient } from '@/lib/supabase/server'
import { getUserByokKey } from '@/lib/security/byok-store'
import { indexDocument } from '@/lib/ai/index-document'
import {
  DEFAULT_VERCEL_INDEXING_WALL_TIME_MS,
  LOCAL_INDEXING_WALL_TIME_MS,
  getIndexingCooldownRequirement,
  isFreeTierStorageDocument,
  isIndexingLockExpired,
} from '@/lib/ai/indexing-budget'
import { isSameOrigin } from '@/lib/validation/origin'
import { verifyVaultAccess } from '@/lib/auth/vault-mfa'
import { getServerUserEntitlements } from '@/lib/subscription/plan-server'
import { checkGlobalMonthlyBudget, reconcileUserAiQuota, reserveUserAiQuota } from '@/lib/ai/telemetry/quota'
import { invalidateUserSearchCache } from '@/lib/search/search-cache'

export const dynamic = 'force-dynamic'
export const maxDuration = 60

export async function POST(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  if (!isSameOrigin(request)) {
    return NextResponse.json({ error: 'Invalid origin' }, { status: 403 })
  }

  const { id } = await params
  const supabase = await createClient()

  const auth = await verifyVaultAccess(supabase)
  if (!auth.authorized || !auth.user) {
    return NextResponse.json(
      { error: auth.error || 'Unauthorized', code: auth.code, mfaRequired: auth.code === 'MFA_REQUIRED' },
      { status: auth.status }
    )
  }
  const user = auth.user

  const entitlements = await getServerUserEntitlements(user.id, user.user_metadata, false)
  if (!entitlements.hasAiFeatures) {
    return NextResponse.json(
      {
        error: 'Semantic AI reindexing requires Pro, Elite, or a configured Gemini BYOK key.',
        code: 'PLAN_UPGRADE_REQUIRED',
      },
      { status: 403 }
    )
  }

  const { data: doc, error: docError } = await supabase
    .from('documents')
    .select('id, status, embedding_status, embedding_locked_at, embedding_error, updated_at, tags, extracted_data')
    .eq('id', id)
    .eq('user_id', user.id)
    .single()

  if (docError || !doc) {
    return NextResponse.json({ error: 'Document not found' }, { status: 404 })
  }

  if (doc.status !== 'completed') {
    return NextResponse.json(
      { error: 'Document must be fully processed before it can be indexed' },
      { status: 400 }
    )
  }

  const isResume = request.nextUrl.searchParams.get('resume') === 'true'
  if (doc.embedding_status === 'processing' && !isIndexingLockExpired(doc.embedding_locked_at)) {
    return NextResponse.json({
      success: true,
      inProgress: true,
      message: 'Indexing wave is already running.',
    })
  }

  if (isResume) {
    if (doc.embedding_status === 'completed') {
      return NextResponse.json({ success: true, alreadyCompleted: true })
    }
    if (doc.embedding_status === 'processing' && !doc.embedding_locked_at && doc.updated_at) {
      const { needsRateCooldown } = getIndexingCooldownRequirement(doc.embedding_error)
      if (needsRateCooldown) {
        const cooldownElapsed = Date.now() - new Date(doc.updated_at).getTime()
        if (cooldownElapsed < 60_000) {
          return NextResponse.json({
            success: true,
            cooldownRemainingMs: 60_000 - cooldownElapsed,
          })
        }
      }
    }
  } else {
    // Manual retry: reset embedding_attempts/lock so acquire_document_indexing allows re-trying after 3 previous attempts
    const { getServiceRoleClient } = await import('@/lib/ai/service-role-worker')
    const adminClient = getServiceRoleClient()
    await adminClient
      .from('documents')
      .update({
        embedding_status: 'pending',
        embedding_attempts: 0,
        embedding_token: null,
        embedding_locked_at: null,
        embedding_error: null,
        updated_at: new Date().toISOString(),
      })
      .eq('id', id)
      .eq('user_id', user.id)
  }

  const byokApiKey = await getUserByokKey(user.id)
  const isStrictFreeByok = !entitlements.isPaidPlan && Boolean(byokApiKey)

  if (!byokApiKey) {
    const budget = await checkGlobalMonthlyBudget()
    if (!budget.allowed) {
      return NextResponse.json(
        {
          error: 'Semantic indexing is temporarily paused because the monthly AI budget limit has been reached. Text extraction and keyword search remain available.',
          code: 'MONTHLY_BUDGET_REACHED',
        },
        { status: 429 }
      )
    }
  }

  const reservation = await reserveUserAiQuota({
    userId: user.id,
    feature: 'semantic_indexing_embedding',
    tier: entitlements.tier,
    estimatedTokens: 0,
    skipHardLimits: isStrictFreeByok,
  })
  if (!reservation.allowed) {
    return NextResponse.json(
      {
        error: reservation.statusMessage || 'AI usage limit reached.',
        code: reservation.reasonCode || 'AI_LIMIT_EXCEEDED',
      },
      { status: 429 }
    )
  }
  await reconcileUserAiQuota({
    reservationId: reservation.reservationId,
    userId: user.id,
    actualTokens: 0,
    actualCostUsd: 0,
    countRequest: true,
    tier: entitlements.tier,
  })

  const waveMaxWallTimeMs =
    process.env.VERCEL === '1' ? DEFAULT_VERCEL_INDEXING_WALL_TIME_MS : LOCAL_INDEXING_WALL_TIME_MS

  const isFreeTierPlaceholder = isFreeTierStorageDocument({
    tags: doc.tags,
    extractedData: doc.extracted_data,
  })

  if (isFreeTierPlaceholder) {
    if (isResume) {
      return NextResponse.json({ success: true, skippedFreeTier: true })
    }
    const { getServiceRoleClient } = await import('@/lib/ai/service-role-worker')
    const { processUniversalFile } = await import('@/lib/files/processing-engine')
    const adminClient = getServiceRoleClient()
    await adminClient
      .from('documents')
      .update({
        status: 'pending',
        processing_stage: 'starting',
        processing_attempts: 0,
        processing_locked_at: null,
        processing_token: null,
        error_message: null,
        tags: [],
        extracted_data: {},
        embedding_status: 'pending',
        embedding_attempts: 0,
        embedding_token: null,
        embedding_locked_at: null,
        embedding_error: null,
        updated_at: new Date().toISOString(),
      })
      .eq('id', id)
      .eq('user_id', user.id)

    after(async () => {
      try {
        await processUniversalFile(id, undefined, byokApiKey, { isManualRetry: true })
      } catch (err) {
        console.error(`[DocumentIndex] Upgraded Free Tier processing error for doc ${id}:`, err)
      }
    })

    return NextResponse.json({
      success: true,
      message: 'Full AI extraction and semantic indexing scheduled.',
    })
  }

  after(async () => {
    try {
      await indexDocument(id, byokApiKey, {
        maxWallTimeMs: waveMaxWallTimeMs,
        triggerSource: isResume ? 'manual_reindex_resume' : 'manual_reindex',
        feature: 'semantic_indexing_embedding',
      })
    } catch (err) {
      console.error(`[DocumentIndex] Background reindex error for doc ${id}:`, err)
    }
  })

  invalidateUserSearchCache(user.id)
  return NextResponse.json({
    success: true,
    message: 'Document reindexing scheduled successfully',
  })
}
