import { NextRequest, NextResponse } from 'next/server'
import { z } from 'zod'
import { verifyAdminApi } from '@/lib/admin/auth'
import { logAdminAction } from '@/lib/admin/audit'
import { getAdminClient } from '@/lib/admin/data'
import { broadcastAdminAiEvent } from '@/lib/ai/telemetry/realtime'
import { isMissingMigrationError } from '@/lib/ai/telemetry/supabase-admin'
import { isSameOrigin } from '@/lib/validation/origin'

export const dynamic = 'force-dynamic'

const planLimitSchema = z.object({
  targetType: z.literal('plan'),
  tier: z.enum(['free', 'pro', 'elite']),
  dailyTokenLimit: z.number().int().min(0).nullable(),
  monthlyTokenLimit: z.number().int().min(0).nullable(),
  dailyRequestLimit: z.number().int().min(0).nullable(),
  monthlyRequestLimit: z.number().int().min(0).nullable(),
  monthlySpendLimitUsd: z.number().min(0).nullable(),
  warningThresholds: z.array(z.number().int().min(1).max(200)).min(1).max(6).default([75, 90, 100]),
  hardLimitEnabled: z.boolean().default(true),
  reason: z.string().max(300).optional(),
})

const userOverrideSchema = z.object({
  targetType: z.literal('user'),
  userId: z.string().uuid(),
  resetToPlanDefaults: z.boolean().optional(),
  dailyTokenLimit: z.number().int().min(0).nullable().optional(),
  monthlyTokenLimit: z.number().int().min(0).nullable().optional(),
  dailyRequestLimit: z.number().int().min(0).nullable().optional(),
  monthlyRequestLimit: z.number().int().min(0).nullable().optional(),
  monthlySpendLimitUsd: z.number().min(0).nullable().optional(),
  warningThresholds: z.array(z.number().int().min(1).max(200)).min(1).max(6).nullable().optional(),
  hardLimitEnabled: z.boolean().nullable().optional(),
  notes: z.string().max(500).nullable().optional(),
  reason: z.string().max(300).optional(),
})

const putLimitsSchema = z.discriminatedUnion('targetType', [
  planLimitSchema,
  userOverrideSchema,
])

