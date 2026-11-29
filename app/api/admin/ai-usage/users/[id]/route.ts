import { NextRequest, NextResponse } from 'next/server'
import { verifyAdminApi } from '@/lib/admin/auth'
import { getAdminAiUsageUserDetail } from '@/lib/admin/ai-usage-data'

export const dynamic = 'force-dynamic'

export async function GET(
  _request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  const authResult = await verifyAdminApi()
  if (authResult instanceof NextResponse) return authResult

  try {
    const { id } = await params
    if (!id || !/^[0-9a-f-]{36}$/i.test(id)) {
      return NextResponse.json({ error: 'Invalid user ID' }, { status: 400 })
    }

    const detail = await getAdminAiUsageUserDetail(id)
    return NextResponse.json(detail)
  } catch (err) {
    console.error('[Admin AI Usage User Detail GET] Error:', err)
    return NextResponse.json(
      { error: 'Failed to load user AI usage profile.' },
      { status: 500 }
    )
  }
}
