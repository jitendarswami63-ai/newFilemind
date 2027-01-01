import type { Metadata } from 'next'
import { createClient, getAuthenticatedUser } from '@/lib/supabase/server'
import {
  FileText,
  Database,
  ArrowRight,
  Activity,
  AlertTriangle,
  CheckCircle2,
  Clock,
  RefreshCw,
  Upload,
  Sparkles,
  MessageSquare,
  Cpu,
} from 'lucide-react'
import { UploadZone } from '@/components/documents/UploadZone'
import { StatusBadge, DocumentStatus } from '@/components/documents/StatusBadge'
import { WorkspaceSearchBar } from '@/components/dashboard/WorkspaceSearchBar'
import { formatDate, formatFileSize } from '@/lib/utils'
import { getServerUserEntitlements } from '@/lib/subscription/plan-server'
import { getServiceRoleClient } from '@/lib/auth/webauthn'
import { formatBytes } from '@/lib/subscription/plans'
import { isExtractionStalledForUi } from '@/lib/ai/extraction-budget'
import { isFreeTierStorageDocument, isIndexingLockExpired } from '@/lib/ai/indexing-budget'
import { storageService } from '@/lib/storage/storage-service'
import Link from 'next/link'

export const dynamic = 'force-dynamic'
export const revalidate = 0

export const metadata: Metadata = {
  title: 'Workspace',
}

interface DashboardDocRow {
  id: string
  filename: string
  mime_type: string | null
  file_size: number | null
  status: string
  processing_stage: string | null
  processing_locked_at: string | null
  error_message: string | null
  embedding_status: string | null
  embedding_locked_at: string | null
  embedding_error: string | null
  page_count: number | null
  tags: string[] | null
  extracted_data: Record<string, unknown> | null
  created_at: string
  updated_at: string
}

interface ConversationRow {
  id: string
  title: string | null
  created_at: string
}

function getCurrentEpochMs(): number {
  return Date.now()
}

function getFileTypeLabel(filename: string, mimeType?: string | null): string {
  const ext = filename.split('.').pop()?.toUpperCase()
  if (ext && ext.length <= 5 && ext !== filename.toUpperCase()) return ext
  if (mimeType?.includes('pdf')) return 'PDF'
  if (mimeType?.startsWith('image/')) return 'IMG'
  if (mimeType?.startsWith('video/')) return 'VIDEO'
  if (mimeType?.startsWith('audio/')) return 'AUDIO'
  return 'FILE'
}

function formatDurationShort(ms: number): string {
  const safeMs = Math.max(0, ms)
  const mins = Math.floor(safeMs / 60_000)
  if (mins < 1) return '<1m'
  if (mins < 60) return `${mins}m`
  const hours = Math.floor(mins / 60)
  if (hours < 24) return `${hours}h ${mins % 60}m`
  const days = Math.floor(hours / 24)
  return `${days}d ${hours % 24}h`
}

