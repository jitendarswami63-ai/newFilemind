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

const updateBudgetsSchema = z.object({
  platformDailyTokenBudget: z.number().int().min(0).nullable(),
  platformMonthlyTokenBudget: z.number().int().min(0).nullable(),
  providerMonthlyTokenBudgets: z.record(z.string(), z.number().int().min(0).nullable()).default({}),
})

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

  const parsed = updateBudgetsSchema.safeParse(body)
  if (!parsed.success) {
    return NextResponse.json(
      { error: parsed.error.issues.map((i) => i.message).join('; ') },
      { status: 400 }
    )
  }

  const admin = getAdminClient()
  const nowIso = new Date().toISOString()

  try {
    const { error } = await admin
      .from('ai_alert_configs')
      .update({
        platform_daily_token_budget: parsed.data.platformDailyTokenBudget,
        platform_monthly_token_budget: parsed.data.platformMonthlyTokenBudget,
        provider_monthly_token_budgets: parsed.data.providerMonthlyTokenBudgets,
        updated_by: authorizedAdmin.email,
        updated_at: nowIso,
      })
      .eq('id', 'global')

    if (error) {
      if (isMissingMigrationError(error) || error.code === '42703') {
        return NextResponse.json(
          {
            error:
              'Migration 24 (platform & provider token budget columns) has not been applied to Supabase yet.',
            migration24Pending: true,
          },
          { status: 409 }
        )
      }
      return NextResponse.json({ error: error.message }, { status: 500 })
    }

    invalidateAlertConfigCache()

    await logAdminAction({
      adminId: authorizedAdmin.user.id,
      adminEmail: authorizedAdmin.email,
      actionType: 'UPDATE_AI_TOKEN_BUDGETS',
      targetId: 'global',
      details: parsed.data,
      reason: 'Updated platform and provider token budgets',
    })

    await broadcastAdminAiEvent('quota_updated', {
      scope: 'platform_budget',
      updated_by: authorizedAdmin.email,
    })

    return NextResponse.json({ success: true })
  } catch (err) {
    console.error('[Admin AI Budgets PUT] Error:', err)
    return NextResponse.json({ error: 'Failed to update token budgets.' }, { status: 500 })
  }
}
