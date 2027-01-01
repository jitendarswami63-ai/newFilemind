import { NextRequest, NextResponse } from 'next/server'
import { createClient } from '@/lib/supabase/server'
import { isSameOrigin } from '@/lib/validation/origin'
import { verifyVaultAccess } from '@/lib/auth/vault-mfa'
import { getServerUserEntitlements } from '@/lib/subscription/plan-server'
import { getUserByokKey } from '@/lib/security/byok-store'
import { checkGlobalMonthlyBudget } from '@/lib/ai/telemetry/quota'
import { getServiceRoleClient } from '@/lib/ai/service-role-worker'
import {
  detectChaptersFromPages,
  generateChapterSummaries,
  generateDetailedOverview,
  generateQuickSummary,
  generateTopicExplanation,
  normalizeTopicKey,
  type ExtractedPageRow,
  type HierarchicalSummaryData,
  type SummaryLevel,
} from '@/lib/ai/hierarchical-summary'
import { buildExtractiveQuickSummary } from '@/lib/ai/hierarchical-summary-utils'

export const dynamic = 'force-dynamic'
export const maxDuration = 60

async function loadAllDocumentPages(documentId: string): Promise<ExtractedPageRow[]> {
  const admin = getServiceRoleClient()
  const pages: ExtractedPageRow[] = []
  const pageSize = 500
  let offset = 0

  while (offset < 5000) {
    const { data, error } = await admin
      .from('document_pages')
      .select('page_number, extracted_text')
      .eq('document_id', documentId)
      .order('page_number', { ascending: true })
      .range(offset, offset + pageSize - 1)

    if (error || !data || data.length === 0) break
    pages.push(...(data as ExtractedPageRow[]))
    if (data.length < pageSize) break
    offset += pageSize
  }

  return pages
}

