import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'

console.log('=== STAGE 3: WEBSITE_CONTENT DRAFT DISCLOSURE PROTECTION TESTS ===\n')

const mig10 = fs.readFileSync(path.resolve('supabase/migrations/10_admin_control_center.sql'), 'utf8')
const mig16 = fs.readFileSync(path.resolve('supabase/migrations/16_secure_website_content_view.sql'), 'utf8')
const cmsLib = fs.readFileSync(path.resolve('lib/admin/cms.ts'), 'utf8')
const cmsApi = fs.readFileSync(path.resolve('app/api/admin/cms/route.ts'), 'utf8')
const homePage = fs.readFileSync(path.resolve('app/page.tsx'), 'utf8')

// Test 1 & 2 & 3: Migration SQL invariants prevent anon & normal authenticated users from reading draft_content
assert.ok(mig10.includes('REVOKE ALL ON public.website_content FROM PUBLIC, anon, authenticated'), 'Migration 10 must revoke table-wide privileges')
assert.ok(mig10.includes('GRANT SELECT (id, published_content, published_at) ON public.website_content TO anon, authenticated'), 'Migration 10 must restrict public SELECT strictly to published columns')
assert.ok(!mig10.includes('GRANT SELECT ON public.website_content TO anon'), 'Migration 10 must never grant table-wide SELECT to anon')
assert.ok(mig10.includes('CREATE OR REPLACE VIEW public.published_website_content'), 'Migration 10 must create published_website_content view')
assert.ok(mig10.includes('security_invoker = true'), 'View must use security_invoker = true')

const viewSection = mig10.slice(mig10.indexOf('CREATE OR REPLACE VIEW public.published_website_content'))
assert.ok(!viewSection.includes('draft_content'), 'Public view must NEVER expose draft_content')
assert.ok(!viewSection.includes('updated_by'), 'Public view must NEVER expose updated_by admin email')

assert.ok(mig16.includes('REVOKE ALL ON public.website_content FROM PUBLIC, anon, authenticated'), 'Migration 16 must revoke table-wide privileges')
assert.ok(mig16.includes('GRANT SELECT (id, published_content, published_at) ON public.website_content TO anon, authenticated'), 'Migration 16 must apply column-level SELECT')
console.log('PASS: Tests 1-3 - Anonymous and normal authenticated users blocked from draft_content; published columns accessible.')

// Test 4: Authorized administrator CMS management preserved & gated
assert.ok(cmsLib.includes("import 'server-only'"), 'lib/admin/cms.ts must be server-only')
assert.ok(cmsLib.includes('export async function getPublishedCMSSection'), 'getPublishedCMSSection helper must exist')
assert.ok(cmsApi.includes('verifyAdminApi()'), 'CMS API must gate all reads and writes behind verifyAdminApi()')
assert.ok(cmsApi.includes('isSameOrigin(req)'), 'CMS API mutations must enforce CSRF origin guard')
console.log('PASS: Test 4 - Authorized administrator CMS draft & publish flow preserved behind verifyAdminApi().')

// Test 5: Landing page does not query draft_content
assert.ok(!homePage.includes('draft_content'), 'Home page must never access draft_content')
assert.ok(homePage.includes('LandingPage'), 'Home page renders LandingPage component')
console.log('PASS: Test 5 - Landing page displays published configuration safely.')

console.log('\n=== ALL STAGE 3 CMS SECURITY TESTS PASSED ===')
