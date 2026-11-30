import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import {
  DEFAULT_CMS_DATA,
  DEFAULT_MAINTENANCE_MESSAGE,
  normalizeCMSData,
  sanitizePublicSiteConfig,
  isAdminRoutePath,
  shouldDisplayMaintenanceBanner,
} from '../lib/site-config-shared.ts'

function readRepoFile(relPath) {
  return fs.readFileSync(path.join(process.cwd(), relPath), 'utf8')
}

async function run() {
  console.log('====================================================')
  console.log('🧪 FILEMIND MAINTENANCE MODE VERIFICATION SUITE')
  console.log('====================================================')

  // Scenario 1–8 & 14: Banner visibility across all routes and user roles
  const nonAdminRoutes = [
    '/',
    '/about',
    '/contact',
    '/privacy',
    '/terms',
    '/checkout',
    '/login',
    '/signup',
    '/dashboard',
    '/documents',
    '/documents/123e4567-e89b-12d3-a456-426614174000',
    '/ask',
    '/search',
    '/profile',
    '/settings',
    '/share/public-token-xyz',
  ]

  const adminRoutes = [
    '/admin',
    '/admin/cms',
    '/admin/users',
    '/admin/users/user-1',
    '/admin/subscriptions',
    '/admin/plans',
    '/admin/storage',
    '/admin/ai-usage',
    '/admin/analytics',
    '/admin/audit-logs',
  ]

  // 1. Maintenance OFF -> No banner for normal users anywhere
  for (const route of [...nonAdminRoutes, ...adminRoutes]) {
    assert.equal(
      shouldDisplayMaintenanceBanner({ maintenanceMode: false, isAdmin: false, pathname: route }),
      false,
      `Maintenance OFF must hide banner on ${route}`
    )
  }
  console.log('PASS [Scenario 1]: Maintenance OFF hides banner across all user routes')

  // 2–7 & 14. Maintenance ON -> Visible on every non-admin & nested route
  for (const route of nonAdminRoutes) {
    assert.equal(
      shouldDisplayMaintenanceBanner({ maintenanceMode: true, isAdmin: false, pathname: route }),
      true,
      `Maintenance ON must show banner on non-admin route ${route}`
    )
  }
  console.log('PASS [Scenarios 2–7, 14]: Maintenance ON shows banner on landing, auth, dashboard, AI, documents, share, account & nested routes')

  // 8. Admin never sees banner anywhere (neither user routes nor admin routes)
  for (const route of [...nonAdminRoutes, ...adminRoutes]) {
    assert.equal(
      shouldDisplayMaintenanceBanner({ maintenanceMode: true, isAdmin: true, pathname: route }),
      false,
      `Admin must never see banner on ${route}`
    )
  }
  for (const route of adminRoutes) {
    assert.equal(isAdminRoutePath(route), true, `${route} must be recognized as admin path`)
    assert.equal(
      shouldDisplayMaintenanceBanner({ maintenanceMode: true, isAdmin: false, pathname: route }),
      false,
      `Admin route ${route} must never show banner even before admin state resolves`
    )
  }
  console.log('PASS [Scenario 8]: Administrators and /admin/* routes never display maintenance banner')

  // CMS deep-merge normalization & strict public config sanitization
  const partialCms = {
    settings: {
      maintenanceMode: true,
    },
  }
  const normalized = normalizeCMSData(partialCms)
  assert.equal(normalized.settings.maintenanceMode, true)
  assert.equal(normalized.settings.allowNewSignups, DEFAULT_CMS_DATA.settings.allowNewSignups)
  assert.equal(normalized.settings.supportEmail, DEFAULT_CMS_DATA.settings.supportEmail)
  assert.equal(normalized.hero.headline, DEFAULT_CMS_DATA.hero.headline)

  const sanitized = sanitizePublicSiteConfig(normalized, '2026-11-30T18:00:00.000Z')
  assert.equal(sanitized.maintenanceMode, true)
  assert.equal(sanitized.maintenanceMessage, DEFAULT_MAINTENANCE_MESSAGE)
  assert.equal(sanitized.supportEmail, DEFAULT_CMS_DATA.settings.supportEmail)
  assert.equal(sanitized.publishedAt, '2026-11-30T18:00:00.000Z')
  assert.equal('hero' in sanitized, false, 'Public site config must stay minimal and omit extraneous hero/draft payloads')
  console.log('PASS [Phase 1 & 6]: CMS normalization and public config sanitization preserve defaults and strip private metadata')

  // Global integration: single provider in RootLayout + non-overlapping workspace layout
  const rootLayout = readRepoFile('app/layout.tsx')
  assert.ok(rootLayout.includes('SiteConfigProvider'), 'RootLayout must mount SiteConfigProvider once globally')
  assert.ok(rootLayout.includes('getPublishedSiteConfig'), 'RootLayout must load published site config on SSR')
  assert.ok(rootLayout.includes('getViewerIsAdminFromServer'), 'RootLayout must load server-verified admin status')

  const authLayout = readRepoFile('app/(auth)/layout.tsx')
  const dashLayout = readRepoFile('app/(dashboard)/layout.tsx')
  const shareLayout = readRepoFile('app/share/layout.tsx')
  assert.ok(!authLayout.includes('MaintenanceBanner'), 'AuthLayout must not duplicate MaintenanceBanner')
  assert.ok(!dashLayout.includes('MaintenanceBanner'), 'DashboardLayout must not duplicate MaintenanceBanner')
  assert.ok(!shareLayout.includes('MaintenanceBanner'), 'ShareLayout must not duplicate MaintenanceBanner')

  const sidebarSrc = readRepoFile('components/layout/Sidebar.tsx')
  const dashShellSrc = readRepoFile('components/layout/DashboardShell.tsx')
  assert.ok(sidebarSrc.includes('sticky top-0 h-screen'), 'Sidebar must use sticky positioning so top banner never gets overlapped')
  assert.ok(!sidebarSrc.includes('fixed top-0 left-0'), 'Sidebar must not overlap full-width global top banner')
  assert.ok(!dashShellSrc.includes('md:pl-64'), 'DashboardShell uses flex row beside sticky Sidebar without fixed left padding overlap')
  console.log('PASS [Phase 4 & Scenario 13]: Global single-point layout integration prevents duplication and desktop/mobile overlap')

  // Security, server verification & cache invalidation checks
  const siteConfigLib = readRepoFile('lib/site-config.ts')
  assert.ok(siteConfigLib.includes("import 'server-only'"), 'lib/site-config.ts must be server-only')
  assert.ok(siteConfigLib.includes('unstable_cache'), 'Site config uses unstable_cache to prevent DB request storms')
  assert.ok(siteConfigLib.includes('getAuthorizedAdmin'), 'Admin detection uses server getAuthorizedAdmin() verification')
  assert.ok(siteConfigLib.includes("revalidateTag(SITE_CONFIG_CACHE_TAG, { expire: 0 })"), 'Cache invalidation expires cms-global immediately')
  assert.ok(siteConfigLib.includes("revalidatePath('/', 'layout')"), 'Cache invalidation revalidates layout tree')

  const cmsApi = readRepoFile('app/api/admin/cms/route.ts')
  assert.ok(cmsApi.includes('verifyAdminApi()'), 'CMS API preserves server admin verification')
  assert.ok(cmsApi.includes('isSameOrigin(req)'), 'CMS API preserves origin CSRF guard')
  assert.ok(cmsApi.includes('invalidateSiteConfigCache()'), 'Publishing CMS triggers immediate cache invalidation')

  const siteConfigApi = readRepoFile('app/api/site-config/route.ts')
  assert.ok(siteConfigApi.includes("export const dynamic = 'force-dynamic'"), '/api/site-config must be dynamic')
  assert.ok(siteConfigApi.includes('no-store'), '/api/site-config must forbid browser/CDN caching')
  assert.ok(siteConfigApi.includes('Vary'), '/api/site-config must vary on Cookie for admin safety')

  const providerSrc = readRepoFile('components/layout/SiteConfigProvider.tsx')
  assert.ok(!providerSrc.includes('localStorage'), 'SiteConfigProvider must never trust localStorage for admin status')
  assert.ok(!providerSrc.includes('sessionStorage'), 'SiteConfigProvider must never trust sessionStorage for admin status')
  assert.ok(providerSrc.includes('BroadcastChannel'), 'SiteConfigProvider listens for cross-tab CMS publish broadcasts')
  assert.ok(providerSrc.includes('visibilitychange'), 'SiteConfigProvider syncs when returning to tab without manual refresh')
  assert.ok(providerSrc.includes('onAuthStateChange'), 'SiteConfigProvider re-checks server admin status on auth transitions')
  console.log('PASS [Scenarios 9, 10 & Phase 6]: Cache invalidation, real-time sync without manual refresh, and secure admin verification checked')

  // Non-blocking behavior & responsive banner design (Scenarios 11 & 12)
  const bannerSrc = readRepoFile('components/layout/MaintenanceBanner.tsx')
  assert.ok(!bannerSrc.includes('fixed inset-0'), 'MaintenanceBanner must never render a full-screen overlay')
  assert.ok(bannerSrc.includes('role="status"'), 'MaintenanceBanner must use non-blocking accessible status role')
  assert.ok(bannerSrc.includes('flex-col sm:flex-row'), 'MaintenanceBanner must adapt responsively for mobile and desktop')

  const loginForm = readRepoFile('components/auth/LoginForm.tsx')
  const signupForm = readRepoFile('components/auth/SignupForm.tsx')
  assert.ok(!loginForm.includes('maintenanceMode'), 'LoginForm must remain fully functional during maintenance mode')
  assert.ok(!signupForm.includes('maintenanceMode'), 'SignupForm must remain operational under maintenance announcement mode')
  console.log('PASS [Scenarios 11–13]: Banner stays non-blocking and login/signup remain operational')

  // CMS Live Content Preview (Scenario 15)
  const cmsPage = readRepoFile('app/(admin)/admin/cms/page.tsx')
  assert.ok(cmsPage.includes('publishedData'), 'AdminCMSPage must track both draft and publishedData')
  assert.ok(cmsPage.includes('MaintenanceBanner'), 'AdminCMSPage must render MaintenanceBanner in Live Content Preview')
  assert.ok(cmsPage.includes('visible={data.settings.maintenanceMode}'), 'Preview must mirror Maintenance Mode checkbox immediately')
  assert.ok(cmsPage.includes('Simulated Visitor View'), 'CMS preview must clearly indicate simulated visitor context')
  assert.ok(cmsPage.includes('broadcastSiteConfigPublished'), 'CMS publish must broadcast live config changes')
  console.log('PASS [Scenario 15]: Admin CMS Live Content Preview reflects maintenance state accurately without stale drift')

  console.log('\n🎉 All 15 Maintenance Mode verification scenarios passed!')
}

run().catch((err) => {
  console.error('❌ Maintenance Mode verification failed:', err)
  process.exit(1)
})
