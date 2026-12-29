import { NextRequest, NextResponse } from 'next/server'
import { verifyAdminApi } from '@/lib/admin/auth'
import { getAdminClient } from '@/lib/admin/data'
import { resolveUsageDateWindow } from '@/lib/admin/ai-usage-aggregator'
import { buildFallbackChains } from '@/lib/admin/ai-command-center-core'

export const dynamic = 'force-dynamic'

/**
 * Paginated, searchable, filterable AI operations endpoint returning both
 * individual attempts and grouped fallback chains by `request_id`.
 */
export async function GET(request: NextRequest) {
  const authResult = await verifyAdminApi()
  if (authResult instanceof NextResponse) return authResult

  try {
    const sp = request.nextUrl.searchParams
    const window = resolveUsageDateWindow(
      sp.get('range') || '7d',
      sp.get('from') || undefined,
      sp.get('to') || undefined
    )
    const provider = sp.get('provider') || 'all'
    const model = sp.get('model') || 'all'
    const feature = sp.get('feature') || 'all'
    const status = sp.get('status') || 'all'
    const userId = sp.get('userId') || 'all'
    const search = (sp.get('search') || '').trim().toLowerCase()
    const onlyFallbacks = sp.get('fallbacksOnly') === 'true'
    const page = Math.max(1, Number(sp.get('page') || 1))
    const limit = Math.min(100, Math.max(10, Number(sp.get('limit') || 30)))

    const admin = getAdminClient()
    let query = admin
      .from('ai_usage_events')
      .select('*')
      .gte('created_at', window.startIso)
      .lte('created_at', window.endIso)
      .order('created_at', { ascending: false })
      .limit(1000)

    if (provider !== 'all') query = query.eq('provider', provider)
    if (model !== 'all') query = query.eq('actual_model', model)
    if (feature !== 'all') query = query.eq('feature', feature)
    if (status !== 'all') query = query.eq('request_status', status)
    if (userId !== 'all') query = query.eq('user_id', userId)

    const { data, error } = await query
    if (error) {
      return NextResponse.json({ error: error.message }, { status: 500 })
    }

    const rawRows = (data || []) as Array<Record<string, unknown>>
    const normalized = rawRows.map((e) => ({
      id: String(e.id),
      request_id: String(e.request_id),
      attempt_number: Number(e.attempt_number || 1),
      user_id: e.user_id ? String(e.user_id) : null,
      document_id: e.document_id ? String(e.document_id) : null,
      feature: String(e.feature),
      provider: String(e.provider),
      requested_model: String(e.requested_model),
      actual_model: String(e.actual_model),
      request_status: String(e.request_status),
      is_fallback: Boolean(e.is_fallback),
      is_byok: Boolean(e.is_byok),
      duration_ms: e.duration_ms != null ? Number(e.duration_ms) : null,
      http_status: e.http_status != null ? Number(e.http_status) : null,
      error_code: e.error_code ? String(e.error_code) : null,
      error_summary: e.error_summary ? String(e.error_summary) : null,
      input_tokens: e.input_tokens != null ? Number(e.input_tokens) : null,
      output_tokens: e.output_tokens != null ? Number(e.output_tokens) : null,
      thinking_tokens: e.thinking_tokens != null ? Number(e.thinking_tokens) : null,
      cached_tokens: e.cached_tokens != null ? Number(e.cached_tokens) : null,
      embedding_tokens: e.embedding_tokens != null ? Number(e.embedding_tokens) : null,
      total_tokens: e.total_tokens != null ? Number(e.total_tokens) : null,
      estimated_cost_usd: e.estimated_cost_usd != null ? Number(e.estimated_cost_usd) : null,
      estimated_cost_inr: e.estimated_cost_inr != null ? Number(e.estimated_cost_inr) : null,
      created_at: String(e.created_at),
      completed_at: e.completed_at ? String(e.completed_at) : null,
    }))

    let chains = buildFallbackChains(normalized)
    if (onlyFallbacks) {
      chains = chains.filter((c) => c.hadFallback || c.retryCount > 0)
    }
    if (search) {
      chains = chains.filter(
        (c) =>
          c.requestId.toLowerCase().includes(search) ||
          c.feature.toLowerCase().includes(search) ||
          c.originalModel.toLowerCase().includes(search) ||
          c.finalModel.toLowerCase().includes(search) ||
          (c.failureReason || '').toLowerCase().includes(search) ||
          (c.userId || '').toLowerCase().includes(search)
      )
    }

    const total = chains.length
    const totalPages = Math.max(1, Math.ceil(total / limit))
    const offset = (page - 1) * limit

    return NextResponse.json({
      operations: chains.slice(offset, offset + limit),
      total,
      page,
      limit,
      totalPages,
      window,
    })
  } catch (err) {
    console.error('[Admin AI Operations GET] Error:', err)
    return NextResponse.json(
      { error: 'Failed to load AI operations timeline.' },
      { status: 500 }
    )
  }
}
