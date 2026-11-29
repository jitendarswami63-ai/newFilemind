import { NextRequest, NextResponse } from 'next/server'
import { z } from 'zod'
import { verifyAdminApi } from '@/lib/admin/auth'
import { logAdminAction } from '@/lib/admin/audit'
import { getAdminClient } from '@/lib/admin/data'
import { invalidateAlertConfigCache } from '@/lib/ai/telemetry/alerts'
import { broadcastAdminAiEvent } from '@/lib/ai/telemetry/realtime'
import { isMissingMigrationError } from '@/lib/ai/telemetry/supabase-admin'
import { isSameOrigin } from '@/lib/validation/origin'

export const dynamic = 'force-dynamic'

const updateAlertConfigSchema = z.object({
  dailySpendBudgetUsd: z.number().min(0),
  monthlySpendBudgetUsd: z.number().min(0),
  userWarningThresholds: z.array(z.number().int().min(1).max(200)).min(1).max(6),
  highTokenRequestThreshold: z.number().int().min(1000),
  spendSpikeHourlyUsd: z.number().min(0),
  excessiveRetryThreshold: z.number().int().min(1),
  repeatedQuotaErrorThreshold: z.number().int().min(1),
  repeatedIndexingFailThreshold: z.number().int().min(1),
  providerOutage5xxThreshold: z.number().int().min(1),
  windowMinutes: z.number().int().min(1).max(1440),
})

const patchAlertStatusSchema = z.object({
  alertId: z.string().uuid(),
  status: z.enum(['open', 'acknowledged', 'resolved']),
})

export async function GET() {
  const authResult = await verifyAdminApi()
  if (authResult instanceof NextResponse) return authResult

  try {
    const admin = getAdminClient()
    const [configRes, alertsRes] = await Promise.all([
      admin.from('ai_alert_configs').select('*').eq('id', 'global').maybeSingle(),
      admin.from('ai_alerts').select('*').order('last_triggered_at', { ascending: false }).limit(80),
    ])

    if (configRes.error && isMissingMigrationError(configRes.error)) {
      return NextResponse.json({
        migrationPending: true,
        config: null,
        alerts: [],
      })
    }

    return NextResponse.json({
      migrationPending: false,
      config: configRes.data || null,
      alerts: alertsRes.data || [],
    })
  } catch (err) {
    console.error('[Admin AI Alerts GET] Error:', err)
    return NextResponse.json({ error: 'Failed to load AI alerts.' }, { status: 500 })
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

  const parsed = updateAlertConfigSchema.safeParse(body)
  if (!parsed.success) {
    return NextResponse.json(
      { error: parsed.error.issues.map((i) => i.message).join('; ') },
      { status: 400 }
    )
  }

  const admin = getAdminClient()
  const c = parsed.data
  const nowIso = new Date().toISOString()

  try {
    const { data, error } = await admin
      .from('ai_alert_configs')
      .upsert(
        {
          id: 'global',
          daily_spend_budget_usd: c.dailySpendBudgetUsd,
          monthly_spend_budget_usd: c.monthlySpendBudgetUsd,
          user_warning_thresholds: c.userWarningThresholds,
          high_token_request_threshold: c.highTokenRequestThreshold,
          spend_spike_hourly_usd: c.spendSpikeHourlyUsd,
          excessive_retry_threshold: c.excessiveRetryThreshold,
          repeated_quota_error_threshold: c.repeatedQuotaErrorThreshold,
          repeated_indexing_fail_threshold: c.repeatedIndexingFailThreshold,
          provider_outage_5xx_threshold: c.providerOutage5xxThreshold,
          window_minutes: c.windowMinutes,
          updated_by: authorizedAdmin.email,
          updated_at: nowIso,
        },
        { onConflict: 'id' }
      )
      .select('*')
      .single()

    if (error) {
      return NextResponse.json({ error: error.message }, { status: 500 })
    }

    invalidateAlertConfigCache()

    await logAdminAction({
      adminId: authorizedAdmin.user.id,
      adminEmail: authorizedAdmin.email,
      actionType: 'UPDATE_AI_ALERT_CONFIG',
      targetId: 'global',
      details: c,
      reason: 'Updated global AI alert thresholds',
    })

    return NextResponse.json({ success: true, config: data })
  } catch (err) {
    console.error('[Admin AI Alerts PUT] Error:', err)
    return NextResponse.json({ error: 'Failed to save alert settings.' }, { status: 500 })
  }
}

export async function PATCH(request: NextRequest) {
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

  const parsed = patchAlertStatusSchema.safeParse(body)
  if (!parsed.success) {
    return NextResponse.json(
      { error: parsed.error.issues.map((i) => i.message).join('; ') },
      { status: 400 }
    )
  }

  const admin = getAdminClient()
  const nowIso = new Date().toISOString()

  try {
    const { data, error } = await admin
      .from('ai_alerts')
      .update({
        status: parsed.data.status,
        acknowledged_at: nowIso,
        acknowledged_by: authorizedAdmin.email,
      })
      .eq('id', parsed.data.alertId)
      .select('*')
      .single()

    if (error) {
      return NextResponse.json({ error: error.message }, { status: 500 })
    }

    await logAdminAction({
      adminId: authorizedAdmin.user.id,
      adminEmail: authorizedAdmin.email,
      actionType: 'UPDATE_AI_ALERT_STATUS',
      targetId: parsed.data.alertId,
      details: { status: parsed.data.status },
      reason: `Marked AI alert ${parsed.data.status}`,
    })

    await broadcastAdminAiEvent('alert_triggered', {
      id: parsed.data.alertId,
      status: parsed.data.status,
      acknowledged_by: authorizedAdmin.email,
    })

    return NextResponse.json({ success: true, alert: data })
  } catch (err) {
    console.error('[Admin AI Alerts PATCH] Error:', err)
    return NextResponse.json({ error: 'Failed to update alert status.' }, { status: 500 })
  }
}
