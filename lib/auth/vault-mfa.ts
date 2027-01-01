import type { SupabaseClient, User } from '@supabase/supabase-js'

export interface VaultAuthResult {
  authorized: boolean
  status: 200 | 401 | 403
  code: 'OK' | 'UNAUTHORIZED' | 'MFA_REQUIRED' | 'ACCOUNT_SUSPENDED'
  error?: string
  user?: User
  currentLevel?: 'aal1' | 'aal2'
  nextLevel?: 'aal1' | 'aal2'
  mfaEnrolled: boolean
  factorId?: string
}

export interface VaultAuthOptions {
  /**
   * Uses cryptographic local JWKS validation (`auth.getClaims()`) plus a short
   * MFA enrollment cache instead of two blocking network roundtrips (`getUser` + `listFactors`)
   * on high-frequency read endpoints like search. Postgres RLS still enforces `auth.uid()`
   * and `is_vault_authorized` on every query.
   */
  fastClaims?: boolean
}

const MFA_STATUS_CACHE_TTL_MS = 30_000
const GLOBAL_MFA_CACHE_KEY = '__filemindVaultMfaCache'

interface MfaCacheEntry {
  mfaEnrolled: boolean
  factorId?: string
  checkedAt: number
}

function getMfaCache(): Map<string, MfaCacheEntry> {
  const g = globalThis as unknown as Record<string, Map<string, MfaCacheEntry> | undefined>
  if (!g[GLOBAL_MFA_CACHE_KEY]) {
    g[GLOBAL_MFA_CACHE_KEY] = new Map()
  }
  return g[GLOBAL_MFA_CACHE_KEY]!
}

export function invalidateVaultMfaCache(userId?: string): void {
  const cache = getMfaCache()
  if (userId) {
    cache.delete(userId)
  } else {
    cache.clear()
  }
}

