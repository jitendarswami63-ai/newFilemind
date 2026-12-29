import crypto from 'node:crypto'
import { createClient as createSupabaseAdminClient, type SupabaseClient } from '@supabase/supabase-js'
import { NextResponse } from 'next/server'

export type RateLimitPolicyId =
  | 'ask_ai'
  | 'search'
  | 'upload_prepare'
  | 'payment_create_order'
  | 'payment_verify'
  | 'audio_synthesize'
  | 'audio_transcribe'
  | 'auth_mfa_unlock'
  | 'webauthn_auth'
  | 'share_public'

export interface RateLimitPolicyConfig {
  id: RateLimitPolicyId
  limit: number
  windowSeconds: number
}

export const RATE_LIMIT_POLICIES: Record<RateLimitPolicyId, RateLimitPolicyConfig> = {
  ask_ai: { id: 'ask_ai', limit: 20, windowSeconds: 60 },
  search: { id: 'search', limit: 60, windowSeconds: 60 },
  upload_prepare: { id: 'upload_prepare', limit: 40, windowSeconds: 60 },
  payment_create_order: { id: 'payment_create_order', limit: 10, windowSeconds: 300 },
  payment_verify: { id: 'payment_verify', limit: 20, windowSeconds: 300 },
  audio_synthesize: { id: 'audio_synthesize', limit: 30, windowSeconds: 60 },
  audio_transcribe: { id: 'audio_transcribe', limit: 20, windowSeconds: 60 },
  auth_mfa_unlock: { id: 'auth_mfa_unlock', limit: 10, windowSeconds: 300 },
  webauthn_auth: { id: 'webauthn_auth', limit: 15, windowSeconds: 300 },
  share_public: { id: 'share_public', limit: 60, windowSeconds: 300 },
}

export interface RateLimitResult {
  allowed: boolean
  unavailable: boolean
  policy: RateLimitPolicyId
  limit: number
  remaining: number
  retryAfterSeconds: number
  resetAtIso: string | null
}

export interface RateLimitStore {
  consume: (params: {
    bucketKey: string
    policy: RateLimitPolicyId
    limit: number
    windowSeconds: number
  }) => Promise<{
    allowed: boolean
    currentCount: number
    remaining: number
    retryAfterSeconds: number
    resetAtIso: string
  }>
}

const DEFAULT_RATE_LIMIT_TIMEOUT_MS = 3000

let cachedAdminClient: SupabaseClient | null = null

function getRateLimitAdminClient(): SupabaseClient {
  if (cachedAdminClient) return cachedAdminClient
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL
  const serviceKey = process.env.SUPABASE_SERVICE_ROLE_KEY
  if (!url || !serviceKey) {
    throw new Error('Supabase credentials missing for distributed rate limiting.')
  }
  cachedAdminClient = createSupabaseAdminClient(url, serviceKey, {
    auth: {
      persistSession: false,
      autoRefreshToken: false,
    },
  })
  return cachedAdminClient
}

const supabaseRateLimitStore: RateLimitStore = {
  async consume({ bucketKey, policy, limit, windowSeconds }) {
    const client = getRateLimitAdminClient()
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      const rpcResult = await Promise.race([
        client.rpc('consume_rate_limit', {
          p_bucket_key: bucketKey,
          p_policy: policy,
          p_limit: limit,
          p_window_seconds: windowSeconds,
        }),
        new Promise<never>((_, reject) => {
          timer = setTimeout(
            () => reject(new Error(`Rate limit RPC timed out after ${DEFAULT_RATE_LIMIT_TIMEOUT_MS}ms`)),
            DEFAULT_RATE_LIMIT_TIMEOUT_MS
          )
        }),
      ])

      const { data, error } = rpcResult as {
        data: Array<{
          allowed?: boolean
          current_count?: number
          remaining?: number
          retry_after_seconds?: number
          reset_at?: string
        }> | null
        error: { message?: string } | null
      }

      if (error || !Array.isArray(data) || data.length !== 1) {
        throw new Error(error?.message || 'Unexpected consume_rate_limit RPC response')
      }

      const row = data[0]
      return {
        allowed: Boolean(row.allowed),
        currentCount: Number(row.current_count) || 0,
        remaining: Math.max(0, Number(row.remaining) || 0),
        retryAfterSeconds: Math.max(0, Number(row.retry_after_seconds) || 0),
        resetAtIso: String(row.reset_at || new Date(Date.now() + windowSeconds * 1000).toISOString()),
      }
    } finally {
      if (timer) clearTimeout(timer)
    }
  },
}

