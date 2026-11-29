import { createClient, type SupabaseClient } from '@supabase/supabase-js'

if (typeof window !== 'undefined') {
  throw new Error('Telemetry admin client cannot be imported or initialized in browser contexts.')
}

let cachedTelemetryAdminClient: SupabaseClient | null = null

/**
 * Returns a service-role Supabase client for telemetry writes and RPCs, or `null`
 * if environment credentials are missing (e.g., offline test environments).
 */
export function getTelemetryAdminClient(): SupabaseClient | null {
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY
  if (!url || !key) return null

  if (!cachedTelemetryAdminClient) {
    cachedTelemetryAdminClient = createClient(url, key, {
      auth: {
        autoRefreshToken: false,
        persistSession: false,
      },
    })
  }
  return cachedTelemetryAdminClient
}

/**
 * Detects Postgres / PostgREST errors indicating Migration 19 tables or RPCs
 * have not yet been applied to the target database.
 */
export function isMissingMigrationError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false
  const e = err as Record<string, unknown>
  const code = String(e.code || '')
  const msg = String(e.message || e.details || e.hint || '').toLowerCase()

  return (
    code === '42P01' ||
    code === '42883' ||
    code === 'PGRST205' ||
    code === 'PGRST202' ||
    msg.includes('does not exist') ||
    msg.includes('could not find the table') ||
    msg.includes('could not find the function')
  )
}