export async function verifyVaultAccess(
  supabase: SupabaseClient,
  existingUser?: User | null,
  options?: VaultAuthOptions
): Promise<VaultAuthResult> {
  try {
    let isVaultLockedCookie = false
    try {
      const { cookies } = await import('next/headers')
      const cookieStore = await cookies()
      isVaultLockedCookie = cookieStore.get('filemind_vault_locked')?.value === 'true'
    } catch {
      isVaultLockedCookie = false
    }

    if (
      !existingUser &&
      options?.fastClaims &&
      typeof (supabase.auth as unknown as { getClaims?: () => Promise<{ data?: { claims?: Record<string, unknown> }; error?: unknown }> }).getClaims === 'function'
    ) {
      try {
        const claimsRes = await (supabase.auth as unknown as {
          getClaims: () => Promise<{ data?: { claims?: Record<string, unknown> } | null; error?: unknown }>
        }).getClaims()
        const claims = claimsRes?.data?.claims
        const sub = typeof claims?.sub === 'string' ? claims.sub : ''
        const exp = typeof claims?.exp === 'number' ? claims.exp : 0

        if (!claimsRes?.error && sub && (!exp || exp * 1000 > Date.now())) {
          const fastUser = {
            id: sub,
            email: typeof claims?.email === 'string' ? claims.email : undefined,
            app_metadata: (claims?.app_metadata as Record<string, unknown>) || {},
            user_metadata: (claims?.user_metadata as Record<string, unknown>) || {},
            aud: typeof claims?.aud === 'string' ? claims.aud : 'authenticated',
            role: typeof claims?.role === 'string' ? claims.role : 'authenticated',
            created_at: '',
          } as User

          const claimAal = claims?.aal === 'aal2' ? 'aal2' : 'aal1'
          const effectiveLevel = isVaultLockedCookie ? 'aal1' : claimAal

          if (Boolean((fastUser.app_metadata as Record<string, unknown> | undefined)?.is_suspended)) {
            return {
              authorized: false,
              status: 403,
              code: 'ACCOUNT_SUSPENDED',
              error: 'Your account has been suspended by an administrator.',
              user: fastUser,
              currentLevel: effectiveLevel,
              nextLevel: effectiveLevel,
              mfaEnrolled: false,
            }
          }

          if (effectiveLevel === 'aal2') {
            return {
              authorized: true,
              status: 200,
              code: 'OK',
              user: fastUser,
              currentLevel: 'aal2',
              nextLevel: 'aal2',
              mfaEnrolled: true,
            }
          }

          const cachedMfa = getMfaCache().get(sub)
          let mfaEnrolled: boolean
          let factorId: string | undefined

          if (cachedMfa && Date.now() - cachedMfa.checkedAt < MFA_STATUS_CACHE_TTL_MS) {
            mfaEnrolled = cachedMfa.mfaEnrolled
            factorId = cachedMfa.factorId
          } else {
            const factorsRes = await supabase.auth.mfa.listFactors()
            const verifiedTotp = factorsRes?.data?.totp?.find(
              (factor) => factor.status === 'verified'
            )
            mfaEnrolled = Boolean(verifiedTotp)
            factorId = verifiedTotp?.id
            getMfaCache().set(sub, {
              mfaEnrolled,
              factorId,
              checkedAt: Date.now(),
            })
          }

          if (mfaEnrolled) {
            return {
              authorized: false,
              status: 403,
              code: 'MFA_REQUIRED',
              error:
                'Two-factor authentication (AAL2) required to access Private Vault documents.',
              user: fastUser,
              currentLevel: 'aal1',
              nextLevel: 'aal2',
              mfaEnrolled: true,
              factorId,
            }
          }

          return {
            authorized: true,
            status: 200,
            code: 'OK',
            user: fastUser,
            currentLevel: 'aal1',
            nextLevel: 'aal1',
            mfaEnrolled: false,
          }
        }
      } catch {
        // Fall through to full network getUser verification below
      }
    }

    let user = existingUser
    if (!user) {
      const {
        data: { user: fetchedUser },
        error: userError,
      } = await supabase.auth.getUser()

      if (userError || !fetchedUser) {
        if (userError) {
          console.warn('[Vault MFA] auth.getUser rejected session:', userError.message)
        }
        return {
          authorized: false,
          status: 401,
          code: 'UNAUTHORIZED',
          error: 'Authentication required to access Private Vault.',
          mfaEnrolled: false,
        }
      }
      user = fetchedUser
    }

    if (Boolean((user.app_metadata as Record<string, unknown> | undefined)?.is_suspended)) {
      return {
        authorized: false,
        status: 403,
        code: 'ACCOUNT_SUSPENDED',
        error: 'Your account has been suspended by an administrator.',
        user,
        mfaEnrolled: false,
      }
    }

    // Run MFA assurance level and factors lookup concurrently in parallel
    const [aalResult, factorsResult] = await Promise.all([
      supabase.auth.mfa.getAuthenticatorAssuranceLevel(),
      supabase.auth.mfa.listFactors(),
    ])

    const aalData = aalResult.data
    const factorsData = factorsResult.data

    const rawCurrentLevel = (aalData?.currentLevel as 'aal1' | 'aal2') || 'aal1'
    const currentLevel = isVaultLockedCookie ? 'aal1' : rawCurrentLevel
    const nextLevel = (aalData?.nextLevel as 'aal1' | 'aal2') || 'aal1'

    const verifiedTotp = factorsData?.totp?.find(
      (factor) => factor.status === 'verified'
    )

    const mfaEnrolled = Boolean(verifiedTotp || nextLevel === 'aal2')
    if (user?.id) {
      getMfaCache().set(user.id, {
        mfaEnrolled,
        factorId: verifiedTotp?.id,
        checkedAt: Date.now(),
      })
    }

    if (mfaEnrolled && currentLevel !== 'aal2') {
      return {
        authorized: false,
        status: 403,
        code: 'MFA_REQUIRED',
        error:
          'Two-factor authentication (AAL2) required to access Private Vault documents.',
        user,
        currentLevel,
        nextLevel: 'aal2',
        mfaEnrolled: true,
        factorId: verifiedTotp?.id,
      }
    }

    return {
      authorized: true,
      status: 200,
      code: 'OK',
      user,
      currentLevel,
      nextLevel,
      mfaEnrolled,
      factorId: verifiedTotp?.id,
    }
  } catch (err: unknown) {
    console.error('[Vault MFA] Access verification error:', err)
    return {
      authorized: false,
      status: 401,
      code: 'UNAUTHORIZED',
      error: 'Security verification failed. Please re-authenticate.',
      mfaEnrolled: false,
    }
  }
}

export async function getVaultMfaStatus(supabase: SupabaseClient): Promise<{
  isEnrolled: boolean
  currentLevel: 'aal1' | 'aal2'
  nextLevel: 'aal1' | 'aal2'
  factorId?: string
  friendlyName?: string
  verifiedAt?: string
}> {
  let isVaultLockedCookie = false
  try {
    const { cookies } = await import('next/headers')
    const cookieStore = await cookies()
    isVaultLockedCookie = cookieStore.get('filemind_vault_locked')?.value === 'true'
  } catch {
    isVaultLockedCookie = false
  }

  const { data: aalData } = await supabase.auth.mfa.getAuthenticatorAssuranceLevel()
  const { data: factorsData } = await supabase.auth.mfa.listFactors()

  const verifiedTotp = factorsData?.totp?.find((f) => f.status === 'verified')
  const isEnrolled = Boolean(verifiedTotp)
  const rawCurrentLevel = (aalData?.currentLevel as 'aal1' | 'aal2') || 'aal1'
  const currentLevel = isVaultLockedCookie ? 'aal1' : rawCurrentLevel

  return {
    isEnrolled,
    currentLevel,
    nextLevel: (aalData?.nextLevel as 'aal1' | 'aal2') || 'aal1',
    factorId: verifiedTotp?.id,
    friendlyName: verifiedTotp?.friendly_name || undefined,
    verifiedAt: verifiedTotp?.updated_at || verifiedTotp?.created_at || undefined,
  }
}
