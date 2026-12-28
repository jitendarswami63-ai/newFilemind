import crypto from 'node:crypto'
import { createClient as createSupabaseAdminClient } from '@supabase/supabase-js'
import type { SupabaseClient } from '@supabase/supabase-js'

export interface TrustedWebAuthnConfig {
  rpName: string
  rpID: string
  origin: string
  allowedOrigins: string[]
  allowedRPIDs: string[]
}

const MIN_CHALLENGE_SECRET_LENGTH = 32

function isProductionFileMindHost(hostname: string): boolean {
  const normalized = hostname.trim().toLowerCase()
  return normalized === 'filemindhub.xyz' || normalized.endsWith('.filemindhub.xyz')
}

function isLocalhostHost(hostname: string): boolean {
  const normalized = hostname.trim().toLowerCase()
  return normalized === 'localhost' || normalized === '127.0.0.1'
}

function isLocalDevelopmentEnv(): boolean {
  return process.env.NODE_ENV === 'development'
}

function parseTrustedAppUrl(): URL {
  const allowLocalhost = isLocalDevelopmentEnv()
  const raw = process.env.NEXT_PUBLIC_APP_URL?.trim()

  if (!raw) {
    if (allowLocalhost) {
      return new URL('http://localhost:3000')
    }
    throw new Error(
      'NEXT_PUBLIC_APP_URL is not configured. WebAuthn requires an explicit trusted origin outside local development.'
    )
  }

  let parsed: URL
  try {
    parsed = new URL(raw)
  } catch {
    throw new Error('NEXT_PUBLIC_APP_URL is malformed. WebAuthn failed closed.')
  }

  const isLocal = isLocalhostHost(parsed.hostname)
  if (isLocal && !allowLocalhost) {
    throw new Error('Localhost NEXT_PUBLIC_APP_URL is not permitted outside local development.')
  }

  if (parsed.protocol !== 'https:' && !(allowLocalhost && isLocal && parsed.protocol === 'http:')) {
    throw new Error('NEXT_PUBLIC_APP_URL must use https:// outside local development.')
  }

  return parsed
}

function deriveRpIdFromHostname(hostname: string): string {
  const normalized = hostname.trim().toLowerCase()
  if (isProductionFileMindHost(normalized)) {
    return 'filemindhub.xyz'
  }
  if (normalized.startsWith('www.')) {
    return normalized.slice(4)
  }
  return normalized
}

/**
 * Returns the server-side trusted WebAuthn configuration derived exclusively
 * from validated NEXT_PUBLIC_APP_URL. Incoming HTTP headers are never trusted.
 */
export function getTrustedWebAuthnConfig(): TrustedWebAuthnConfig {
  const configuredUrl = parseTrustedAppUrl()
  const allowLocalhost = isLocalDevelopmentEnv()
  const hostname = configuredUrl.hostname.toLowerCase()
  const rpID = deriveRpIdFromHostname(hostname)
  const isProdHost = isProductionFileMindHost(hostname)

  const allowedOrigins = new Set<string>([configuredUrl.origin])
  const allowedRPIDs = new Set<string>([rpID])

  if (isProdHost) {
    allowedOrigins.add('https://www.filemindhub.xyz')
    allowedOrigins.add('https://filemindhub.xyz')
    allowedRPIDs.add('filemindhub.xyz')
    allowedRPIDs.add('www.filemindhub.xyz')
  }

  if (allowLocalhost) {
    allowedOrigins.add('http://localhost:3000')
    allowedRPIDs.add('localhost')
  }

  return {
    rpName: 'FileMind Biometric Vault',
    rpID,
    origin: configuredUrl.origin,
    allowedOrigins: Array.from(allowedOrigins),
    allowedRPIDs: Array.from(allowedRPIDs),
  }
}

/**
 * Kept for caller compatibility. Intentionally ignores any request/URL argument
 * so incoming Host / X-Forwarded-Host / Origin headers can never establish trust.
 */
