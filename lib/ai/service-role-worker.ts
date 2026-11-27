import 'server-only'
import crypto from 'crypto'
import { createClient, SupabaseClient } from '@supabase/supabase-js'
import { STORAGE_BUCKET } from '@/lib/constants'
import { storageService, StorageProvider } from '@/lib/storage/storage-service'
import { NormalizedMetadataItem } from './schema'

export interface AuthoritativeDocument {
  id: string
  user_id: string
  filename: string
  storage_path: string
  storage_provider?: string | null
  status: string
  processing_stage?: string | null
  processing_attempts: number
  processing_locked_at: string | null
  processing_token: string | null
  doc_category?: string | null
  tags?: string[] | null
  extracted_data?: NormalizedMetadataItem[] | null
  is_scanned?: boolean | null
  embedding_status?: string | null
  embedding_error?: string | null
  optimization_status?: string | null
}

export interface FinalizePayload {
  doc_category: string
  tags: string[]
  metadata: NormalizedMetadataItem[]
  pages: Array<{ page_number: number; text: string }>
  page_count: number
  is_scanned: boolean
}

let cachedServiceClient: SupabaseClient | null = null

export function getServiceRoleClient(): SupabaseClient {
  if (cachedServiceClient) {
    return cachedServiceClient
  }

  const supabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL
  const serviceRoleKey = process.env.SUPABASE_SERVICE_ROLE_KEY

  if (!supabaseUrl) {
    throw new Error('NEXT_PUBLIC_SUPABASE_URL is not configured')
  }

  if (!serviceRoleKey) {
    throw new Error('SUPABASE_SERVICE_ROLE_KEY is not configured on the server')
  }

  cachedServiceClient = createClient(supabaseUrl, serviceRoleKey, {
    auth: {
      persistSession: false,
      autoRefreshToken: false,
    },
  })

  return cachedServiceClient
}

export async function getAuthoritativeDocument(
  documentId: string
): Promise<AuthoritativeDocument | null> {
  const client = getServiceRoleClient()

  let { data, error } = await client
    .from('documents')
    .select(
      'id, user_id, filename, storage_path, storage_provider, status, processing_stage, processing_attempts, processing_locked_at, processing_token, doc_category, tags, extracted_data, is_scanned, embedding_status, embedding_error, optimization_status'
    )
    .eq('id', documentId)
    .single()

  if (error && (error.code === '42703' || error.message?.includes('storage_provider'))) {
    const fallback = await client
      .from('documents')
      .select(
        'id, user_id, filename, storage_path, status, processing_stage, processing_attempts, processing_locked_at, processing_token, doc_category, tags, extracted_data, is_scanned, embedding_status, embedding_error, optimization_status'
      )
      .eq('id', documentId)
      .single()
    data = fallback.data ? { ...fallback.data, storage_provider: null } : null
    error = fallback.error
  }

  if (error || !data) {
    return null
  }

  return {
    id: data.id,
    user_id: data.user_id,
    filename: data.filename,
    storage_path: data.storage_path,
    storage_provider: data.storage_provider || null,
    status: data.status,
    processing_stage: data.processing_stage || null,
    processing_attempts: data.processing_attempts,
    processing_locked_at: data.processing_locked_at,
    processing_token: data.processing_token || null,
    doc_category: data.doc_category || null,
    tags: data.tags || null,
    extracted_data: data.extracted_data || null,
    is_scanned: data.is_scanned || null,
    embedding_status: data.embedding_status || null,
    embedding_error: data.embedding_error || null,
    optimization_status: data.optimization_status || null,
  }
}

export async function acquireLock(
  documentId: string,
  authoritativeUserId: string
): Promise<string | null> {
  const client = getServiceRoleClient()

  const { data, error } = await client.rpc('acquire_document_processing', {
    p_document_id: documentId,
    p_user_id: authoritativeUserId,
  })

  if (!error && data) {
    return data as string
  }

  // Fallback for paused checkpoints (processing_locked_at IS NULL) or stale crashed locks (> 2m old)
  const fallbackToken = crypto.randomUUID()
  const twoMinutesAgoIso = new Date(Date.now() - 2 * 60 * 1000).toISOString()
  const nowIso = new Date().toISOString()

  const { data: resumed } = await client
    .from('documents')
    .update({
      status: 'processing',
      processing_stage: 'resuming',
      processing_locked_at: nowIso,
      processing_token: fallbackToken,
      error_message: null,
      updated_at: nowIso,
    })
    .eq('id', documentId)
    .eq('user_id', authoritativeUserId)
    .eq('status', 'processing')
    .or(`processing_locked_at.is.null,processing_locked_at.lt.${twoMinutesAgoIso}`)
    .select('processing_token')
    .maybeSingle()

  return resumed?.processing_token || null
}

