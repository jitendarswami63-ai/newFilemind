import { NextRequest, NextResponse } from 'next/server'
import { createClient } from '@/lib/supabase/server'
import { isSameOrigin } from '@/lib/validation/origin'
import { enforceRateLimit, rateLimitErrorResponse } from '@/lib/security/rate-limit'
import { getUserByokKey } from '@/lib/security/byok-store'
import { getServerUserEntitlements } from '@/lib/subscription/plan-server'
import { checkGlobalMonthlyBudget, reconcileUserAiQuota, reserveUserAiQuota } from '@/lib/ai/telemetry/quota'
import { createTelemetryRequestId } from '@/lib/ai/telemetry/recorder'
import {
  synthesizeSpeech,
  sanitizeDeepgramError,
  MAX_RAW_TTS_INPUT_LENGTH,
} from '@/lib/audio/deepgram'
import { z } from 'zod'

export const dynamic = 'force-dynamic'

const synthesizeSchema = z.object({
  text: z
    .string()
    .trim()
    .min(1, 'Text to synthesize cannot be empty.')
    .max(MAX_RAW_TTS_INPUT_LENGTH, `Text exceeds maximum allowed length of ${MAX_RAW_TTS_INPUT_LENGTH} characters.`),
  voice: z.string().optional(),
})

export async function POST(request: NextRequest) {
  if (!isSameOrigin(request)) {
    return NextResponse.json({ error: 'Invalid origin' }, { status: 403 })
  }

  try {
    const supabase = await createClient()
    const {
      data: { user },
      error: authError,
    } = await supabase.auth.getUser()

    if (authError || !user) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
    }

    const rateLimit = await enforceRateLimit('audio_synthesize', 'user', user.id)
    if (!rateLimit.allowed) {
      return rateLimitErrorResponse(rateLimit)
    }

    const entitlements = await getServerUserEntitlements(user.id, user.user_metadata, false)
    if (!entitlements.hasAiFeatures) {
      return NextResponse.json(
        {
          error: 'Voice synthesis is available on Pro and Elite plans.',
          code: 'PLAN_UPGRADE_REQUIRED',
        },
        { status: 403 }
      )
    }

    let body: unknown
    try {
      body = await request.json()
    } catch {
      return NextResponse.json({ error: 'Invalid JSON request payload' }, { status: 400 })
    }

    const parseResult = synthesizeSchema.safeParse(body)
    if (!parseResult.success) {
      const errorMsg = parseResult.error.issues.map((i) => i.message).join('; ')
      return NextResponse.json({ error: errorMsg }, { status: 400 })
    }

    const { text, voice } = parseResult.data
    const byokApiKey = await getUserByokKey(user.id)
    const isStrictFreeByok = !entitlements.isPaidPlan && Boolean(byokApiKey)

    if (!byokApiKey) {
      const budget = await checkGlobalMonthlyBudget()
      if (!budget.allowed) {
        return NextResponse.json(
          {
            error: 'Voice synthesis is temporarily paused because the monthly AI budget limit has been reached.',
            code: 'MONTHLY_BUDGET_REACHED',
          },
          { status: 429 }
        )
      }
    }

    const requestId = createTelemetryRequestId()
    const reservation = await reserveUserAiQuota({
      userId: user.id,
      requestId,
      feature: 'audio_tts',
      tier: entitlements.tier,
      estimatedTokens: 0,
      skipHardLimits: isStrictFreeByok,
    })

    if (!reservation.allowed) {
      return NextResponse.json(
        {
          error: reservation.statusMessage || 'AI usage allowance exceeded.',
          code: reservation.reasonCode || 'AI_LIMIT_EXCEEDED',
        },
        { status: 429 }
      )
    }

    const telemetryTotals = { tokens: 0, costUsd: 0 }
    let succeeded = false
    let synthResult
    try {
      synthResult = await synthesizeSpeech(text, {
        voice,
        telemetry: {
          requestId,
          userId: user.id,
          feature: 'audio_tts',
          triggerSource: 'audio_synthesize_route',
          billingTier: entitlements.tier,
          isByok: false,
          _totals: telemetryTotals,
        },
      })
      succeeded = true
    } finally {
      await reconcileUserAiQuota({
        reservationId: reservation.reservationId,
        userId: user.id,
        actualTokens: 0,
        actualCostUsd: telemetryTotals.costUsd,
        countRequest: succeeded,
        syncAskCounter: false,
        tier: entitlements.tier,
      })
    }

    const { audioBuffer, contentType } = synthResult

    return new Response(new Uint8Array(audioBuffer), {
      status: 200,
      headers: {
        'Content-Type': contentType || 'audio/mpeg',
        'Content-Length': audioBuffer.length.toString(),
        'Cache-Control': 'private, max-age=1800',
      },
    })
  } catch (error: unknown) {
    console.error('[Audio Synthesize API] Error:', error instanceof Error ? error.message : error)
    const sanitizedError = sanitizeDeepgramError(error)
    const status = sanitizedError.includes('not configured') ? 503 : 500
    return NextResponse.json({ error: sanitizedError }, { status })
  }
}
