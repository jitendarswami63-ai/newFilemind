import { NextRequest, NextResponse } from 'next/server'
import { z } from 'zod'
import { verifyAdminApi } from '@/lib/admin/auth'
import { logAdminAction } from '@/lib/admin/audit'
import { getAdminClient } from '@/lib/admin/data'
import { resolveUsageDateWindow } from '@/lib/admin/ai-usage-aggregator'
import {
  aggregateAgentUsageRows,
  aggregateModelWiseRows,
  getBillingPeriodInfo,
  type LedgerEventInput,
  type ModelAllocationConfig,
} from '@/lib/admin/model-allocation-core'
import { REFERENCE_MODEL_PRICING } from '@/lib/ai/telemetry/pricing-core'
import { broadcastAdminAiEvent } from '@/lib/ai/telemetry/realtime'
import { isMissingMigrationError } from '@/lib/ai/telemetry/supabase-admin'
import { isSameOrigin } from '@/lib/validation/origin'

export const dynamic = 'force-dynamic'

const upsertModelAllocationSchema = z.object({
  provider: z.string().trim().min(2).max(40),
  modelId: z.string().trim().min(2).max(160),
  monthlyTokenLimit: z.number().int().min(0).nullable(),
  dailyTokenLimit: z.number().int().min(0).nullable().optional(),
  alertThresholds: z.array(z.number().int().min(1).max(200)).min(1).max(6).default([50, 75, 90, 100]),
  hardLimitEnabled: z.boolean().default(false),
  notes: z.string().max(400).nullable().optional(),
})

export async function GET(request: NextRequest) {
  const authResult = await verifyAdminApi()
  if (authResult instanceof NextResponse) return authResult

  try {
    const sp = request.nextUrl.searchParams
    const window = resolveUsageDateWindow(
      sp.get('range') || '30d',
      sp.get('from') || undefined,
      sp.get('to') || undefined
    )
    const admin = getAdminClient()

    const [eventsRes, pricingRes, allocRes] = await Promise.all([
      admin
        .from('ai_usage_events')
        .select(
          'provider, actual_model, feature, trigger_source, user_id, document_id, request_status, input_tokens, output_tokens, cached_tokens, thinking_tokens, embedding_tokens, total_tokens, token_accuracy, estimated_cost_usd, estimated_cost_inr, created_at, completed_at'
        )
        .gte('created_at', window.startIso)
        .lte('created_at', window.endIso)
        .order('created_at', { ascending: false })
        .limit(5000),
      admin.from('ai_model_pricing').select('provider, model_id').eq('is_active', true),
      admin.from('ai_model_allocations').select('*'),
    ])

    const migration25Pending = Boolean(
      allocRes.error && (isMissingMigrationError(allocRes.error) || allocRes.error.code === '42P01')
    )

    const knownModels: Array<{ provider: string; modelId: string }> =
      Array.isArray(pricingRes.data) && pricingRes.data.length > 0
        ? pricingRes.data.map((r) => ({ provider: String(r.provider), modelId: String(r.model_id) }))
        : REFERENCE_MODEL_PRICING.map((r) => ({ provider: r.provider, modelId: r.model_id }))

    const allocations: ModelAllocationConfig[] =
      !migration25Pending && Array.isArray(allocRes.data)
        ? allocRes.data.map((r) => ({
            provider: String(r.provider),
            modelId: String(r.model_id),
            monthlyTokenLimit: r.monthly_token_limit != null ? Number(r.monthly_token_limit) : null,
            dailyTokenLimit: r.daily_token_limit != null ? Number(r.daily_token_limit) : null,
            alertThresholds: Array.isArray(r.alert_thresholds)
              ? r.alert_thresholds.map(Number)
              : [50, 75, 90, 100],
            hardLimitEnabled: Boolean(r.hard_limit_enabled),
            notes: r.notes ?? null,
            updatedBy: r.updated_by ?? null,
            updatedAt: r.updated_at ?? null,
          }))
        : []

    const events = (eventsRes.data || []) as LedgerEventInput[]
    const models = aggregateModelWiseRows({
      events,
      allocations,
      knownModels,
    })
    const agents = aggregateAgentUsageRows(events)
    const billingPeriod = getBillingPeriodInfo()

    const totalAllocated = models.reduce(
      (sum, m) => (m.monthlyAllocatedTokens !== null ? sum + m.monthlyAllocatedTokens : sum),
      0
    )
    const hasAnyAllocation = models.some((m) => m.monthlyAllocatedTokens !== null)
    const totalConsumed = models.reduce((sum, m) => sum + m.totalTokens, 0)
    const totalMonthlyConsumedForAllocated = models.reduce(
      (sum, m) => (m.monthlyAllocatedTokens !== null ? sum + m.monthlyConsumedTokens : sum),
      0
    )

    return NextResponse.json({
      migration25Pending,
      billingPeriod,
      window,
      syncedAt: new Date().toISOString(),
      summary: {
        totalAllocatedTokens: hasAnyAllocation ? totalAllocated : null,
        totalConsumedTokens: totalConsumed,
        remainingAllocatedTokens: hasAnyAllocation
          ? totalAllocated - totalMonthlyConsumedForAllocated
          : null,
        totalInputTokens: models.reduce((sum, m) => sum + m.inputTokens, 0),
        totalOutputTokens: models.reduce((sum, m) => sum + m.outputTokens, 0),
        estimatedCostUsd: Number(models.reduce((sum, m) => sum + m.estimatedCostUsd, 0).toFixed(6)),
        estimatedCostInr: Number(models.reduce((sum, m) => sum + m.estimatedCostInr, 0).toFixed(4)),
        totalSuccessRequests: models.reduce((sum, m) => sum + m.successCount, 0),
        totalFailedRequests: models.reduce((sum, m) => sum + m.failedCount, 0),
        unreportedEventsCount: models.reduce((sum, m) => sum + m.unreportedEvents, 0),
      },
      models,
      agents,
    })
  } catch (err) {
    console.error('[Admin Model Allocations GET] Error:', err)
    return NextResponse.json(
      { error: 'Failed to load model token allocations.' },
      { status: 500 }
    )
  }
}