/**
 * Finalizes document processing without re-inserting hundreds/thousands of already-checkpointed rows.
 */
export async function finalizeExistingCheckpointedDocument(
  documentId: string,
  authoritativeUserId: string,
  token: string,
  payload: {
    doc_category: string
    tags: string[]
    extracted_data: Record<string, unknown>
    page_count: number
    is_scanned: boolean
  }
): Promise<boolean> {
  const client = getServiceRoleClient()

  const { data: fenceDoc } = await client
    .from('documents')
    .select('id')
    .eq('id', documentId)
    .eq('user_id', authoritativeUserId)
    .eq('processing_token', token)
    .maybeSingle()

  if (!fenceDoc) {
    return false
  }

  const nowIso = new Date().toISOString()
  const { data, error } = await client
    .from('documents')
    .update({
      status: 'completed',
      doc_category: payload.doc_category,
      tags: payload.tags,
      extracted_data: payload.extracted_data,
      page_count: payload.page_count,
      is_scanned: payload.is_scanned,
      processing_stage: 'finalized',
      processing_locked_at: null,
      processing_token: null,
      error_message: null,
      updated_at: nowIso,
    })
    .eq('id', documentId)
    .eq('user_id', authoritativeUserId)
    .eq('processing_token', token)
    .select('id')
    .maybeSingle()

  return !error && Boolean(data)
}

export async function finalizeResults(
  documentId: string,
  authoritativeUserId: string,
  token: string,
  payload: FinalizePayload
): Promise<boolean> {
  const client = getServiceRoleClient()

  const { data, error } = await client.rpc('finalize_document_processing', {
    p_document_id: documentId,
    p_user_id: authoritativeUserId,
    p_processing_token: token,
    p_doc_category: payload.doc_category,
    p_tags: payload.tags,
    p_metadata: payload.metadata,
    p_pages: payload.pages,
    p_page_count: payload.page_count,
    p_is_scanned: payload.is_scanned,
  })

  if (error) {
    return false
  }

  return Boolean(data)
}

export async function markFailed(
  documentId: string,
  authoritativeUserId: string,
  token: string,
  errorCategory: string
): Promise<boolean> {
  const client = getServiceRoleClient()

  const { data, error } = await client.rpc('mark_document_processing_failed', {
    p_document_id: documentId,
    p_user_id: authoritativeUserId,
    p_processing_token: token,
    p_error_category: errorCategory,
  })

  if (error) {
    return false
  }

  return Boolean(data)
}

export async function updateDocumentProcessingStage(
  documentId: string,
  stage: string,
  fencingToken: string
): Promise<boolean> {
  const client = getServiceRoleClient()

  const { error } = await client
    .from('documents')
    .update({
      processing_stage: stage,
      updated_at: new Date().toISOString(),
    })
    .eq('id', documentId)
    .eq('processing_token', fencingToken)

  return !error
}

export async function saveSegmentPagesCheckpoint({
  documentId,
  userId,
  fencingToken,
  pages,
  stage,
}: {
  documentId: string
  userId: string
  fencingToken: string
  pages: Array<{ page_number: number; text: string }>
  stage: string
}): Promise<boolean> {
  const client = getServiceRoleClient()

  const { data: doc, error: fenceErr } = await client
    .from('documents')
    .select('id')
    .eq('id', documentId)
    .eq('user_id', userId)
    .eq('processing_token', fencingToken)
    .single()

  if (fenceErr || !doc) {
    console.warn(`[Checkpoint] Fencing token mismatch for doc ${documentId}. Aborting checkpoint.`)
    return false
  }

  if (pages.length > 0) {
    const { error: pageErr } = await client
      .from('document_pages')
      .upsert(
        pages.map((p) => ({
          document_id: documentId,
          page_number: p.page_number,
          extracted_text: p.text,
        })),
        { onConflict: 'document_id,page_number' }
      )

    if (pageErr) {
      console.error(`[Checkpoint] Failed to upsert pages for doc ${documentId}:`, pageErr.message)
      return false
    }
  }

  const { error: stageErr } = await client
    .from('documents')
    .update({
      processing_stage: stage,
      processing_locked_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
    })
    .eq('id', documentId)
    .eq('processing_token', fencingToken)

  return !stageErr
}

export async function getCompletedPageNumbers(documentId: string): Promise<Set<number>> {
  const client = getServiceRoleClient()
  const completed = new Set<number>()
  const pageSize = 1000
  let from = 0

  while (true) {
    const to = from + pageSize - 1
    const { data, error } = await client
      .from('document_pages')
      .select('page_number')
      .eq('document_id', documentId)
      .range(from, to)

    if (error || !data || data.length === 0) {
      break
    }

    for (const r of data as Array<{ page_number: number }>) {
      completed.add(r.page_number)
    }

    if (data.length < pageSize) {
      break
    }

    from += pageSize
  }

  return completed
}

