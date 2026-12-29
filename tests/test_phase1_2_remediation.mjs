import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'

console.log('====================================================')
console.log('FILEMIND PHASE 1.2 — PRE-STAGING REMEDIATION SUITE')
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

const storageSrc = fs.readFileSync(path.resolve(process.cwd(), 'lib/storage/storage-service.ts'), 'utf8')
const lockSrc = fs.readFileSync(path.resolve(process.cwd(), 'app/api/documents/[id]/lock/route.ts'), 'utf8')
const unlockSrc = fs.readFileSync(path.resolve(process.cwd(), 'app/api/documents/[id]/unlock/route.ts'), 'utf8')

test('1. [static] storageService.uploadBuffer supports IfNoneMatch on R2 and upsert:false on Supabase', () => {
  assert.ok(storageSrc.includes('options?: { ifNoneMatch?: string }'))
  assert.ok(storageSrc.includes("upsert: options?.ifNoneMatch === '*' ? false : true"))
  assert.ok(storageSrc.includes('IfNoneMatch: options.ifNoneMatch'))
})

test('2. [static] lock/route.ts uses IfNoneMatch:* and atomic CAS (is_locked=false + storage_path) returning 409 on conflict', () => {
  assert.ok(lockSrc.includes("{ ifNoneMatch: '*' }"))
  assert.ok(lockSrc.includes(".eq('is_locked', false)"))
  assert.ok(lockSrc.includes(".eq('storage_path', doc.storage_path)"))
  assert.ok(lockSrc.includes('.maybeSingle()'))
  assert.ok(lockSrc.includes('if (!updatedRow)'))
  assert.ok(lockSrc.includes('status: 409'))
})

test('3. [static] unlock/route.ts preserves original mime_type instead of hardcoded application/pdf', () => {
  assert.ok(unlockSrc.includes("select('id, user_id, filename, mime_type, storage_path, storage_provider, is_locked"))
  assert.ok(unlockSrc.includes('const restoredMimeType ='))
  assert.ok(unlockSrc.includes('detectFileFormat(doc.filename).mimeType'))
  assert.ok(unlockSrc.includes('restoredMimeType,'))
  assert.ok(!unlockSrc.includes("plaintextBuffer,\n      'application/pdf'"))
})

test('4. [static] unlock/route.ts uses IfNoneMatch:* and atomic CAS (is_locked=true + storage_path) returning 409 on conflict', () => {
  assert.ok(unlockSrc.includes("{ ifNoneMatch: '*' }"))
  assert.ok(unlockSrc.includes(".eq('is_locked', true)"))
  assert.ok(unlockSrc.includes(".eq('storage_path', doc.storage_path)"))
  assert.ok(unlockSrc.includes('.maybeSingle()'))
  assert.ok(unlockSrc.includes('if (!updatedRow)'))
  assert.ok(unlockSrc.includes('status: 409'))
})

test('5. [real helper] MIME restoration falls back cleanly across pdf, png, mp4, unknown', async () => {
  const { detectFileFormat } = await import('../lib/files/file-types.ts')
  const resolveMime = (dbMime, filename) =>
    (dbMime && dbMime.trim()) || detectFileFormat(filename).mimeType || 'application/octet-stream'

  assert.equal(resolveMime('image/png', 'photo.png'), 'image/png')
  assert.equal(resolveMime('video/mp4', 'clip.mp4'), 'video/mp4')
  assert.equal(resolveMime(null, 'notes.pdf'), 'application/pdf')
  assert.equal(resolveMime(null, 'photo.jpeg'), 'image/jpeg')
  assert.equal(resolveMime('', 'archive.bin'), 'application/octet-stream')
})

console.log(`\nSummary: ${passed} / ${passed + failed} passed`)
if (failed > 0) process.exit(1)
