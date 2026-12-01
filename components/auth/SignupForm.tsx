'use client'

import React, { useState } from 'react'
import { useRouter, useSearchParams } from 'next/navigation'
import { createClient } from '@/lib/supabase/client'
import { Button } from '@/components/ui/Button'
import { Card, CardHeader, CardTitle, CardDescription, CardContent, CardFooter } from '@/components/ui/Card'
import { Loader2, AlertCircle } from 'lucide-react'
import Link from 'next/link'
import Image from 'next/image'
import { GoogleSignInButton } from './GoogleSignInButton'
import {
  PENDING_SIGNUP_STORAGE_KEY,
  RESEND_COOLDOWN_SECONDS,
  type PendingSignupState,
  buildAuthCallbackUrl,
  formatOtpErrorMessage,
  normalizeEmailAddress,
} from '@/lib/auth/otp'

export function SignupForm() {
  const router = useRouter()
  const searchParams = useSearchParams()
  const supabase = createClient()

  const initialEmail = normalizeEmailAddress(searchParams.get('email') || '')
  const [fullName, setFullName] = useState('')
  const [email, setEmail] = useState(initialEmail)
  const [password, setPassword] = useState('')
  const [confirmPassword, setConfirmPassword] = useState('')
  const [error, setError] = useState<string | null>(null)
  const [loading, setLoading] = useState(false)
  const [showAlreadyExistsAction, setShowAlreadyExistsAction] = useState(false)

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

  const redirectToVerifyPage = (registeredEmail: string, targetNext: string) => {
    const state: PendingSignupState = {
      email: registeredEmail,
      next: targetNext,
      resendAvailableAt: Date.now() + RESEND_COOLDOWN_SECONDS * 1000,
    }
    try {
      sessionStorage.setItem(PENDING_SIGNUP_STORAGE_KEY, JSON.stringify(state))
    } catch {}

    const params = new URLSearchParams()
    params.set('email', registeredEmail)
    if (targetNext && targetNext !== '/dashboard') {
      params.set('next', targetNext)
    }
    router.push(`/verify-email?${params.toString()}`)
  }

  const handleSignup = async (e: React.FormEvent) => {
    e.preventDefault()
    if (loading) return
    setLoading(true)
    setError(null)
    setShowAlreadyExistsAction(false)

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

    const verifiedDestination = destination === '/' ? '/dashboard' : destination
    const emailRedirectTo = buildAuthCallbackUrl(window.location.origin, verifiedDestination)

    const { data, error: signUpError } = await supabase.auth.signUp({
      email: cleanEmail,
      password,
      options: {
        data: {
          full_name: fullName.trim(),
        },
        emailRedirectTo,
      },
    })

    if (signUpError) {
      if (signUpError.message.toLowerCase().includes('already registered')) {
        setError('An account with this email is already registered. Sign in below or verify an unconfirmed email.')
        setShowAlreadyExistsAction(true)
      } else {
        setError(formatOtpErrorMessage(signUpError, 'email_otp'))
      }
      setLoading(false)
      return
    }

    if (data?.user && Array.isArray(data.user.identities) && data.user.identities.length === 0) {
      setError('An account with this email may already exist. Sign in with your password, or verify if your email is still unconfirmed.')
      setShowAlreadyExistsAction(true)
      setLoading(false)
      return
    }

    if (!data.session) {
      redirectToVerifyPage(cleanEmail, verifiedDestination)
      return
    }

    try {
      sessionStorage.removeItem(PENDING_SIGNUP_STORAGE_KEY)
    } catch {}
    router.push(destination)
    router.refresh()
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
              {showAlreadyExistsAction && email.includes('@') && (
                <div className="flex flex-wrap items-center gap-3 pt-1">
                  <Link
                    href={`/login?email=${encodeURIComponent(normalizeEmailAddress(email))}`}
                    className="text-xs font-semibold text-[#292720] hover:text-[#9C7D47] underline"
                  >
                    Sign in
                  </Link>
                  <button
                    type="button"
                    onClick={() => redirectToVerifyPage(normalizeEmailAddress(email), destination === '/' ? '/dashboard' : destination)}
                    className="text-xs font-semibold text-[#9C7D47] hover:underline cursor-pointer"
                  >
                    Verify unconfirmed email →
                  </button>
                </div>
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
