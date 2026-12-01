'use client'

import React, { useState } from 'react'
import { useRouter, useSearchParams } from 'next/navigation'
import Link from 'next/link'
import Image from 'next/image'
import {
  Mail,
  KeyRound,
  AlertCircle,
  CheckCircle2,
  Loader2,
  ArrowLeft,
  ArrowRight,
  RefreshCw,
} from 'lucide-react'
import { createClient } from '@/lib/supabase/client'
import { Button } from '@/components/ui/Button'
import { Card, CardHeader, CardTitle, CardDescription, CardContent, CardFooter } from '@/components/ui/Card'
import {
  EMAIL_OTP_MAX_LENGTH,
  PENDING_SIGNUP_STORAGE_KEY,
  type PendingSignupState,
  buildAuthCallbackUrl,
  formatOtpErrorMessage,
  isUserEmailVerified,
  isValidEmailOtp,
  normalizeEmailAddress,
  resendSignupVerificationEmail,
  sanitizeInternalPath,
  sanitizeNumericOtp,
  verifyEmailVerificationOtp,
} from '@/lib/auth/otp'

export function VerifyEmailForm() {
  const router = useRouter()
  const searchParams = useSearchParams()
  const supabase = createClient()

  const queryEmail = normalizeEmailAddress(searchParams.get('email') || '')
  const queryNext = searchParams.get('next')

  const [email, setEmail] = useState(queryEmail)
  const [nextDestination, setNextDestination] = useState(() =>
    sanitizeInternalPath(queryNext, '/dashboard')
  )
  const [otpCode, setOtpCode] = useState('')
  const [verifying, setVerifying] = useState(false)
  const [resending, setResending] = useState(false)
  const [resendCooldown, setResendCooldown] = useState(0)
  const [error, setError] = useState<string | null>(null)
  const [successMessage, setSuccessMessage] = useState<string | null>(null)

  React.useEffect(() => {
    const timer = setTimeout(() => {
      try {
        const raw = sessionStorage.getItem(PENDING_SIGNUP_STORAGE_KEY)
        if (!raw) return
        const parsed = JSON.parse(raw) as Partial<PendingSignupState>
        if (!queryEmail && parsed.email) {
          setEmail(normalizeEmailAddress(parsed.email))
        }
        if (!queryNext && parsed.next) {
          setNextDestination(sanitizeInternalPath(parsed.next, '/dashboard'))
        }
        if (typeof parsed.resendAvailableAt === 'number') {
          const remaining = Math.ceil((parsed.resendAvailableAt - Date.now()) / 1000)
          if (remaining > 0) setResendCooldown(remaining)
        }
      } catch {}
    }, 0)
    return () => clearTimeout(timer)
  }, [queryEmail, queryNext])

  React.useEffect(() => {
    if (resendCooldown <= 0) return
    const timer = setInterval(() => {
      setResendCooldown((prev) => (prev <= 1 ? 0 : prev - 1))
    }, 1000)
    return () => clearInterval(timer)
  }, [resendCooldown])

  React.useEffect(() => {
    let mounted = true
    const checkVerifiedSession = async () => {
      try {
        const { data } = await supabase.auth.getUser()
        if (mounted && isUserEmailVerified(data?.user)) {
          try {
            sessionStorage.removeItem(PENDING_SIGNUP_STORAGE_KEY)
          } catch {}
          router.replace(nextDestination)
          router.refresh()
        }
      } catch {}
    }

    const timer = setTimeout(() => {
      void checkVerifiedSession()
    }, 0)

    const onFocus = () => {
      void checkVerifiedSession()
    }
    window.addEventListener('focus', onFocus)

    const {
      data: { subscription },
    } = supabase.auth.onAuthStateChange((_event: string, session: { user?: { email_confirmed_at?: string | null; confirmed_at?: string | null; app_metadata?: Record<string, unknown> } | null } | null) => {
      if (mounted && isUserEmailVerified(session?.user)) {
        try {
          sessionStorage.removeItem(PENDING_SIGNUP_STORAGE_KEY)
        } catch {}
        router.replace(nextDestination)
        router.refresh()
      }
    })

    return () => {
      mounted = false
      clearTimeout(timer)
      window.removeEventListener('focus', onFocus)
      subscription.unsubscribe()
    }
  }, [nextDestination, router, supabase])

  const persistCooldown = (seconds: number, currentEmail: string) => {
    const nextAvailableAt = Date.now() + seconds * 1000
    setResendCooldown(seconds)
    try {
      sessionStorage.setItem(
        PENDING_SIGNUP_STORAGE_KEY,
        JSON.stringify({
          email: currentEmail,
          next: nextDestination,
          resendAvailableAt: nextAvailableAt,
        } satisfies PendingSignupState)
      )
    } catch {}
  }

  const handleVerifyOtp = async (e: React.FormEvent) => {
    e.preventDefault()
    if (verifying) return

    const cleanEmail = normalizeEmailAddress(email)
    const cleanOtp = sanitizeNumericOtp(otpCode, EMAIL_OTP_MAX_LENGTH)

    if (!cleanEmail || !cleanEmail.includes('@')) {
      setError('Enter the email address you registered with.')
      return
    }
    if (!isValidEmailOtp(cleanOtp)) {
      setError('Enter the complete numeric verification code from your email.')
      return
    }

    setVerifying(true)
    setError(null)
    setSuccessMessage(null)

    try {
      const outcome = await verifyEmailVerificationOtp(supabase, {
        email: cleanEmail,
        token: cleanOtp,
      })

      if (!outcome.verified) {
        setError(outcome.error || 'Verification code is invalid or expired.')
        return
      }

      try {
        sessionStorage.removeItem(PENDING_SIGNUP_STORAGE_KEY)
      } catch {}

      if (outcome.session) {
        await supabase.auth.refreshSession().catch(() => {})
        router.push(nextDestination)
        router.refresh()
      } else {
        router.push(
          `/login?message=verified&next=${encodeURIComponent(nextDestination)}`
        )
      }
    } catch (err: unknown) {
      setError(formatOtpErrorMessage(err, 'email_otp'))
    } finally {
      setVerifying(false)
    }
  }

  const handleResendEmail = async () => {
    if (resending || resendCooldown > 0) return

    const cleanEmail = normalizeEmailAddress(email)
    if (!cleanEmail || !cleanEmail.includes('@')) {
      setError('Enter your registered email address first.')
      return
    }

    setResending(true)
    setError(null)
    setSuccessMessage(null)

    try {
      const emailRedirectTo = buildAuthCallbackUrl(window.location.origin, nextDestination)
      const outcome = await resendSignupVerificationEmail(supabase, {
        email: cleanEmail,
        emailRedirectTo,
      })

      if (!outcome.sent) {
        if (outcome.cooldownSeconds > 0) {
          persistCooldown(outcome.cooldownSeconds, cleanEmail)
        }
        setError(outcome.error || 'Could not resend verification email.')
        return
      }

      setOtpCode('')
      persistCooldown(outcome.cooldownSeconds, cleanEmail)
      setSuccessMessage(
        `If ${cleanEmail} is awaiting verification, a new confirmation email has been sent. Already verified? Sign in directly.`
      )
    } catch (err: unknown) {
      setError(formatOtpErrorMessage(err, 'email_otp'))
    } finally {
      setResending(false)
    }
  }

  const handleChangeEmail = () => {
    try {
      sessionStorage.removeItem(PENDING_SIGNUP_STORAGE_KEY)
    } catch {}
    const params = new URLSearchParams()
    if (email) params.set('email', email)
    if (nextDestination && nextDestination !== '/dashboard') {
      params.set('next', nextDestination)
    }
    const qs = params.toString()
    router.push(qs ? `/signup?${qs}` : '/signup')
  }

  return (
    <Card className="relative overflow-hidden w-full border-[#E5DED1] shadow-sm bg-[#FFFCF5] rounded-2xl">
      <CardHeader className="text-center pb-4 pt-6">
        <div className="mx-auto flex items-center justify-center gap-2.5 mb-3">
          <div className="h-10 w-10 rounded-xl border border-[#E5DED1] bg-[#FFFCF5] p-1.5 shadow-2xs">
            <Image
              src="/filemind-ai-pdf-manager-logo.png"
              alt="FileMind AI PDF Manager and Document Search Platform Logo"
              width={40}
              height={40}
              className="h-full w-full object-contain"
              priority
            />
          </div>
          <div className="h-10 w-10 rounded-xl border border-[#E5DED1] bg-[#FAF5EC] flex items-center justify-center text-[#9C7D47] shadow-2xs">
            <Mail className="h-5 w-5" />
          </div>
        </div>

        <CardTitle className="text-2xl sm:text-3xl font-bold tracking-tight text-[#292720]">
          Verify Your Email
        </CardTitle>
        <CardDescription className="text-[#777064] text-xs sm:text-sm font-normal max-w-sm mx-auto mt-1">
          {email ? (
            <>
              We sent a verification email to{' '}
              <span className="text-[#9C7D47] font-semibold break-all">{email}</span>.
            </>
          ) : (
            'Enter your email address and verification code from your inbox.'
          )}
        </CardDescription>
      </CardHeader>

      <form onSubmit={handleVerifyOtp}>
        <CardContent className="space-y-4">
          {!queryEmail && (
            <div className="space-y-1.5">
              <label htmlFor="verify-email-address" className="text-xs font-semibold uppercase tracking-wider text-[#777064]">
                Registered Email Address
              </label>
              <input
                id="verify-email-address"
                type="email"
                placeholder="name@example.com"
                required
                autoComplete="email"
                className="flex h-11 w-full rounded-xl border border-[#E5DED1] bg-[#FFFCF5] px-4 py-2 text-sm text-[#292720] placeholder:text-[#DDD5C7] focus:outline-none focus:border-[#9C7D47] focus:ring-2 focus:ring-[#C5A878]/25 transition-all shadow-2xs"
                value={email}
                onChange={(e) => setEmail(e.target.value)}
              />
            </div>
          )}

          <div className="space-y-2">
            <label htmlFor="otpCode" className="text-xs font-semibold uppercase tracking-wider text-[#777064]">
              Verification Code (OTP)
            </label>
            <div className="relative">
              <KeyRound className="absolute left-3.5 top-1/2 -translate-y-1/2 h-5 w-5 text-[#777064]" />
              <input
                id="otpCode"
                type="text"
                inputMode="numeric"
                autoComplete="one-time-code"
                placeholder="Enter verification code"
                required
                autoFocus
                className="flex h-14 w-full rounded-xl border border-[#E5DED1] bg-[#FFFCF5] pl-11 pr-4 py-2 text-center text-xl sm:text-2xl font-mono font-bold tracking-[0.22em] text-[#292720] placeholder:text-[#DDD5C7] placeholder:text-sm placeholder:tracking-normal placeholder:font-sans focus:outline-none focus:border-[#9C7D47] focus:ring-2 focus:ring-[#C5A878]/25 transition-all shadow-2xs"
                value={otpCode}
                onChange={(e) => {
                  setOtpCode(sanitizeNumericOtp(e.target.value, EMAIL_OTP_MAX_LENGTH))
                  if (error) setError(null)
                }}
                disabled={verifying}
              />
            </div>
            <p className="text-xs text-[#777064] text-center leading-relaxed">
              Enter the numeric code from your verification email, or click the confirmation link inside the email to activate your account.
            </p>
          </div>

          {error && (
            <div className="flex items-start gap-2 p-3.5 rounded-xl bg-[#FDF2F2] border border-[#F8D7DA] text-[#B91C1C] text-xs">
              <AlertCircle className="h-4 w-4 flex-shrink-0 mt-0.5" />
              <span>{error}</span>
            </div>
          )}

          {successMessage && (
            <div className="flex items-start gap-2 p-3.5 rounded-xl bg-[#EBF7EE] border border-[#C3E6CB] text-[#1E7E34] text-xs shadow-2xs">
              <CheckCircle2 className="h-4 w-4 flex-shrink-0 mt-0.5 text-[#1E7E34]" />
              <span>{successMessage}</span>
            </div>
          )}
        </CardContent>

        <CardFooter className="flex flex-col gap-3 pt-2 pb-6">
          <Button
            className="w-full h-11 text-sm font-semibold shadow-xs bg-[#9C7D47] hover:bg-[#856837] text-[#FFFCF5]"
            type="submit"
            disabled={verifying || !isValidEmailOtp(otpCode)}
          >
            {verifying ? (
              <>
                <Loader2 className="h-4 w-4 animate-spin mr-2" />
                Verifying code...
              </>
            ) : (
              'Verify & Enter Workspace'
            )}
          </Button>

          <div className="flex items-center justify-between w-full text-xs text-[#777064] pt-2 border-t border-[#E5DED1]">
            <button
              type="button"
              onClick={handleChangeEmail}
              disabled={verifying}
              className="inline-flex items-center gap-1.5 hover:text-[#292720] transition-colors cursor-pointer"
            >
              <ArrowLeft className="h-3.5 w-3.5" />
              <span>Change Email</span>
            </button>

            <button
              type="button"
              onClick={handleResendEmail}
              disabled={resending || resendCooldown > 0}
              className="inline-flex items-center gap-1.5 text-[#9C7D47] hover:underline font-semibold transition-colors cursor-pointer disabled:opacity-60 disabled:no-underline"
            >
              <RefreshCw className={`h-3 w-3 ${resending ? 'animate-spin' : ''}`} />
              <span>
                {resending
                  ? 'Sending...'
                  : resendCooldown > 0
                    ? `Resend Email (${resendCooldown}s)`
                    : 'Resend Email'}
              </span>
            </button>
          </div>

          <div className="text-center text-xs text-[#777064] pt-1">
            Already confirmed your email?{' '}
            <Link
              href={nextDestination && nextDestination !== '/dashboard' ? `/login?next=${encodeURIComponent(nextDestination)}` : '/login'}
              className="inline-flex items-center gap-1 font-medium text-[#9C7D47] hover:underline underline-offset-4"
            >
              <span>Sign in</span>
              <ArrowRight className="h-3 w-3" />
            </Link>
          </div>
        </CardFooter>
      </form>
    </Card>
  )
}
