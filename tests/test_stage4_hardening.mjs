import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'

console.log('=== STAGE 4: ADDITIONAL HARDENING VERIFICATION TESTS ===\n')

const auditSrc = fs.readFileSync(path.resolve('lib/admin/audit.ts'), 'utf8')
const cronSrc = fs.readFileSync(path.resolve('app/api/cron/process-queue/route.ts'), 'utf8')
const mig09 = fs.readFileSync(path.resolve('supabase/migrations/09_document_sharing.sql'), 'utf8')
const mig17 = fs.readFileSync(path.resolve('supabase/migrations/17_hardening_search_path.sql'), 'utf8')
const plansApi = fs.readFileSync(path.resolve('app/api/plans/route.ts'), 'utf8')
const profileApi = fs.readFileSync(path.resolve('app/api/profile/route.ts'), 'utf8')
const subApi = fs.readFileSync(path.resolve('app/api/subscription/route.ts'), 'utf8')
const verifyApi = fs.readFileSync(path.resolve('app/api/verify-payment/route.ts'), 'utf8')

// 1. PostgREST delimiter sanitization in lib/admin/audit.ts
assert.ok(auditSrc.includes('.replace(/[,()\\\\"]/g, \' \')'), 'admin audit search must strip PostgREST delimiters')
console.log('PASS: Admin audit search sanitizes PostgREST delimiters')

// 2. Constant-time comparison in cron endpoint
assert.ok(cronSrc.includes('crypto.timingSafeEqual'), 'Cron secret comparison must use crypto.timingSafeEqual')
assert.ok(cronSrc.includes('expectedBuf.length === providedBuf.length'), 'Cron comparison must guard buffer length equality')
console.log('PASS: Cron worker enforces constant-time timingSafeEqual secret verification')

// 3. Database function search_path hardening
assert.ok(mig09.includes("SET search_path = ''"), 'Migration 09 set_updated_at must enforce SET search_path = empty')
assert.ok(mig17.includes("SET search_path = ''"), 'Migration 17 set_updated_at must enforce SET search_path = empty')
console.log('PASS: Trigger function set_updated_at enforces SET search_path = empty')

// 4. Error sanitization checks on public/user routes
for (const [name, src] of [
  ['plans/route.ts', plansApi],
  ['profile/route.ts', profileApi],
  ['subscription/route.ts', subApi],
  ['verify-payment/route.ts', verifyApi],
]) {
  assert.ok(!src.includes('error instanceof Error ? error.message'), `${name} must not leak raw error.message in 500 responses`)
  assert.ok(!src.includes('err instanceof Error ? err.message'), `${name} must not leak raw err.message in 500 responses`)
}
console.log('PASS: User-facing API 500 responses sanitized against internal error leakage')

console.log('\n=== ALL STAGE 4 HARDENING TESTS PASSED ===')
