import 'server-only'
import { createClient as createSupabaseAdminClient, type SupabaseClient } from '@supabase/supabase-js'
import {
  buildByokKeyHint,
  decryptByokKey,
  encryptByokKey,
  isByokEncryptionConfigured,
  type EncryptedByokRecord,
} from './byok-crypto'

export interface ByokMetadata {
  configured: boolean
  keyHint: string | null
  updatedAt: string | null
}

let cachedAdmin: SupabaseClient | null = null

function getByokAdminClient(): SupabaseClient {
  if (cachedAdmin) return cachedAdmin
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL
  const serviceKey = process.env.SUPABASE_SERVICE_ROLE_KEY
  if (!url || !serviceKey) {
    throw new Error('Supabase credentials missing for BYOK key storage.')
  }
  cachedAdmin = createSupabaseAdminClient(url, serviceKey, {
    auth: {
      persistSession: false,
      autoRefreshToken: false,
    },
  })
  return cachedAdmin
}

async function stripLegacyPlaintextByokFromAuthMetadata(
  admin: SupabaseClient,
  userId: string,
  keyHint: string
): Promise<void> {
  const { data: freshUser } = await admin.auth.admin.getUserById(userId)
  if (!freshUser?.user) return

  const appMeta = { ...((freshUser.user.app_metadata || {}) as Record<string, unknown>) }
  const userMeta = { ...((freshUser.user.user_metadata || {}) as Record<string, unknown>) }
  delete appMeta.byok_gemini_key
  delete userMeta.byok_gemini_key
  delete userMeta.byok_updated_at

  appMeta.byok_configured = true
  appMeta.byok_key_hint = keyHint
  appMeta.byok_updated_at = new Date().toISOString()

  await admin.auth.admin.updateUserById(userId, {
    app_metadata: appMeta,
    user_metadata: userMeta,
  })
}

export async function saveUserByokKey(
  userId: string,
  rawApiKey: string
): Promise<ByokMetadata> {
  const encrypted = encryptByokKey(rawApiKey, userId, 1)
  const admin = getByokAdminClient()
  const nowIso = new Date().toISOString()

  const { error } = await admin.from('user_byok_keys').upsert(
    {
      user_id: userId,
      provider: 'gemini',
      ciphertext: encrypted.ciphertext,
      iv: encrypted.iv,
      auth_tag: encrypted.auth_tag,
      key_version: encrypted.key_version,
      key_hint: encrypted.key_hint,
      updated_at: nowIso,
    },
    { onConflict: 'user_id' }
  )

  if (error) {
    throw new Error(`Failed to persist encrypted BYOK key: ${error.message}`)
  }

  await stripLegacyPlaintextByokFromAuthMetadata(admin, userId, encrypted.key_hint)

  return {
    configured: true,
    keyHint: encrypted.key_hint,
    updatedAt: nowIso,
  }
}

export async function getUserByokKey(userId: string): Promise<string | undefined> {
  if (!userId) return undefined
  const admin = getByokAdminClient()

  try {
    const { data, error } = await admin
      .from('user_byok_keys')
      .select('ciphertext, iv, auth_tag, key_version, key_hint')
      .eq('user_id', userId)
      .maybeSingle()

    if (!error && data) {
      return decryptByokKey(data as EncryptedByokRecord, userId)
    }
  } catch (err) {
    console.error('[BYOK] Failed to decrypt stored BYOK key:', err instanceof Error ? err.message : 'error')
    return undefined
  }

  try {
    const { data: userData } = await admin.auth.admin.getUserById(userId)
    const legacyRaw = userData?.user?.app_metadata?.byok_gemini_key
    if (typeof legacyRaw === 'string' && legacyRaw.trim().length >= 10) {
      const legacyKey = legacyRaw.trim()
      if (isByokEncryptionConfigured()) {
        try {
          await saveUserByokKey(userId, legacyKey)
        } catch (migErr) {
          console.warn(
            '[BYOK] Deferred legacy key migration (preserving existing key):',
            migErr instanceof Error ? migErr.message : 'error'
          )
        }
      }
      return legacyKey
    }
  } catch {}

  return undefined
}

export async function getUserByokMetadata(userId: string): Promise<ByokMetadata> {
  if (!userId) return { configured: false, keyHint: null, updatedAt: null }
  const admin = getByokAdminClient()

  try {
    const { data, error } = await admin
      .from('user_byok_keys')
      .select('key_hint, updated_at')
      .eq('user_id', userId)
      .maybeSingle()

    if (!error && data) {
      return {
        configured: true,
        keyHint: typeof data.key_hint === 'string' ? data.key_hint : null,
        updatedAt: typeof data.updated_at === 'string' ? data.updated_at : null,
      }
    }
  } catch {}

  try {
    const { data: userData } = await admin.auth.admin.getUserById(userId)
    const appMeta = (userData?.user?.app_metadata || {}) as Record<string, unknown>
    const legacyRaw = typeof appMeta.byok_gemini_key === 'string' ? appMeta.byok_gemini_key.trim() : ''
    if (legacyRaw) {
      return {
        configured: true,
        keyHint: buildByokKeyHint(legacyRaw),
        updatedAt: typeof appMeta.byok_updated_at === 'string' ? appMeta.byok_updated_at : null,
      }
    }
    if (appMeta.byok_configured) {
      return {
        configured: true,
        keyHint: typeof appMeta.byok_key_hint === 'string' ? appMeta.byok_key_hint : null,
        updatedAt: typeof appMeta.byok_updated_at === 'string' ? appMeta.byok_updated_at : null,
      }
    }
  } catch {}

  return { configured: false, keyHint: null, updatedAt: null }
}

export async function deleteUserByokKey(userId: string): Promise<void> {
  const admin = getByokAdminClient()
  const { error } = await admin.from('user_byok_keys').delete().eq('user_id', userId)
  if (error && error.code !== '42P01' && error.code !== 'PGRST205') {
    throw new Error(`Failed to delete encrypted BYOK key: ${error.message}`)
  }

  const { data: freshUser } = await admin.auth.admin.getUserById(userId)
  if (!freshUser?.user) return

  const appMeta = { ...((freshUser.user.app_metadata || {}) as Record<string, unknown>) }
  const userMeta = { ...((freshUser.user.user_metadata || {}) as Record<string, unknown>) }
  delete appMeta.byok_gemini_key
  delete appMeta.byok_configured
  delete appMeta.byok_key_hint
  delete appMeta.byok_updated_at
  delete userMeta.byok_gemini_key
  delete userMeta.byok_updated_at

  await admin.auth.admin.updateUserById(userId, {
    app_metadata: appMeta,
    user_metadata: userMeta,
  })
}