export async function PUT(request: NextRequest) {
  if (!isSameOrigin(request)) {
    return NextResponse.json({ error: 'Invalid origin' }, { status: 403 })
  }

  const authResult = await verifyAdminApi()
  if (authResult instanceof NextResponse) return authResult
  const { admin: authorizedAdmin } = authResult

  let body: unknown
  try {
    body = await request.json()
  } catch {
    return NextResponse.json({ error: 'Invalid JSON payload' }, { status: 400 })
  }

  const parsed = upsertModelAllocationSchema.safeParse(body)
  if (!parsed.success) {
    return NextResponse.json(
      { error: parsed.error.issues.map((i) => i.message).join('; ') },
      { status: 400 }
    )
  }

  const p = parsed.data
  const admin = getAdminClient()
  const nowIso = new Date().toISOString()

  try {
    const { data, error } = await admin
      .from('ai_model_allocations')
      .upsert(
        {
          provider: p.provider.toLowerCase(),
          model_id: p.modelId,
          monthly_token_limit: p.monthlyTokenLimit,
          daily_token_limit: p.dailyTokenLimit ?? null,
          alert_thresholds: p.alertThresholds,
          hard_limit_enabled: p.hardLimitEnabled,
          notes: p.notes ?? null,
          updated_by: authorizedAdmin.email,
          updated_at: nowIso,
        },
        { onConflict: 'provider,model_id' }
      )
      .select('*')
      .single()

    if (error) {
      if (isMissingMigrationError(error) || error.code === '42P01') {
        return NextResponse.json(
          {
            error:
              'Migration 25 (ai_model_allocations) has not been applied to Supabase yet.',
            migration25Pending: true,
          },
          { status: 409 }
        )
      }
      return NextResponse.json({ error: error.message }, { status: 500 })
    }

    await logAdminAction({
      adminId: authorizedAdmin.user.id,
      adminEmail: authorizedAdmin.email,
      actionType: 'UPDATE_MODEL_TOKEN_ALLOCATION',
      targetId: `${p.provider}:${p.modelId}`,
      details: p,
      reason: `Updated token allocation for ${p.provider}/${p.modelId}`,
    })

    await broadcastAdminAiEvent('quota_updated', {
      scope: 'model_allocation',
      provider: p.provider,
      model_id: p.modelId,
    })

    return NextResponse.json({ success: true, allocation: data })
  } catch (err) {
    console.error('[Admin Model Allocations PUT] Error:', err)
    return NextResponse.json(
      { error: 'Failed to save model token allocation.' },
      { status: 500 }
    )
  }
}
