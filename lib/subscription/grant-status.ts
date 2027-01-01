/**
 * Authoritative subscription / manual access grant expiry & status utilities.
 * Uses consistent UTC epoch milliseconds and fails closed on invalid expiry dates.
 */

export type EffectiveGrantStatus = 'active' | 'expired' | 'revoked'

export interface GrantStatusInput {
  status?: string | null
  expiresAt?: string | null
  durationDays?: number | null
  nowMs?: number
}

const MS_PER_DAY = 24 * 60 * 60 * 1000

/**
 * Parses an expiry timestamp in UTC epoch ms.
 * - Returns `{ kind: 'lifetime' }` only when `expiresAt` is null/undefined/empty.
 * - Returns `{ kind: 'invalid' }` for non-empty malformed strings (fail closed).
 * - Returns `{ kind: 'timestamp', ms }` for valid ISO/RFC timestamps.
 */
export function parseExpiryTimestamp(
  expiresAt?: string | null
): { kind: 'lifetime' } | { kind: 'invalid' } | { kind: 'timestamp'; ms: number } {
  if (expiresAt === null || expiresAt === undefined) {
    return { kind: 'lifetime' }
  }
  const raw = String(expiresAt).trim()
  if (!raw) {
    return { kind: 'lifetime' }
  }

  // If bare YYYY-MM-DD date string, treat as UTC midnight (00:00:00.000Z)
  const normalized = /^\d{4}-\d{2}-\d{2}$/.test(raw) ? `${raw}T00:00:00.000Z` : raw
  const ms = Date.parse(normalized)
  if (Number.isNaN(ms)) {
    return { kind: 'invalid' }
  }
  return { kind: 'timestamp', ms }
}

/**
 * Returns true if the expiry represents valid ongoing access (genuine lifetime or future UTC timestamp).
 * Invalid or past/equal timestamps return false (fail closed).
 */
export function isExpiryActiveOrLifetime(
  expiresAt?: string | null,
  nowMs: number = Date.now()
): boolean {
  const parsed = parseExpiryTimestamp(expiresAt)
  if (parsed.kind === 'lifetime') return true
  if (parsed.kind === 'invalid') return false
  return parsed.ms > nowMs
}

/**
 * Authoritative status precedence:
 * 1. Revoked -> 'revoked'
 * 2. Non-revoked with invalid expiry or expiry <= now (UTC) -> 'expired'
 * 3. Non-revoked lifetime grant (null expiresAt and null durationDays) -> 'active'
 * 4. Non-revoked grant with future expiry -> 'active'
 */
export function resolveGrantStatus(input: GrantStatusInput): EffectiveGrantStatus {
  const nowMs = input.nowMs ?? Date.now()
  const rawStatus = String(input.status || '').trim().toLowerCase()

  if (rawStatus === 'revoked') {
    return 'revoked'
  }

  const parsed = parseExpiryTimestamp(input.expiresAt)

  if (parsed.kind === 'invalid') {
    return 'expired'
  }

  if (parsed.kind === 'timestamp') {
    return parsed.ms <= nowMs ? 'expired' : 'active'
  }

  // expiresAt is null/empty: only a genuine lifetime grant (no finite duration_days) is active
  if (typeof input.durationDays === 'number' && Number.isFinite(input.durationDays) && input.durationDays > 0) {
    return 'expired'
  }

  return 'active'
}

/**
 * Returns remaining whole days (rounded up) for active future timestamps,
 * null for genuine lifetime grants, and 0 for expired/invalid timestamps.
 */
export function getRemainingDays(
  expiresAt?: string | null,
  nowMs: number = Date.now()
): number | null {
  const parsed = parseExpiryTimestamp(expiresAt)
  if (parsed.kind === 'lifetime') return null
  if (parsed.kind === 'invalid') return 0
  const diff = parsed.ms - nowMs
  if (diff <= 0) return 0
  return Math.max(1, Math.ceil(diff / MS_PER_DAY))
}

/**
 * Formats an expiry timestamp consistently in UTC (e.g. "Dec 29, 2026 UTC"),
 * or "Lifetime" when null/empty, or "Invalid date" when malformed.
 */
export function formatUtcExpiryDate(expiresAt?: string | null): string {
  const parsed = parseExpiryTimestamp(expiresAt)
  if (parsed.kind === 'lifetime') return 'Lifetime'
  if (parsed.kind === 'invalid') return 'Invalid date'
  return (
    new Intl.DateTimeFormat('en-US', {
      month: 'short',
      day: 'numeric',
      year: 'numeric',
      timeZone: 'UTC',
    }).format(new Date(parsed.ms)) + ' UTC'
  )
}