export function getRpConfig(_ignoredReqOrUrl?: Request | string) {
  void _ignoredReqOrUrl
  const cfg = getTrustedWebAuthnConfig()
  return {
    rpName: cfg.rpName,
    rpID: cfg.rpID,
    origin: cfg.origin,
  }
}

/**
 * Returns trusted allowed origins derived exclusively from validated server config.
 * Any caller-supplied argument is intentionally ignored.
 */
export function getAllowedOrigins(_ignoredOrigin?: string): string[] {
  void _ignoredOrigin
  return getTrustedWebAuthnConfig().allowedOrigins
}

/**
 * Returns trusted allowed RP IDs derived exclusively from validated server config.
 * Any caller-supplied argument is intentionally ignored.
 */
export function getAllowedRPIDs(_ignoredRpId?: string): string[] {
  void _ignoredRpId
  return getTrustedWebAuthnConfig().allowedRPIDs
}

/**
 * Checks incoming Origin and Host / X-Forwarded-Host headers against the trusted
 * server configuration. Never expands trust; returns an error message on mismatch.
 */
export function validateRequestOriginConsistency(request: Request): {
  ok: boolean
  config: TrustedWebAuthnConfig
  error?: string
} {
  const config = getTrustedWebAuthnConfig()
  const allowedOriginSet = new Set(config.allowedOrigins.map((o) => o.toLowerCase()))
  const allowedHostnames = new Set(
    config.allowedOrigins
      .map((o) => {
        try {
          return new URL(o).hostname.toLowerCase()
        } catch {
          return ''
        }
      })
      .filter(Boolean)
  )

  const originHeader = request.headers.get('origin')?.trim()
  if (originHeader) {
    let parsedOrigin: string
    try {
      parsedOrigin = new URL(originHeader).origin.toLowerCase()
    } catch {
      return { ok: false, config, error: 'Invalid Origin header.' }
    }
    if (!allowedOriginSet.has(parsedOrigin)) {
      return { ok: false, config, error: 'Request Origin is not trusted for this environment.' }
    }
  }

  const forwardedHost = request.headers.get('x-forwarded-host')?.split(',')[0]?.trim()
  const hostHeader = request.headers.get('host')?.trim()
  const candidateHost = forwardedHost || hostHeader
  if (candidateHost) {
    const bareHost = candidateHost.split(':')[0].toLowerCase()
    if (!allowedHostnames.has(bareHost)) {
      return { ok: false, config, error: 'Request Host is not trusted for this environment.' }
    }
  }

  const forwardedProto = request.headers.get('x-forwarded-proto')?.split(',')[0]?.trim().toLowerCase()
  if (forwardedProto) {
    const trustedProto = new URL(config.origin).protocol.replace(':', '').toLowerCase()
    if (forwardedProto !== trustedProto) {
      return { ok: false, config, error: 'Request protocol does not match trusted environment origin.' }
    }
  }

  return { ok: true, config }
}

export function getServiceRoleClient(): SupabaseClient {
  return createSupabaseAdminClient(
    process.env.NEXT_PUBLIC_SUPABASE_URL!,
    process.env.SUPABASE_SERVICE_ROLE_KEY!
  )
}

export type WebAuthnChallengePurpose = 'register' | 'authenticate'

export interface VerifiedChallengePayload {
  jti: string
  challenge: string
  userId: string
  documentId?: string
  purpose: WebAuthnChallengePurpose
  expiresAt: number
}

export interface ChallengeStoreOptions {
  purpose?: WebAuthnChallengePurpose
  supabaseClient?: SupabaseClient
  timeoutMs?: number
}

export interface ChallengeConsumeOptions {
  expectedPurpose?: WebAuthnChallengePurpose
  expectedDocumentId?: string
  supabaseClient?: SupabaseClient
  timeoutMs?: number
}

