import fs from 'node:fs'
import path from 'node:path'
import { createClient } from '@supabase/supabase-js'
import { chunkDocumentPages, scopeContentHashToModel, validateChunksIntegrity } from '../lib/ai/chunker.ts'
import {
  NVIDIA_NIM_BASE_URL,
  NVIDIA_EMBEDDING_BATCH_SIZE,
  getNvidiaEmbeddingModelName,
} from '../lib/ai/providers/provider-utils.ts'
import { isVideoDocument } from '../lib/search/search-fusion.ts'

const EMBEDDING_DIMENSION = 768
const UPSERT_BATCH_SIZE = 50

function loadEnvLocal() {
  const envPath = path.resolve('.env.local')
  if (!fs.existsSync(envPath)) return
  for (const line of fs.readFileSync(envPath, 'utf8').split(/\r?\n/)) {
    const trimmed = line.trim()
    if (!trimmed || trimmed.startsWith('#') || !trimmed.includes('=')) continue
    const idx = trimmed.indexOf('=')
    const key = trimmed.slice(0, idx).trim()
    const val = trimmed.slice(idx + 1).trim().replace(/^['"]|['"]$/g, '')
    if (!process.env[key]) {
      process.env[key] = val
    }
  }
}

async function fetchAllPages(admin, documentId) {
  const pages = []
  const pageSize = 1000
  let from = 0
  while (true) {
    const { data, error } = await admin
      .from('document_pages')
      .select('page_number, extracted_text')
      .eq('document_id', documentId)
      .order('page_number', { ascending: true })
      .range(from, from + pageSize - 1)
    if (error) throw error
    if (!data || data.length === 0) break
    pages.push(...data)
    if (data.length < pageSize) break
    from += pageSize
  }
  return pages
}

async function embedNvidiaBatch(apiKey, model, formattedInputs) {
  const inputs = formattedInputs.map((t) => (t || '').trim() || 'empty')
  for (let attempt = 0; attempt < 3; attempt++) {
    const res = await fetch(`${NVIDIA_NIM_BASE_URL}/embeddings`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${apiKey}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        model,
        input: inputs,
        input_type: 'passage',
        encoding_format: 'float',
        truncate: 'END',
        dimensions: EMBEDDING_DIMENSION,
      }),
      signal: AbortSignal.timeout(30_000),
    })

    if (res.ok) {
      const json = await res.json()
      const ordered = [...(json.data || [])].sort((a, b) => (a.index ?? 0) - (b.index ?? 0))
      if (ordered.length !== inputs.length) {
        throw new Error(`Expected ${inputs.length} vectors, got ${ordered.length}`)
      }
      return ordered.map((d) => d.embedding)
    }

    const bodyText = await res.text().catch(() => '')
    if (res.status === 401 || res.status === 403 || res.status === 400 || res.status === 404) {
      throw new Error(`NVIDIA HTTP ${res.status}: ${bodyText.slice(0, 200)}`)
    }
    if (attempt < 2) {
      await new Promise((r) => setTimeout(r, 500 * Math.pow(2, attempt)))
    } else {
      throw new Error(`NVIDIA HTTP ${res.status}: ${bodyText.slice(0, 200)}`)
    }
  }
}

async function embedChunksNvidia(apiKey, model, chunks, filename) {
  const titleFormatted = filename && filename.trim() ? filename.trim() : 'none'
  const vectorsByIndex = new Map()
  const batches = []
  for (let i = 0; i < chunks.length; i += NVIDIA_EMBEDDING_BATCH_SIZE) {
    batches.push(chunks.slice(i, i + NVIDIA_EMBEDDING_BATCH_SIZE))
  }

  const queue = [...batches]
  const workers = Array.from({ length: Math.min(3, queue.length || 1) }, async () => {
    while (queue.length > 0) {
      const batch = queue.shift()
      if (!batch) break
      const inputs = batch.map((c) => `title: ${titleFormatted} | text: ${c.content.trim()}`)
      const vecs = await embedNvidiaBatch(apiKey, model, inputs)
      for (let i = 0; i < batch.length; i++) {
        vectorsByIndex.set(batch[i].chunk_index, vecs[i])
      }
    }
  })

  await Promise.all(workers)
  return vectorsByIndex
}

