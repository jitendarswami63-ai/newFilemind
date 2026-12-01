import { NextResponse, type NextRequest } from 'next/server'
import { createServerClient } from '@supabase/ssr'
import type { EmailOtpType } from '@supabase/supabase-js'

export const dynamic = 'force-dynamic'

const VALID_EMAIL_OTP_TYPES = new Set<EmailOtpType>([
  'signup',
  'invite',
  'magiclink',
  'recovery',
  'email_change',
  'email',
])

function buildRedirectUrl(request: NextRequest, origin: string, path: string): string {
  const forwardedHost = request.headers.get('x-forwarded-host')
  const isLocalEnv = process.env.NODE_ENV === 'development'
  if (isLocalEnv) {
    return `${origin}${path}`
  }
  if (forwardedHost) {
    return `https://${forwardedHost}${path}`
  }
  return `${origin}${path}`
}

function classifyCallbackError(err: { code?: string; message?: string } | null | undefined, upstreamErrorCode?: string | null): string {
  const code = (err?.code || upstreamErrorCode || '').toLowerCase()
  const msg = (err?.message || '').toLowerCase()

  if (code.includes('pkce_code_verifier') || msg.includes('code verifier')) {
    return 'cross_browser_link'
  }
  if (code === 'otp_expired' || msg.includes('expired') || msg.includes('otp_expired')) {
    return 'verification_link_expired'
  }
  return 'verification_link_failed'
}

export async function GET(request: NextRequest) {
  const { searchParams, origin } = new URL(request.url)
  const code = searchParams.get('code')
  const tokenHash = searchParams.get('token_hash')
  const rawType = searchParams.get('type')
  const upstreamError = searchParams.get('error')
  const upstreamErrorCode = searchParams.get('error_code')
  const nextParam = searchParams.get('next')
  const next = nextParam && nextParam.startsWith('/') && !nextParam.startsWith('//') && !nextParam.startsWith('/\\') ? nextParam : '/'

  const redirectWithCookies = (targetUrl: string, cookiesToSet: Array<{ name: string; value: string; options?: Record<string, unknown> }>) => {
    const response = NextResponse.redirect(targetUrl)
    cookiesToSet.forEach(({ name, value, options }) => {
      response.cookies.set(name, value, options as Parameters<typeof response.cookies.set>[2])
    })
    return response
  }

  const pendingCookies: Array<{ name: string; value: string; options?: Record<string, unknown> }> = []
  const supabase = createServerClient(
    process.env.NEXT_PUBLIC_SUPABASE_URL!,
    process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY!,
    {
      cookies: {
        getAll() {
          return request.cookies.getAll()
        },
        setAll(cookiesToSet) {
          cookiesToSet.forEach((c) => pendingCookies.push(c))
        },
      },
    }
  )

  let lastAuthError: { code?: string; message?: string } | null = null

  if (code) {
    const { data, error } = await supabase.auth.exchangeCodeForSession(code)
    if (!error && data?.session) {
      return redirectWithCookies(buildRedirectUrl(request, origin, next), pendingCookies)
    }
    lastAuthError = error
  }

  if (tokenHash && rawType && VALID_EMAIL_OTP_TYPES.has(rawType as EmailOtpType)) {
    const { data, error } = await supabase.auth.verifyOtp({
      token_hash: tokenHash,
      type: rawType as EmailOtpType,
    })
    if (!error && (data?.session || data?.user)) {
      return redirectWithCookies(buildRedirectUrl(request, origin, next), pendingCookies)
    }
    lastAuthError = error
  }

  const mappedError = upstreamError || lastAuthError
    ? classifyCallbackError(lastAuthError, upstreamErrorCode)
    : 'verification_link_failed'

  const errorUrl = new URL(buildRedirectUrl(request, origin, '/login'))
  errorUrl.searchParams.set('error', mappedError)
  if (next !== '/') {
    errorUrl.searchParams.set('next', next)
  }
  return redirectWithCookies(errorUrl.toString(), pendingCookies)
}