const DEFAULT_CHALLENGE_DB_TIMEOUT_MS = 5000

function getChallengeHmacSecret(): string {
  const raw = process.env.WEBAUTHN_CHALLENGE_SECRET?.trim()
  if (!raw) {
    throw new Error(
      'WEBAUTHN_CHALLENGE_SECRET is not configured. Refusing to fall back to SUPABASE_SERVICE_ROLE_KEY, CRON_SECRET, or an ephemeral key.'
    )
  }
  if (raw.length < MIN_CHALLENGE_SECRET_LENGTH) {
    throw new Error(
      `WEBAUTHN_CHALLENGE_SECRET must be at least ${MIN_CHALLENGE_SECRET_LENGTH} characters long.`
    )
  }
  return raw
}

async function withTimeout<T>(promise: PromiseLike<T>, timeoutMs: number, label: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([
      Promise.resolve(promise),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`${label} timed out after ${timeoutMs}ms`)), timeoutMs)
      }),
    ])
  } finally {
    if (timer) clearTimeout(timer)
  }
}

/**
 * Verifies the HMAC signature, structure, and expiry of a signed WebAuthn challenge
 * token without consuming it.
 */
export function verifyChallengeToken(token: string): VerifiedChallengePayload | null {
  if (!token || typeof token !== 'string') return null
  const dotIdx = token.indexOf('.')
  if (dotIdx <= 0) return null

  const payload = token.slice(0, dotIdx)
  const providedSig = token.slice(dotIdx + 1)
  if (!payload || !providedSig) return null

  let expectedSig: string
  try {
    expectedSig = crypto
      .createHmac('sha256', getChallengeHmacSecret())
      .update(payload)
      .digest('base64url')
  } catch {
    return null
  }

  const expectedBuf = Buffer.from(expectedSig, 'utf8')
  const providedBuf = Buffer.from(providedSig, 'utf8')
  if (expectedBuf.length !== providedBuf.length || !crypto.timingSafeEqual(expectedBuf, providedBuf)) {
    return null
  }

  try {
    const parsed = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')) as {
      jti?: string
      challenge?: string
      userId?: string
      documentId?: string | null
      purpose?: string
      expiresAt?: number
    }

    const now = Date.now()
    if (
      !parsed.jti ||
      !parsed.challenge ||
      !parsed.userId ||
      typeof parsed.expiresAt !== 'number' ||
      now > parsed.expiresAt
    ) {
      return null
    }

    const purpose: WebAuthnChallengePurpose =
      parsed.purpose === 'register' ? 'register' : 'authenticate'

    return {
      jti: parsed.jti,
      challenge: parsed.challenge,
      userId: parsed.userId,
      documentId: parsed.documentId ?? undefined,
      purpose,
      expiresAt: parsed.expiresAt,
    }
  } catch {
    return null
  }
}

/**
 * Signs and persists a WebAuthn challenge in webauthn_challenges.
 * Fails closed (throws) if secret configuration or database persistence fails.
 * Never returns a usable challenge token unless the database record is stored.
 */
export async function storeChallenge(
  userId: string,
  challenge: string,
  documentId?: string,
  options: ChallengeStoreOptions = {}
): Promise<string> {
  const secret = getChallengeHmacSecret()
  const jti = crypto.randomUUID()
  const expiresAt = Date.now() + 60 * 1000
  const purpose: WebAuthnChallengePurpose = options.purpose ?? 'authenticate'
  const normalizedDocId = documentId ?? null

  const payload = Buffer.from(
    JSON.stringify({
      jti,
      userId,
      challenge,
      documentId: normalizedDocId,
      purpose,
      expiresAt,
    }),
    'utf8'
  ).toString('base64url')

  const sig = crypto
    .createHmac('sha256', secret)
    .update(payload)
    .digest('base64url')

  const supabaseAdmin = options.supabaseClient ?? getServiceRoleClient()
  const timeoutMs = options.timeoutMs ?? DEFAULT_CHALLENGE_DB_TIMEOUT_MS

  const { error } = await withTimeout(
    supabaseAdmin.from('webauthn_challenges').insert({
      jti,
      user_id: userId,
      document_id: normalizedDocId,
      purpose,
      expires_at: new Date(expiresAt).toISOString(),
    }),
    timeoutMs,
    'WebAuthn challenge persistence'
  )

  if (error) {
    throw new Error(`Failed to persist WebAuthn challenge: ${error.message}`)
  }

  return `${payload}.${sig}`
}

