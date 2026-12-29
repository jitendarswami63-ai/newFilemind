import crypto from 'node:crypto'

export interface EncryptedByokRecord {
  ciphertext: string
  iv: string
  auth_tag: string
  key_version: number
  key_hint: string
}

const MIN_BYOK_SECRET_LENGTH = 32

function getValidatedByokMasterSecret(): Buffer {
  const raw = process.env.BYOK_ENCRYPTION_SECRET?.trim()
  if (!raw) {
    throw new Error(
      'BYOK_ENCRYPTION_SECRET is not configured. Refusing to store or decrypt BYOK keys without a dedicated secret.'
    )
  }
  if (raw.length < MIN_BYOK_SECRET_LENGTH) {
    throw new Error(
      `BYOK_ENCRYPTION_SECRET must be at least ${MIN_BYOK_SECRET_LENGTH} characters long.`
    )
  }
  return crypto.createHash('sha256').update(raw).digest()
}

export function isByokEncryptionConfigured(): boolean {
  const raw = process.env.BYOK_ENCRYPTION_SECRET?.trim()
  return Boolean(raw && raw.length >= MIN_BYOK_SECRET_LENGTH)
}

function deriveUserByokKey(userId: string, keyVersion: number = 1): Buffer {
  if (!userId || !userId.trim()) {
    throw new Error('User ID is required for BYOK key derivation')
  }
  if (!Number.isSafeInteger(keyVersion) || keyVersion < 1) {
    throw new Error('Key version must be a positive safe integer')
  }
  const master = getValidatedByokMasterSecret()
  const salt = Buffer.from(userId, 'utf8')
  const info = Buffer.from(`filemind:byok:gemini:v${keyVersion}`, 'utf8')
  return Buffer.from(crypto.hkdfSync('sha256', master, salt, info, 32))
}

export function buildByokKeyHint(apiKey: string): string {
  const trimmed = (apiKey || '').trim()
  if (trimmed.length <= 4) {
    return '••••'
  }
  return `••••${trimmed.slice(-4)}`
}

export function encryptByokKey(
  apiKey: string,
  userId: string,
  keyVersion: number = 1
): EncryptedByokRecord {
  const trimmed = (apiKey || '').trim()
  if (trimmed.length < 10 || trimmed.length > 200) {
    throw new Error('Invalid Gemini API key format')
  }

  const key = deriveUserByokKey(userId, keyVersion)
  const iv = crypto.randomBytes(12)
  const aad = Buffer.from(`${userId}:gemini:byok:v${keyVersion}`, 'utf8')
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv)
  cipher.setAAD(aad)
  const ciphertext = Buffer.concat([cipher.update(trimmed, 'utf8'), cipher.final()])
  const authTag = cipher.getAuthTag()

  return {
    ciphertext: ciphertext.toString('base64url'),
    iv: iv.toString('base64url'),
    auth_tag: authTag.toString('base64url'),
    key_version: keyVersion,
    key_hint: buildByokKeyHint(trimmed),
  }
}

export function decryptByokKey(
  record: Pick<EncryptedByokRecord, 'ciphertext' | 'iv' | 'auth_tag' | 'key_version'>,
  userId: string
): string {
  const keyVersion = record.key_version || 1
  const key = deriveUserByokKey(userId, keyVersion)
  const iv = Buffer.from(record.iv, 'base64url')
  const authTag = Buffer.from(record.auth_tag, 'base64url')
  const ciphertext = Buffer.from(record.ciphertext, 'base64url')
  const aad = Buffer.from(`${userId}:gemini:byok:v${keyVersion}`, 'utf8')

  const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv)
  decipher.setAAD(aad)
  decipher.setAuthTag(authTag)
  return Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString('utf8')
}
