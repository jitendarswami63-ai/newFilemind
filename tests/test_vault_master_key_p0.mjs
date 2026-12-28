import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import {
  deriveUserKek,
  envelopeDecryptDocument,
  envelopeEncryptDocument,
  isVaultMasterKeyConfigured,
} from '../lib/crypto/document-encryption.ts'

console.log('====================================================')
console.log('FILEMIND P0 VAULT MASTER KEY SECURITY TEST SUITE')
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

const origMaster = process.env.VAULT_MASTER_KEY_SECRET
const origLegacy = process.env.VAULT_LEGACY_MASTER_KEY_SECRET
const origServiceRole = process.env.SUPABASE_SERVICE_ROLE_KEY

const VALID_KEY_A = 'a'.repeat(48)
const VALID_KEY_B = 'b'.repeat(48)
const TEST_USER = '11111111-2222-3333-4444-555555555555'
const TEST_DOC = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee'
const SAMPLE_DATA = Buffer.from('%PDF-1.7\nConfidential P0 security test payload\n%%EOF')

function resetEnv() {
  delete process.env.VAULT_MASTER_KEY_SECRET
  delete process.env.VAULT_LEGACY_MASTER_KEY_SECRET
  delete process.env.SUPABASE_SERVICE_ROLE_KEY
}