export async function downloadDocumentBuffer(
  storagePath: string,
  storageProvider?: StorageProvider
): Promise<Buffer> {
  const { buffer } = await storageService.downloadBuffer(storagePath, storageProvider)
  return buffer
}

export interface PageRecord {
  page_number: number
  extracted_text: string
}

export async function getDocumentPages(documentId: string): Promise<PageRecord[]> {
  const client = getServiceRoleClient()
  const allPages: PageRecord[] = []
  const pageSize = 1000
  let from = 0

  while (true) {
    const to = from + pageSize - 1
    const { data, error } = await client
      .from('document_pages')
      .select('page_number, extracted_text')
      .eq('document_id', documentId)
      .order('page_number', { ascending: true })
      .range(from, to)

    if (error) {
      throw new Error(`Failed to read document pages: ${error.message}`)
    }

    if (!data || data.length === 0) {
      break
    }

    allPages.push(...(data as PageRecord[]))

    if (data.length < pageSize) {
      break
    }

    from += pageSize
  }

  return allPages
}

export async function acquireIndexingLock(
  documentId: string,
  authoritativeUserId: string
): Promise<string | null> {
  const client = getServiceRoleClient()

  const { data, error } = await client.rpc('acquire_document_indexing', {
    p_document_id: documentId,
    p_user_id: authoritativeUserId,
  })

  if (!error && data) {
    return data as string
  }

  // Reclaim paused cooldown waves (locked_at IS NULL) or stale worker waves (locked_at > 2m old)
  const fallbackToken = crypto.randomUUID()
  const twoMinutesAgoIso = new Date(Date.now() - 2 * 60 * 1000).toISOString()
  const nowIso = new Date().toISOString()

  const { data: resumed } = await client
    .from('documents')
    .update({
      embedding_status: 'processing',
      embedding_started_at: nowIso,
      embedding_locked_at: nowIso,
      embedding_token: fallbackToken,
      embedding_error: null,
      updated_at: nowIso,
    })
    .eq('id', documentId)
    .eq('user_id', authoritativeUserId)
    .eq('status', 'completed')
    .eq('embedding_status', 'processing')
    .or(`embedding_locked_at.is.null,embedding_locked_at.lt.${twoMinutesAgoIso}`)
    .select('embedding_token')
    .maybeSingle()

  return resumed?.embedding_token || null
}

export async function getEmbeddedChunkCheckpoints(
  documentId: string
): Promise<Map<number, { content_hash: string; embedding: string }>> {
  const client = getServiceRoleClient()
  const embeddedMap = new Map<number, { content_hash: string; embedding: string }>()
  const pageSize = 1000
  let from = 0

  while (true) {
    const to = from + pageSize - 1
    const { data, error } = await client
      .from('document_chunks')
      .select('chunk_index, content_hash, embedding')
      .eq('document_id', documentId)
      .not('embedding', 'is', null)
      .order('chunk_index', { ascending: true })
      .range(from, to)

    if (error || !data || data.length === 0) {
      break
    }

    for (const row of data as Array<{ chunk_index: number; content_hash: string; embedding: unknown }>) {
      if (row.embedding) {
        embeddedMap.set(row.chunk_index, {
          content_hash: row.content_hash,
          embedding: typeof row.embedding === 'string' ? row.embedding : JSON.stringify(row.embedding),
        })
      }
    }

    if (data.length < pageSize) {
      break
    }
    from += pageSize
  }

  return embeddedMap
}

export async function saveEmbeddedChunkWave(
  documentId: string,
  authoritativeUserId: string,
  token: string,
  chunks: ChunkInsertPayload[]
): Promise<boolean> {
  const client = getServiceRoleClient()

  const { data: fenceDoc } = await client
    .from('documents')
    .select('id')
    .eq('id', documentId)
    .eq('user_id', authoritativeUserId)
    .eq('embedding_token', token)
    .maybeSingle()

  if (!fenceDoc) {
    return false
  }

  const UPSERT_BATCH = 25
  for (let i = 0; i < chunks.length; i += UPSERT_BATCH) {
    const batch = chunks.slice(i, i + UPSERT_BATCH).map((c) => ({
      document_id: documentId,
      page_start: c.page_start,
      page_end: c.page_end,
      chunk_index: c.chunk_index,
      content: c.content,
      content_hash: c.content_hash,
      embedding: c.embedding,
      updated_at: new Date().toISOString(),
    }))

    const { error } = await client
      .from('document_chunks')
      .upsert(batch, { onConflict: 'document_id,chunk_index' })

    if (error) {
      console.error(`[DocumentIndex] Chunk wave upsert error:`, error.message)
      return false
    }
  }

  return true
}

