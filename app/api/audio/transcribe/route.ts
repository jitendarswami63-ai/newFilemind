import { NextRequest, NextResponse } from 'next/server'
import { createClient } from '@/lib/supabase/server'
import { isSameOrigin } from '@/lib/validation/origin'
import { enforceRateLimit, rateLimitErrorResponse } from '@/lib/security/rate-limit'
import { getUserByokKey } from '@/lib/security/byok-store'
import { getServerUserEntitlements } from '@/lib/subscription/plan-server'
import { checkGlobalMonthlyBudget, reconcileUserAiQuota, reserveUserAiQuota } from '@/lib/ai/telemetry/quota'
import { createTelemetryRequestId } from '@/lib/ai/telemetry/recorder'
import {
  transcribeAudio,
  sanitizeDeepgramError,
  MAX_AUDIO_BYTES,
  MIN_AUDIO_BYTES,
  SUPPORTED_AUDIO_MIME_TYPES,
} from '@/lib/audio/deepgram'

export const dynamic = 'force-dynamic'

export async function POST(request: NextRequest) {
  if (!isSameOrigin(request)) {
    return NextResponse.json({ error: 'Invalid origin' }, { status: 403 })
  }

  try {
    // 1. Authenticate user session
    const supabase = await createClient()
    const {
      data: { user },
      error: authError,
    } = await supabase.auth.getUser()

    if (authError || !user) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
    }

    const rateLimit = await enforceRateLimit('audio_transcribe', 'user', user.id)
    if (!rateLimit.allowed) {
      return rateLimitErrorResponse(rateLimit)
    }

    const entitlements = await getServerUserEntitlements(user.id, user.user_metadata, false)
    const byokApiKey = await getUserByokKey(user.id)
    const isStrictFreeByok = !entitlements.isPaidPlan && Boolean(byokApiKey)

    if (!byokApiKey) {
      const budget = await checkGlobalMonthlyBudget()
      if (!budget.allowed) {
        return NextResponse.json(
          {
            error: 'Voice transcription is temporarily paused because the monthly AI budget limit has been reached.',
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
      feature: 'audio_stt',
      tier: entitlements.tier,
      estimatedTokens: 0,
      skipHardLimits: isStrictFreeByok || !entitlements.isPaidPlan,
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

    // 2. Parse multipart form data or request body
    const contentTypeHeader = request.headers.get('content-type') || ''
    let audioBuffer: Buffer
    let mimeType = 'audio/webm'

    if (contentTypeHeader.includes('multipart/form-data')) {
      const formData = await request.formData()
      const audioFile = formData.get('file')

      if (!audioFile || !(audioFile instanceof Blob)) {
        await reconcileUserAiQuota({
          reservationId: reservation.reservationId,
          userId: user.id,
          countRequest: false,
          tier: entitlements.tier,
        })
        return NextResponse.json(
          { error: 'No audio file provided in request.' },
          { status: 400 }
        )
      }

      if (audioFile.type) {
        mimeType = audioFile.type
      }

      const explicitMime = formData.get('mimeType')
      if (typeof explicitMime === 'string' && explicitMime.trim()) {
        mimeType = explicitMime.trim()
      }

      const arrayBuffer = await audioFile.arrayBuffer()
      audioBuffer = Buffer.from(arrayBuffer)
    } else {
      // Direct raw binary audio stream
      mimeType = contentTypeHeader.split(';')[0].trim() || 'audio/webm'
      const arrayBuffer = await request.arrayBuffer()
      audioBuffer = Buffer.from(arrayBuffer)
    }

    // 3. Validate audio payload size
    if (audioBuffer.length === 0 || audioBuffer.length < MIN_AUDIO_BYTES) {
      await reconcileUserAiQuota({
        reservationId: reservation.reservationId,
        userId: user.id,
        countRequest: false,
        tier: entitlements.tier,
      })
      return NextResponse.json(
        { error: 'Audio recording is empty or corrupt. Please speak into your microphone and try again.' },
        { status: 400 }
      )
    }

    if (audioBuffer.length > MAX_AUDIO_BYTES) {
      await reconcileUserAiQuota({
        reservationId: reservation.reservationId,
        userId: user.id,
        countRequest: false,
        tier: entitlements.tier,
      })
      return NextResponse.json(
        {
          error: `Audio recording exceeds maximum allowed size of 25MB (size: ${(
            audioBuffer.length /
            (1024 * 1024)
          ).toFixed(1)}MB). Please record a shorter question.`,
        },
        { status: 413 }
      )
    }

    // 4. Validate MIME type
    const baseMime = mimeType.split(';')[0].trim().toLowerCase()
    const isSupportedMime =
      SUPPORTED_AUDIO_MIME_TYPES.some((m) => m.toLowerCase().startsWith(baseMime)) ||
      baseMime === 'application/octet-stream'

    if (!isSupportedMime) {
      console.warn(`[Audio Transcribe] Unrecognized audio MIME type: ${mimeType}`)
    }

    // 5. Transcribe using Deepgram STT
    const telemetryTotals = { tokens: 0, costUsd: 0 }
    let succeeded = false
    let result
    try {
      result = await transcribeAudio(audioBuffer, mimeType, {
        telemetry: {
          requestId,
          userId: user.id,
          feature: 'audio_stt',
          triggerSource: 'audio_transcribe_route',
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

    return NextResponse.json({
      success: true,
      transcript: result.transcript,
      confidence: result.confidence,
      wordsCount: result.wordsCount,
      hasSpeech: Boolean(result.transcript && result.transcript.trim().length > 0),
    })
  } catch (error: unknown) {
    console.error('[Audio Transcribe API] Error:', error instanceof Error ? error.message : error)
    const sanitizedError = sanitizeDeepgramError(error)
    const status = sanitizedError.includes('not configured') ? 503 : 500
    return NextResponse.json({ error: sanitizedError }, { status })
  }
}
