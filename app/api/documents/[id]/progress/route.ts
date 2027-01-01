import { NextResponse } from 'next/server'
import { createClient } from '@/lib/supabase/server'
import { verifyVaultAccess } from '@/lib/auth/vault-mfa'
import { isIndexingLockExpired } from '@/lib/ai/indexing-budget'
import { isExtractionStalledForUi } from '@/lib/ai/extraction-budget'

export const dynamic = 'force-dynamic'

export type DocumentProgressState =
  | 'Processing'
  | 'Waiting'
  | 'Retrying'
  | 'Paused'
  | 'Failed'
  | 'Completed'

function deriveProgressState(params: {
  status: string
  processingStage: string | null
  processingLockedAt: string | null
  embeddingStatus: string | null
  embeddingLockedAt: string | null
  embeddingError: string | null
  updatedAt: string | null
  totalChunks: number
  embeddedChunks: number
  nowMs: number
}): DocumentProgressState {
  const {
    status,
    processingStage,
    processingLockedAt,
    embeddingStatus,
    embeddingLockedAt,
    embeddingError,
    updatedAt,
    totalChunks,
    embeddedChunks,
    nowMs,
  } = params

  if (status === 'failed' || embeddingStatus === 'failed') {
    return 'Failed'
  }

  if (status === 'completed' && embeddingStatus === 'completed') {
    if (totalChunks > 0 && embeddedChunks < totalChunks) {
      return 'Paused'
    }
    return 'Completed'
  }

  if (status === 'pending') {
    return 'Waiting'
  }

  if (status === 'processing') {
    if (processingStage === 'retrying_after_timeout') return 'Retrying'
    if (
      isExtractionStalledForUi({
        status,
        processingStage,
        processingLockedAt,
        updatedAt,
        nowMs,
      })
    ) {
      return 'Paused'
    }
    return 'Processing'
  }

  // status === 'completed', embedding pending/processing
  if (embeddingStatus === 'pending') {
    return 'Waiting'
  }

  if (embeddingStatus === 'processing') {
    if (embeddingError && /rate limit|retry|cooling down/i.test(embeddingError)) {
      return 'Retrying'
    }
    if (embeddingError && /wave saved|ready to resume|paused/i.test(embeddingError)) {
      return embeddingLockedAt && !isIndexingLockExpired(embeddingLockedAt, nowMs)
        ? 'Processing'
        : 'Paused'
    }
    if (!embeddingLockedAt || isIndexingLockExpired(embeddingLockedAt, nowMs)) {
      return 'Paused'
    }
    return 'Processing'
  }

  return 'Waiting'
}

