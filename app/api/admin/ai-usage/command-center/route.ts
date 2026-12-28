import { NextRequest, NextResponse } from 'next/server'
import { verifyAdminApi } from '@/lib/admin/auth'
import { getAiCommandCenterSnapshot } from '@/lib/admin/ai-command-center-data'

export const dynamic = 'force-dynamic'

export async function GET(request: NextRequest) {
  const authResult = await verifyAdminApi()
  if (authResult instanceof NextResponse) return authResult

  try {
    const sp = request.nextUrl.searchParams
    const snapshot = await getAiCommandCenterSnapshot({
      range: sp.get('range') || '30d',
      from: sp.get('from') || undefined,
      to: sp.get('to') || undefined,
    })
    return NextResponse.json(snapshot)
  } catch (err) {
    console.error('[Admin AI Command Center GET] Error:', err)
    return NextResponse.json(
      { error: 'Failed to load AI Command Center intelligence.' },
      { status: 500 }
    )
  }
}