/**
 * Verifies the signed challenge token and atomically consumes its JTI via the
 * PostgreSQL consume_webauthn_challenge RPC. Fails closed on any DB error,
 * timeout, mismatch, or missing row. No in-memory fallback is used.
 */
export async function consumeChallenge(
  token: string,
  expectedUserId?: string,
  options: ChallengeConsumeOptions = {}
): Promise<{
  challenge: string
  userId: string
  documentId?: string
  purpose: WebAuthnChallengePurpose
} | null> {
  const parsed = verifyChallengeToken(token)
  if (!parsed) return null

  const targetUserId = expectedUserId ?? parsed.userId
  if (!targetUserId || parsed.userId !== targetUserId) {
    return null
  }

  if (options.expectedPurpose && parsed.purpose !== options.expectedPurpose) {
    return null
  }

  if (options.expectedDocumentId !== undefined && (parsed.documentId ?? undefined) !== options.expectedDocumentId) {
    return null
  }

  try {
    const supabaseAdmin = options.supabaseClient ?? getServiceRoleClient()
    const timeoutMs = options.timeoutMs ?? DEFAULT_CHALLENGE_DB_TIMEOUT_MS

    const { data, error } = await withTimeout(
      supabaseAdmin.rpc('consume_webauthn_challenge', {
        p_jti: parsed.jti,
        p_user_id: targetUserId,
        p_document_id: parsed.documentId ?? null,
      }),
      timeoutMs,
      'WebAuthn challenge consumption'
    )

    if (error || !Array.isArray(data) || data.length !== 1) {
      return null
    }

    const row = data[0] as {
      jti?: string
      user_id?: string
      document_id?: string | null
      purpose?: string
      expires_at?: string
    }

    const rowExpiresMs = row.expires_at ? Date.parse(row.expires_at) : NaN
    if (
      row.jti !== parsed.jti ||
      row.user_id !== parsed.userId ||
      (row.document_id ?? undefined) !== (parsed.documentId ?? undefined) ||
      row.purpose !== parsed.purpose ||
      Number.isNaN(rowExpiresMs) ||
      rowExpiresMs !== parsed.expiresAt ||
      rowExpiresMs <= Date.now()
    ) {
      return null
    }

    return {
      challenge: parsed.challenge,
      userId: parsed.userId,
      documentId: parsed.documentId,
      purpose: parsed.purpose,
    }
  } catch {
    return null
  }
}

export async function createBiometricLease(
  userId: string,
  documentId: string,
  credentialId?: string,
  sessionFingerprint: string = 'browser-session',
  ttlMinutes: number = 15
): Promise<{ leaseId: string; expiresAt: string }> {
  const supabaseAdmin = getServiceRoleClient()
  const expiresAt = new Date(Date.now() + ttlMinutes * 60 * 1000).toISOString()

  const { data, error } = await supabaseAdmin
    .from('biometric_leases')
    .insert({
      user_id: userId,
      document_id: documentId,
      credential_id: credentialId || null,
      session_fingerprint: sessionFingerprint,
      expires_at: expiresAt,
    })
    .select('id, expires_at')
    .single()

  if (error || !data) {
    throw new Error(error?.message || 'Failed to register biometric lease')
  }

  try {
    const cacheMod = await import('../search/search-cache')
    cacheMod.invalidateUserSearchCache(userId)
  } catch {}

  return { leaseId: data.id, expiresAt: data.expires_at }
}

