import type { AuthError, Session, SupabaseClient, User } from '@supabase/supabase-js'

export const EMAIL_OTP_MIN_LENGTH = 6
export const EMAIL_OTP_MAX_LENGTH = 8
export const TOTP_CODE_LENGTH = 6

export function normalizeEmailAddress(raw: string): string {
  return (raw || '').trim().toLowerCase()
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
      : 'Too many verification attempts. Please wait a moment before trying again.'
  }

  if (context === 'totp') {
    if (lower.includes('invalid totp') || lower.includes('invalid code') || lower.includes('invalid') || lower.includes('expired')) {
      return 'Invalid or expired 6-digit authenticator code. Please verify your phone clock is set to Automatic and enter the latest code.'
    }
    return raw || 'Unable to verify authenticator code. Please try again.'
  }

  if (lower.includes('otp_expired') || lower.includes('expired') || lower.includes('invalid') || lower.includes('token')) {
    return 'Verification code is invalid or expired. Enter all 6–8 digits from your latest email, or click Resend code for a fresh one.'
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
      error: 'Please enter the full 6 to 8-digit verification code sent to your email.',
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