try {
  test('1. Source file has no hardcoded fallback secret or SUPABASE_SERVICE_ROLE_KEY fallback', () => {
    const src = fs.readFileSync(
      path.resolve(process.cwd(), 'lib/crypto/document-encryption.ts'),
      'utf8'
    )
    assert.ok(!src.includes('filemind-default-fallback-dev-vault-secret-key-32b'))
    assert.ok(!src.includes('process.env.SUPABASE_SERVICE_ROLE_KEY'))
  })

  test('2. Fails closed when VAULT_MASTER_KEY_SECRET is missing (even if SUPABASE_SERVICE_ROLE_KEY is set)', () => {
    resetEnv()
    process.env.SUPABASE_SERVICE_ROLE_KEY = 's'.repeat(64)
    assert.equal(isVaultMasterKeyConfigured(), false)
    assert.throws(() => deriveUserKek(TEST_USER, 1), /VAULT_MASTER_KEY_SECRET is not configured/)
    assert.throws(
      () => envelopeEncryptDocument(SAMPLE_DATA, TEST_USER, TEST_DOC, 1),
      /VAULT_MASTER_KEY_SECRET is not configured/
    )
  })

  test('3. Fails closed when VAULT_MASTER_KEY_SECRET is empty or shorter than 32 chars', () => {
    resetEnv()
    process.env.VAULT_MASTER_KEY_SECRET = '   '
    assert.equal(isVaultMasterKeyConfigured(), false)
    assert.throws(() => deriveUserKek(TEST_USER, 1), /VAULT_MASTER_KEY_SECRET is not configured/)

    process.env.VAULT_MASTER_KEY_SECRET = 'too-short-secret'
    assert.equal(isVaultMasterKeyConfigured(), false)
    assert.throws(() => deriveUserKek(TEST_USER, 1), /at least 32 characters/)
  })

  test('4. Rejects invalid userId and invalid keyVersion', () => {
    resetEnv()
    process.env.VAULT_MASTER_KEY_SECRET = VALID_KEY_A
    assert.throws(() => deriveUserKek('', 1), /User ID is required/)
    assert.throws(() => deriveUserKek(TEST_USER, 0), /positive safe integer/)
    assert.throws(() => deriveUserKek(TEST_USER, -1), /positive safe integer/)
  })

  test('5. Changing SUPABASE_SERVICE_ROLE_KEY does not alter derived KEK', () => {
    resetEnv()
    process.env.VAULT_MASTER_KEY_SECRET = VALID_KEY_A
    process.env.SUPABASE_SERVICE_ROLE_KEY = 'service-role-1-' + 'x'.repeat(40)
    const kek1 = deriveUserKek(TEST_USER, 1).toString('hex')

    process.env.SUPABASE_SERVICE_ROLE_KEY = 'service-role-2-' + 'y'.repeat(40)
    const kek2 = deriveUserKek(TEST_USER, 1).toString('hex')

    assert.equal(kek1, kek2)
  })

  test('6. Encrypt/decrypt round-trip succeeds with dedicated VAULT_MASTER_KEY_SECRET', () => {
    resetEnv()
    process.env.VAULT_MASTER_KEY_SECRET = VALID_KEY_A
    assert.equal(isVaultMasterKeyConfigured(), true)

    const env = envelopeEncryptDocument(SAMPLE_DATA, TEST_USER, TEST_DOC, 1)
    const out = envelopeDecryptDocument(
      env.ciphertextBuffer,
      env.encryptedDek,
      env.dekIv,
      env.dekTag,
      env.fileIv,
      env.fileTag,
      TEST_USER,
      TEST_DOC,
      1
    )
    assert.equal(out.toString('utf8'), SAMPLE_DATA.toString('utf8'))
  })

  test('7. Wrong master key, wrong user, wrong document, and tampered ciphertext are rejected', () => {
    resetEnv()
    process.env.VAULT_MASTER_KEY_SECRET = VALID_KEY_A
    const env = envelopeEncryptDocument(SAMPLE_DATA, TEST_USER, TEST_DOC, 1)

    // Wrong user
    assert.throws(() =>
      envelopeDecryptDocument(
        env.ciphertextBuffer,
        env.encryptedDek,
        env.dekIv,
        env.dekTag,
        env.fileIv,
        env.fileTag,
        'other-user',
        TEST_DOC,
        1
      )
    )

    // Wrong document
    assert.throws(() =>
      envelopeDecryptDocument(
        env.ciphertextBuffer,
        env.encryptedDek,
        env.dekIv,
        env.dekTag,
        env.fileIv,
        env.fileTag,
        TEST_USER,
        'other-doc',
        1
      )
    )

    // Wrong master key (no legacy key set)
    process.env.VAULT_MASTER_KEY_SECRET = VALID_KEY_B
    assert.throws(() =>
      envelopeDecryptDocument(
        env.ciphertextBuffer,
        env.encryptedDek,
        env.dekIv,
        env.dekTag,
        env.fileIv,
        env.fileTag,
        TEST_USER,
        TEST_DOC,
        1
      )
    )

    // Tampered ciphertext
    process.env.VAULT_MASTER_KEY_SECRET = VALID_KEY_A
    const tampered = Buffer.from(env.ciphertextBuffer)
    tampered[0] ^= 0xff
    assert.throws(() =>
      envelopeDecryptDocument(
        tampered,
        env.encryptedDek,
        env.dekIv,
        env.dekTag,
        env.fileIv,
        env.fileTag,
        TEST_USER,
        TEST_DOC,
        1
      )
    )
  })

  test('8. Backward compatibility: decrypts legacy envelope only when VAULT_LEGACY_MASTER_KEY_SECRET is explicitly set', () => {
    resetEnv()
    // Simulate an existing document encrypted with the old master key
    process.env.VAULT_MASTER_KEY_SECRET = VALID_KEY_A
    const legacyEnvelope = envelopeEncryptDocument(SAMPLE_DATA, TEST_USER, TEST_DOC, 1)

    // Rotate to new dedicated master key WITH explicit legacy key for decrypt-only compatibility
    process.env.VAULT_MASTER_KEY_SECRET = VALID_KEY_B
    process.env.VAULT_LEGACY_MASTER_KEY_SECRET = VALID_KEY_A

    const decryptedLegacy = envelopeDecryptDocument(
      legacyEnvelope.ciphertextBuffer,
      legacyEnvelope.encryptedDek,
      legacyEnvelope.dekIv,
      legacyEnvelope.dekTag,
      legacyEnvelope.fileIv,
      legacyEnvelope.fileTag,
      TEST_USER,
      TEST_DOC,
      1
    )
    assert.equal(decryptedLegacy.toString('utf8'), SAMPLE_DATA.toString('utf8'))

    // New encryptions always use VALID_KEY_B (decryptable even after legacy key is removed)
    const newEnvelope = envelopeEncryptDocument(SAMPLE_DATA, TEST_USER, TEST_DOC, 1)
    delete process.env.VAULT_LEGACY_MASTER_KEY_SECRET
    const decryptedNew = envelopeDecryptDocument(
      newEnvelope.ciphertextBuffer,
      newEnvelope.encryptedDek,
      newEnvelope.dekIv,
      newEnvelope.dekTag,
      newEnvelope.fileIv,
      newEnvelope.fileTag,
      TEST_USER,
      TEST_DOC,
      1
    )
    assert.equal(decryptedNew.toString('utf8'), SAMPLE_DATA.toString('utf8'))
  })
} finally {
  if (origMaster === undefined) delete process.env.VAULT_MASTER_KEY_SECRET
  else process.env.VAULT_MASTER_KEY_SECRET = origMaster
  if (origLegacy === undefined) delete process.env.VAULT_LEGACY_MASTER_KEY_SECRET
  else process.env.VAULT_LEGACY_MASTER_KEY_SECRET = origLegacy
  if (origServiceRole === undefined) delete process.env.SUPABASE_SERVICE_ROLE_KEY
  else process.env.SUPABASE_SERVICE_ROLE_KEY = origServiceRole
}

console.log(`\nSummary: ${passed} / ${passed + failed} passed`)
if (failed > 0) process.exit(1)
