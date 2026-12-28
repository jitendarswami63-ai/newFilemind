import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'

let passed = 0
function test(name, fn) {
  fn()
  passed += 1
  console.log(`PASS: ${name}`)
}

console.log('==============================================================')
console.log('FILEMIND SEC-04 / SEC-07 / SEC-09 / SEC-10 REGRESSION SUITE')
console.log('==============================================================\n')

test('[Static] SEC-04: Production CSP removes unsafe-eval and adds object-src, base-uri, form-action', () => {
  const nextConfig = fs.readFileSync(path.resolve('next.config.ts'), 'utf8')
  assert.ok(nextConfig.includes("const isDev = process.env.NODE_ENV === 'development'"))
  assert.ok(nextConfig.includes("const scriptSrcEval = isDev ? \" 'unsafe-eval'\" : ''"))
  assert.ok(!nextConfig.includes("script-src 'self' 'unsafe-inline' 'unsafe-eval'"), 'Production script-src must not hardcode unsafe-eval')
  assert.ok(nextConfig.includes("object-src 'none'"), 'CSP must set object-src none')
  assert.ok(nextConfig.includes("base-uri 'self'"), 'CSP must set base-uri self')
  assert.ok(nextConfig.includes("form-action 'self'"), 'CSP must set form-action self')
  assert.ok(nextConfig.includes('https://checkout.razorpay.com'), 'CSP must preserve Razorpay checkout')
  assert.ok(nextConfig.includes('https://*.supabase.co'), 'CSP must preserve Supabase')
})

test('[Static] SEC-07: package-lock.json resolves patched ws and axios versions', () => {
  const lock = JSON.parse(fs.readFileSync(path.resolve('package-lock.json'), 'utf8'))
  const wsVersion = lock.packages?.['node_modules/ws']?.version
  const axiosVersion = lock.packages?.['node_modules/axios']?.version
  assert.ok(wsVersion && wsVersion !== '8.22.0', `ws must be upgraded past 8.22.0, got ${wsVersion}`)
  assert.ok(axiosVersion && axiosVersion !== '1.21.1', `axios must be upgraded past 1.21.1, got ${axiosVersion}`)
})

test('[Static] SEC-09: VaultMfaEnrollmentModal renders QR safely via <img> without dangerouslySetInnerHTML', () => {
  const src = fs.readFileSync(path.resolve('components/auth/VaultMfaEnrollmentModal.tsx'), 'utf8')
  assert.ok(!src.includes('dangerouslySetInnerHTML'), 'Must not use dangerouslySetInnerHTML')
  assert.ok(!src.includes('formatQrSvg'), 'Old raw SVG formatter must be removed')
  assert.ok(src.includes('getSafeQrImageSrc'), 'Must restrict QR sources to safe data URLs')
  assert.ok(src.includes('<img'), 'Must render QR via <img> tag so embedded scripts cannot execute')
})

test('[Static] SEC-10: Payment details and download API routes return generic 500 error messages', () => {
  const paySrc = fs.readFileSync(path.resolve('app/api/payments/details/route.ts'), 'utf8')
  const dlSrc = fs.readFileSync(path.resolve('app/api/documents/[id]/download/route.ts'), 'utf8')

  assert.ok(!paySrc.includes("error instanceof Error ? error.message : 'Internal server error'"))
  assert.ok(paySrc.includes("error: 'Unable to retrieve payment details.'"))
  assert.ok(paySrc.includes("console.error('[Payment Details API] Unexpected error:'"))

  assert.ok(!dlSrc.includes("err instanceof Error ? err.message : 'Internal server error generating viewer URL'"))
  assert.ok(dlSrc.includes("error: 'Unable to generate document viewer URL. Please try again.'"))
})

console.log(`\nSummary: ${passed} / ${passed} passed`)