export default async function DashboardPage() {
  const [supabase, user] = await Promise.all([
    createClient(),
    getAuthenticatedUser(),
  ])

  const monthStartIso = new Date().toISOString().slice(0, 7) + '-01T00:00:00.000Z'

  const [docsRes, entitlements, convsRes, aiEventsRes] = await Promise.all([
    user
      ? supabase
          .from('documents')
          .select(
            'id, filename, mime_type, file_size, status, processing_stage, processing_locked_at, error_message, embedding_status, embedding_locked_at, embedding_error, page_count, tags, extracted_data, created_at, updated_at'
          )
          .eq('user_id', user.id)
          .order('created_at', { ascending: false })
      : Promise.resolve({ data: [] as DashboardDocRow[] }),
    user ? getServerUserEntitlements(user.id, user.user_metadata, true) : Promise.resolve(null),
    user
      ? supabase
          .from('conversations')
          .select('id, title, created_at')
          .eq('user_id', user.id)
          .order('created_at', { ascending: false })
          .limit(5)
          .then((r) => r, () => ({ data: [] as ConversationRow[] }))
      : Promise.resolve({ data: [] as ConversationRow[] }),
    user
      ? getServiceRoleClient()
          .from('ai_usage_events')
          .select('actual_model, input_tokens, output_tokens, total_tokens, request_status, created_at')
          .eq('user_id', user.id)
          .gte('created_at', monthStartIso)
          .order('created_at', { ascending: false })
          .limit(500)
          .then((r) => r, () => ({ data: [] }))
      : Promise.resolve({ data: [] }),
  ])

  const documents = (docsRes.data || []) as DashboardDocRow[]
  const docIds = documents.map((d) => d.id)
  const nowMs = getCurrentEpochMs()

  // Authoritative counts across extracted pages, generated chunks, and stored embeddings
  let totalPageRows = 0
  let totalChunks = 0
  let totalEmbeddings = 0
  const searchableDocIds = new Set<string>()

  if (docIds.length > 0 && user) {
    // Fast path: single Postgres aggregate RPC (Migration 32) returning < 1 KB instead of 5,000 chunk rows
    let usedRpc = false
    try {
      const { data: rpcStats, error: rpcErr } = await getServiceRoleClient().rpc(
        'get_user_dashboard_stats',
        { p_user_id: user.id }
      )
      if (!rpcErr && rpcStats && typeof rpcStats === 'object') {
        const s = rpcStats as {
          page_count?: number
          total_chunks?: number
          embedded_chunks?: number
          searchable_doc_ids?: string[]
        }
        totalPageRows = Number(s.page_count ?? 0)
        totalChunks = Number(s.total_chunks ?? 0)
        totalEmbeddings = Number(s.embedded_chunks ?? 0)
        for (const docId of s.searchable_doc_ids || []) {
          searchableDocIds.add(docId)
        }
        usedRpc = true
      }
    } catch {}

    if (!usedRpc) {
      const [pagesCountRes, chunksCountRes, embeddedDocsRes] = await Promise.all([
        supabase
          .from('document_pages')
          .select('id', { count: 'exact', head: true })
          .in('document_id', docIds),
        supabase
          .from('document_chunks')
          .select('id', { count: 'exact', head: true })
          .in('document_id', docIds),
        supabase
          .from('document_chunks')
          .select('document_id', { count: 'exact' })
          .in('document_id', docIds)
          .not('embedding', 'is', null)
          .limit(5000),
      ])

      totalPageRows = pagesCountRes.count ?? 0
      totalChunks = chunksCountRes.count ?? 0
      totalEmbeddings = embeddedDocsRes.count ?? 0

      for (const row of (embeddedDocsRes.data || []) as Array<{ document_id: string }>) {
        searchableDocIds.add(row.document_id)
      }
    }
  }

  // Exact per-document lifecycle breakdown
  const totalUploaded = documents.length
  let processedCount = 0
  let indexedCount = 0
  let searchableCount = 0
  let indexedWithoutChunksCount = 0
  let activeProcessingCount = 0
  let queuedCount = 0
  let stalledCount = 0
  let failedCount = 0
  let lastSuccessAt: string | null = null
  let lastHeartbeatAt: string | null = null
  let oldestQueuedAtMs: number | null = null
  let latestErrorDoc: {
    id: string
    filename: string
    message: string
    isMissingStorage: boolean
    isStalledOnly: boolean
  } | null = null

  for (const doc of documents) {
    const isFreePlaceholder =
      doc.status === 'completed' &&
      isFreeTierStorageDocument({ tags: doc.tags, extractedData: doc.extracted_data })
    const extractionStalled = isExtractionStalledForUi({
      status: doc.status as DocumentStatus,
      processingStage: doc.processing_stage,
      processingLockedAt: doc.processing_locked_at,
      updatedAt: doc.updated_at,
      nowMs,
    })
    const indexingStalled =
      !isFreePlaceholder &&
      doc.status === 'completed' &&
      doc.embedding_status === 'processing' &&
      isIndexingLockExpired(doc.embedding_locked_at, nowMs)

    const candidateHeartbeat = doc.embedding_locked_at || doc.processing_locked_at || null
    if (candidateHeartbeat && (!lastHeartbeatAt || candidateHeartbeat > lastHeartbeatAt)) {
      lastHeartbeatAt = candidateHeartbeat
    }

    if (doc.status === 'failed') {
      failedCount++
      if (!latestErrorDoc || latestErrorDoc.isStalledOnly) {
        if (doc.error_message) {
          latestErrorDoc = {
            id: doc.id,
            filename: doc.filename,
            message: doc.error_message,
            isMissingStorage: /retrieve document from storage/i.test(doc.error_message),
            isStalledOnly: false,
          }
        }
      }
    } else if (doc.status === 'pending') {
      queuedCount++
      const createdMs = new Date(doc.created_at).getTime()
      if (!Number.isNaN(createdMs) && (oldestQueuedAtMs === null || createdMs < oldestQueuedAtMs)) {
        oldestQueuedAtMs = createdMs
      }
    } else if (doc.status === 'processing') {
      if (extractionStalled) {
        stalledCount++
        if (!latestErrorDoc) {
          latestErrorDoc = {
            id: doc.id,
            filename: doc.filename,
            message: doc.error_message || 'Document analysis stalled and can be retried.',
            isMissingStorage: false,
            isStalledOnly: true,
          }
        }
      } else {
        activeProcessingCount++
      }
    } else if (doc.status === 'completed') {
      processedCount++
      if (doc.embedding_status === 'completed') {
        indexedCount++
        if (searchableDocIds.has(doc.id)) {
          searchableCount++
        } else {
          indexedWithoutChunksCount++
        }
        if (!lastSuccessAt || doc.updated_at > lastSuccessAt) {
          lastSuccessAt = doc.updated_at
        }
      } else if (doc.embedding_status === 'failed') {
        failedCount++
        if (!latestErrorDoc || latestErrorDoc.isStalledOnly) {
          if (doc.embedding_error) {
            latestErrorDoc = {
              id: doc.id,
              filename: doc.filename,
              message: doc.embedding_error,
              isMissingStorage: false,
              isStalledOnly: false,
            }
          }
        }
      } else if (indexingStalled) {
        stalledCount++
        if (!latestErrorDoc) {
          latestErrorDoc = {
            id: doc.id,
            filename: doc.filename,
            message: doc.embedding_error || 'Embedding worker stalled and can be retried.',
            isMissingStorage: false,
            isStalledOnly: true,
          }
        }
      } else if (doc.embedding_status === 'processing') {
        activeProcessingCount++
      } else if (doc.embedding_status === 'pending' && !isFreePlaceholder) {
        queuedCount++
        const waitMs = new Date(doc.updated_at || doc.created_at).getTime()
        if (!Number.isNaN(waitMs) && (oldestQueuedAtMs === null || waitMs < oldestQueuedAtMs)) {
          oldestQueuedAtMs = waitMs
        }
      }
    }
  }

  const totalExtractedPages =
    totalPageRows > 0
      ? totalPageRows
      : documents.reduce((acc, doc) => acc + (doc.page_count || 0), 0)
  const processingTotal = queuedCount + activeProcessingCount + stalledCount
  const recentDocs = documents.slice(0, 6)

  // Real, tracked activity feed merged from documents & conversations
  const activityItems: Array<{
    id: string
    kind: 'upload' | 'completed' | 'failed' | 'ask'
    label: string
    timestamp: string
    href: string
  }> = []

  for (const doc of documents.slice(0, 6)) {
    if (doc.status === 'failed') {
      activityItems.push({
        id: `fail-${doc.id}`,
        kind: 'failed',
        label: `Failed to process ${doc.filename}`,
        timestamp: doc.updated_at || doc.created_at,
        href: `/documents/${doc.id}`,
      })
    } else if (doc.status === 'completed' && doc.embedding_status === 'completed') {
      activityItems.push({
        id: `done-${doc.id}`,
        kind: 'completed',
        label: `Indexed ${doc.filename}`,
        timestamp: doc.updated_at || doc.created_at,
        href: `/documents/${doc.id}`,
      })
    } else {
      activityItems.push({
        id: `up-${doc.id}`,
        kind: 'upload',
        label: `Uploaded ${doc.filename}`,
        timestamp: doc.created_at,
        href: `/documents/${doc.id}`,
      })
    }
  }

  for (const conv of (convsRes.data || []) as ConversationRow[]) {
    activityItems.push({
      id: `ask-${conv.id}`,
      kind: 'ask',
      label: `Asked AI: ${conv.title || 'New conversation'}`,
      timestamp: conv.created_at,
      href: '/ask',
    })
  }

  const recentActivity = activityItems
    .sort((a, b) => new Date(b.timestamp).getTime() - new Date(a.timestamp).getTime())
    .slice(0, 6)

  const formattedDate = new Intl.DateTimeFormat('en-US', {
    month: 'short',
    day: 'numeric',
    year: 'numeric',
  }).format(new Date(nowMs))

  const lastSuccessFormatted = lastSuccessAt
    ? new Intl.DateTimeFormat('en-US', {
        month: 'short',
        day: 'numeric',
        hour: 'numeric',
        minute: '2-digit',
      }).format(new Date(lastSuccessAt))
    : 'No completed jobs yet'

  const lastHeartbeatFormatted = lastHeartbeatAt
    ? new Intl.DateTimeFormat('en-US', {
        month: 'short',
        day: 'numeric',
        hour: 'numeric',
        minute: '2-digit',
      }).format(new Date(lastHeartbeatAt))
    : 'None recorded'

  const oldestQueueWaitFormatted =
    oldestQueuedAtMs !== null ? formatDurationShort(nowMs - oldestQueuedAtMs) : null

  // Real current-month AI usage analytics (strictly scoped to user.id)
  const aiEvents = (aiEventsRes.data || []) as Array<{
    actual_model: string | null
    input_tokens: number | null
    output_tokens: number | null
    total_tokens: number | null
    request_status: string | null
    created_at: string
  }>
  let aiInputTokens = 0
  let aiOutputTokens = 0
  let aiTotalTokens = 0
  let aiLastEventAt: string | null = null
  const aiByModelMap = new Map<string, number>()

  for (const ev of aiEvents) {
    if (!aiLastEventAt || ev.created_at > aiLastEventAt) {
      aiLastEventAt = ev.created_at
    }
    if (ev.request_status === 'completed') {
      aiInputTokens += ev.input_tokens || 0
      aiOutputTokens += ev.output_tokens || 0
      aiTotalTokens += ev.total_tokens || 0
      const modelKey = ev.actual_model || 'unknown'
      aiByModelMap.set(modelKey, (aiByModelMap.get(modelKey) || 0) + (ev.total_tokens || 0))
    }
  }
  const aiOtherTokens = Math.max(0, aiTotalTokens - aiInputTokens - aiOutputTokens)
  const topAiModels = Array.from(aiByModelMap.entries())
    .sort((a, b) => b[1] - a[1])
    .slice(0, 4)
  const monthlyAiAllowance = entitlements?.monthlyAiAllowance ?? 0
  const usedAiCount = entitlements?.usedAiCount ?? 0
  const remainingAiCount = entitlements?.remainingAiCount ?? Math.max(0, monthlyAiAllowance - usedAiCount)
  const aiLastEventFormatted = aiLastEventAt
    ? new Intl.DateTimeFormat('en-US', {
        month: 'short',
        day: 'numeric',
        hour: 'numeric',
        minute: '2-digit',
      }).format(new Date(aiLastEventAt))
    : 'No usage this month'

  const displayName = user?.user_metadata?.full_name || user?.email?.split('@')[0] || 'User'

  // Authoritative storage calculation (base + purchased add-on = total)
  const currentPlan = entitlements?.plan || {
    name: 'Free Tier',
    maxFileSizeMB: 5,
    includedStorageBytes: 100 * 1024 * 1024,
  }
  const baseStorageBytes = entitlements?.includedStorageBytes ?? currentPlan.includedStorageBytes
  const addonStorageBytes = entitlements?.additionalStorageBytes ?? 0
  const totalStorageBytesQuota = entitlements?.totalStorageBytes ?? baseStorageBytes + addonStorageBytes
  const usedStorageBytes =
    entitlements?.usedStorageBytes ??
    documents.reduce((acc, doc) => acc + (doc.file_size || 0), 0)
  const remainingStorageBytes = Math.max(0, totalStorageBytesQuota - usedStorageBytes)
  const storageUsagePercent =
    totalStorageBytesQuota > 0
      ? Math.min(100, (usedStorageBytes / totalStorageBytesQuota) * 100)
      : 0

  const baseQuotaFormatted = formatBytes(baseStorageBytes)
  const addonQuotaFormatted = formatBytes(addonStorageBytes)
  const totalQuotaFormatted = formatBytes(totalStorageBytesQuota)
  const remainingFormatted = formatBytes(remainingStorageBytes)
  const hasHealthIssues = failedCount > 0 || stalledCount > 0

  return (
    <div className="space-y-6 w-full max-w-6xl mx-auto">
      {/* 1. Clean Header (no redundant membership badges) */}
      <div className="flex flex-col sm:flex-row sm:items-end justify-between gap-3 border-b border-[#E5DED1] pb-5">
        <div>
          <h1 className="text-2xl sm:text-3xl font-extrabold tracking-tight text-[#292720]">
            Your workspace
          </h1>
          <p className="text-xs sm:text-sm text-[#777064] mt-1">
            Search, organize, and ask questions across your private document vault.
          </p>
        </div>
        <div className="text-xs text-[#777064] flex items-center gap-2 self-start sm:self-auto font-medium bg-[#FFFCF5] border border-[#E5DED1] px-3 py-1.5 rounded-full">
          <span className="h-1.5 w-1.5 rounded-full bg-[#9C7D47]" />
          <span>{displayName}</span>
          <span>•</span>
          <span>{formattedDate}</span>
        </div>
      </div>

      {/* 2. Search & Ask AI Bar (single non-duplicated entry point) */}
      <div className="space-y-3">
        <WorkspaceSearchBar />
        <div className="flex items-center gap-2 flex-wrap">
          <Link
            href="#upload-section"
            className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl bg-[#FFFCF5] border border-[#E5DED1] hover:border-[#C5A878] text-xs font-semibold text-[#292720] transition-colors"
          >
            <Upload className="h-3.5 w-3.5 text-[#9C7D47]" />
            <span>Upload documents</span>
          </Link>
          <Link
            href="/documents"
            className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl bg-[#FFFCF5] border border-[#E5DED1] hover:border-[#C5A878] text-xs font-semibold text-[#292720] transition-colors"
          >
            <FileText className="h-3.5 w-3.5 text-[#9C7D47]" />
            <span>Browse documents</span>
          </Link>
        </div>
      </div>

      {/* 3. Main Statistics (4 Focused KPIs) */}
      <div className="grid grid-cols-2 lg:grid-cols-4 gap-3.5 w-full">
        <div className="p-4 sm:p-5 rounded-2xl bg-[#FFFCF5] border border-[#E5DED1] flex flex-col justify-between">
          <div className="flex items-center justify-between text-xs mb-2">
            <span className="font-semibold text-[#292720]">Total documents</span>
            <FileText className="h-4 w-4 text-[#9C7D47]" />
          </div>
          <div className="text-2xl sm:text-3xl font-bold tracking-tight text-[#292720]">
            {totalUploaded}
          </div>
          <p className="text-[11px] text-[#777064] mt-1">
            {processedCount} processed • {indexedCount} indexed
          </p>
        </div>

        <div className="p-4 sm:p-5 rounded-2xl bg-[#FFFCF5] border border-[#E5DED1] flex flex-col justify-between">
          <div className="flex items-center justify-between text-xs mb-2">
            <span className="font-semibold text-[#292720]">Searchable</span>
            <CheckCircle2 className="h-4 w-4 text-[#1E7E34]" />
          </div>
          <div className="text-2xl sm:text-3xl font-bold tracking-tight text-[#292720]">
            {searchableCount}
          </div>
          <p className="text-[11px] text-[#777064] mt-1">
            {indexedWithoutChunksCount > 0
              ? `${indexedWithoutChunksCount} legacy/binary have no embeddings`
              : 'All indexed docs searchable'}
          </p>
        </div>

        <div className="p-4 sm:p-5 rounded-2xl bg-[#FFFCF5] border border-[#E5DED1] flex flex-col justify-between">
          <div className="flex items-center justify-between text-xs mb-2">
            <span className="font-semibold text-[#292720]">Processing</span>
            <Clock className="h-4 w-4 text-[#B45309]" />
          </div>
          <div className="text-2xl sm:text-3xl font-bold tracking-tight text-[#292720]">
            {processingTotal}
          </div>
          <p className="text-[11px] text-[#777064] mt-1">
            {queuedCount} queued • {activeProcessingCount} active • {stalledCount} stalled
          </p>
        </div>

        <div className="p-4 sm:p-5 rounded-2xl bg-[#FFFCF5] border border-[#E5DED1] flex flex-col justify-between">
          <div className="flex items-center justify-between text-xs mb-2">
            <span className="font-semibold text-[#292720]">Failed</span>
            <AlertTriangle className={`h-4 w-4 ${failedCount > 0 ? 'text-[#B91C1C]' : 'text-[#777064]'}`} />
          </div>
          <div className={`text-2xl sm:text-3xl font-bold tracking-tight ${failedCount > 0 ? 'text-[#B91C1C]' : 'text-[#292720]'}`}>
            {failedCount}
          </div>
          <p className="text-[11px] text-[#777064] mt-1">
            {failedCount > 0 ? (
              <Link href="/documents?status=failed" className="text-[#B91C1C] font-semibold hover:underline">
                Review errors →
              </Link>
            ) : (
              'No failed jobs'
            )}
          </p>
        </div>
      </div>

      {/* 4. Storage Overview + Compact Processing Health */}
      <div className="grid grid-cols-1 lg:grid-cols-12 gap-4">
        <div className="lg:col-span-5 rounded-2xl bg-[#FFFCF5] border border-[#E5DED1] p-5 flex flex-col justify-between gap-3">
          <div className="flex items-center justify-between">
            <div className="flex items-center gap-2">
              <Database className="h-4 w-4 text-[#9C7D47]" />
              <h2 className="text-sm font-bold text-[#292720]">Storage overview</h2>
            </div>
            <Link href="/settings" className="text-[11px] font-semibold text-[#9C7D47] hover:underline">
              Manage →
            </Link>
          </div>
          <div>
            <div className="flex items-baseline gap-2 mb-2">
              <span className="text-2xl font-bold text-[#292720]">{formatFileSize(usedStorageBytes)}</span>
              <span className="text-xs text-[#777064]">used of {totalQuotaFormatted}</span>
            </div>
            <div className="w-full h-1.5 bg-[#EFE9DC] rounded-full overflow-hidden">
              <div
                className={`h-full rounded-full ${
                  storageUsagePercent >= 90
                    ? 'bg-[#DC2626]'
                    : storageUsagePercent >= 80
                    ? 'bg-[#D97706]'
                    : 'bg-[#9C7D47]'
                }`}
                style={{ width: `${Math.max(storageUsagePercent, usedStorageBytes > 0 ? 1.5 : 0)}%` }}
              />
            </div>
          </div>
          <div className="grid grid-cols-2 gap-2 text-[11px] pt-1">
            <div className="rounded-xl bg-[#FAF5EC] border border-[#E5DED1] px-3 py-1.5">
              <span className="text-[#777064] block">Available</span>
              <span className="font-semibold text-[#292720]">{remainingFormatted}</span>
            </div>
            <div className="rounded-xl bg-[#FAF5EC] border border-[#E5DED1] px-3 py-1.5">
              <span className="text-[#777064] block">Per-file limit</span>
              <span className="font-semibold text-[#292720]">{currentPlan.maxFileSizeMB} MB</span>
            </div>
            <div className="rounded-xl bg-[#FAF5EC] border border-[#E5DED1] px-3 py-1.5">
              <span className="text-[#777064] block">Base plan</span>
              <span className="font-semibold text-[#292720]">{baseQuotaFormatted}</span>
            </div>
            <div className="rounded-xl bg-[#FAF5EC] border border-[#E5DED1] px-3 py-1.5">
              <span className="text-[#777064] block">Purchased add-on</span>
              <span className="font-semibold text-[#292720]">{addonQuotaFormatted}</span>
            </div>
          </div>
        </div>

        <div className="lg:col-span-7 rounded-2xl bg-[#FFFCF5] border border-[#E5DED1] p-5 flex flex-col justify-between gap-3">
          <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <Activity className="h-4 w-4 text-[#9C7D47]" />
              <h2 className="text-sm font-bold text-[#292720]">Processing health</h2>
              {hasHealthIssues ? (
                <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[10px] font-semibold bg-[#FEF8EC] text-[#B45309] border border-[#FDE68A]">
                  Attention
                </span>
              ) : (
                <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[10px] font-semibold bg-[#EBF7EE] text-[#1E7E34] border border-[#C3E6CB]">
                  Healthy
                </span>
              )}
            </div>
            <div className="flex items-center gap-3 text-[11px] text-[#777064] flex-wrap">
              <span>Last indexed: {lastSuccessFormatted}</span>
              <span>•</span>
              <span>Heartbeat: {lastHeartbeatFormatted}</span>
              <Link
                href={failedCount > 0 ? '/documents?status=failed' : '/documents'}
                className="inline-flex items-center gap-1 font-semibold text-[#9C7D47] hover:underline"
              >
                <RefreshCw className="h-3 w-3" />
                <span>{hasHealthIssues ? 'Review' : 'Queue'}</span>
              </Link>
            </div>
          </div>

          <div className="grid grid-cols-2 sm:grid-cols-5 gap-2">
            <div className="rounded-xl bg-[#FAF5EC] border border-[#E5DED1] px-3 py-2">
              <p className="text-[10px] uppercase tracking-wider text-[#777064] font-semibold">Queued</p>
              <p className="text-base font-bold text-[#292720] font-mono">
                {queuedCount}
                {oldestQueueWaitFormatted ? (
                  <span className="text-[10px] font-normal text-[#777064] ml-1">({oldestQueueWaitFormatted})</span>
                ) : null}
              </p>
            </div>
            <div className="rounded-xl bg-[#FAF5EC] border border-[#E5DED1] px-3 py-2">
              <p className="text-[10px] uppercase tracking-wider text-[#777064] font-semibold">Running</p>
              <p className="text-base font-bold text-[#292720] font-mono">{activeProcessingCount}</p>
            </div>
            <div className="rounded-xl bg-[#FAF5EC] border border-[#E5DED1] px-3 py-2">
              <p className="text-[10px] uppercase tracking-wider text-[#777064] font-semibold">Pages</p>
              <p className="text-base font-bold text-[#292720] font-mono">{totalExtractedPages.toLocaleString()}</p>
            </div>
            <div className="rounded-xl bg-[#FAF5EC] border border-[#E5DED1] px-3 py-2">
              <p className="text-[10px] uppercase tracking-wider text-[#777064] font-semibold">Chunks</p>
              <p className="text-base font-bold text-[#292720] font-mono">{totalChunks.toLocaleString()}</p>
            </div>
            <div className="rounded-xl bg-[#FAF5EC] border border-[#E5DED1] px-3 py-2">
              <p className="text-[10px] uppercase tracking-wider text-[#777064] font-semibold">Embeddings</p>
              <p className="text-base font-bold text-[#292720] font-mono">{totalEmbeddings.toLocaleString()}</p>
            </div>
          </div>

          {latestErrorDoc ? (
            <div
              className={`rounded-xl px-3.5 py-2 flex flex-col sm:flex-row sm:items-center justify-between gap-1 text-xs border ${
                latestErrorDoc.isStalledOnly
                  ? 'bg-[#FEF8EC] border-[#FDE68A] text-[#B45309]'
                  : 'bg-[#FDF2F2] border-[#F8D7DA] text-[#B91C1C]'
              }`}
            >
              <span className="truncate">
                <strong className="font-semibold">{latestErrorDoc.filename}:</strong>{' '}
                {latestErrorDoc.isMissingStorage && !storageService.isR2Enabled()
                  ? 'Storage object missing — re-upload or delete.'
                  : latestErrorDoc.message}
              </span>
              <Link
                href={`/documents/${latestErrorDoc.id}`}
                className="font-semibold hover:underline flex-shrink-0"
              >
                Inspect →
              </Link>
            </div>
          ) : (
            <p className="text-xs text-[#777064]">
              All extraction and embedding workers are operating normally.
            </p>
          )}
        </div>
      </div>

      {/* 4b. Compact AI Usage Analytics (Real Backend Ledger) */}
      <div className="rounded-2xl bg-[#FFFCF5] border border-[#E5DED1] p-5 space-y-3">
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <Cpu className="h-4 w-4 text-[#9C7D47]" />
            <h2 className="text-sm font-bold text-[#292720]">AI usage this month</h2>
          </div>
          <span className="text-[11px] text-[#777064]">
            Last activity: {aiLastEventFormatted}
          </span>
        </div>

        <div className="grid grid-cols-2 sm:grid-cols-4 gap-2.5">
          <div className="rounded-xl bg-[#FAF5EC] border border-[#E5DED1] px-3 py-2">
            <p className="text-[10px] uppercase tracking-wider text-[#777064] font-semibold">Total tokens</p>
            <p className="text-base font-bold text-[#292720] font-mono">{aiTotalTokens.toLocaleString()}</p>
          </div>
          <div className="rounded-xl bg-[#FAF5EC] border border-[#E5DED1] px-3 py-2">
            <p className="text-[10px] uppercase tracking-wider text-[#777064] font-semibold">Input / Output</p>
            <p className="text-sm font-bold text-[#292720] font-mono">
              {aiInputTokens.toLocaleString()} / {aiOutputTokens.toLocaleString()}
            </p>
          </div>
          <div className="rounded-xl bg-[#FAF5EC] border border-[#E5DED1] px-3 py-2">
            <p className="text-[10px] uppercase tracking-wider text-[#777064] font-semibold">Embedding tokens</p>
            <p className="text-base font-bold text-[#292720] font-mono">{aiOtherTokens.toLocaleString()}</p>
          </div>
          <div className="rounded-xl bg-[#FAF5EC] border border-[#E5DED1] px-3 py-2">
            <p className="text-[10px] uppercase tracking-wider text-[#777064] font-semibold">Query quota left</p>
            <p className="text-base font-bold text-[#292720] font-mono">
              {monthlyAiAllowance > 0
                ? `${remainingAiCount.toLocaleString()} / ${monthlyAiAllowance.toLocaleString()}`
                : 'BYOK / Free'}
            </p>
          </div>
        </div>

        {topAiModels.length > 0 && (
          <div className="flex flex-wrap items-center gap-2 pt-0.5 text-[11px]">
            <span className="text-[#777064] font-semibold flex items-center gap-1">
              <Sparkles className="h-3 w-3 text-[#9C7D47]" />
              <span>By model:</span>
            </span>
            {topAiModels.map(([modelName, tokens]) => (
              <span
                key={modelName}
                className="inline-flex items-center gap-1.5 px-2.5 py-0.5 rounded-full bg-[#FAF5EC] border border-[#E5DED1] font-mono text-[#292720]"
              >
                <span className="truncate max-w-[180px]">{modelName}</span>
                <span className="text-[#777064]">{tokens.toLocaleString()}</span>
              </span>
            ))}
          </div>
        )}
      </div>

      {/* 5. Recent Documents & Recent Activity */}
      <div className="grid grid-cols-1 lg:grid-cols-12 gap-6 items-start">
        <div className="lg:col-span-7 space-y-3">
          <div className="flex items-center justify-between">
            <h2 className="text-sm font-bold text-[#292720]">Recent documents</h2>
            {totalUploaded > 0 && (
              <Link
                href="/documents"
                className="text-xs font-semibold text-[#777064] hover:text-[#9C7D47] transition-colors flex items-center gap-1"
              >
                <span>View all ({totalUploaded})</span>
                <ArrowRight className="w-3.5 h-3.5" />
              </Link>
            )}
          </div>

          {recentDocs.length === 0 ? (
            <div className="p-8 text-center rounded-2xl bg-[#FFFCF5] border border-dashed border-[#DDD5C7] text-[#777064]">
              <p className="text-sm font-bold text-[#292720]">No documents yet</p>
              <p className="text-xs mt-1">Upload a file below to start searching and asking questions.</p>
            </div>
          ) : (
            <div className="divide-y divide-[#E5DED1] rounded-2xl bg-[#FFFCF5] border border-[#E5DED1] overflow-hidden">
              {recentDocs.map((doc) => {
                const isFreePlaceholder =
                  doc.status === 'completed' &&
                  isFreeTierStorageDocument({ tags: doc.tags, extractedData: doc.extracted_data })
                const extractionStalled = isExtractionStalledForUi({
                  status: doc.status as DocumentStatus,
                  processingStage: doc.processing_stage,
                  processingLockedAt: doc.processing_locked_at,
                  updatedAt: doc.updated_at,
                  nowMs,
                })
                const indexingStalled =
                  !isFreePlaceholder &&
                  doc.status === 'completed' &&
                  doc.embedding_status === 'processing' &&
                  isIndexingLockExpired(doc.embedding_locked_at, nowMs)

                return (
                  <Link
                    key={doc.id}
                    href={`/documents/${doc.id}`}
                    className="flex items-center justify-between p-3.5 hover:bg-[#F8F4EA] transition-colors group"
                  >
                    <div className="flex items-center gap-3 min-w-0 pr-3">
                      <div className="h-9 w-9 rounded-xl bg-[#FAF5EC] border border-[#E5DED1] flex items-center justify-center flex-shrink-0 text-[10px] font-bold text-[#9C7D47]">
                        {getFileTypeLabel(doc.filename, doc.mime_type)}
                      </div>
                      <div className="min-w-0">
                        <p className="text-sm font-semibold text-[#292720] group-hover:text-[#9C7D47] transition-colors truncate" title={doc.filename}>
                          {doc.filename}
                        </p>
                        <div className="flex items-center gap-2 text-[11px] text-[#777064] mt-0.5">
                          <span className="font-mono">{formatFileSize(doc.file_size)}</span>
                          <span>•</span>
                          <span>{formatDate(doc.created_at)}</span>
                        </div>
                      </div>
                    </div>
                    <div className="flex items-center gap-2 flex-shrink-0">
                      <StatusBadge
                        status={doc.status as DocumentStatus}
                        embeddingStatus={doc.embedding_status as 'pending' | 'processing' | 'completed' | 'failed' | null}
                        processingStage={doc.processing_stage}
                        isStalled={extractionStalled}
                        isIndexingStalled={indexingStalled}
                        tags={doc.tags}
                        extractedData={doc.extracted_data}
                      />
                      <ArrowRight className="h-4 w-4 text-[#A8A49B] group-hover:text-[#9C7D47] transition-colors" />
                    </div>
                  </Link>
                )
              })}
            </div>
          )}
        </div>

        <div className="lg:col-span-5 space-y-6">
          <div className="space-y-3">
            <h2 className="text-sm font-bold text-[#292720]">Recent activity</h2>
            {recentActivity.length === 0 ? (
              <div className="p-5 rounded-2xl bg-[#FFFCF5] border border-[#E5DED1] text-xs text-[#777064]">
                No tracked activity yet.
              </div>
            ) : (
              <div className="divide-y divide-[#E5DED1] rounded-2xl bg-[#FFFCF5] border border-[#E5DED1] overflow-hidden">
                {recentActivity.map((item) => (
                  <Link
                    key={item.id}
                    href={item.href}
                    className="flex items-center justify-between gap-3 px-4 py-3 hover:bg-[#F8F4EA] transition-colors text-xs"
                  >
                    <div className="flex items-center gap-2.5 min-w-0">
                      {item.kind === 'ask' ? (
                        <MessageSquare className="h-3.5 w-3.5 text-[#9C7D47] flex-shrink-0" />
                      ) : item.kind === 'failed' ? (
                        <AlertTriangle className="h-3.5 w-3.5 text-[#B91C1C] flex-shrink-0" />
                      ) : item.kind === 'completed' ? (
                        <CheckCircle2 className="h-3.5 w-3.5 text-[#1E7E34] flex-shrink-0" />
                      ) : (
                        <Upload className="h-3.5 w-3.5 text-[#9C7D47] flex-shrink-0" />
                      )}
                      <span className="text-[#292720] truncate">{item.label}</span>
                    </div>
                    <span className="text-[10px] text-[#777064] flex-shrink-0">
                      {formatDate(item.timestamp)}
                    </span>
                  </Link>
                ))}
              </div>
            )}
          </div>

          <div id="upload-section" className="space-y-3">
            <div className="flex items-center justify-between">
              <h2 className="text-sm font-bold text-[#292720]">Upload documents</h2>
              <span className="text-[11px] text-[#777064]">Up to {currentPlan.maxFileSizeMB} MB/file</span>
            </div>
            <UploadZone compact />
          </div>
        </div>
      </div>
    </div>
  )
}
