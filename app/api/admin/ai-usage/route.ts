import { NextRequest, NextResponse } from 'next/server'
import { verifyAdminApi } from '@/lib/admin/auth'
import { getAiUsageDashboardSnapshot } from '@/lib/admin/ai-usage-data'

export const dynamic = 'force-dynamic'

export async function GET(request: NextRequest) {
  const authResult = await verifyAdminApi()
  if (authResult instanceof NextResponse) return authResult

  try {
    const sp = request.nextUrl.searchParams
    const snapshot = await getAiUsageDashboardSnapshot({
      range: sp.get('range') || '24h',
      from: sp.get('from') || undefined,
      to: sp.get('to') || undefined,
      plan: sp.get('plan') || 'all',
      feature: sp.get('feature') || 'all',
      provider: sp.get('provider') || 'all',
      model: sp.get('model') || 'all',
      userId: sp.get('userId') || 'all',
    })

    return NextResponse.json(snapshot)
  } catch (err) {
    console.error('[Admin AI Usage GET] Error:', err)
    return NextResponse.json(
      { error: 'Failed to load AI usage analytics.' },
      { status: 500 }
    )
  }
}