export async function pauseIndexingForCooldown(
  documentId: string,
  authoritativeUserId: string,
  token: string,
  statusMessage: string
): Promise<boolean> {
  const client = getServiceRoleClient()
  const { data, error } = await client
    .from('documents')
    .update({
      embedding_status: 'processing',
      embedding_locked_at: null,
      embedding_token: null,
      embedding_error: statusMessage.slice(0, 500),
      updated_at: new Date().toISOString(),
    })
    .eq('id', documentId)
    .eq('user_id', authoritativeUserId)
    .eq('embedding_token', token)
    .select('id')
    .maybeSingle()

  return !error && Boolean(data)
}

export async function completeCheckpointedIndexing(
  documentId: string,
  authoritativeUserId: string,
  token: string,
  expectedTotalChunks: number
): Promise<boolean> {
  const client = getServiceRoleClient()

  const { data: fenceDoc } = await client
    .from('documents')
    .select('id')
    .eq('id', documentId)
    .eq('user_id', authoritativeUserId)
    .eq('embedding_token', token)
    .maybeSingle()

  if (!fenceDoc) {
    return false
  }

  await client
    .from('document_chunks')
    .delete()
    .eq('document_id', documentId)
    .gte('chunk_index', expectedTotalChunks)

  const nowIso = new Date().toISOString()
  const { data, error } = await client
    .from('documents')
    .update({
      embedding_status: 'completed',
      embedding_completed_at: nowIso,
      embedding_locked_at: null,
      embedding_token: null,
      embedding_error: null,
      updated_at: nowIso,
    })
    .eq('id', documentId)
    .eq('user_id', authoritativeUserId)
    .eq('embedding_token', token)
    .select('id')
    .maybeSingle()

  return !error && Boolean(data)
}

export interface ChunkInsertPayload {
  page_start: number
  page_end: number
  chunk_index: number
  content: string
  content_hash: string
  embedding: string
}

export async function finalizeIndexing(
  documentId: string,
  authoritativeUserId: string,
  token: string,
  chunks: ChunkInsertPayload[]
): Promise<boolean> {
  const client = getServiceRoleClient()

  const { data, error } = await client.rpc('finalize_document_indexing', {
    p_document_id: documentId,
    p_user_id: authoritativeUserId,
    p_embedding_token: token,
    p_chunks: chunks,
  })

  if (error) {
    console.error(`[DocumentIndex] finalize_document_indexing error:`, error)
    return false
  }

  return Boolean(data)
}

export async function markIndexingFailed(
  documentId: string,
  authoritativeUserId: string,
  token: string,
  errorText: string
): Promise<boolean> {
  const client = getServiceRoleClient()

  const { data, error } = await client.rpc('mark_document_indexing_failed', {
    p_document_id: documentId,
    p_user_id: authoritativeUserId,
    p_embedding_token: token,
    p_error: errorText,
  })

  if (error) {
    return false
  }

  return Boolean(data)
}

export interface UpdateOptimizedSizeParams {
  documentId: string
  userId: string
  expectedStoragePath: string
  newStoragePath: string
  optimizedSize: number
  originalSize: number
  savedBytes: number
  savingsPercent: number
  status: string
}

export async function storeOptimizedDocument(
  storagePath: string,
  buffer: Buffer
): Promise<boolean> {
  try {
    const res = await storageService.uploadBuffer(storagePath, buffer, 'application/pdf')
    return res.success
  } catch (err) {
    console.error(`[ServiceWorker] Failed to upload optimized PDF to ${storagePath}:`, err)
    return false
  }
}

export async function verifyStorageObject(
  storagePath: string
): Promise<{ size: number } | null> {
  const head = await storageService.headObject(storagePath)
  if (!head) return null
  return { size: head.size }
}

export async function updateDocumentOptimizedSize(
  params: UpdateOptimizedSizeParams
): Promise<boolean> {
  const client = getServiceRoleClient()
  const { data, error } = await client.rpc('update_document_optimized_size', {
    p_document_id: params.documentId,
    p_user_id: params.userId,
    p_expected_storage_path: params.expectedStoragePath,
    p_new_storage_path: params.newStoragePath,
    p_optimized_size: params.optimizedSize,
    p_original_size: params.originalSize,
    p_saved_bytes: params.savedBytes,
    p_savings_percent: params.savingsPercent,
    p_status: params.status,
  })

  if (error) {
    console.error(`[ServiceWorker] update_document_optimized_size error:`, error)
    return false
  }

  return Boolean(data)
}

export async function deleteStorageObject(storagePath: string): Promise<boolean> {
  return await storageService.deleteFile(storagePath)
}
