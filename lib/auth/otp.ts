import type { AuthError, Session, SupabaseClient, User } from '@supabase/supabase-js'

export const EMAIL_OTP_MIN_LENGTH = 6
export const EMAIL_OTP_MAX_LENGTH = 10
export const TOTP_CODE_LENGTH = 6
export const RESEND_COOLDOWN_SECONDS = 60

export const PENDING_SIGNUP_STORAGE_KEY = 'filemind_pending_signup'

export interface PendingSignupState {
  email: string
  next: string
  resendAvailableAt: number
}

export function normalizeEmailAddress(raw: string): string {
  return (raw || '').trim().toLowerCase()
}

export function sanitizeInternalPath(raw?: string | null, fallback = '/dashboard'): string {
  if (raw && raw.startsWith('/') && !raw.startsWith('//') && !raw.startsWith('/\\')) {
    return raw
  }
  return fallback
}

export function buildAuthCallbackUrl(origin: string, nextPath?: string | null): string {
  const callbackUrl = new URL(`${origin}/auth/callback`)
  const safeNext = sanitizeInternalPath(nextPath, '/dashboard')
  callbackUrl.searchParams.set('next', safeNext)
  return callbackUrl.toString()
}

export function sanitizeNumericOtp(raw: string, maxLength: number = EMAIL_OTP_MAX_LENGTH): string {
  const digits = (raw || '').replace(/\D/g, '')
  return digits.slice(0, Math.max(0, maxLength))
}

export function isValidEmailOtp(raw: string): boolean {
  const clean = sanitizeNumericOtp(raw, EMAIL_OTP_MAX_LENGTH)
  return clean.length >= EMAIL_OTP_MIN_LENGTH && clean.length <= EMAIL_OTP_MAX_LENGTH
}

export function isValidTotpCode(raw: string): boolean {
  const clean = sanitizeNumericOtp(raw, TOTP_CODE_LENGTH)
  return clean.length === TOTP_CODE_LENGTH
}

export function isUserEmailVerified(user?: {
  email_confirmed_at?: string | null
  confirmed_at?: string | null
  app_metadata?: Record<string, unknown>
} | null): boolean {
  if (!user) return false
  return Boolean(
    user.email_confirmed_at ||
    user.confirmed_at ||
    user.app_metadata?.provider === 'google'
  )
}

export function extractCooldownSeconds(message?: string | null): number | null {
  if (!message) return null
  const match = message.match(/after\s+(\d+)\s+seconds?/i)
  if (!match) return null
  const parsed = parseInt(match[1], 10)
  return Number.isFinite(parsed) && parsed > 0 ? parsed : null
}

export function formatOtpErrorMessage(err: unknown, context: 'email_otp' | 'totp'): string {
  const raw =
    typeof err === 'string'
      ? err
      : err && typeof err === 'object' && 'message' in err && typeof (err as { message?: unknown }).message === 'string'
        ? (err as { message: string }).message
        : ''

  const lower = raw.toLowerCase()

  if (lower.includes('rate limit') || lower.includes('too many requests') || lower.includes('only request this after')) {
    const secs = extractCooldownSeconds(raw)
    return secs
      ? `Too many verification requests. Please wait ${secs} seconds before trying again.`
      : 'Email sending rate limit reached. Please wait a few minutes before requesting another verification email.'
  }

  if (lower.includes('network') || lower.includes('failed to fetch') || lower.includes('fetch failed')) {
    return 'Unable to reach the authentication service. Please check your connection and try again.'
  }

  if (context === 'totp') {
    if (lower.includes('invalid totp') || lower.includes('invalid code') || lower.includes('invalid') || lower.includes('expired')) {
      return 'Invalid or expired 6-digit authenticator code. Please verify your phone clock is set to Automatic and enter the latest code.'
    }
    return raw || 'Unable to verify authenticator code. Please try again.'
  }

  if (lower.includes('otp_expired') || lower.includes('expired') || lower.includes('invalid') || lower.includes('token')) {
    return 'Verification code is invalid or expired. Enter the full numeric code from your latest email, or click Resend Email for a fresh one.'
  }

  return raw || 'Unable to verify email code. Please check the digits and try again.'
}

function isTokenOrTypeError(err: AuthError | null): boolean {
  if (!err) return false
  const lower = (err.message || '').toLowerCase()
  const code = (err.code || '').toLowerCase()
  if (err.status === 429 || lower.includes('rate limit') || lower.includes('network') || lower.includes('failed to fetch')) {
    return false
  }
  return (
    code === 'otp_expired' ||
    lower.includes('invalid') ||
    lower.includes('expired') ||
    lower.includes('token') ||
    lower.includes('otp')
  )
}

export interface EmailOtpVerificationOutcome {
  verified: boolean
  session: Session | null
  user: User | null
  error: string | null
}

export async function verifyEmailVerificationOtp(
  supabase: SupabaseClient,
  params: { email: string; token: string }
): Promise<EmailOtpVerificationOutcome> {
  const email = normalizeEmailAddress(params.email)
  const token = sanitizeNumericOtp(params.token, EMAIL_OTP_MAX_LENGTH)

  if (!email || !email.includes('@')) {
    return {
      verified: false,
      session: null,
      user: null,
      error: 'Please provide the email address you used to register.',
    }
  }

  if (!isValidEmailOtp(token)) {
    return {
      verified: false,
      session: null,
      user: null,
      error: `Please enter the full ${EMAIL_OTP_MIN_LENGTH} to ${EMAIL_OTP_MAX_LENGTH}-digit verification code sent to your email.`,
    }
  }

  const primary = await supabase.auth.verifyOtp({
    email,
    token,
    type: 'signup',
  })

  if (!primary.error) {
    return {
      verified: true,
      session: primary.data?.session ?? null,
      user: primary.data?.user ?? null,
      error: null,
    }
  }

  if (isTokenOrTypeError(primary.error)) {
    const secondary = await supabase.auth.verifyOtp({
      email,
      token,
      type: 'email',
    })
    if (!secondary.error) {
      return {
        verified: true,
        session: secondary.data?.session ?? null,
        user: secondary.data?.user ?? null,
        error: null,
      }
    }
    return {
      verified: false,
      session: null,
      user: null,
      error: formatOtpErrorMessage(primary.error, 'email_otp'),
    }
  }

  return {
    verified: false,
    session: null,
    user: null,
    error: formatOtpErrorMessage(primary.error, 'email_otp'),
  }
}

export interface ResendVerificationOutcome {
  sent: boolean
  cooldownSeconds: number
  error: string | null
}

export async function resendSignupVerificationEmail(
  supabase: SupabaseClient,
  params: { email: string; emailRedirectTo: string }
): Promise<ResendVerificationOutcome> {
  const cleanEmail = normalizeEmailAddress(params.email)
  if (!cleanEmail || !cleanEmail.includes('@')) {
    return {
      sent: false,
      cooldownSeconds: 0,
      error: 'Please enter a valid email address first.',
    }
  }

  const { error } = await supabase.auth.resend({
    type: 'signup',
    email: cleanEmail,
    options: {
      emailRedirectTo: params.emailRedirectTo,
    },
  })

  if (error) {
    const secs = extractCooldownSeconds(error.message) ?? 0
    return {
      sent: false,
      cooldownSeconds: secs,
      error: formatOtpErrorMessage(error, 'email_otp'),
    }
  }

  return {
    sent: true,
    cooldownSeconds: RESEND_COOLDOWN_SECONDS,
    error: null,
  }
}