const IPV4_REGEX = /^(?:\d{1,3}\.){3}\d{1,3}$/
const IPV6_REGEX = /^[0-9a-fA-F:]{2,45}$/

function isValidIpLiteral(value: string): boolean {
  const trimmed = value.trim()
  if (!trimmed) return false
  if (IPV4_REGEX.test(trimmed)) {
    return trimmed.split('.').every((octet) => {
      const n = Number(octet)
      return n >= 0 && n <= 255
    })
  }
  return trimmed.includes(':') && IPV6_REGEX.test(trimmed)
}

export function extractTrustedClientIp(request: Request): string {
  const vercelIp = request.headers.get('x-vercel-forwarded-for')?.split(',')[0]?.trim()
  if (vercelIp && isValidIpLiteral(vercelIp)) {
    return vercelIp.toLowerCase()
  }

  const forwardedIp = request.headers.get('x-forwarded-for')?.split(',')[0]?.trim()
  if (forwardedIp && isValidIpLiteral(forwardedIp)) {
    return forwardedIp.toLowerCase()
  }

  const realIp = request.headers.get('x-real-ip')?.trim()
  if (realIp && isValidIpLiteral(realIp)) {
    return realIp.toLowerCase()
  }

  return 'unknown'
}

export function hashRateLimitKey(
  policy: RateLimitPolicyId,
  scope: 'user' | 'ip',
  identifier: string
): string {
  const normalized = (identifier || 'unknown').trim().toLowerCase()
  return crypto
    .createHash('sha256')
    .update(`filemind:rl:v1:${policy}:${scope}:${normalized}`)
    .digest('hex')
}

export async function enforceRateLimit(
  policy: RateLimitPolicyId,
  scope: 'user' | 'ip',
  identifier: string,
  store: RateLimitStore = supabaseRateLimitStore
): Promise<RateLimitResult> {
  const config = RATE_LIMIT_POLICIES[policy]
  const bucketKey = hashRateLimitKey(policy, scope, identifier)

  try {
    const res = await store.consume({
      bucketKey,
      policy: config.id,
      limit: config.limit,
      windowSeconds: config.windowSeconds,
    })

    return {
      allowed: res.allowed,
      unavailable: false,
      policy: config.id,
      limit: config.limit,
      remaining: res.remaining,
      retryAfterSeconds: res.retryAfterSeconds,
      resetAtIso: res.resetAtIso,
    }
  } catch (err) {
    console.error(`[RateLimit] Distributed store unavailable for policy=${policy}:`, err instanceof Error ? err.message : 'error')
    return {
      allowed: false,
      unavailable: true,
      policy: config.id,
      limit: config.limit,
      remaining: 0,
      retryAfterSeconds: 30,
      resetAtIso: null,
    }
  }
}

export function rateLimitErrorResponse(result: RateLimitResult): NextResponse {
  if (result.unavailable) {
    return NextResponse.json(
      {
        error: 'Rate limiting service is temporarily unavailable. Please try again shortly.',
        code: 'RATE_LIMIT_UNAVAILABLE',
      },
      {
        status: 503,
        headers: {
          'Retry-After': String(result.retryAfterSeconds || 30),
        },
      }
    )
  }

  return NextResponse.json(
    {
      error: 'Too many requests. Please wait before trying again.',
      code: 'RATE_LIMITED',
      retryAfterSeconds: result.retryAfterSeconds,
    },
    {
      status: 429,
      headers: {
        'Retry-After': String(Math.max(1, result.retryAfterSeconds)),
        'X-RateLimit-Limit': String(result.limit),
        'X-RateLimit-Remaining': String(result.remaining),
        ...(result.resetAtIso ? { 'X-RateLimit-Reset': result.resetAtIso } : {}),
      },
    }
  )
}