export async function GET() {
  const authResult = await verifyAdminApi()
  if (authResult instanceof NextResponse) return authResult

  try {
    const admin = getAdminClient()
    const [planRes, overridesRes] = await Promise.all([
      admin.from('ai_plan_default_limits').select('*').order('tier', { ascending: true }),
      admin.from('ai_user_limits').select('*').order('updated_at', { ascending: false }),
    ])

    if (planRes.error && isMissingMigrationError(planRes.error)) {
      return NextResponse.json({
        migrationPending: true,
        planDefaults: [],
        userOverrides: [],
      })
    }

    return NextResponse.json({
      migrationPending: false,
      planDefaults: planRes.data || [],
      userOverrides: overridesRes.data || [],
    })
  } catch (err) {
    console.error('[Admin AI Limits GET] Error:', err)
    return NextResponse.json({ error: 'Failed to load AI limits.' }, { status: 500 })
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

  const parsed = putLimitsSchema.safeParse(body)
  if (!parsed.success) {
    return NextResponse.json(
      { error: parsed.error.issues.map((i) => i.message).join('; ') },
      { status: 400 }
    )
  }

  const admin = getAdminClient()
  const nowIso = new Date().toISOString()

  try {
    const payload = parsed.data
    if (payload.targetType === 'plan') {
      const { error } = await admin.from('ai_plan_default_limits').upsert(
        {
          tier: payload.tier,
          daily_token_limit: payload.dailyTokenLimit,
          monthly_token_limit: payload.monthlyTokenLimit,
          daily_request_limit: payload.dailyRequestLimit,
          monthly_request_limit: payload.monthlyRequestLimit,
          monthly_spend_limit_usd: payload.monthlySpendLimitUsd,
          warning_thresholds: payload.warningThresholds,
          hard_limit_enabled: payload.hardLimitEnabled,
          updated_by: authorizedAdmin.email,
          updated_at: nowIso,
        },
        { onConflict: 'tier' }
      )

      if (error) {
        return NextResponse.json({ error: error.message }, { status: 500 })
      }

      await logAdminAction({
        adminId: authorizedAdmin.user.id,
        adminEmail: authorizedAdmin.email,
        actionType: 'UPDATE_AI_PLAN_LIMITS',
        targetId: payload.tier,
        details: {
          tier: payload.tier,
          dailyTokenLimit: payload.dailyTokenLimit,
          monthlyTokenLimit: payload.monthlyTokenLimit,
          dailyRequestLimit: payload.dailyRequestLimit,
          monthlyRequestLimit: payload.monthlyRequestLimit,
          monthlySpendLimitUsd: payload.monthlySpendLimitUsd,
          hardLimitEnabled: payload.hardLimitEnabled,
        },
        reason: payload.reason || 'Updated plan-wide AI limits',
      })

      await broadcastAdminAiEvent('quota_updated', {
        scope: 'plan_default',
        tier: payload.tier,
      })

      return NextResponse.json({ success: true })
    }

    if (payload.resetToPlanDefaults) {
      const { error } = await admin
        .from('ai_user_limits')
        .delete()
        .eq('user_id', payload.userId)
      if (error) {
        return NextResponse.json({ error: error.message }, { status: 500 })
      }

      await logAdminAction({
        adminId: authorizedAdmin.user.id,
        adminEmail: authorizedAdmin.email,
        actionType: 'RESET_USER_AI_LIMITS',
        targetId: payload.userId,
        reason: payload.reason || 'Reset user AI limits to plan defaults',
      })

      await broadcastAdminAiEvent('quota_updated', {
        scope: 'user_reset',
        user_id: payload.userId,
      })

      return NextResponse.json({ success: true })
    }

    const { error } = await admin.from('ai_user_limits').upsert(
      {
        user_id: payload.userId,
        daily_token_limit: payload.dailyTokenLimit ?? null,
        monthly_token_limit: payload.monthlyTokenLimit ?? null,
        daily_request_limit: payload.dailyRequestLimit ?? null,
        monthly_request_limit: payload.monthlyRequestLimit ?? null,
        monthly_spend_limit_usd: payload.monthlySpendLimitUsd ?? null,
        warning_thresholds: payload.warningThresholds ?? [75, 90, 100],
        hard_limit_enabled: payload.hardLimitEnabled ?? null,
        notes: payload.notes ?? null,
        updated_by: authorizedAdmin.email,
        updated_at: nowIso,
      },
      { onConflict: 'user_id' }
    )

    if (error) {
      return NextResponse.json({ error: error.message }, { status: 500 })
    }

    await logAdminAction({
      adminId: authorizedAdmin.user.id,
      adminEmail: authorizedAdmin.email,
      actionType: 'UPDATE_USER_AI_LIMITS',
      targetId: payload.userId,
      details: {
        dailyTokenLimit: payload.dailyTokenLimit,
        monthlyTokenLimit: payload.monthlyTokenLimit,
        dailyRequestLimit: payload.dailyRequestLimit,
        monthlyRequestLimit: payload.monthlyRequestLimit,
        monthlySpendLimitUsd: payload.monthlySpendLimitUsd,
        hardLimitEnabled: payload.hardLimitEnabled,
      },
      reason: payload.reason || 'Updated individual user AI limits',
    })

    await broadcastAdminAiEvent('quota_updated', {
      scope: 'user_override',
      user_id: payload.userId,
    })

    return NextResponse.json({ success: true })
  } catch (err) {
    console.error('[Admin AI Limits PUT] Error:', err)
    return NextResponse.json({ error: 'Failed to save AI limit configuration.' }, { status: 500 })
  }
}
