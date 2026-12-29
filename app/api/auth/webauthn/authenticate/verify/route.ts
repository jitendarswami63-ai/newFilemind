import { NextResponse } from 'next/server'
import { verifyAuthenticationResponse } from '@simplewebauthn/server'
import type { AuthenticationResponseJSON } from '@simplewebauthn/server'
import { createClient } from '@/lib/supabase/server'
import {
  validateRequestOriginConsistency,
  verifyChallengeToken,
  consumeChallenge,
  getServiceRoleClient,
  createBiometricLease,
} from '@/lib/auth/webauthn'
import { enforceRateLimit, rateLimitErrorResponse } from '@/lib/security/rate-limit'

export const dynamic = 'force-dynamic'

export async function POST(request: Request) {
  try {
    const supabase = await createClient()
    const { data: { user }, error: userError } = await supabase.auth.getUser()

    if (userError || !user) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
    }

    const rateLimit = await enforceRateLimit('webauthn_auth', 'user', user.id)
    if (!rateLimit.allowed) {
      return rateLimitErrorResponse(rateLimit)
    }

    const body = await request.json()
    const response = (body.response || body.authenticationResponse) as AuthenticationResponseJSON
    const challengeToken = body.challengeToken as string
    const documentId = body.documentId as string | undefined

    if (!response || !challengeToken) {
      return NextResponse.json({ error: 'Missing authentication payload or challenge' }, { status: 400 })
    }

    const originCheck = validateRequestOriginConsistency(request)
    if (!originCheck.ok) {
      return NextResponse.json({ error: originCheck.error || 'Untrusted request origin' }, { status: 403 })
    }

    const parsedPreview = verifyChallengeToken(challengeToken)
    if (!parsedPreview || parsedPreview.userId !== user.id || parsedPreview.purpose !== 'authenticate') {
      return NextResponse.json({ error: 'Challenge expired or invalid. Please retry.' }, { status: 400 })
    }

    if (parsedPreview.documentId) {
      if (documentId && documentId !== parsedPreview.documentId) {
        return NextResponse.json(
          { error: 'Document ID does not match the issued challenge.' },
          { status: 400 }
        )
      }
    } else if (documentId) {
      return NextResponse.json(
        { error: 'Challenge is not bound to a document ID.' },
        { status: 400 }
      )
    }

    const challengeData = await consumeChallenge(challengeToken, user.id, {
      expectedPurpose: 'authenticate',
      expectedDocumentId: parsedPreview.documentId,
    })
    if (!challengeData || challengeData.userId !== user.id) {
      return NextResponse.json({ error: 'Challenge expired or invalid. Please retry.' }, { status: 400 })
    }

    const targetDocId = challengeData.documentId

    const supabaseAdmin = getServiceRoleClient()
    const { data: credentialRecord, error: credError } = await supabaseAdmin
      .from('biometric_credentials')
      .select('*')
      .eq('user_id', user.id)
      .eq('credential_id', response.id)
      .single()

    if (credError || !credentialRecord) {
      return NextResponse.json({ error: 'Biometric credential not recognized.' }, { status: 400 })
    }

    const publicKeyBuffer = Buffer.from(credentialRecord.public_key, 'base64url')

    const verification = await verifyAuthenticationResponse({
      response,
      expectedChallenge: challengeData.challenge,
      expectedOrigin: originCheck.config.allowedOrigins,
      expectedRPID: originCheck.config.allowedRPIDs,
      credential: {
        id: credentialRecord.credential_id,
        publicKey: publicKeyBuffer,
        counter: Number(credentialRecord.counter || 0),
      },
      requireUserVerification: true,
    })

    if (!verification.verified || !verification.authenticationInfo) {
      return NextResponse.json({ error: 'Biometric verification failed.' }, { status: 400 })
    }

    await supabaseAdmin
      .from('biometric_credentials')
      .update({
        counter: verification.authenticationInfo.newCounter,
        last_used_at: new Date().toISOString(),
      })
      .eq('id', credentialRecord.id)

    let leaseId: string | undefined
    let expiresAt: string | undefined

    if (targetDocId) {
      const lease = await createBiometricLease(user.id, targetDocId, credentialRecord.credential_id)
      leaseId = lease.leaseId
      expiresAt = lease.expiresAt
    }

    return NextResponse.json({
      verified: true,
      documentId: targetDocId,
      leaseId,
      expiresAt,
    })
  } catch (err: unknown) {
    return NextResponse.json(
      { error: err instanceof Error ? err.message : 'Biometric verification failed' },
      { status: 500 }
    )
  }
}