export async function GET(
  _request: NextRequest,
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

  const { data: doc, error } = await supabase
    .from('documents')
    .select('id, filename, extracted_data')
    .eq('id', id)
    .eq('user_id', auth.user.id)
    .single()

  if (error || !doc) {
    return NextResponse.json({ error: 'Document not found' }, { status: 404 })
  }

  const extracted = (doc.extracted_data || {}) as Record<string, unknown>
  const hierarchical = (extracted.hierarchical_summary || null) as HierarchicalSummaryData | null

  return NextResponse.json({
    documentId: doc.id,
    legacySummary: typeof extracted.summary === 'string' ? extracted.summary : null,
    summary: hierarchical,
  })
}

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
      { error: auth.error || 'Unauthorized', code: auth.code },
      { status: auth.status }
    )
  }

  const entitlements = await getServerUserEntitlements(auth.user.id, auth.user.user_metadata, false)
  if (!entitlements.hasAiFeatures) {
    return NextResponse.json(
      { error: 'AI summaries require Pro, Elite, or a configured Gemini BYOK key.', code: 'PLAN_UPGRADE_REQUIRED' },
      { status: 403 }
    )
  }

  const body = (await request.json().catch(() => ({}))) as {
    level?: SummaryLevel
    topic?: string
    force?: boolean
  }

  const level: SummaryLevel =
    body.level === 'detailed' || body.level === 'chapters' || body.level === 'topics'
      ? body.level
      : 'quick'

  const { data: doc, error } = await supabase
    .from('documents')
    .select('id, user_id, filename, status, extracted_data')
    .eq('id', id)
    .eq('user_id', auth.user.id)
    .single()

  if (error || !doc) {
    return NextResponse.json({ error: 'Document not found' }, { status: 404 })
  }

  if (doc.status !== 'completed') {
    return NextResponse.json(
      { error: 'Document text extraction must complete before generating hierarchical summaries.' },
      { status: 400 }
    )
  }

  const extracted = (doc.extracted_data || {}) as Record<string, unknown>
  const current: HierarchicalSummaryData = {
    version: 1,
    ...(extracted.hierarchical_summary as Partial<HierarchicalSummaryData> | undefined),
    updatedAt: new Date().toISOString(),
  }

  const byokKey = await getUserByokKey(auth.user.id)
  const admin = getServiceRoleClient()

  // Fast cache returns (0 tokens!)
  if (level === 'quick' && current.quick && !body.force) {
    return NextResponse.json({ cached: true, summary: current })
  }
  if (level === 'detailed' && current.detailed && !body.force) {
    return NextResponse.json({ cached: true, summary: current })
  }
  if (level === 'topics') {
    const rawTopic = typeof body.topic === 'string' ? body.topic.trim() : ''
    if (rawTopic.length < 2) {
      return NextResponse.json({ error: 'Please provide a topic name (at least 2 characters).' }, { status: 400 })
    }
    const key = normalizeTopicKey(rawTopic)
    if (current.topics?.[key] && !body.force) {
      return NextResponse.json({ cached: true, topicKey: key, summary: current })
    }
  }

  // Enforce ₹180/month hard budget guard strictly before any uncached AI summary call
  if (!byokKey) {
    const budget = await checkGlobalMonthlyBudget()
    if (!budget.allowed) {
      return NextResponse.json(
        {
          error: 'AI summary generation is temporarily paused because the monthly AI budget limit has been reached.',
          code: 'MONTHLY_BUDGET_REACHED',
        },
        { status: 429 }
      )
    }
  }

  const pages = await loadAllDocumentPages(doc.id)
  if (pages.length === 0) {
    return NextResponse.json(
      { error: 'No extracted page text found for this document.' },
      { status: 400 }
    )
  }

  const detectedChapters =
    current.detectedChapters && current.detectedChapters.length > 0 && !body.force
      ? current.detectedChapters
      : detectChaptersFromPages(pages)

  current.detectedChapters = detectedChapters

  let remainingChapters = 0

  try {
    if (level === 'quick') {
      // Zero-cost extractive summary by default (₹0.00); call Gemini/NVIDIA only when user explicitly clicks force=true
      if (!body.force) {
        const extractive = buildExtractiveQuickSummary(doc.filename, pages, detectedChapters)
        current.quick = {
          text: extractive,
          provider: 'local',
          model: 'extractive-v1',
          generatedAt: new Date().toISOString(),
        }
      } else {
        const quick = await generateQuickSummary({
          filename: doc.filename,
          pages,
          detectedChapters,
          existingSummary: typeof extracted.summary === 'string' ? extracted.summary : null,
          userId: auth.user.id,
          documentId: doc.id,
          tier: entitlements.tier,
          apiKey: byokKey || undefined,
        })
        current.quick = { ...quick, generatedAt: new Date().toISOString() }
      }
    } else if (level === 'detailed') {
      const detailed = await generateDetailedOverview({
        filename: doc.filename,
        pages,
        detectedChapters,
        chapterSummaries: current.chapters,
        userId: auth.user.id,
        documentId: doc.id,
        tier: entitlements.tier,
        apiKey: byokKey || undefined,
      })
      current.detailed = {
        text: detailed.text,
        provider: detailed.provider,
        model: detailed.model,
        generatedAt: new Date().toISOString(),
      }
      if (detailed.suggestedTopics.length > 0) {
        current.suggestedTopics = detailed.suggestedTopics
      }
    } else if (level === 'chapters') {
      const chResult = await generateChapterSummaries({
        filename: doc.filename,
        pages,
        detectedChapters,
        existingChapters: body.force ? [] : current.chapters || [],
        batchLimit: 5,
        userId: auth.user.id,
        documentId: doc.id,
        tier: entitlements.tier,
        apiKey: byokKey || undefined,
      })
      current.chapters = chResult.chapters
      remainingChapters = chResult.remainingCount
    } else if (level === 'topics') {
      const rawTopic = (body.topic || '').trim()
      const key = normalizeTopicKey(rawTopic)
      const topicResult = await generateTopicExplanation({
        filename: doc.filename,
        topic: rawTopic,
        pages,
        userId: auth.user.id,
        documentId: doc.id,
        tier: entitlements.tier,
        apiKey: byokKey || undefined,
      })
      current.topics = {
        ...(current.topics || {}),
        [key]: topicResult,
      }
    }

    current.updatedAt = new Date().toISOString()

    // Merge strictly inside extracted_data without touching any other fields or embeddings
    const nextExtracted = {
      ...extracted,
      hierarchical_summary: current,
    }

    const { error: saveErr } = await admin
      .from('documents')
      .update({ extracted_data: nextExtracted })
      .eq('id', doc.id)
      .eq('user_id', auth.user.id)

    if (saveErr) {
      throw new Error(saveErr.message)
    }

    return NextResponse.json({
      cached: false,
      remainingChapters,
      summary: current,
    })
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : 'Failed to generate summary.'
    return NextResponse.json({ error: message }, { status: 500 })
  }
}
