import { NextResponse } from 'next/server'
import { revalidatePath } from 'next/cache'
import { verifyAdminApi } from '@/lib/admin/auth'
import { isSameOrigin } from '@/lib/validation/origin'
import {
  getCMSSection,
  saveCMSDraft,
  publishCMSContent,
  discardCMSDraft,
  CMSData,
} from '@/lib/admin/cms'
import { invalidateSiteConfigCache } from '@/lib/site-config'

export const dynamic = 'force-dynamic'

export async function GET() {
  const auth = await verifyAdminApi()
  if (auth instanceof NextResponse) return auth

  try {
    const data = await getCMSSection('global')
    return NextResponse.json(data)
  } catch (error: unknown) {
    return NextResponse.json(
      { error: error instanceof Error ? error.message : 'Failed to fetch CMS content' },
      { status: 500 }
    )
  }
}

export async function POST(req: Request) {
  if (!isSameOrigin(req)) {
    return NextResponse.json({ error: 'Invalid origin' }, { status: 403 })
  }

  const auth = await verifyAdminApi()
  if (auth instanceof NextResponse) return auth

  try {
    const body = await req.json()
    const { action, draft } = body

    if (action === 'save_draft') {
      if (!draft) {
        return NextResponse.json({ error: 'Draft content is required' }, { status: 400 })
      }
      await saveCMSDraft(draft as CMSData, {
        id: auth.admin.user.id,
        email: auth.admin.email,
      })
      return NextResponse.json({ success: true, message: 'Draft saved successfully' })
    }

    if (action === 'publish') {
      const result = await publishCMSContent(
        {
          id: auth.admin.user.id,
          email: auth.admin.email,
        },
        'global',
        draft as CMSData | undefined
      )
      invalidateSiteConfigCache()
      try {
        revalidatePath('/')
        revalidatePath('/dashboard')
        revalidatePath('/settings')
        revalidatePath('/about')
      } catch {}
      const fresh = await getCMSSection('global')
      return NextResponse.json({
        success: true,
        message: 'Content published to live website',
        publishedAt: result.publishedAt,
        draft: fresh.draft,
        published: fresh.published,
        hasUnpublishedChanges: fresh.hasUnpublishedChanges,
      })
    }

    if (action === 'discard_draft') {
      await discardCMSDraft({
        id: auth.admin.user.id,
        email: auth.admin.email,
      })
      const fresh = await getCMSSection('global')
      return NextResponse.json({
        success: true,
        message: 'Draft reverted to published state',
        draft: fresh.draft,
        published: fresh.published,
        publishedAt: fresh.publishedAt,
        hasUnpublishedChanges: fresh.hasUnpublishedChanges,
      })
    }

    return NextResponse.json({ error: 'Invalid CMS action' }, { status: 400 })
  } catch (error: unknown) {
    return NextResponse.json(
      { error: error instanceof Error ? error.message : 'Failed to execute CMS action' },
      { status: 500 }
    )
  }
}
