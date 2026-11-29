import { NextRequest, NextResponse } from 'next/server'
import { verifyAdminApi } from '@/lib/admin/auth'
import { getAdminAiUsageUsers } from '@/lib/admin/ai-usage-data'

export const dynamic = 'force-dynamic'

export async function GET(request: NextRequest) {
  const authResult = await verifyAdminApi()
  if (authResult instanceof NextResponse) return authResult

  try {
    const sp = request.nextUrl.searchParams
    const data = await getAdminAiUsageUsers({
      search: sp.get('search') || undefined,
      plan: sp.get('plan') || 'all',
      feature: sp.get('feature') || 'all',
      range: sp.get('range') || '30d',
      from: sp.get('from') || undefined,
      to: sp.get('to') || undefined,
      sort: sp.get('sort') || 'tokens_desc',
      page: Number(sp.get('page') || 1),
      limit: Number(sp.get('limit') || 25),
    })

    return NextResponse.json(data)
  } catch (err) {
    console.error('[Admin AI Usage Users GET] Error:', err)
    return NextResponse.json(
      { error: 'Failed to load user AI consumption analytics.' },
      { status: 500 }
    )
  }
}
