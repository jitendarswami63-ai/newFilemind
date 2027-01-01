import { NextResponse } from 'next/server'
import crypto from 'node:crypto'
import { findNextRecoverableDocument, getServiceRoleClient } from '@/lib/ai/service-role-worker'
import { indexDocument } from '@/lib/ai/index-document'
import {
  STALE_INDEXING_LOCK_MS,
  getIndexingCooldownRequirement,
  isFreeTierStorageDocument,
} from '@/lib/ai/indexing-budget'
import { processUniversalFile } from '@/lib/files/processing-engine'
import { getUserByokKey } from '@/lib/security/byok-store'
import { checkGlobalMonthlyBudget } from '@/lib/ai/telemetry/quota'

export const maxDuration = 60
export const dynamic = 'force-dynamic'

export async function POST(request: Request) {
  return handleCronWorker(request)
}

export async function GET(request: Request) {

  return handleCronWorker(request)
}

async function handleCronWorker(request: Request) {
  const startTime = Date.now()

  const authHeader = request.headers.get('authorization')
  const cronSecretHeader = request.headers.get('x-cron-secret')
  const configuredCronSecret = process.env.CRON_SECRET

  if (!configuredCronSecret) {
    return NextResponse.json(
      { error: 'CRON_SECRET is not configured on the server' },
      { status: 500 }
    )
  }

  const bearerToken = authHeader?.startsWith('Bearer ') ? authHeader.slice(7).trim() : null
  const providedSecret = bearerToken || cronSecretHeader || ''

  const expectedBuf = Buffer.from(configuredCronSecret, 'utf8')
  const providedBuf = Buffer.from(providedSecret, 'utf8')
  const isAuthorized =
    expectedBuf.length === providedBuf.length &&
    crypto.timingSafeEqual(expectedBuf, providedBuf)

  if (!isAuthorized) {
    return NextResponse.json(
      { error: 'Unauthorized: valid CRON_SECRET required' },
      { status: 401 }
    )
  }

  const MAX_BATCH_DOCUMENTS = 3
  const results: Array<{ documentId: string; success: boolean; durationMs: number }> = []

  const serviceClient = getServiceRoleClient()

  for (let i = 0; i < MAX_BATCH_DOCUMENTS; i++) {

    if (Date.now() - startTime > 45_000) {
      console.log(`[CronWorker] Approaching execution deadline (45s), ending batch early after ${results.length} items`)
      break
    }

    try {
      const { data: claimedDocs, error: claimError } = await serviceClient.rpc(
        'claim_next_system_pending_document'
      )

      const claimedDoc =
        !claimError && Array.isArray(claimedDocs) && claimedDocs.length > 0
          ? claimedDocs[0]
          : !claimError
            ? claimedDocs
            : null

      if (!claimedDoc || !claimedDoc.document_id) {
        if (claimError) {
          console.error('[CronWorker] Error invoking claim_next_system_pending_document:', claimError)
        }
        const recoverable = await findNextRecoverableDocument()
        if (!recoverable) {
          break
        }
        const docStartTime = Date.now()
        console.log(`[CronWorker] Reclaiming recoverable document ${recoverable.id} for user ${recoverable.user_id}`)
        const processed = await processUniversalFile(recoverable.id)
        results.push({
          documentId: recoverable.id,
          success: processed,
          durationMs: Date.now() - docStartTime,
        })
        continue
      }

      const docStartTime = Date.now()
      console.log(`[CronWorker] Claimed document ${claimedDoc.document_id} for user ${claimedDoc.user_id}`)

      const processed = await processUniversalFile(claimedDoc.document_id, claimedDoc.processing_token)
      results.push({
        documentId: claimedDoc.document_id,
        success: processed,
        durationMs: Date.now() - docStartTime,
      })
    } catch (docErr) {
      console.error('[CronWorker] Error processing claimed document:', docErr)
    }
  }

  // Resume up to 1 cooled-down or stale-locked embedding wave if execution budget remains.
  if (Date.now() - startTime < 35_000) {
    try {
      const threeSecAgoIso = new Date(Date.now() - 3_000).toISOString()
      const staleLockIso = new Date(Date.now() - STALE_INDEXING_LOCK_MS).toISOString()

      const { data: stalledEmbeddings } = await serviceClient
        .from('documents')
        .select('id, user_id, embedding_status, embedding_locked_at, embedding_error, updated_at, tags, extracted_data')
        .eq('status', 'completed')
        .in('embedding_status', ['pending', 'processing'])
        .or(`embedding_locked_at.is.null,embedding_locked_at.lt.${staleLockIso}`)
        .lt('updated_at', threeSecAgoIso)
        .order('updated_at', { ascending: true })
        .limit(25)

      const nowMs = Date.now()
      const targetDoc = (stalledEmbeddings || []).find((row) => {
        if (isFreeTierStorageDocument({ tags: row.tags, extractedData: row.extracted_data })) {
          return false
        }
        if (row.embedding_status === 'pending') return true
        const { needsRateCooldown, requiredGapMs } = getIndexingCooldownRequirement(row.embedding_error)
        if (!needsRateCooldown) return true
        return row.updated_at ? nowMs - new Date(row.updated_at).getTime() >= requiredGapMs : true
      })
      if (targetDoc?.id) {
        const waveStartTime = Date.now()
        const ownerByok = await getUserByokKey(targetDoc.user_id)

        if (!ownerByok) {
          const budget = await checkGlobalMonthlyBudget()
          if (!budget.allowed) {
            console.warn('[CronWorker] Skipping embedding resume: monthly AI budget reached.')
            return NextResponse.json({
              success: true,
              budgetPaused: true,
              processedCount: results.length,
              totalDurationMs: Date.now() - startTime,
              results,
            })
          }
        }

        const remainingBudgetMs = Math.max(10_000, 45_000 - (Date.now() - startTime))
        const indexed = await indexDocument(targetDoc.id, ownerByok, {
          maxWallTimeMs: remainingBudgetMs,
        })
        results.push({
          documentId: targetDoc.id,
          success: indexed,
          durationMs: Date.now() - waveStartTime,
        })
      }
    } catch (embedResumeErr) {
      console.error('[CronWorker] Error resuming stalled embedding wave:', embedResumeErr)
    }
  }

  const totalDurationMs = Date.now() - startTime

  return NextResponse.json({
    success: true,
    processedCount: results.length,
    totalDurationMs,
    results,
    emptyQueue: results.length < MAX_BATCH_DOCUMENTS,
  })
}
