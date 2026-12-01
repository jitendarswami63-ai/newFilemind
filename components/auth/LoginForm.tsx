'use client'

import React, { useState, useRef } from 'react'
import { useRouter, useSearchParams } from 'next/navigation'
import { createClient } from '@/lib/supabase/client'
import { Button } from '@/components/ui/Button'
import { Card, CardHeader, CardTitle, CardDescription, CardContent, CardFooter } from '@/components/ui/Card'
import { Loader2, AlertCircle, CheckCircle2, Mail, Lock, ArrowLeft, KeyRound } from 'lucide-react'
import Link from 'next/link'
import Image from 'next/image'
import { GoogleSignInButton } from './GoogleSignInButton'
import {
  EMAIL_OTP_MAX_LENGTH,
  TOTP_CODE_LENGTH,
  buildAuthCallbackUrl,
  formatOtpErrorMessage,
  isUserEmailVerified,
  isValidEmailOtp,
  isValidTotpCode,
  normalizeEmailAddress,
  resendSignupVerificationEmail,
  sanitizeNumericOtp,
  verifyEmailVerificationOtp,
} from '@/lib/auth/otp'

function mapUrlAuthError(errorParam: string | null): string | null {
  if (!errorParam) return null
  if (errorParam === 'cross_browser_link') {
    return 'That verification link was opened in a different browser or app. If your email is now confirmed, sign in below — or click "Resend verification email" below to verify in this browser.'
  }
  if (errorParam === 'verification_link_expired') {
    return 'This verification link has expired or was already used. Sign in below if your account is active, or resend a fresh verification email.'
  }
  if (errorParam === 'verification_link_denied') {
    return 'Verification could not be completed. Please sign in or resend a fresh verification email.'
  }
  if (errorParam === 'verification_link_failed' || errorParam === 'auth_callback_failed') {
    return 'Verification could not be completed automatically. Sign in below if your email is already confirmed, or resend a fresh verification email.'
  }
  return null
}

