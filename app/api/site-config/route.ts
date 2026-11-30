import { NextResponse } from 'next/server'
import { getPublishedSiteConfig, getViewerIsAdminFromServer } from '@/lib/site-config'
import { DEFAULT_PUBLIC_SITE_CONFIG } from '@/lib/site-config-shared'

export const dynamic = 'force-dynamic'
export const revalidate = 0

export async function GET() {
  try {
    const [config, isAdmin] = await Promise.all([
      getPublishedSiteConfig(),
      getViewerIsAdminFromServer(),
    ])

    return NextResponse.json(
      {
        config,
        isAdmin,
        checkedAt: new Date().toISOString(),
      },
      {
        headers: {
          'Cache-Control': 'private, no-store, no-cache, must-revalidate, max-age=0',
          Pragma: 'no-cache',
          Expires: '0',
          Vary: 'Cookie',
        },
      }
    )
  } catch {
    return NextResponse.json(
      {
        config: DEFAULT_PUBLIC_SITE_CONFIG,
        isAdmin: false,
        checkedAt: new Date().toISOString(),
      },
      {
        status: 200,
        headers: {
          'Cache-Control': 'private, no-store, no-cache, must-revalidate, max-age=0',
          Pragma: 'no-cache',
          Expires: '0',
          Vary: 'Cookie',
        },
      }
    )
  }
}
