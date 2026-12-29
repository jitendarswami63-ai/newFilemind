import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import {
  envelopeEncryptDocument,
  envelopeDecryptDocument,
} from '../lib/crypto/document-encryption.ts'

console.log('====================================================')
console.log('FILEMIND FUTURE DOCUMENT SECURITY — PHASE 1 SUITE')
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

const prepareSrc = fs.readFileSync(path.resolve(process.cwd(), 'app/api/documents/prepare-upload/route.ts'), 'utf8')
const confirmSrc = fs.readFileSync(path.resolve(process.cwd(), 'app/api/documents/confirm-upload/route.ts'), 'utf8')
const storageSrc = fs.readFileSync(path.resolve(process.cwd(), 'lib/storage/storage-service.ts'), 'utf8')
const lockSrc = fs.readFileSync(path.resolve(process.cwd(), 'app/api/documents/[id]/lock/route.ts'), 'utf8')
const unlockSrc = fs.readFileSync(path.resolve(process.cwd(), 'app/api/documents/[id]/unlock/route.ts'), 'utf8')

// 1. Static route-policy assertions (clearly labeled — not live HTTP integration tests)
test('1. prepare-upload fails closed with 503/502 when R2 unavailable or presign fails (no Supabase fallback)', () => {
  assert.ok(prepareSrc.includes("code: 'R2_STORAGE_UNAVAILABLE'"))
  assert.ok(prepareSrc.includes('status: 503'))
  assert.ok(prepareSrc.includes("code: 'R2_PRESIGN_FAILED'"))
  assert.ok(prepareSrc.includes('status: 502'))
  assert.ok(prepareSrc.includes("storageProvider: 'r2'"))
  assert.ok(!prepareSrc.includes('falling back to Supabase'))
  assert.ok(!prepareSrc.includes("storageProvider: 'r2' | 'supabase' = 'supabase'"))
})

test('2. confirm-upload rejects missing R2 config (503) and non-R2 objects (400)', () => {
  assert.ok(confirmSrc.includes("code: 'R2_STORAGE_UNAVAILABLE'"))
  assert.ok(confirmSrc.includes("headResult.provider !== 'r2'"))
  assert.ok(confirmSrc.includes("code: 'R2_STORAGE_REQUIRED'"))
  assert.ok(confirmSrc.includes("const storageProvider = 'r2' as const"))
  assert.ok(confirmSrc.includes('alreadyConfirmed: true'))
})

test('3. storageService.uploadBuffer requires R2 unless targetProvider is explicitly supabase', () => {
  assert.ok(storageSrc.includes('targetProvider?: StorageProvider'))
  assert.ok(storageSrc.includes("if (targetProvider === 'supabase')"))
  assert.ok(storageSrc.includes("Refusing to fall back to Supabase Storage"))
})

test('4. storageService.deleteFile never falls through to Supabase when provider is r2', () => {
  assert.ok(storageSrc.includes("if (!provider || provider === 'supabase')"))
  assert.ok(!storageSrc.includes("if (!provider || provider === 'supabase' || !r2Success)"))
})

test('5. lock and unlock routes preserve originalProvider and clean up partial uploads on DB error', () => {
  assert.ok(lockSrc.includes('originalProvider = downloaded.provider'))
  assert.ok(lockSrc.includes('originalProvider\n    )'))
  assert.ok(lockSrc.includes('storageService.deleteFile(encryptedStoragePath, originalProvider)'))
  assert.ok(unlockSrc.includes('originalProvider = downloaded.provider'))
  assert.ok(unlockSrc.includes('storageService.deleteFile(plaintextStoragePath, originalProvider)'))
})

// 2. Real cryptographic execution against lib/crypto/document-encryption.ts
const origMaster = process.env.VAULT_MASTER_KEY_SECRET
process.env.VAULT_MASTER_KEY_SECRET = 'phase1-test-vault-master-key-secret-min-32-chars'

try {
  const userA = '11111111-1111-1111-1111-111111111111'
  const userB = '22222222-2222-2222-2222-222222222222'
  const docId = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee'
  const payload = Buffer.from('%PDF-1.7\nPhase 1 encryption test\n%%EOF')

  test('6. Unique random DEK generated per encryption (distinct encryptedDek & fileIv)', () => {
    const e1 = envelopeEncryptDocument(payload, userA, docId, 1)
    const e2 = envelopeEncryptDocument(payload, userA, docId, 1)
    assert.notEqual(e1.encryptedDek, e2.encryptedDek)
    assert.notEqual(e1.fileIv, e2.fileIv)
    assert.notEqual(e1.dekIv, e2.dekIv)
  })

  test('7. AES-256-GCM envelope encrypt/decrypt round-trip succeeds', () => {
    const env = envelopeEncryptDocument(payload, userA, docId, 1)
    const out = envelopeDecryptDocument(
      env.ciphertextBuffer,
      env.encryptedDek,
      env.dekIv,
      env.dekTag,
      env.fileIv,
      env.fileTag,
      userA,
      docId,
      1
    )
    assert.equal(out.toString('utf8'), payload.toString('utf8'))
  })

  test('8. Cross-user access, wrong master key, and tampered ciphertext are rejected', () => {
    const env = envelopeEncryptDocument(payload, userA, docId, 1)
    assert.throws(() =>
      envelopeDecryptDocument(env.ciphertextBuffer, env.encryptedDek, env.dekIv, env.dekTag, env.fileIv, env.fileTag, userB, docId, 1)
    )
    const tampered = Buffer.from(env.ciphertextBuffer)
    tampered[0] ^= 0x01
    assert.throws(() =>
      envelopeDecryptDocument(tampered, env.encryptedDek, env.dekIv, env.dekTag, env.fileIv, env.fileTag, userA, docId, 1)
    )
    process.env.VAULT_MASTER_KEY_SECRET = 'different-master-key-secret-at-least-32-chars-long'
    assert.throws(() =>
      envelopeDecryptDocument(env.ciphertextBuffer, env.encryptedDek, env.dekIv, env.dekTag, env.fileIv, env.fileTag, userA, docId, 1)
    )
  })
} finally {
  if (origMaster === undefined) delete process.env.VAULT_MASTER_KEY_SECRET
  else process.env.VAULT_MASTER_KEY_SECRET = origMaster
}

console.log(`\nSummary: ${passed} / ${passed + failed} passed`)
if (failed > 0) process.exit(1)
