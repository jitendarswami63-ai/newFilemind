import { NextResponse } from 'next/server'
import { generateRegistrationOptions } from '@simplewebauthn/server'
import { createClient } from '@/lib/supabase/server'
import { validateRequestOriginConsistency, storeChallenge, listUserBiometricCredentials } from '@/lib/auth/webauthn'
import { getServerUserTier } from '@/lib/subscription/plan-server'

export const dynamic = 'force-dynamic'

export async function POST(request: Request) {
  try {
    const supabase = await createClient()
    const { data: { user }, error: userError } = await supabase.auth.getUser()

    if (userError || !user) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
    }

    const tier = await getServerUserTier(user)
    if (tier !== 'elite') {
      return NextResponse.json(
        {
          error: 'Biometric hardware vault encryption is exclusive to the Elite Intelligence plan (₹499/mo). Please upgrade to enroll hardware keys.',
          code: 'ELITE_TIER_REQUIRED',
        },
        { status: 403 }
      )
    }

    const originCheck = validateRequestOriginConsistency(request)
    if (!originCheck.ok) {
      return NextResponse.json({ error: originCheck.error || 'Untrusted request origin' }, { status: 403 })
    }
    const { rpName, rpID } = originCheck.config
    const existingCreds = await listUserBiometricCredentials(user.id)

    const excludeCredentials = existingCreds.map((c) => ({
      id: c.credential_id,
    }))

    const options = await generateRegistrationOptions({
      rpName,
      rpID,
      userID: Buffer.from(user.id, 'utf8'),
      userName: user.email || 'contact@filemindhub.xyz',
      userDisplayName: (user.user_metadata?.full_name as string) || user.email || 'FileMind User',
      attestationType: 'none',
      excludeCredentials,
      authenticatorSelection: {
        authenticatorAttachment: 'platform',
        userVerification: 'required',
        residentKey: 'preferred',
      },
    })

    const challengeToken = await storeChallenge(user.id, options.challenge, undefined, {
      purpose: 'register',
    })

    return NextResponse.json({ options, challengeToken })
  } catch (err: unknown) {
    return NextResponse.json(
      { error: err instanceof Error ? err.message : 'Failed to generate registration options' },
      { status: 500 }
    )
  }
}
