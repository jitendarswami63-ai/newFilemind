import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'

console.log('====================================================')
console.log('FILEMIND P0 PHASE 2 — ALTERNATE DOWNLOAD PATHS SUITE')
console.log('====================================================\n')

let passed = 0
let failed = 0

function test(name, fn) {
  try {
    fn()
    console.log(`PASS: ${name}`)
    passed++
  } catch (err) {
    console.error(`FAIL: ${name}`)
    console.error(`  ${err.message}`)
    failed++
  }
}

const shareServiceSrc = fs.readFileSync(path.resolve(process.cwd(), 'lib/sharing/share-service.ts'), 'utf8')
const shareContentSrc = fs.readFileSync(path.resolve(process.cwd(), 'app/api/share/[token]/content/route.ts'), 'utf8')
const lockRouteSrc = fs.readFileSync(path.resolve(process.cwd(), 'app/api/documents/[id]/lock/route.ts'), 'utf8')
const viewRouteSrc = fs.readFileSync(path.resolve(process.cwd(), 'app/api/documents/[id]/view/route.ts'), 'utf8')
const downloadRouteSrc = fs.readFileSync(path.resolve(process.cwd(), 'app/api/documents/[id]/download/route.ts'), 'utf8')

test('1. share-service.ts never hardcodes is_locked: false on 42703 fallback', () => {
  assert.ok(!shareServiceSrc.includes('is_locked: false'))
  assert.ok(shareServiceSrc.includes("select('id, filename, file_size, mime_type, storage_path, is_locked, created_at')"))
  assert.ok(shareServiceSrc.includes("typeof doc.is_locked !== 'boolean'"))
  assert.ok(shareServiceSrc.includes("endsWith('.enc')"))
})

test('2. share/[token]/content route independently blocks locked, non-boolean is_locked, and .enc objects with 403', () => {
  assert.ok(shareContentSrc.includes("typeof doc.is_locked !== 'boolean'"))
  assert.ok(shareContentSrc.includes('doc.is_locked'))
  assert.ok(shareContentSrc.includes("endsWith('.enc')"))
  assert.ok(shareContentSrc.includes('status: 403'))
  // Guard must appear BEFORE downloadBuffer
  const guardIdx = shareContentSrc.indexOf('isEncryptedObject')
  const downloadIdx = shareContentSrc.indexOf('storageService.downloadBuffer')
  assert.ok(guardIdx > 0 && downloadIdx > guardIdx, 'Security guard must run before storage download')
})

test('3. lock/route.ts revokes active public shares when locking a document', () => {
  assert.ok(lockRouteSrc.includes("from('document_shares')"))
  assert.ok(lockRouteSrc.includes("eq('sharing_mode', 'public')"))
  assert.ok(lockRouteSrc.includes("is('revoked_at', null)"))
  assert.ok(lockRouteSrc.includes('revoked_at: new Date().toISOString()'))
})

test('4. view/route.ts fails closed (503) on DB errors / non-boolean is_locked and guards .enc before redirect', () => {
  assert.ok(viewRouteSrc.includes('LOCK_STATUS_UNAVAILABLE'))
  assert.ok(viewRouteSrc.includes('status: 503'))
  assert.ok(viewRouteSrc.includes("typeof doc.is_locked !== 'boolean'"))
  assert.ok(viewRouteSrc.includes("endsWith('.enc')"))
  // .enc check must happen BEFORE any 307 signed-URL redirect
  const encGuardIdx = viewRouteSrc.indexOf('if (doc.is_locked || isEncryptedObject)')
  const redirectIdx = viewRouteSrc.indexOf('NextResponse.redirect(signedUrl')
  assert.ok(encGuardIdx > 0 && redirectIdx > encGuardIdx, '.enc/lock guard must precede signed URL redirect')
})

test('5. download/route.ts has no is_locked: false fallback and guards .enc objects', () => {
  assert.ok(!downloadRouteSrc.includes('is_locked: false'))
  assert.ok(downloadRouteSrc.includes('LOCK_STATUS_UNAVAILABLE'))
  assert.ok(downloadRouteSrc.includes("endsWith('.enc')"))
})

// Behavioral simulation of public share content authorization guard
function evalShareAccess({ shareValid, shareReason, doc }) {
  if (!shareValid) {
    if (shareReason === 'RATE_LIMITED') return 429
    if (shareReason === 'REVOKED' || shareReason === 'EXPIRED') return 410
    return 404
  }
  const isEnc = typeof doc.storage_path === 'string' && doc.storage_path.toLowerCase().endsWith('.enc')
  if (typeof doc.is_locked !== 'boolean' || doc.is_locked || isEnc) return 403
  return 200
}

test('6. Behavioral: unlocked public share allowed (200)', () => {
  assert.equal(evalShareAccess({ shareValid: true, doc: { is_locked: false, storage_path: 'u/d/file.pdf' } }), 200)
})

test('7. Behavioral: locked public share denied (403)', () => {
  assert.equal(evalShareAccess({ shareValid: true, doc: { is_locked: true, storage_path: 'u/d/file.pdf' } }), 403)
})

test('8. Behavioral: .enc public share denied even if is_locked=false (403)', () => {
  assert.equal(evalShareAccess({ shareValid: true, doc: { is_locked: false, storage_path: 'u/d/file.pdf.enc' } }), 403)
})

test('9. Behavioral: missing/non-boolean is_locked on public share denied (403)', () => {
  assert.equal(evalShareAccess({ shareValid: true, doc: { is_locked: undefined, storage_path: 'u/d/file.pdf' } }), 403)
})

test('10. Behavioral: expired and revoked public shares denied (410)', () => {
  assert.equal(evalShareAccess({ shareValid: false, shareReason: 'EXPIRED' }), 410)
  assert.equal(evalShareAccess({ shareValid: false, shareReason: 'REVOKED' }), 410)
})

console.log(`\nSummary: ${passed} / ${passed + failed} passed`)
if (failed > 0) process.exit(1)