async function main() {
  loadEnvLocal()

  const applyMode = process.argv.includes('--apply')
  const userArg = process.argv.find((a) => a.startsWith('--user='))?.slice('--user='.length)
  const docArg = process.argv.find((a) => a.startsWith('--doc='))?.slice('--doc='.length)

  const supabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL
  const serviceRoleKey = process.env.SUPABASE_SERVICE_ROLE_KEY
  const nvidiaKey = (process.env.NVIDIA_API_KEY || process.env.NVIDIA_NIM_API_KEY || '').trim()
  const model = getNvidiaEmbeddingModelName()

  if (!supabaseUrl || !serviceRoleKey) {
    throw new Error('Missing NEXT_PUBLIC_SUPABASE_URL or SUPABASE_SERVICE_ROLE_KEY')
  }
  if (applyMode && !nvidiaKey) {
    throw new Error('Missing NVIDIA_API_KEY for --apply mode')
  }

  const admin = createClient(supabaseUrl, serviceRoleKey, {
    auth: { autoRefreshToken: false, persistSession: false },
  })

  let docQuery = admin
    .from('documents')
    .select('id, user_id, filename, doc_category, page_count, status, embedding_status')
    .eq('status', 'completed')
    .order('created_at', { ascending: false })

  if (userArg) docQuery = docQuery.eq('user_id', userArg)
  if (docArg) docQuery = docQuery.eq('id', docArg)

  const { data: docs, error } = await docQuery
  if (error) throw error

  const eligibleDocs = (docs || []).filter((d) => !isVideoDocument(d.doc_category, d.filename))
  console.log(
    `[ReindexNvidia] mode=${applyMode ? 'APPLY' : 'DRY_RUN'} model=${model} eligibleDocs=${eligibleDocs.length}`
  )

  let processed = 0
  let totalChunks = 0
  const startedAt = Date.now()

  for (const doc of eligibleDocs) {
    const pages = await fetchAllPages(admin, doc.id)
    if (pages.length === 0) {
      console.log(`  [SKIP_NO_PAGES] ${doc.id.slice(0, 8)} ${doc.filename}`)
      continue
    }

    const chunks = chunkDocumentPages(
      doc.id,
      pages.map((p) => ({ page_number: p.page_number, text: p.extracted_text || '' }))
    )
    validateChunksIntegrity(chunks)
    if (chunks.length === 0) {
      console.log(`  [SKIP_EMPTY] ${doc.id.slice(0, 8)} ${doc.filename}`)
      continue
    }

    totalChunks += chunks.length

    if (!applyMode) {
      console.log(
        `  [WOULD_REINDEX] ${doc.id.slice(0, 8)} "${doc.filename}" pages=${pages.length} chunks=${chunks.length} currentEmbeddingStatus=${doc.embedding_status}`
      )
      processed++
      continue
    }

    const docStart = Date.now()
    const vecMap = await embedChunksNvidia(nvidiaKey, model, chunks, doc.filename)
    const nowIso = new Date().toISOString()

    for (let i = 0; i < chunks.length; i += UPSERT_BATCH_SIZE) {
      const batch = chunks.slice(i, i + UPSERT_BATCH_SIZE).map((c) => ({
        document_id: doc.id,
        page_start: c.page_start,
        page_end: c.page_end,
        chunk_index: c.chunk_index,
        content: c.content,
        content_hash: scopeContentHashToModel(c.content_hash, model),
        embedding: JSON.stringify(vecMap.get(c.chunk_index)),
        updated_at: nowIso,
      }))
      const { error: upsertErr } = await admin
        .from('document_chunks')
        .upsert(batch, { onConflict: 'document_id,chunk_index' })
      if (upsertErr) throw upsertErr
    }

    await admin
      .from('document_chunks')
      .delete()
      .eq('document_id', doc.id)
      .gte('chunk_index', chunks.length)

    await admin
      .from('documents')
      .update({
        embedding_status: 'completed',
        embedding_completed_at: nowIso,
        embedding_locked_at: null,
        embedding_token: null,
        embedding_error: null,
        updated_at: nowIso,
      })
      .eq('id', doc.id)

    processed++
    console.log(
      `  [REINDEXED] ${doc.id.slice(0, 8)} "${doc.filename}" chunks=${chunks.length} elapsed=${Date.now() - docStart}ms`
    )
  }

  console.log(
    `[ReindexNvidia] Done. docs=${processed}, totalChunks=${totalChunks}, elapsed=${Date.now() - startedAt}ms`
  )
}

main().catch((err) => {
  console.error('[ReindexNvidia] Failed:', err)
  process.exit(1)
})