export async function getActiveBiometricLeaseDocIds(
  userId: string,
  documentIds: string[]
): Promise<{ activeDocIds: Set<string>; earliestExpiresAtMs: number | null }> {
  const uniqueIds = Array.from(new Set(documentIds.filter(Boolean)))
  if (!userId || uniqueIds.length === 0) {
    return { activeDocIds: new Set(), earliestExpiresAtMs: null }
  }

  const supabaseAdmin = getServiceRoleClient()
  const nowIso = new Date().toISOString()

  const { data, error } = await supabaseAdmin
    .from('biometric_leases')
    .select('document_id, expires_at')
    .eq('user_id', userId)
    .in('document_id', uniqueIds)
    .gt('expires_at', nowIso)
    .is('revoked_at', null)

  if (error || !Array.isArray(data) || data.length === 0) {
    return { activeDocIds: new Set(), earliestExpiresAtMs: null }
  }

  const activeDocIds = new Set<string>()
  let earliestExpiresAtMs: number | null = null
  for (const row of data as Array<{ document_id: string; expires_at?: string | null }>) {
    if (row.document_id) {
      activeDocIds.add(row.document_id)
    }
    if (row.expires_at) {
      const expMs = Date.parse(row.expires_at)
      if (!Number.isNaN(expMs)) {
        earliestExpiresAtMs =
          earliestExpiresAtMs === null ? expMs : Math.min(earliestExpiresAtMs, expMs)
      }
    }
  }

  return { activeDocIds, earliestExpiresAtMs }
}

export async function hasActiveBiometricLease(
  userId: string,
  documentId: string
): Promise<boolean> {
  const supabaseAdmin = getServiceRoleClient()
  const now = new Date().toISOString()

  const { data, error } = await supabaseAdmin
    .from('biometric_leases')
    .select('id')
    .eq('user_id', userId)
    .eq('document_id', documentId)
    .gt('expires_at', now)
    .is('revoked_at', null)
    .limit(1)

  if (error || !data || data.length === 0) {
    return false
  }

  return true
}

export async function revokeBiometricLease(
  userId: string,
  documentId?: string
): Promise<void> {
  const supabaseAdmin = getServiceRoleClient()
  const now = new Date().toISOString()

  let q = supabaseAdmin
    .from('biometric_leases')
    .update({ revoked_at: now })
    .eq('user_id', userId)
    .is('revoked_at', null)

  if (documentId) {
    q = q.eq('document_id', documentId)
  }

  await q
  try {
    const cacheMod = await import('../search/search-cache')
    cacheMod.invalidateUserSearchCache(userId)
  } catch {}
}

export async function listUserBiometricCredentials(userId: string) {
  const supabaseAdmin = getServiceRoleClient()
  const { data, error } = await supabaseAdmin
    .from('biometric_credentials')
    .select('id, credential_id, device_name, authenticator_type, aaguid, created_at, last_used_at')
    .eq('user_id', userId)
    .order('created_at', { ascending: false })

  if (error) {
    throw new Error(error.message)
  }

  return data || []
}

export async function deleteBiometricCredential(userId: string, credentialId: string) {
  const supabaseAdmin = getServiceRoleClient()
  const { data, error: firstError } = await supabaseAdmin
    .from('biometric_credentials')
    .delete()
    .eq('user_id', userId)
    .eq('credential_id', credentialId)
    .select('id')

  let finalError = firstError

  if (!firstError && (!data || data.length === 0) && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(credentialId)) {
    const res = await supabaseAdmin
      .from('biometric_credentials')
      .delete()
      .eq('user_id', userId)
      .eq('id', credentialId)
    finalError = res.error
  }

  if (finalError) {
    throw new Error(finalError.message)
  }

  await revokeBiometricLease(userId)
}
