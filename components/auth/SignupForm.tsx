'use client'

import React, { useState } from 'react'
import { useRouter, useSearchParams } from 'next/navigation'
import { createClient } from '@/lib/supabase/client'
import { Button } from '@/components/ui/Button'
import { Card, CardHeader, CardTitle, CardDescription, CardContent, CardFooter } from '@/components/ui/Card'
import { Loader2, AlertCircle, CheckCircle2, Mail, ArrowLeft, KeyRound } from 'lucide-react'
import Link from 'next/link'
import Image from 'next/image'
import { GoogleSignInButton } from './GoogleSignInButton'
import {
  EMAIL_OTP_MAX_LENGTH,
  extractCooldownSeconds,
  formatOtpErrorMessage,
  isValidEmailOtp,
  normalizeEmailAddress,
  sanitizeNumericOtp,
  verifyEmailVerificationOtp,
} from '@/lib/auth/otp'

const PENDING_SIGNUP_EMAIL_KEY = 'filemind_pending_signup_email'

export function SignupForm() {
  const [fullName, setFullName] = useState('')
  const [email, setEmail] = useState('')
  const [password, setPassword] = useState('')
  const [confirmPassword, setConfirmPassword] = useState('')
  const [error, setError] = useState<string | null>(null)
  const [loading, setLoading] = useState(false)

  const [pendingVerification, setPendingVerification] = useState(false)
  const [otpCode, setOtpCode] = useState('')
  const [verifyingOtp, setVerifyingOtp] = useState(false)
  const [resending, setResending] = useState(false)
  const [resendSuccess, setResendSuccess] = useState<string | null>(null)
  const [resendCooldown, setResendCooldown] = useState(0)
  const [showAlreadyExistsVerify, setShowAlreadyExistsVerify] = useState(false)

  const router = useRouter()
  const searchParams = useSearchParams()
  const supabase = createClient()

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
    const timer = setTimeout(() => {
      try {
        const savedEmail = sessionStorage.getItem(PENDING_SIGNUP_EMAIL_KEY)
        if (savedEmail && savedEmail.includes('@')) {
          setEmail(savedEmail)
          setPendingVerification(true)
        }
      } catch {}
    }, 0)
    return () => clearTimeout(timer)
  }, [])

  React.useEffect(() => {
    if (resendCooldown <= 0) return
    const timer = setInterval(() => {
      setResendCooldown((prev) => (prev <= 1 ? 0 : prev - 1))
    }, 1000)
    return () => clearInterval(timer)
  }, [resendCooldown])

  const handleSignup = async (e: React.FormEvent) => {
    e.preventDefault()
    setLoading(true)
    setError(null)
    setShowAlreadyExistsVerify(false)

    const cleanEmail = normalizeEmailAddress(email)
    setEmail(cleanEmail)

    if (password !== confirmPassword) {
      setError('Passwords do not match.')
      setLoading(false)
      return
    }

    if (password.length < 8) {
      setError('Password must be at least 8 characters long.')
      setLoading(false)
      return
    }

    const callbackUrl = new URL(`${window.location.origin}/auth/callback`)
    if (destination !== '/') {
      callbackUrl.searchParams.set('next', destination)
    }

    const { data, error: signUpError } = await supabase.auth.signUp({
      email: cleanEmail,
      password,
      options: {
        data: {
          full_name: fullName.trim(),
        },
        emailRedirectTo: callbackUrl.toString(),
      },
    })

    if (signUpError) {
      if (signUpError.message.toLowerCase().includes('already registered')) {
        setError('An account with this email already exists. Please sign in or enter your verification code if unconfirmed.')
        setShowAlreadyExistsVerify(true)
      } else {
        setError(formatOtpErrorMessage(signUpError, 'email_otp'))
      }
      setLoading(false)
      return
    }

    if (data?.user && Array.isArray(data.user.identities) && data.user.identities.length === 0) {
      setError('An account with this email already exists. If you still need to confirm your email, verify using your email code below or sign in.')
      setShowAlreadyExistsVerify(true)
      setLoading(false)
      return
    }

    if (!data.session) {
      try {
        sessionStorage.setItem(PENDING_SIGNUP_EMAIL_KEY, cleanEmail)
      } catch {}
      setOtpCode('')
      setResendCooldown(60)
      setPendingVerification(true)
      setLoading(false)
      return
    }

    try {
      sessionStorage.removeItem(PENDING_SIGNUP_EMAIL_KEY)
    } catch {}
    router.push(destination)
    router.refresh()
  }

  const handleVerifyOtp = async (e: React.FormEvent) => {
    e.preventDefault()
    const cleanOtp = sanitizeNumericOtp(otpCode, EMAIL_OTP_MAX_LENGTH)
    if (!isValidEmailOtp(cleanOtp)) {
      setError('Please enter the 6 to 8-digit verification code sent to your email.')
      return
    }

    setVerifyingOtp(true)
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

      try {
        sessionStorage.removeItem(PENDING_SIGNUP_EMAIL_KEY)
      } catch {}

      if (outcome.session) {
        await supabase.auth.refreshSession().catch(() => {})
        router.push(destination)
        router.refresh()
      } else {
        router.push(nextParam ? `/login?message=verified&next=${encodeURIComponent(nextParam)}` : '/login?message=verified')
      }
    } catch (err: unknown) {
      setError(formatOtpErrorMessage(err, 'email_otp'))
    } finally {
      setVerifyingOtp(false)
    }
  }

  const handleResendOtp = async () => {
    if (resendCooldown > 0) return
    const cleanEmail = normalizeEmailAddress(email)
    if (!cleanEmail) {
      setError('Please enter your email address first.')
      return
    }

    setResending(true)
    setError(null)
    setResendSuccess(null)

    try {
      const callbackUrl = new URL(`${window.location.origin}/auth/callback`)
      if (destination !== '/') {
        callbackUrl.searchParams.set('next', destination)
      }

      const { error: resendError } = await supabase.auth.resend({
        type: 'signup',
        email: cleanEmail,
        options: {
          emailRedirectTo: callbackUrl.toString(),
        },
      })

      if (resendError) {
        throw resendError
      }

      setOtpCode('')
      setResendCooldown(60)
      setResendSuccess(`A fresh verification code has been sent to ${cleanEmail}.`)
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : ''
      const secs = extractCooldownSeconds(msg)
      if (secs) setResendCooldown(secs)
      setError(formatOtpErrorMessage(err, 'email_otp'))
    } finally {
      setResending(false)
    }
  }

  if (pendingVerification) {
    return (
      <Card className="relative overflow-hidden w-full border-[#E5DED1] shadow-sm bg-[#FFFCF5] rounded-2xl">
        <CardHeader className="text-center pb-4 pt-6">
          <div className="mx-auto h-12 w-12 rounded-2xl overflow-hidden border border-[#E5DED1] flex items-center justify-center mb-3.5 bg-[#FAF5EC] text-[#9C7D47] shadow-2xs">
            <Mail className="h-6 w-6 text-[#9C7D47]" />
          </div>
          <CardTitle className="text-2xl sm:text-3xl font-bold tracking-tight text-[#292720]">
            Verify Your Email
          </CardTitle>
          <CardDescription className="text-[#777064] text-xs sm:text-sm font-normal max-w-sm mx-auto mt-1">
            We sent a verification code (6–8 digits) and confirmation link to{' '}
            <span className="text-[#9C7D47] font-semibold">{email}</span>.
          </CardDescription>
        </CardHeader>

        <form onSubmit={handleVerifyOtp}>
          <CardContent className="space-y-4">
            <div className="space-y-2">
              <label htmlFor="otpCode" className="text-xs font-semibold uppercase tracking-wider text-[#777064]">
                Email Verification Code
              </label>
              <div className="relative">
                <KeyRound className="absolute left-3.5 top-1/2 -translate-y-1/2 h-5 w-5 text-[#777064]" />
                <input
                  id="otpCode"
                  type="text"
                  inputMode="numeric"
                  autoComplete="one-time-code"
                  placeholder="Enter code"
                  required
                  autoFocus
                  className="flex h-14 w-full rounded-xl border border-[#E5DED1] bg-[#FFFCF5] pl-11 pr-4 py-2 text-center text-xl sm:text-2xl font-mono font-bold tracking-[0.28em] text-[#292720] placeholder:text-[#DDD5C7] placeholder:tracking-normal focus:outline-none focus:border-[#9C7D47] focus:ring-2 focus:ring-[#C5A878]/25 transition-all shadow-2xs"
                  value={otpCode}
                  onChange={(e) => {
                    setOtpCode(sanitizeNumericOtp(e.target.value, EMAIL_OTP_MAX_LENGTH))
                    if (error) setError(null)
                  }}
                />
              </div>
              <p className="text-xs text-[#777064] text-center font-medium">
                Enter all digits from your email, or simply click the confirmation link sent to your inbox.
              </p>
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
              disabled={verifyingOtp || !isValidEmailOtp(otpCode)}
            >
              {verifyingOtp ? (
                <>
                  <Loader2 className="h-4 w-4 animate-spin mr-2" />
                  Verifying code...
                </>
              ) : (
                'Verify & Enter Workspace'
              )}
            </Button>

            <div className="flex items-center justify-between w-full text-xs text-[#777064] font-normal pt-2 border-t border-[#E5DED1]">
              <button
                type="button"
                onClick={() => {
                  try {
                    sessionStorage.removeItem(PENDING_SIGNUP_EMAIL_KEY)
                  } catch {}
                  setPendingVerification(false)
                  setOtpCode('')
                  setResendSuccess(null)
                  setError(null)
                }}
                className="flex items-center gap-1.5 hover:text-[#292720] transition-colors cursor-pointer"
              >
                <ArrowLeft className="h-3.5 w-3.5" />
                <span>Change email</span>
              </button>

              <button
                type="button"
                onClick={handleResendOtp}
                disabled={resending || resendCooldown > 0}
                className="text-[#9C7D47] hover:underline font-semibold transition-colors cursor-pointer disabled:opacity-60 disabled:no-underline"
              >
                {resending ? 'Sending...' : resendCooldown > 0 ? `Resend in ${resendCooldown}s` : 'Resend code'}
              </button>
            </div>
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
          Create Account
        </CardTitle>
        <CardDescription className="text-xs sm:text-sm text-[#777064] font-normal mt-1">
          Get started with your private FileMind intelligence vault.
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

      <form onSubmit={handleSignup}>
        <CardContent className="space-y-3.5 pt-0">
          <div className="space-y-1.5">
            <label htmlFor="fullName" className="text-xs font-semibold uppercase tracking-wider text-[#777064]">
              Full Name (Optional)
            </label>
            <input
              id="fullName"
              type="text"
              placeholder="Jitendar Swami"
              className="flex h-11 w-full rounded-xl border border-[#E5DED1] bg-[#FFFCF5] px-4 py-2 text-sm text-[#292720] placeholder:text-[#DDD5C7] focus:outline-none focus:border-[#9C7D47] focus:ring-2 focus:ring-[#C5A878]/25 transition-all shadow-2xs"
              value={fullName}
              onChange={(e) => setFullName(e.target.value)}
            />
          </div>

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
              Password (min. 8 characters)
            </label>
            <input
              id="password"
              type="password"
              required
              minLength={8}
              autoComplete="new-password"
              className="flex h-11 w-full rounded-xl border border-[#E5DED1] bg-[#FFFCF5] px-4 py-2 text-sm text-[#292720] placeholder:text-[#DDD5C7] focus:outline-none focus:border-[#9C7D47] focus:ring-2 focus:ring-[#C5A878]/25 transition-all shadow-2xs"
              value={password}
              onChange={(e) => setPassword(e.target.value)}
            />
          </div>

          <div className="space-y-1.5">
            <label htmlFor="confirmPassword" className="text-xs font-semibold uppercase tracking-wider text-[#777064]">
              Confirm Password
            </label>
            <input
              id="confirmPassword"
              type="password"
              required
              minLength={8}
              autoComplete="new-password"
              className="flex h-11 w-full rounded-xl border border-[#E5DED1] bg-[#FFFCF5] px-4 py-2 text-sm text-[#292720] placeholder:text-[#DDD5C7] focus:outline-none focus:border-[#9C7D47] focus:ring-2 focus:ring-[#C5A878]/25 transition-all shadow-2xs"
              value={confirmPassword}
              onChange={(e) => setConfirmPassword(e.target.value)}
            />
          </div>

          {error && (
            <div className="flex flex-col gap-2 p-3.5 rounded-xl bg-[#FDF2F2] border border-[#F8D7DA] text-[#B91C1C] text-xs">
              <div className="flex items-center gap-2">
                <AlertCircle className="h-4 w-4 flex-shrink-0" />
                <span>{error}</span>
              </div>
              {showAlreadyExistsVerify && email.includes('@') && (
                <button
                  type="button"
                  onClick={() => {
                    const clean = normalizeEmailAddress(email)
                    setEmail(clean)
                    setOtpCode('')
                    setError(null)
                    setPendingVerification(true)
                  }}
                  className="self-start text-xs font-semibold text-[#9C7D47] hover:underline cursor-pointer"
                >
                  Enter email verification code instead →
                </button>
              )}
            </div>
          )}
        </CardContent>

        <CardFooter className="flex flex-col gap-4 pt-3 pb-6">
          <Button
            className="w-full h-11 text-sm font-semibold shadow-xs bg-[#9C7D47] hover:bg-[#856837] text-[#FFFCF5]"
            type="submit"
            disabled={loading}
          >
            {loading ? (
              <>
                <Loader2 className="h-4 w-4 animate-spin mr-2" />
                Creating account...
              </>
            ) : (
              'Create Account'
            )}
          </Button>

          <div className="text-center text-xs text-[#777064] font-normal">
            Already have an account?{' '}
            <Link
              href={nextParam ? `/login?next=${encodeURIComponent(nextParam)}` : '/login'}
              className="font-medium text-[#9C7D47] hover:underline underline-offset-4"
            >
              Sign in
            </Link>
          </div>
        </CardFooter>
      </form>
    </Card>
  )
}
