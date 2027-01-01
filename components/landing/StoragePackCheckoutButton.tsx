'use client'

import React, { useEffect, useRef, useState } from 'react'
import { useRouter } from 'next/navigation'
import { Loader2, AlertCircle, CheckCircle2, ArrowRight } from 'lucide-react'

type ButtonState = 'idle' | 'preparing' | 'opening' | 'error'

interface StoragePackCheckoutButtonProps {
  packId: 'pack_1gb' | 'pack_5gb' | 'pack_10gb'
  label: string
  isAuthenticated: boolean
  variant?: 'primary' | 'secondary'
}

export function StoragePackCheckoutButton({
  packId,
  label,
  isAuthenticated,
  variant = 'secondary',
}: StoragePackCheckoutButtonProps) {
  const router = useRouter()
  const [state, setState] = useState<ButtonState>('idle')
  const [statusMessage, setStatusMessage] = useState<string | null>(null)
  const [errorMessage, setErrorMessage] = useState<string | null>(null)
  const inFlightRef = useRef(false)
  const timeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null)

  const targetHref = isAuthenticated
    ? `/checkout?pack=${encodeURIComponent(packId)}`
    : `/login?next=${encodeURIComponent(`/checkout?pack=${packId}`)}`

  // Prefetch destination route so clicking feels instantaneous
  useEffect(() => {
    try {
      router.prefetch(targetHref)
    } catch {}
    return () => {
      if (timeoutRef.current) clearTimeout(timeoutRef.current)
    }
  }, [router, targetHref])

  const handleClick = () => {
    if (inFlightRef.current) return
    inFlightRef.current = true
    setErrorMessage(null)
    setState('preparing')
    setStatusMessage(
      isAuthenticated
        ? 'Preparing your storage upgrade...'
        : 'Redirecting to sign in for secure checkout...'
    )

    // Brief visual confirmation before starting route transition so browser paints immediately
    requestAnimationFrame(() => {
      try {
        setState('opening')
        setStatusMessage(
          isAuthenticated
            ? 'Opening secure checkout...'
            : 'Opening sign-in page...'
        )
        router.push(targetHref)

        // Safety fallback: recover cleanly if navigation stalls beyond 15s
        timeoutRef.current = setTimeout(() => {
          inFlightRef.current = false
          setState('error')
          setStatusMessage(null)
          setErrorMessage('Checkout took too long to open. Please check your connection and try again.')
        }, 15_000)
      } catch {
        inFlightRef.current = false
        setState('error')
        setStatusMessage(null)
        setErrorMessage('Unable to start checkout. Please try again.')
      }
    })
  }

  const isBusy = state === 'preparing' || state === 'opening'
  const baseClass =
    variant === 'primary'
      ? 'w-full inline-flex items-center justify-center gap-2 py-2 px-3 text-xs font-semibold text-[#FFFCF5] bg-[#9C7D47] hover:bg-[#856837] disabled:opacity-90 disabled:cursor-wait rounded-xl shadow-2xs transition-all cursor-pointer active:scale-[0.99]'
      : 'w-full inline-flex items-center justify-center gap-2 py-2 px-3 text-xs font-semibold text-[#292720] bg-[#FFFCF5] hover:bg-[#F3EFE5] disabled:opacity-90 disabled:cursor-wait border border-[#D8D0C2] rounded-xl transition-all cursor-pointer active:scale-[0.99]'

  return (
    <div className="space-y-2">
      <button
        type="button"
        onClick={handleClick}
        disabled={isBusy}
        aria-busy={isBusy}
        className={baseClass}
      >
        {state === 'preparing' && (
          <>
            <Loader2 className="h-3.5 w-3.5 animate-spin shrink-0" />
            <span>Preparing Checkout...</span>
          </>
        )}
        {state === 'opening' && (
          <>
            <CheckCircle2 className="h-3.5 w-3.5 shrink-0" />
            <span>Opening Secure Checkout...</span>
          </>
        )}
        {state === 'error' && (
          <>
            <AlertCircle className="h-3.5 w-3.5 shrink-0 text-[#B91C1C]" />
            <span>Try Again</span>
          </>
        )}
        {state === 'idle' && (
          <>
            <span>{label}</span>
            <ArrowRight className="h-3.5 w-3.5 opacity-60 transition-transform group-hover:translate-x-0.5" />
          </>
        )}
      </button>

      {statusMessage && isBusy && (
        <p className="text-[11px] text-center text-[#777064] font-medium" role="status" aria-live="polite">
          {statusMessage}
        </p>
      )}

      {errorMessage && state === 'error' && (
        <p className="text-[11px] text-center text-[#B91C1C] font-medium" role="alert">
          {errorMessage}
        </p>
      )}
    </div>
  )
}