export function LoginForm() {
  const router = useRouter()
  const searchParams = useSearchParams()
  const supabase = createClient()

  const initialEmailParam = searchParams.get('email') || ''
  const verifyParam = searchParams.get('verify')
  const errorParam = searchParams.get('error')
  const messageParam = searchParams.get('message')

  const [email, setEmail] = useState(initialEmailParam)
  const [password, setPassword] = useState('')
  const [step, setStep] = useState<'credentials' | 'mfa' | 'verify_email'>(() =>
    verifyParam === '1' && initialEmailParam ? 'verify_email' : 'credentials'
  )
  const [mfaFactorId, setMfaFactorId] = useState<string | null>(null)
  const [mfaCode, setMfaCode] = useState('')
  const [emailOtpCode, setEmailOtpCode] = useState('')
  const [verifyingEmailOtp, setVerifyingEmailOtp] = useState(false)
  const [error, setError] = useState<string | null>(() => mapUrlAuthError(errorParam))
  const [loading, setLoading] = useState(false)
  const [showResend, setShowResend] = useState(() =>
    Boolean(errorParam && ['cross_browser_link', 'verification_link_expired', 'verification_link_failed', 'auth_callback_failed'].includes(errorParam))
  )
  const [resending, setResending] = useState(false)
  const [resendCooldown, setResendCooldown] = useState(0)
  const [resendSuccess, setResendSuccess] = useState<string | null>(() =>
    messageParam === 'verified' ? 'Your email is verified! Please sign in to continue.' : null
  )
  const mfaInputRef = useRef<HTMLInputElement>(null)

  const nextParam = searchParams.get('next')
  const [destination, setDestination] = useState<string>(() => {
    if (nextParam && nextParam.startsWith('/') && !nextParam.startsWith('//') && !nextParam.startsWith('/\\')) {
      return nextParam
    }
    return '/'
  })

  React.useEffect(() => {
    if (!nextParam || nextParam === '/') {
      const timer = setTimeout(() => {
        try {
          const stored = sessionStorage.getItem('filemind_pending_checkout')
          if (stored) {
            const parsed = JSON.parse(stored)
            if (parsed && typeof parsed.timestamp === 'number' && Date.now() - parsed.timestamp < 30 * 60 * 1000) {
              const fallbackPath = parsed.packId
                ? `/checkout?pack=${encodeURIComponent(parsed.packId)}`
                : `/checkout?plan=${encodeURIComponent(parsed.planTier || 'pro')}`
              setDestination(fallbackPath)
            }
          }
        } catch {}
      }, 0)
      return () => clearTimeout(timer)
    }
  }, [nextParam])

  React.useEffect(() => {
    if (resendCooldown <= 0) return
    const timer = setInterval(() => {
      setResendCooldown((prev) => (prev <= 1 ? 0 : prev - 1))
    }, 1000)
    return () => clearInterval(timer)
  }, [resendCooldown])

  const handleLogin = async (e: React.FormEvent) => {
    e.preventDefault()
    setLoading(true)
    setError(null)
    setShowResend(false)
    setResendSuccess(null)

    const cleanEmail = normalizeEmailAddress(email)
    setEmail(cleanEmail)

    const { data, error: signInError } = await supabase.auth.signInWithPassword({
      email: cleanEmail,
      password,
    })

    if (signInError) {
      const msg = signInError.message.toLowerCase()
      if (msg.includes('email not confirmed')) {
        setError('Your email is not verified yet. Please check your inbox for the confirmation link.')
        setShowResend(true)
      } else if (msg.includes('fetch failed') || msg.includes('network') || msg.includes('failed to fetch')) {
        setError('Unable to reach authentication server. Please ensure your Supabase project is active/unpaused.')
      } else {
        setError('Invalid email or password. Please try again.')
      }
      setLoading(false)
      return
    }

    if (data?.user && !isUserEmailVerified(data.user)) {
      setError('Please verify your email before logging in. Enter your verification code or resend the email below.')
      setShowResend(true)
      setLoading(false)
      return
    }

    const { data: aalData } = await supabase.auth.mfa.getAuthenticatorAssuranceLevel()
    if (aalData && aalData.nextLevel === 'aal2' && aalData.currentLevel !== 'aal2') {
      const { data: factorsData } = await supabase.auth.mfa.listFactors()
      const verifiedTotp = factorsData?.totp?.find((f: { id: string; status: string }) => f.status === 'verified')
      if (verifiedTotp) {
        setMfaFactorId(verifiedTotp.id)
        setStep('mfa')
        setLoading(false)
        setTimeout(() => mfaInputRef.current?.focus(), 50)
        return
      }
    }

    router.push(destination)
    router.refresh()
  }

  const handleMfaVerify = async (e: React.FormEvent) => {
    e.preventDefault()
    if (!mfaFactorId) return
    const cleanCode = sanitizeNumericOtp(mfaCode, TOTP_CODE_LENGTH)
    if (!isValidTotpCode(cleanCode)) {
      setError('Please enter the 6-digit verification code from Google Authenticator.')
      return
    }

    setLoading(true)
    setError(null)

    try {
      const { error: cvErr } = await supabase.auth.mfa.challengeAndVerify({
        factorId: mfaFactorId,
        code: cleanCode,
      })

      if (cvErr) {
        throw cvErr
      }

      await supabase.auth.refreshSession()
      await fetch('/api/auth/mfa/unlock', { method: 'POST' }).catch(() => {})
      router.push(destination)
      router.refresh()
    } catch (err: unknown) {
      setError(formatOtpErrorMessage(err, 'totp'))
    } finally {
      setLoading(false)
    }
  }

  const handleVerifyEmailOtp = async (e: React.FormEvent) => {
    e.preventDefault()
    const cleanOtp = sanitizeNumericOtp(emailOtpCode, EMAIL_OTP_MAX_LENGTH)
    if (!isValidEmailOtp(cleanOtp)) {
      setError('Please enter the 6 to 8-digit verification code sent to your email.')
      return
    }

    setVerifyingEmailOtp(true)
    setError(null)
    setResendSuccess(null)

    try {
      const outcome = await verifyEmailVerificationOtp(supabase, {
        email,
        token: cleanOtp,
      })

      if (!outcome.verified) {
        setError(outcome.error || 'Invalid or expired verification code.')
        return
      }

      if (outcome.session) {
        await supabase.auth.refreshSession().catch(() => {})
        router.push(destination)
        router.refresh()
      } else {
        setStep('credentials')
        setEmailOtpCode('')
        setShowResend(false)
        setResendSuccess('Email verified successfully! Please sign in to continue.')
      }
    } catch (err: unknown) {
      setError(formatOtpErrorMessage(err, 'email_otp'))
    } finally {
      setVerifyingEmailOtp(false)
    }
  }

  const handleResendConfirmation = async () => {
    if (resending || resendCooldown > 0) return
    const cleanEmail = normalizeEmailAddress(email)
    if (!cleanEmail || !cleanEmail.includes('@')) {
      setError('Please enter your email address above before requesting verification.')
      return
    }
    setEmail(cleanEmail)
    setResending(true)
    setError(null)
    setResendSuccess(null)

    const emailRedirectTo = buildAuthCallbackUrl(
      window.location.origin,
      destination === '/' ? '/dashboard' : destination
    )

    const outcome = await resendSignupVerificationEmail(supabase, {
      email: cleanEmail,
      emailRedirectTo,
    })

    if (!outcome.sent) {
      if (outcome.cooldownSeconds > 0) {
        setResendCooldown(outcome.cooldownSeconds)
      }
      setError(outcome.error || 'Failed to send verification email.')
    } else {
      setResendCooldown(outcome.cooldownSeconds)
      setResendSuccess(
        `If ${cleanEmail} is unconfirmed, a fresh verification email has been sent. Already confirmed? Return and sign in directly.`
      )
      setStep('verify_email')
    }
    setResending(false)
  }

  const handleBackToCredentials = async () => {
    setStep('credentials')
    setMfaCode('')
    setEmailOtpCode('')
    setError(null)
    await supabase.auth.signOut().catch(() => {})
  }

  if (step === 'verify_email') {
    return (
      <Card className="relative overflow-hidden w-full border-[#E5DED1] shadow-sm bg-[#FFFCF5] rounded-2xl">
        <CardHeader className="text-center pb-3 pt-6">
          <div className="mx-auto h-12 w-12 rounded-2xl bg-[#FAF5EC] border border-[#E5DED1] flex items-center justify-center mb-3 text-[#9C7D47] shadow-2xs">
            <KeyRound className="h-6 w-6" />
          </div>
          <CardTitle className="text-xl sm:text-2xl font-bold tracking-tight text-[#292720]">
            Verify Your Email
          </CardTitle>
          <CardDescription className="text-xs sm:text-sm text-[#777064] font-normal mt-1 max-w-xs mx-auto">
            Enter the verification code sent to{' '}
            <span className="text-[#9C7D47] font-semibold break-all">{email}</span>.
          </CardDescription>
        </CardHeader>

        <form onSubmit={handleVerifyEmailOtp}>
          <CardContent className="space-y-4 pt-1">
            <div className="space-y-1.5">
              <label htmlFor="login-email-otp" className="text-xs font-semibold uppercase tracking-wider text-[#777064]">
                Email Verification Code
              </label>
              <input
                id="login-email-otp"
                type="text"
                inputMode="numeric"
                autoComplete="one-time-code"
                placeholder="Enter code"
                autoFocus
                required
                className="w-full text-center tracking-[0.28em] font-mono text-xl sm:text-2xl py-2.5 px-3 rounded-xl border border-[#E5DED1] bg-[#FFFCF5] text-[#292720] placeholder:text-[#DDD5C7] placeholder:tracking-normal focus:outline-none focus:border-[#9C7D47] focus:ring-2 focus:ring-[#C5A878]/25 transition-all shadow-2xs"
                value={emailOtpCode}
                onChange={(e) => {
                  setEmailOtpCode(sanitizeNumericOtp(e.target.value, EMAIL_OTP_MAX_LENGTH))
                  if (error) setError(null)
                }}
                disabled={verifyingEmailOtp}
              />
            </div>

            {error && (
              <div className="flex items-center gap-2 p-3.5 rounded-xl bg-[#FDF2F2] border border-[#F8D7DA] text-[#B91C1C] text-xs">
                <AlertCircle className="h-4 w-4 flex-shrink-0" />
                <span>{error}</span>
              </div>
            )}

            {resendSuccess && (
              <div className="flex items-center gap-2 p-3.5 rounded-xl bg-[#EBF7EE] border border-[#C3E6CB] text-[#1E7E34] text-xs shadow-2xs">
                <CheckCircle2 className="h-4 w-4 flex-shrink-0 text-[#1E7E34]" />
                <span>{resendSuccess}</span>
              </div>
            )}
          </CardContent>

          <CardFooter className="flex flex-col gap-3 pt-2 pb-6">
            <Button
              className="w-full h-11 text-sm font-semibold shadow-xs bg-[#9C7D47] hover:bg-[#856837] text-[#FFFCF5]"
              type="submit"
              disabled={verifyingEmailOtp || !isValidEmailOtp(emailOtpCode)}
            >
              {verifyingEmailOtp ? (
                <>
                  <Loader2 className="h-4 w-4 animate-spin mr-2" />
                  Verifying...
                </>
              ) : (
                'Verify Email & Sign In'
              )}
            </Button>

            <div className="flex items-center justify-between w-full text-xs text-[#777064] pt-2 border-t border-[#E5DED1]">
              <button
                type="button"
                onClick={() => {
                  setStep('credentials')
                  setEmailOtpCode('')
                  setError(null)
                }}
                disabled={verifyingEmailOtp}
                className="inline-flex items-center gap-1.5 hover:text-[#292720] transition-colors cursor-pointer"
              >
                <ArrowLeft className="h-3.5 w-3.5" />
                <span>Back to sign in</span>
              </button>

              <button
                type="button"
                onClick={handleResendConfirmation}
                disabled={resending || resendCooldown > 0}
                className="text-[#9C7D47] hover:underline font-semibold cursor-pointer disabled:opacity-60 disabled:no-underline"
              >
                {resending ? 'Sending...' : resendCooldown > 0 ? `Resend in ${resendCooldown}s` : 'Resend code'}
              </button>
            </div>
          </CardFooter>
        </form>
      </Card>
    )
  }

  if (step === 'mfa') {
    return (
      <Card className="relative overflow-hidden w-full border-[#E5DED1] shadow-sm bg-[#FFFCF5] rounded-2xl">
        <CardHeader className="text-center pb-3 pt-6">
          <div className="mx-auto h-12 w-12 rounded-2xl bg-[#FAF5EC] border border-[#E5DED1] flex items-center justify-center mb-3 text-[#9C7D47] shadow-2xs">
            <Lock className="h-6 w-6" />
          </div>
          <CardTitle className="text-xl sm:text-2xl font-bold tracking-tight text-[#292720]">
            Two-Factor Authentication
          </CardTitle>
          <CardDescription className="text-xs sm:text-sm text-[#777064] font-normal mt-1 max-w-xs mx-auto">
            Your account is protected with Google Authenticator. Enter your 6-digit code to continue.
          </CardDescription>
        </CardHeader>

        <form onSubmit={handleMfaVerify}>
          <CardContent className="space-y-4 pt-1">
            <div className="space-y-1.5">
              <label htmlFor="mfa-code" className="sr-only">
                6-digit Authenticator Code
              </label>
              <input
                ref={mfaInputRef}
                id="mfa-code"
                type="text"
                inputMode="numeric"
                autoComplete="one-time-code"
                pattern="\d{6}"
                placeholder="000000"
                required
                className="w-full text-center tracking-[0.4em] font-mono text-2xl py-2.5 px-3 rounded-xl border border-[#E5DED1] bg-[#FFFCF5] text-[#292720] placeholder:text-[#DDD5C7] focus:outline-none focus:border-[#9C7D47] focus:ring-2 focus:ring-[#C5A878]/25 transition-all shadow-2xs"
                value={mfaCode}
                onChange={(e) => {
                  const val = sanitizeNumericOtp(e.target.value, TOTP_CODE_LENGTH)
                  setMfaCode(val)
                  if (error) setError(null)
                }}
                disabled={loading}
              />
            </div>

            {error && (
              <div className="flex items-center gap-2 p-3.5 rounded-xl bg-[#FDF2F2] border border-[#F8D7DA] text-[#B91C1C] text-xs">
                <AlertCircle className="h-4 w-4 flex-shrink-0" />
                <span>{error}</span>
              </div>
            )}
          </CardContent>

          <CardFooter className="flex flex-col gap-3 pt-2 pb-6">
            <Button
              className="w-full h-11 text-sm font-semibold shadow-xs bg-[#9C7D47] hover:bg-[#856837] text-[#FFFCF5]"
              type="submit"
              disabled={loading || mfaCode.length !== 6}
            >
              {loading ? (
                <>
                  <Loader2 className="h-4 w-4 animate-spin mr-2" />
                  Verifying...
                </>
              ) : (
                'Verify & Access Vault'
              )}
            </Button>

            <button
              type="button"
              onClick={handleBackToCredentials}
              disabled={loading}
              className="inline-flex items-center justify-center gap-1.5 text-xs text-[#777064] hover:text-[#292720] transition-colors py-1 cursor-pointer"
            >
              <ArrowLeft className="h-3.5 w-3.5" />
              <span>Cancel and return to sign in</span>
            </button>
          </CardFooter>
        </form>
      </Card>
    )
  }

  return (
    <Card className="relative overflow-hidden w-full border-[#E5DED1] shadow-sm bg-[#FFFCF5] rounded-2xl">
      <CardHeader className="text-center pb-4 pt-6">
        <div className="mx-auto h-12 w-12 rounded-xl overflow-hidden border border-[#E5DED1] flex items-center justify-center mb-3.5 bg-[#FFFCF5] shadow-2xs p-1">
          <Image
            src="/filemind-ai-pdf-manager-logo.png"
            alt="FileMind AI PDF Manager and Document Search Platform Logo"
            width={48}
            height={48}
            className="h-full w-full object-contain"
            priority
          />
        </div>
        <CardTitle className="text-2xl sm:text-3xl font-bold tracking-tight text-[#292720]">
          Welcome to FileMind
        </CardTitle>
        <CardDescription className="text-xs sm:text-sm text-[#777064] font-normal mt-1">
          Sign in to access your secure document intelligence vault.
        </CardDescription>
      </CardHeader>

      <div className="px-6 pt-1">
        <GoogleSignInButton
          text="Continue with Google"
          next={nextParam || undefined}
          onError={(msg) => setError(msg)}
        />

        <div className="relative my-5">
          <div className="absolute inset-0 flex items-center">
            <div className="w-full border-t border-[#E5DED1]" />
          </div>
          <div className="relative flex justify-center text-xs uppercase">
            <span className="bg-[#FFFCF5] px-3.5 py-0.5 rounded-full border border-[#E5DED1] text-[#777064] font-medium tracking-wider text-[10px]">
              Or continue with email
            </span>
          </div>
        </div>
      </div>

      <form onSubmit={handleLogin}>
        <CardContent className="space-y-4 pt-0">
          <div className="space-y-1.5">
            <label htmlFor="email" className="text-xs font-semibold uppercase tracking-wider text-[#777064]">
              Email Address
            </label>
            <input
              id="email"
              type="email"
              placeholder="name@example.com"
              required
              autoComplete="email"
              className="flex h-11 w-full rounded-xl border border-[#E5DED1] bg-[#FFFCF5] px-4 py-2 text-sm text-[#292720] placeholder:text-[#DDD5C7] focus:outline-none focus:border-[#9C7D47] focus:ring-2 focus:ring-[#C5A878]/25 transition-all shadow-2xs"
              value={email}
              onChange={(e) => setEmail(e.target.value)}
            />
          </div>

          <div className="space-y-1.5">
            <label htmlFor="password" className="text-xs font-semibold uppercase tracking-wider text-[#777064]">
              Password
            </label>
            <input
              id="password"
              type="password"
              required
              autoComplete="current-password"
              className="flex h-11 w-full rounded-xl border border-[#E5DED1] bg-[#FFFCF5] px-4 py-2 text-sm text-[#292720] placeholder:text-[#DDD5C7] focus:outline-none focus:border-[#9C7D47] focus:ring-2 focus:ring-[#C5A878]/25 transition-all shadow-2xs"
              value={password}
              onChange={(e) => setPassword(e.target.value)}
            />
          </div>

          {error && (
            <div className="flex flex-col gap-2 p-3.5 rounded-xl bg-[#FDF2F2] border border-[#F8D7DA] text-[#B91C1C] text-xs">
              <div className="flex items-center gap-2">
                <AlertCircle className="h-4 w-4 flex-shrink-0" />
                <span>{error}</span>
              </div>
              {showResend && (
                <div className="mt-1 flex flex-wrap items-center gap-3">
                  <button
                    type="button"
                    onClick={handleResendConfirmation}
                    disabled={resending || resendCooldown > 0}
                    className="flex items-center gap-1.5 text-xs text-[#9C7D47] hover:underline font-medium cursor-pointer disabled:opacity-60"
                  >
                    <Mail className="h-3.5 w-3.5" />
                    {resending
                      ? 'Sending...'
                      : resendCooldown > 0
                        ? `Resend in ${resendCooldown}s`
                        : 'Resend verification email'}
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      const clean = normalizeEmailAddress(email)
                      const nextPath = destination === '/' ? '/dashboard' : destination
                      const params = new URLSearchParams()
                      if (clean) params.set('email', clean)
                      if (nextPath && nextPath !== '/dashboard') params.set('next', nextPath)
                      router.push(params.toString() ? `/verify-email?${params.toString()}` : '/verify-email')
                    }}
                    className="text-xs font-semibold text-[#292720] hover:text-[#9C7D47] underline cursor-pointer"
                  >
                    Open verification page →
                  </button>
                </div>
              )}
            </div>
          )}

          {resendSuccess && (
            <div className="flex items-center gap-2 p-3.5 rounded-xl bg-[#EBF7EE] border border-[#C3E6CB] text-[#1E7E34] text-xs shadow-2xs">
              <CheckCircle2 className="h-4 w-4 flex-shrink-0 text-[#1E7E34]" />
              <span>{resendSuccess}</span>
            </div>
          )}
        </CardContent>

        <CardFooter className="flex flex-col gap-4 pt-2 pb-6">
          <Button
            className="w-full h-11 text-sm font-semibold shadow-xs bg-[#9C7D47] hover:bg-[#856837] text-[#FFFCF5]"
            type="submit"
            disabled={loading}
          >
            {loading ? (
              <>
                <Loader2 className="h-4 w-4 animate-spin mr-2" />
                Signing in...
              </>
            ) : (
              'Sign In'
            )}
          </Button>

          <div className="text-center text-xs text-[#777064] font-normal">
            Don&apos;t have an account?{' '}
            <Link
              href={nextParam ? `/signup?next=${encodeURIComponent(nextParam)}` : '/signup'}
              className="font-medium text-[#9C7D47] hover:underline underline-offset-4"
            >
              Sign up
            </Link>
          </div>
        </CardFooter>
      </form>
    </Card>
  )
}
