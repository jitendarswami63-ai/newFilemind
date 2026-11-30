import 'server-only'
import { revalidatePath, revalidateTag, unstable_cache } from 'next/cache'
import { cookies } from 'next/headers'
import { getAuthorizedAdmin } from '@/lib/admin/auth'
import { getPublishedCMSSection } from '@/lib/admin/cms'
import {
  DEFAULT_PUBLIC_SITE_CONFIG,
  type PublicSiteConfig,
  sanitizePublicSiteConfig,
} from '@/lib/site-config-shared'

export const SITE_CONFIG_CACHE_TAG = 'cms-global'

const fetchCachedPublishedSiteConfig = unstable_cache(
  async (): Promise<PublicSiteConfig> => {
    try {
      const { published, publishedAt } = await getPublishedCMSSection('global')
      return sanitizePublicSiteConfig(published, publishedAt)
    } catch {
      return DEFAULT_PUBLIC_SITE_CONFIG
    }
  },
  ['published-site-config-global'],
  {
    tags: [SITE_CONFIG_CACHE_TAG],
    revalidate: 15,
  }
)

export async function getPublishedSiteConfig(): Promise<PublicSiteConfig> {
  try {
    return await fetchCachedPublishedSiteConfig()
  } catch {
    return DEFAULT_PUBLIC_SITE_CONFIG
  }
}

export async function getViewerIsAdminFromServer(): Promise<boolean> {
  try {
    const cookieStore = await cookies()
    const hasAuthCookie = cookieStore
      .getAll()
      .some((cookie) => cookie.name.startsWith('sb-'))
    if (!hasAuthCookie) {
      return false
    }
    const admin = await getAuthorizedAdmin()
    return Boolean(admin)
  } catch {
    return false
  }
}

export function invalidateSiteConfigCache(): void {
  try {
    revalidateTag(SITE_CONFIG_CACHE_TAG, { expire: 0 })
  } catch {}
  try {
    revalidatePath('/', 'layout')
  } catch {}
}
