import { NextRequest, NextResponse } from 'next/server'
import { z } from 'zod'
import { verifyAdminApi } from '@/lib/admin/auth'
import { logAdminAction } from '@/lib/admin/audit'
import { getAdminClient } from '@/lib/admin/data'
import { invalidatePricingCache } from '@/lib/ai/telemetry/pricing'
import { broadcastAdminAiEvent } from '@/lib/ai/telemetry/realtime'
import { isMissingMigrationError } from '@/lib/ai/telemetry/supabase-admin'
import { isSameOrigin } from '@/lib/validation/origin'

export const dynamic = 'force-dynamic'

const createPricingVersionSchema = z.object({
  provider: z.enum(['gemini', 'nvidia', 'deepgram']),
  modelId: z.string().trim().min(2).max(160),
  billingTier: z.enum(['free', 'paid', 'all']).default('paid'),
  inputPricePer1mUsd: z.number().min(0),
  outputPricePer1mUsd: z.number().min(0),
  thinkingPricePer1mUsd: z.number().min(0).default(0),
  cachedInputPricePer1mUsd: z.number().min(0).default(0),
  embeddingPricePer1mUsd: z.number().min(0).default(0),
  toolUnitType: z.enum(['audio_second', 'tts_char', 'tool_token']).nullable().optional(),
  toolUnitPriceUsd: z.number().min(0).default(0),
  effectiveFrom: z.string().optional(),
  effectiveTo: z.string().nullable().optional(),
  pricingSource: z.string().trim().min(2).max(200),
  pricingVersion: z.string().trim().min(2).max(80),
  notes: z.string().max(400).optional(),
})

const updateFxSchema = z.object({
  rate: z.number().positive().max(10000),
  source: z.string().trim().min(2).max(200),
})

export async function GET() {
  const authResult = await verifyAdminApi()
  if (authResult instanceof NextResponse) return authResult

  try {
    const admin = getAdminClient()
    const [pricingRes, fxHistoryRes] = await Promise.all([
      admin.from('ai_model_pricing').select('*').order('created_at', { ascending: false }),
      admin
        .from('ai_fx_rates')
        .select('*')
        .eq('base_currency', 'USD')
        .eq('quote_currency', 'INR')
        .order('recorded_at', { ascending: false })
        .limit(25),
    ])

    if (pricingRes.error && isMissingMigrationError(pricingRes.error)) {
      return NextResponse.json({
        migrationPending: true,
        pricing: [],
        fxRates: [],
      })
    }

    return NextResponse.json({
      migrationPending: false,
      pricing: pricingRes.data || [],
      fxRates: fxHistoryRes.data || [],
    })
  } catch (err) {
    console.error('[Admin AI Pricing GET] Error:', err)
    return NextResponse.json({ error: 'Failed to load pricing configuration.' }, { status: 500 })
  }
}

export async function POST(request: NextRequest) {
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

  const parsed = createPricingVersionSchema.safeParse(body)
  if (!parsed.success) {
    return NextResponse.json(
      { error: parsed.error.issues.map((i) => i.message).join('; ') },
      { status: 400 }
    )
  }

  const admin = getAdminClient()
  const p = parsed.data
  const nowIso = new Date().toISOString()

  try {
    // Supersede prior active pricing row cleanly so historical events retain their FK pricing_version_id
    await admin
      .from('ai_model_pricing')
      .update({
        is_active: false,
        effective_to: nowIso,
      })
      .eq('provider', p.provider)
      .eq('model_id', p.modelId)
      .eq('billing_tier', p.billingTier)
      .eq('is_active', true)

    const { data: inserted, error } = await admin
      .from('ai_model_pricing')
      .insert({
        provider: p.provider,
        model_id: p.modelId,
        billing_tier: p.billingTier,
        input_price_per_1m_usd: p.inputPricePer1mUsd,
        output_price_per_1m_usd: p.outputPricePer1mUsd,
        thinking_price_per_1m_usd: p.thinkingPricePer1mUsd,
        cached_input_price_per_1m_usd: p.cachedInputPricePer1mUsd,
        embedding_price_per_1m_usd: p.embeddingPricePer1mUsd,
        tool_unit_type: p.toolUnitType || null,
        tool_unit_price_usd: p.toolUnitPriceUsd,
        effective_from: p.effectiveFrom || nowIso,
        effective_to: p.effectiveTo || null,
        currency: 'USD',
        pricing_source: p.pricingSource,
        pricing_version: p.pricingVersion,
        is_active: true,
        notes: p.notes || null,
        created_by: authorizedAdmin.email,
      })
      .select('*')
      .single()

    if (error) {
      return NextResponse.json({ error: error.message }, { status: 500 })
    }

    invalidatePricingCache()

    await logAdminAction({
      adminId: authorizedAdmin.user.id,
      adminEmail: authorizedAdmin.email,
      actionType: 'PUBLISH_AI_MODEL_PRICING',
      targetId: inserted?.id || p.modelId,
      details: p,
      reason: `Published pricing version ${p.pricingVersion} for ${p.provider}/${p.modelId}`,
    })

    await broadcastAdminAiEvent('pricing_updated', {
      type: 'model_pricing',
      provider: p.provider,
      model_id: p.modelId,
      pricing_version: p.pricingVersion,
    })

    return NextResponse.json({ success: true, pricing: inserted })
  } catch (err) {
    console.error('[Admin AI Pricing POST] Error:', err)
    return NextResponse.json({ error: 'Failed to create model pricing version.' }, { status: 500 })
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

  const parsed = updateFxSchema.safeParse(body)
  if (!parsed.success) {
    return NextResponse.json(
      { error: parsed.error.issues.map((i) => i.message).join('; ') },
      { status: 400 }
    )
  }

  const admin = getAdminClient()
  const nowIso = new Date().toISOString()

  try {
    await admin
      .from('ai_fx_rates')
      .update({ is_active: false })
      .eq('base_currency', 'USD')
      .eq('quote_currency', 'INR')
      .eq('is_active', true)

    const { data: inserted, error } = await admin
      .from('ai_fx_rates')
      .insert({
        base_currency: 'USD',
        quote_currency: 'INR',
        rate: parsed.data.rate,
        source: parsed.data.source,
        is_active: true,
        recorded_at: nowIso,
        updated_by: authorizedAdmin.email,
      })
      .select('*')
      .single()

    if (error) {
      return NextResponse.json({ error: error.message }, { status: 500 })
    }

    invalidatePricingCache()

    await logAdminAction({
      adminId: authorizedAdmin.user.id,
      adminEmail: authorizedAdmin.email,
      actionType: 'UPDATE_AI_FX_RATE',
      targetId: inserted?.id || 'USD_INR',
      details: parsed.data,
      reason: `Updated USD->INR FX rate to ${parsed.data.rate}`,
    })

    await broadcastAdminAiEvent('pricing_updated', {
      type: 'fx_rate',
      rate: parsed.data.rate,
      recorded_at: nowIso,
    })

    return NextResponse.json({ success: true, fxRate: inserted })
  } catch (err) {
    console.error('[Admin AI Pricing FX PUT] Error:', err)
    return NextResponse.json({ error: 'Failed to update FX rate.' }, { status: 500 })
  }
}
