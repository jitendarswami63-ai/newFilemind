import 'server-only'
import {
  getAuthoritativeDocument,
  getDocumentPages,
  acquireIndexingLock,
  getEmbeddedChunkCheckpoints,
  saveEmbeddedChunkWave,
  pauseIndexingForCooldown,
  completeCheckpointedIndexing,
  markIndexingFailed,
  getServiceRoleClient,
  ChunkInsertPayload,
} from './service-role-worker'
import { chunkDocumentPages, scopeContentHashToModel, validateChunksIntegrity, estimateChunkTokens } from './chunker'
import {
  EMBEDDING_MODEL,
  embedChunksConcurrently,
  hasGeminiEmbeddingFallback,
  isNvidiaEmbeddingUnavailableError,
  isPerMinuteTokenRateLimitError,
  isQuotaExhaustedError,
  markNvidiaEmbeddingsDegraded,
  resolveEffectiveEmbeddingProvider,
  validateEmbeddingVector,
  type EmbeddingProvider,
} from './embeddings'
import { getNvidiaEmbeddingModelName } from './providers/provider-utils'

import {
  classifyEmbeddingFailure,
  planTokenBudgetedBatches,
  selectNextBatchSize,
} from './embedding-scheduler'
import {
  DEFAULT_VERCEL_INDEXING_WALL_TIME_MS,
  LOCAL_INDEXING_WALL_TIME_MS,
} from './indexing-budget'
import { broadcastJobStatusChange } from './telemetry/recorder'
import { checkGlobalMonthlyBudget, reconcileUserAiQuota } from './telemetry/quota'
import { getServerUserTier } from '@/lib/subscription/plan-server'
import { invalidateUserSearchCache } from '@/lib/search/search-cache'
import { getUserByokKey } from '@/lib/security/byok-store'
import type { BillingTier, TelemetryContext } from './providers/types'

function parseBoundedIntEnv(name: string, fallback: number, min: number, max: number): number {
  const raw = process.env[name]
  if (!raw) return fallback
  const parsed = Number.parseInt(raw, 10)
  if (!Number.isFinite(parsed)) return fallback
  return Math.min(max, Math.max(min, parsed))
}

const GEMINI_WAVE_TOKEN_BUDGET = parseBoundedIntEnv('GEMINI_WAVE_TOKEN_BUDGET', 400_000, 10_000, 900_000)
const NVIDIA_WAVE_TOKEN_BUDGET = 2_500_000
const GEMINI_MICRO_BATCH_CHUNKS = parseBoundedIntEnv('GEMINI_MICRO_BATCH_CHUNKS', 50, 5, 100)
const GEMINI_MICRO_BATCH_TOKENS = parseBoundedIntEnv('GEMINI_MICRO_BATCH_TOKENS', 50_000, 4_000, 150_000)
const NVIDIA_MICRO_BATCH_CHUNKS = 100
const NVIDIA_MICRO_BATCH_TOKENS = 150_000
const DEFAULT_WAVE_WALL_TIME_MS =
  process.env.VERCEL === '1'
    ? DEFAULT_VERCEL_INDEXING_WALL_TIME_MS
    : LOCAL_INDEXING_WALL_TIME_MS

// Lazy embedding cap for large PDFs: keeps 100% of pages searchable via PostgreSQL FTS (₹0),
// and auto-embeds up to 120 chunks (~200 pages) on paid Gemini unless explicitly opted into full indexing.
const AUTO_EMBED_MAX_CHUNKS = parseBoundedIntEnv('AUTO_EMBED_MAX_CHUNKS', 120, 20, 2_000)

