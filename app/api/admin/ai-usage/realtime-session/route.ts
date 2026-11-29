import { NextRequest, NextResponse } from 'next/server'
import { verifyAdminApi } from '@/lib/admin/auth'
import { getAdminClient } from '@/lib/admin/data'
import { ADMIN_AI_TELEMETRY_TOPIC } from '@/lib/ai/telemetry/realtime'
import { isMissingMigrationError } from '@/lib/ai/telemetry/supabase-admin'
import { isSameOrigin } from '@/lib/validation/origin'

export const dynamic = 'force-dynamic'

/**
 * Registers or refreshes a short-lived authorization row in `admin_realtime_sessions`
 * so the private `admin:ai-telemetry` Supabase Realtime Broadcast channel passes RLS.
 */
export async function POST(request: NextRequest) {
  if (!isSameOrigin(request)) {
    return NextResponse.json({ error: 'Invalid origin' }, { status: 403 })
  }

  const authResult = await verifyAdminApi()
  if (authResult instanceof NextResponse) return authResult
  const { admin: authorizedAdmin } = authResult

  try {
    const admin = getAdminClient()
    const now = Date.now()
    const expiresAt = new Date(now + 15 * 60_000).toISOString()

    const { error } = await admin.from('admin_realtime_sessions').upsert(
      {
        user_id: authorizedAdmin.user.id,
        admin_email: authorizedAdmin.email,
        expires_at: expiresAt,
        revoked_at: null,
        updated_at: new Date(now).toISOString(),
      },
      { onConflict: 'user_id' }
    )

    if (error) {
      if (isMissingMigrationError(error)) {
        return NextResponse.json({
          authorized: false,
          migrationPending: true,
          topic: ADMIN_AI_TELEMETRY_TOPIC,
          expiresAt,
        })
      }
      return NextResponse.json({ error: error.message }, { status: 500 })
    }

    return NextResponse.json({
      authorized: true,
      migrationPending: false,
      topic: ADMIN_AI_TELEMETRY_TOPIC,
      expiresAt,
    })
  } catch (err) {
    console.error('[Admin AI Realtime Session POST] Error:', err)
    return NextResponse.json(
      { error: 'Failed to authorize realtime admin telemetry channel.' },
      { status: 500 }
    )
  }
}