export async function GET(
  _request: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  const { id } = await params
  const supabase = await createClient()

  const auth = await verifyVaultAccess(supabase)
  if (!auth.authorized || !auth.user) {
    return NextResponse.json(
      { error: auth.error || 'Unauthorized', code: auth.code },
      { status: auth.status }
    )
  }

  let { data: doc, error: docError } = await supabase
    .from('documents')
    .select(
      'id, user_id, filename, status, processing_stage, processing_attempts, processing_locked_at, page_count, embedding_status, embedding_attempts, embedding_locked_at, embedding_error, error_message, extracted_data, created_at, updated_at'
    )
    .eq('id', id)
    .eq('user_id', auth.user.id)
    .single()

  if (docError || !doc) {
    const { checkRestrictedDocumentAccess } = await import('@/lib/sharing/share-service')
    const restricted = await checkRestrictedDocumentAccess(id, auth.user.id, auth.user.email)
    if (!restricted.authorized) {
      return NextResponse.json({ error: 'Document not found or access denied' }, { status: 404 })
    }
    const { getServiceRoleClient } = await import('@/lib/ai/service-role-worker')
    const admin = getServiceRoleClient()
    const shared = await admin
      .from('documents')
      .select(
        'id, user_id, filename, status, processing_stage, processing_attempts, processing_locked_at, page_count, embedding_status, embedding_attempts, embedding_locked_at, embedding_error, error_message, extracted_data, created_at, updated_at'
      )
      .eq('id', id)
      .single()
    doc = shared.data
    docError = shared.error
    if (docError || !doc) {
      return NextResponse.json({ error: 'Document not found' }, { status: 404 })
    }
  }

  const { getServiceRoleClient } = await import('@/lib/ai/service-role-worker')
  const admin = getServiceRoleClient()

  const [
    { count: processedPagesCount },
    { count: totalChunksCount },
    { count: embeddedChunksCount },
    { data: latestChunk },
    { data: latestEvent },
  ] = await Promise.all([
    admin
      .from('document_pages')
      .select('id', { count: 'exact', head: true })
      .eq('document_id', id),
    admin
      .from('document_chunks')
      .select('id', { count: 'exact', head: true })
      .eq('document_id', id),
    admin
      .from('document_chunks')
      .select('id', { count: 'exact', head: true })
      .eq('document_id', id)
      .not('embedding', 'is', null),
    admin
      .from('document_chunks')
      .select('created_at')
      .eq('document_id', id)
      .not('embedding', 'is', null)
      .order('created_at', { ascending: false })
      .limit(1)
      .maybeSingle(),
    admin
      .from('ai_usage_events')
      .select('provider, actual_model, feature, request_status, created_at')
      .eq('document_id', id)
      .order('created_at', { ascending: false })
      .limit(1)
      .maybeSingle(),
  ])

  const nowMs = Date.now()
  const processedPages = processedPagesCount ?? 0
  const totalPages = Math.max(
    typeof doc.page_count === 'number' ? doc.page_count : 0,
    typeof (doc.extracted_data as Record<string, unknown> | null)?.page_count === 'number'
      ? Number((doc.extracted_data as Record<string, unknown>).page_count)
      : 0,
    processedPages
  )

  const dbTotalChunks = totalChunksCount ?? 0
  const dbEmbeddedChunks = embeddedChunksCount ?? 0

  // Parse total expected chunks from wave progress message if still mid-indexing (e.g., "448/925 chunks")
  let parsedExpectedChunks = 0
  if (typeof doc.embedding_error === 'string') {
    const match = doc.embedding_error.match(/(\d+)\s*\/\s*(\d+)\s*chunks/i)
    if (match) {
      parsedExpectedChunks = Number.parseInt(match[2], 10) || 0
    }
  }

  const totalChunks = Math.max(dbTotalChunks, parsedExpectedChunks)
  const embeddedChunks = dbEmbeddedChunks
  const remainingChunks = Math.max(0, totalChunks - embeddedChunks)
  const failedChunks =
    doc.embedding_status === 'failed' ? Math.max(0, totalChunks - embeddedChunks) : 0

  const percentComplete =
    doc.status === 'completed' && doc.embedding_status === 'completed' && totalChunks > 0
      ? Number(((embeddedChunks / totalChunks) * 100).toFixed(1))
      : totalChunks > 0
        ? Number(((embeddedChunks / totalChunks) * 100).toFixed(1))
        : totalPages > 0
          ? Number(((processedPages / totalPages) * 100).toFixed(1))
          : 0

  const state = deriveProgressState({
    status: doc.status,
    processingStage: doc.processing_stage,
    processingLockedAt: doc.processing_locked_at,
    embeddingStatus: doc.embedding_status,
    embeddingLockedAt: doc.embedding_locked_at,
    embeddingError: doc.embedding_error,
    updatedAt: doc.updated_at,
    totalChunks,
    embeddedChunks,
    nowMs,
  })

  const createdAtMs = doc.created_at ? new Date(doc.created_at).getTime() : nowMs
  const updatedAtMs = doc.updated_at ? new Date(doc.updated_at).getTime() : nowMs
  const endMs = state === 'Completed' || state === 'Failed' ? updatedAtMs : nowMs
  const processingDurationMs = Math.max(0, endMs - createdAtMs)

  const configuredProvider = process.env.EMBEDDING_PROVIDER || 'gemini'
  const configuredModel =
    configuredProvider === 'nvidia'
      ? process.env.NVIDIA_EMBEDDING_MODEL || 'nvidia/nemotron-3.5-embed-1b'
      : process.env.GEMINI_EMBEDDING_MODEL || 'gemini-embedding-2'

  return NextResponse.json({
    documentId: doc.id,
    state,
    status: doc.status,
    embeddingStatus: doc.embedding_status,
    stage: doc.processing_stage || (doc.embedding_status === 'completed' ? 'finalized' : 'queued'),
    totalPages,
    processedPages,
    totalChunks,
    embeddedChunks,
    remainingChunks,
    failedChunks,
    percentComplete: Math.min(100, Math.max(0, percentComplete)),
    provider: latestEvent?.provider || configuredProvider,
    model: latestEvent?.actual_model || configuredModel,
    retryCount: Math.max(doc.processing_attempts || 0, doc.embedding_attempts || 0),
    extractionAttempts: doc.processing_attempts || 0,
    embeddingAttempts: doc.embedding_attempts || 0,
    lastCheckpointAt: latestChunk?.created_at || doc.updated_at || null,
    processingDurationMs,
    errorMessage: doc.error_message || null,
    embeddingError: doc.embedding_error || null,
  })
}