export async function indexDocument(
  documentId: string,
  apiKeyOverride?: string,
  options?: { maxWallTimeMs?: number; triggerSource?: string; feature?: string; fullIndex?: boolean }
): Promise<boolean> {
  const waveStartedAt = Date.now()
  const activeResolved = resolveEffectiveEmbeddingProvider(apiKeyOverride)
  let activeProvider: EmbeddingProvider = activeResolved.provider
  const isNvidiaInitial = activeProvider === 'nvidia'
  const defaultWallTimeMs = isNvidiaInitial
    ? process.env.VERCEL === '1'
      ? DEFAULT_VERCEL_INDEXING_WALL_TIME_MS
      : LOCAL_INDEXING_WALL_TIME_MS
    : DEFAULT_WAVE_WALL_TIME_MS
  const maxWallTimeMs = options?.maxWallTimeMs ?? defaultWallTimeMs

  const doc = await getAuthoritativeDocument(documentId)
  if (!doc) {
    console.warn(`[DocumentIndex] docId=${documentId} stage=lookup attempt=0 status=not_found`)
    return false
  }

  if (doc.status !== 'completed') {
    console.warn(
      `[DocumentIndex] docId=${documentId} stage=precondition attempt=0 status=aborted reason=phase1a_not_completed current_status=${doc.status}`
    )
    return false
  }

  const authoritativeUserId = doc.user_id
  console.log(`[DocumentIndex] docId=${documentId} stage=lookup attempt=0 status=eligible`)

  const token = await acquireIndexingLock(documentId, authoritativeUserId)
  if (!token) {
    console.log(`[DocumentIndex] docId=${documentId} stage=acquire attempt=0 status=lock_denied_or_active`)
    return false
  }

  console.log(`[DocumentIndex] docId=${documentId} stage=acquire attempt=1 status=acquired`)

  let ownerTier: BillingTier = 'free'
  try {
    ownerTier = await getServerUserTier({ id: authoritativeUserId })
  } catch {}

  const featureName = options?.feature || 'semantic_indexing_embedding'
  const triggerSource = options?.triggerSource || (isNvidiaInitial ? 'indexing_worker' : 'indexing_wave')
  const telemetryTotals = { tokens: 0, costUsd: 0 }

  await broadcastJobStatusChange({
    documentId,
    userId: authoritativeUserId,
    feature: featureName,
    status: 'indexing_started',
    detail: `provider=${activeProvider}`,
  })

  let completedCount = 0
  let totalChunksCount = 0

  try {
    console.log(`[DocumentIndex] docId=${documentId} stage=read_pages attempt=1 status=started`)
    const pages = await getDocumentPages(documentId)

    if (!pages || pages.length === 0) {
      throw new Error('No extracted page text found for document')
    }

    console.log(`[DocumentIndex] docId=${documentId} stage=read_pages attempt=1 status=completed count=${pages.length}`)

    console.log(`[DocumentIndex] docId=${documentId} stage=chunking attempt=1 status=started`)
    const chunks = chunkDocumentPages(
      documentId,
      pages.map((p) => ({
        page_number: p.page_number,
        original_page_index: p.original_page_index ?? Math.max(0, p.page_number - 1),
        extraction_method: p.extraction_method ?? undefined,
        text_blocks: Array.isArray(p.text_blocks) ? p.text_blocks : [],
        text: p.extracted_text,
      }))
    )

    validateChunksIntegrity(chunks)
    totalChunksCount = chunks.length
    console.log(`[DocumentIndex] docId=${documentId} stage=chunking attempt=1 status=completed count=${chunks.length}`)

    if (chunks.length === 0) {
      console.warn(`[DocumentIndex] docId=${documentId} stage=chunking attempt=1 status=empty_document`)
      await markIndexingFailed(documentId, authoritativeUserId, token, 'Document text content is empty')
      return false
    }

    let effectiveGeminiKey = apiKeyOverride?.trim() || ''
    if (!effectiveGeminiKey) {
      effectiveGeminiKey = (await getUserByokKey(authoritativeUserId)) || ''
    }

    const runProviderWave = async (targetProvider: EmbeddingProvider): Promise<boolean> => {
      activeProvider = targetProvider
      const isNvidia = targetProvider === 'nvidia'
      const targetModelName = isNvidia ? getNvidiaEmbeddingModelName() : EMBEDDING_MODEL
      const scopedChunks = chunks.map((c) => ({
        ...c,
        content_hash: scopeContentHashToModel(c.content_hash, targetModelName),
      }))

      const existingCheckpoints = await getEmbeddedChunkCheckpoints(documentId)
      let pendingChunks = scopedChunks.filter((c) => {
        const checkpoint = existingCheckpoints.get(c.chunk_index)
        return !checkpoint || checkpoint.content_hash !== c.content_hash
      })
      completedCount = scopedChunks.length - pendingChunks.length

      // Same-user vector reuse: copy existing embeddings matching content_hash (model-scoped)
      // to eliminate re-embedding cost (₹0.00) on duplicate/re-uploaded PDFs without breaking RLS.
      if (pendingChunks.length > 0) {
        const adminClient = getServiceRoleClient()
        const reusableHashes = Array.from(new Set(pendingChunks.map((c) => c.content_hash)))
        const cachedVectorsByHash = new Map<string, string>()

        for (let hIdx = 0; hIdx < reusableHashes.length; hIdx += 100) {
          const hashSlice = reusableHashes.slice(hIdx, hIdx + 100)
          const { data: reusableRows } = await adminClient
            .from('document_chunks')
            .select('content_hash, embedding, documents!inner(user_id)')
            .in('content_hash', hashSlice)
            .eq('documents.user_id', authoritativeUserId)
            .not('embedding', 'is', null)
            .neq('document_id', documentId)
            .limit(hashSlice.length * 2)

          for (const row of reusableRows || []) {
            const r = row as { content_hash?: string; embedding?: string | number[] | null }
            if (r.content_hash && r.embedding && !cachedVectorsByHash.has(r.content_hash)) {
              cachedVectorsByHash.set(
                r.content_hash,
                typeof r.embedding === 'string' ? r.embedding : JSON.stringify(r.embedding)
              )
            }
          }
        }

        const reusedChunks = pendingChunks.filter((c) => cachedVectorsByHash.has(c.content_hash))
        if (reusedChunks.length > 0) {
          const reusedPayload: ChunkInsertPayload[] = reusedChunks.map((c) => ({
            page_start: c.page_start,
            page_end: c.page_end,
            chunk_index: c.chunk_index,
            content: c.content,
            content_hash: c.content_hash,
            embedding: cachedVectorsByHash.get(c.content_hash)!,
            original_page_number: c.original_page_number ?? c.page_start,
            original_page_index: c.original_page_index ?? Math.max(0, c.page_start - 1),
            start_char_offset: c.start_char_offset ?? null,
            end_char_offset: c.end_char_offset ?? null,
            block_id: c.block_id ?? null,
            source_locations: c.source_locations ?? [],
            bounding_boxes: c.bounding_boxes ?? [],
            extraction_method: c.extraction_method ?? null,
          }))

          for (let rIdx = 0; rIdx < reusedPayload.length; rIdx += 50) {
            const saved = await saveEmbeddedChunkWave(
              documentId,
              authoritativeUserId,
              token,
              reusedPayload.slice(rIdx, rIdx + 50)
            )
            if (!saved) {
              console.warn(`[DocumentIndex] docId=${documentId} stage=reuse_checkpoint status=stale_aborted`)
              return false
            }
          }

          const reusedSet = new Set(reusedChunks.map((c) => c.chunk_index))
          pendingChunks = pendingChunks.filter((c) => !reusedSet.has(c.chunk_index))
          completedCount += reusedChunks.length
          console.log(
            `[DocumentIndex] docId=${documentId} stage=vector_reuse reused=${reusedChunks.length} remaining=${pendingChunks.length}`
          )
        }
      }

      if (pendingChunks.length === 0) {
        const finalized = await completeCheckpointedIndexing(documentId, authoritativeUserId, token, scopedChunks.length)
        if (!finalized) {
          console.warn(`[DocumentIndex] docId=${documentId} stage=finalize attempt=1 status=stale_aborted`)
          return false
        }
        invalidateUserSearchCache(authoritativeUserId)
        console.log(`[DocumentIndex] docId=${documentId} stage=finalize attempt=1 status=completed chunks=${scopedChunks.length} (from checkpoints/reuse)`)
        return true
      }

      // Hard monthly INR budget guardrail before making paid embedding API calls
      if (!effectiveGeminiKey) {
        const budget = await checkGlobalMonthlyBudget()
        if (!budget.allowed) {
          const budgetMsg = `Paused: Monthly AI budget reached (₹${budget.spentInr.toFixed(2)} / ₹${budget.limitInr.toFixed(0)}). Text extraction & keyword search remain active (${completedCount}/${chunks.length} chunks saved).`
          await pauseIndexingForCooldown(documentId, authoritativeUserId, token, budgetMsg)
          console.warn(`[DocumentIndex] docId=${documentId} stage=budget_pause spentInr=${budget.spentInr} limitInr=${budget.limitInr}`)
          return true
        }
      }

      // Lazy embedding cap for paid Gemini waves on large PDFs (> AUTO_EMBED_MAX_CHUNKS)
      if (
        !isNvidia &&
        !effectiveGeminiKey &&
        !options?.fullIndex &&
        completedCount >= AUTO_EMBED_MAX_CHUNKS &&
        pendingChunks.length > 0
      ) {
        const lazyMsg = `Initial vector index saved (${completedCount}/${chunks.length} chunks). Full document is searchable via Keyword Search & Ask AI. Click "Resume Now" to deep-index remaining chunks.`
        await pauseIndexingForCooldown(documentId, authoritativeUserId, token, lazyMsg)
        console.log(`[DocumentIndex] docId=${documentId} stage=lazy_embed_cap completed=${completedCount}/${chunks.length} cap=${AUTO_EMBED_MAX_CHUNKS}`)
        return true
      }

      const waveTokenBudget = isNvidia ? NVIDIA_WAVE_TOKEN_BUDGET : GEMINI_WAVE_TOKEN_BUDGET
      const microBatchChunks = isNvidia ? NVIDIA_MICRO_BATCH_CHUNKS : GEMINI_MICRO_BATCH_CHUNKS
      const microBatchTokens = isNvidia ? NVIDIA_MICRO_BATCH_TOKENS : GEMINI_MICRO_BATCH_TOKENS
      const interBatchDelayMs = isNvidia ? 0 : 100

      const planned = planTokenBudgetedBatches(pendingChunks, {
        maxChunksPerBatch: microBatchChunks,
        maxTokensPerBatch: microBatchTokens,
        maxWaveTokens: waveTokenBudget,
        estimateTokens: estimateChunkTokens,
      })

      console.log(
        `[DocumentIndex] docId=${documentId} provider=${targetProvider} model=${targetModelName} stage=embedding attempt=1 status=started completed=${completedCount}/${chunks.length} waveChunks=${planned.totalChunks} batches=${planned.batches.length} estTokens=${planned.totalEstimatedTokens}`
      )

      const indexingTelemetry: TelemetryContext = {
        userId: authoritativeUserId,
        documentId,
        feature: featureName,
        triggerSource,
        billingTier: ownerTier,
        isByok: Boolean(!isNvidia && effectiveGeminiKey),
        _totals: telemetryTotals,
      }

      let adaptiveChunkLimit = microBatchChunks
      for (let bIdx = 0; bIdx < planned.batches.length; bIdx++) {
        if (bIdx > 0 && !effectiveGeminiKey) {
          const midWaveBudget = await checkGlobalMonthlyBudget()
          if (!midWaveBudget.allowed) {
            const budgetMsg = `Paused: Monthly AI budget reached (₹${midWaveBudget.spentInr.toFixed(2)} / ₹${midWaveBudget.limitInr.toFixed(0)}). Text extraction & keyword search remain active (${completedCount}/${chunks.length} chunks saved).`
            await pauseIndexingForCooldown(documentId, authoritativeUserId, token, budgetMsg)
            console.warn(`[DocumentIndex] docId=${documentId} stage=mid_wave_budget_pause spentInr=${midWaveBudget.spentInr} limitInr=${midWaveBudget.limitInr}`)
            return true
          }
        }
        if (bIdx > 0 && Date.now() - waveStartedAt >= maxWallTimeMs) {
          const cooldownMsg = `Time-budgeted wave saved (${completedCount}/${chunks.length} chunks). Ready to resume next wave immediately.`
          await pauseIndexingForCooldown(documentId, authoritativeUserId, token, cooldownMsg)
          await broadcastJobStatusChange({
            documentId,
            userId: authoritativeUserId,
            feature: featureName,
            status: 'indexing_wave_paused',
            detail: `${completedCount}/${chunks.length} chunks saved`,
          })
          console.log(
            `[DocumentIndex] docId=${documentId} stage=wall_time_pause completed=${completedCount}/${chunks.length} elapsedMs=${Date.now() - waveStartedAt}`
          )
          return true
        }

        const microBatch = planned.batches[bIdx].slice(0, adaptiveChunkLimit)
        const embeddingMap = await embedChunksConcurrently(
          microBatch.map((c) => ({ chunk_index: c.chunk_index, content: c.content })),
          doc.filename,
          !isNvidia ? effectiveGeminiKey || undefined : undefined,
          indexingTelemetry,
          { providerOverride: targetProvider }
        )

        const microPayload: ChunkInsertPayload[] = microBatch.map((c) => {
          const vector = embeddingMap.get(c.chunk_index)
          if (!vector) {
            throw new Error(`Missing vector for chunk ${c.chunk_index}`)
          }
          validateEmbeddingVector(vector)
          return {
            page_start: c.page_start,
            page_end: c.page_end,
            chunk_index: c.chunk_index,
            content: c.content,
            content_hash: c.content_hash,
            embedding: JSON.stringify(vector),
            original_page_number: c.original_page_number ?? c.page_start,
            original_page_index: c.original_page_index ?? Math.max(0, c.page_start - 1),
            start_char_offset: c.start_char_offset ?? null,
            end_char_offset: c.end_char_offset ?? null,
            block_id: c.block_id ?? null,
            source_locations: c.source_locations ?? [],
            bounding_boxes: c.bounding_boxes ?? [],
            extraction_method: c.extraction_method ?? null,
          }
        })

        const waveSaved = await saveEmbeddedChunkWave(documentId, authoritativeUserId, token, microPayload)
        if (!waveSaved) {
          console.warn(`[DocumentIndex] docId=${documentId} stage=checkpoint status=stale_aborted`)
          return false
        }
        completedCount += microBatch.length
        adaptiveChunkLimit = selectNextBatchSize(adaptiveChunkLimit, 'success', 2, microBatchChunks)

        if (interBatchDelayMs > 0 && bIdx + 1 < planned.batches.length) {
          await new Promise((r) => setTimeout(r, interBatchDelayMs))
        }
      }

      if (completedCount < chunks.length) {
        const pauseMsg = `Time-budgeted wave saved (${completedCount}/${chunks.length} chunks). Ready to resume next wave immediately.`
        await pauseIndexingForCooldown(documentId, authoritativeUserId, token, pauseMsg)
        console.log(`[DocumentIndex] docId=${documentId} stage=wave_pause completed=${completedCount}/${chunks.length}`)
        return true
      }

      console.log(`[DocumentIndex] docId=${documentId} stage=finalize attempt=1 status=started`)
      const committed = await completeCheckpointedIndexing(documentId, authoritativeUserId, token, chunks.length)

      if (!committed) {
        console.warn(`[DocumentIndex] docId=${documentId} stage=finalize attempt=1 status=stale_aborted`)
        return false
      }

      invalidateUserSearchCache(authoritativeUserId)

      await broadcastJobStatusChange({
        documentId,
        userId: authoritativeUserId,
        feature: featureName,
        status: 'indexing_completed',
        detail: `${chunks.length} chunks indexed`,
      })

      console.log(`[DocumentIndex] docId=${documentId} stage=finalize attempt=1 status=completed chunks=${chunks.length}`)
      return true
    }

    try {
      return await runProviderWave(activeProvider)
    } catch (waveErr: unknown) {
      if (
        activeProvider === 'nvidia' &&
        isNvidiaEmbeddingUnavailableError(waveErr) &&
        hasGeminiEmbeddingFallback(effectiveGeminiKey)
      ) {
        console.warn(
          `[DocumentIndex] docId=${documentId} NVIDIA embedding endpoint unavailable (${waveErr instanceof Error ? waveErr.message : String(waveErr)}). Failing over seamlessly to Gemini ${EMBEDDING_MODEL}.`
        )
        markNvidiaEmbeddingsDegraded()
        return await runProviderWave('gemini')
      }
      throw waveErr
    }
  } catch (err: unknown) {
    const failure = classifyEmbeddingFailure(err)
    const isDailyLimit = failure.kind === 'quota_daily'

    if (
      failure.kind === 'rate_limit_minute' ||
      isPerMinuteTokenRateLimitError(err) ||
      (isQuotaExhaustedError(err) && !isDailyLimit)
    ) {
      const providerLabel = activeProvider === 'nvidia' ? 'NVIDIA NIM' : 'Gemini'
      const waitSeconds = failure.retryAfterMs ? Math.max(5, Math.ceil(failure.retryAfterMs / 1000)) : 65
      const cooldownMsg = `Paused for ${providerLabel} 1-minute rate limit (${completedCount}/${totalChunksCount || '?'} chunks saved). Ready to resume after ~${waitSeconds}s.`
      await pauseIndexingForCooldown(documentId, authoritativeUserId, token, cooldownMsg)
      await broadcastJobStatusChange({
        documentId,
        userId: authoritativeUserId,
        feature: featureName,
        status: 'indexing_rate_limit_paused',
        detail: cooldownMsg,
      })
      console.warn(`[DocumentIndex] docId=${documentId} stage=rate_limit_pause completed=${completedCount}/${totalChunksCount} waitSeconds=${waitSeconds}`)
      return false
    }

    const errorMsg = err instanceof Error ? err.message : 'Unknown error during document indexing'
    console.error(`[DocumentIndex] docId=${documentId} stage=error attempt=1 status=failed detail:`, errorMsg)

    const failedCommitted = await markIndexingFailed(documentId, authoritativeUserId, token, errorMsg.slice(0, 500))
    if (!failedCommitted) {
      console.warn(`[DocumentIndex] docId=${documentId} stage=fail attempt=1 status=stale_aborted`)
    } else {
      await broadcastJobStatusChange({
        documentId,
        userId: authoritativeUserId,
        feature: featureName,
        status: 'indexing_failed',
        detail: errorMsg.slice(0, 180),
      })
    }

    return false
  } finally {
    if (telemetryTotals.tokens > 0 || telemetryTotals.costUsd > 0) {
      await reconcileUserAiQuota({
        userId: authoritativeUserId,
        actualTokens: telemetryTotals.tokens,
        actualCostUsd: telemetryTotals.costUsd,
        countRequest: false,
        syncAskCounter: false,
        tier: ownerTier,
      })
    }
  }
}
