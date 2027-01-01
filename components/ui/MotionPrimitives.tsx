'use client'

import React, { useEffect, useRef, useState, useCallback } from 'react'
import { Heart, Loader2, Check, AlertCircle } from 'lucide-react'

function useSupportsFinePointer(): boolean {
  const [supported, setSupported] = useState(false)
  useEffect(() => {
    if (typeof window === 'undefined' || !window.matchMedia) return
    const mqPointer = window.matchMedia('(hover: hover) and (pointer: fine)')
    const mqMotion = window.matchMedia('(prefers-reduced-motion: reduce)')
    const update = () => setSupported(mqPointer.matches && !mqMotion.matches)
    update()
    mqPointer.addEventListener?.('change', update)
    mqMotion.addEventListener?.('change', update)
    return () => {
      mqPointer.removeEventListener?.('change', update)
      mqMotion.removeEventListener?.('change', update)
    }
  }, [])
  return supported
}

/* ==========================================================================
   #6 Magnetic Button
   Subtly follows the cursor inside a limited radius on desktop fine pointers.
   Disabled automatically on touch devices and prefers-reduced-motion.
   ========================================================================== */
interface MagneticButtonProps extends React.ButtonHTMLAttributes<HTMLButtonElement> {
  strength?: number
  maxOffset?: number
}

export function MagneticButton({
  strength = 0.22,
  maxOffset = 7,
  className = '',
  style,
  children,
  disabled,
  onMouseMove,
  onMouseLeave,
  ...rest
}: MagneticButtonProps) {
  const btnRef = useRef<HTMLButtonElement>(null)
  const canMagnetize = useSupportsFinePointer()
  const [offset, setOffset] = useState({ x: 0, y: 0 })

  const handleMove = (e: React.MouseEvent<HTMLButtonElement>) => {
    if (canMagnetize && !disabled && btnRef.current) {
      const rect = btnRef.current.getBoundingClientRect()
      const cx = rect.left + rect.width / 2
      const cy = rect.top + rect.height / 2
      const dx = Math.max(-maxOffset, Math.min(maxOffset, (e.clientX - cx) * strength))
      const dy = Math.max(-maxOffset, Math.min(maxOffset, (e.clientY - cy) * strength))
      setOffset({ x: dx, y: dy })
    }
    onMouseMove?.(e)
  }

  const handleLeave = (e: React.MouseEvent<HTMLButtonElement>) => {
    if (offset.x !== 0 || offset.y !== 0) {
      setOffset({ x: 0, y: 0 })
    }
    onMouseLeave?.(e)
  }

  return (
    <button
      ref={btnRef}
      disabled={disabled}
      onMouseMove={handleMove}
      onMouseLeave={handleLeave}
      style={{
        ...style,
        transform:
          canMagnetize && !disabled && (offset.x !== 0 || offset.y !== 0)
            ? `translate3d(${offset.x.toFixed(1)}px, ${(offset.y - 1).toFixed(1)}px, 0)`
            : undefined,
      }}
      className={`transition-transform duration-150 ease-out will-change-transform focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#C5A878] focus-visible:ring-offset-1 ${className}`}
      {...rest}
    >
      {children}
    </button>
  )
}

/* ==========================================================================
   #4 Toggle Squash
   Accessible switch with smooth thumb slide and subtle squash/stretch effect.
   ========================================================================== */
interface ToggleSwitchProps {
  checked: boolean
  onChange: (checked: boolean) => void
  disabled?: boolean
  label: string
  id?: string
}

export function ToggleSwitch({
  checked,
  onChange,
  disabled = false,
  label,
  id,
}: ToggleSwitchProps) {
  const [pulseKey, setPulseKey] = useState(0)

  const handleToggle = () => {
    if (disabled) return
    setPulseKey((k) => k + 1)
    onChange(!checked)
  }

  return (
    <button
      id={id}
      type="button"
      role="switch"
      aria-checked={checked}
      aria-label={label}
      disabled={disabled}
      onClick={handleToggle}
      className={`relative inline-flex h-6 w-11 flex-shrink-0 items-center rounded-full border transition-colors duration-200 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#C5A878] focus-visible:ring-offset-2 ${
        checked
          ? 'bg-[#9C7D47] border-[#8A6D3A]'
          : 'bg-[#E5DED1] border-[#DDD5C7]'
      } ${disabled ? 'opacity-50 cursor-not-allowed' : 'cursor-pointer'}`}
    >
      <span
        key={pulseKey}
        className={`inline-block h-4.5 w-4.5 rounded-full bg-[#FFFCF5] shadow-sm transition-transform duration-200 ease-[cubic-bezier(0.34,1.56,0.64,1)] ${
          checked ? 'translate-x-5' : 'translate-x-0.5'
        } ${pulseKey > 0 ? 'fm-toggle-squash' : ''}`}
      />
    </button>
  )
}

/* ==========================================================================
   #5 Origin-Aware Menu
   Measures available viewport space and sets transform-origin to avoid overflow.
   Supports outside click and Escape dismissal.
   ========================================================================== */
interface OriginAwareMenuProps {
  trigger: (props: { onClick: (e: React.MouseEvent) => void; ariaExpanded: boolean }) => React.ReactNode
  children: (close: () => void) => React.ReactNode
  menuWidthPx?: number
}

export function OriginAwareMenu({
  trigger,
  children,
  menuWidthPx = 192,
}: OriginAwareMenuProps) {
  const [open, setOpen] = useState(false)
  const [placement, setPlacement] = useState<{
    vertical: 'bottom' | 'top'
    horizontal: 'right' | 'left'
  }>({ vertical: 'bottom', horizontal: 'right' })
  const containerRef = useRef<HTMLDivElement>(null)

  const close = useCallback(() => setOpen(false), [])

  const toggle = useCallback(
    (e: React.MouseEvent) => {
      e.preventDefault()
      e.stopPropagation()
      if (!open && typeof window !== 'undefined' && e.currentTarget instanceof HTMLElement) {
        const rect = e.currentTarget.getBoundingClientRect()
        const spaceBelow = window.innerHeight - rect.bottom
        const spaceRight = window.innerWidth - rect.left
        setPlacement({
          vertical: spaceBelow < 160 && rect.top > spaceBelow ? 'top' : 'bottom',
          horizontal: spaceRight < menuWidthPx ? 'right' : 'left',
        })
      }
      setOpen((prev) => !prev)
    },
    [open, menuWidthPx]
  )

  useEffect(() => {
    if (!open) return
    const onDocClick = (ev: MouseEvent) => {
      if (containerRef.current && !containerRef.current.contains(ev.target as Node)) {
        close()
      }
    }
    const onKey = (ev: KeyboardEvent) => {
      if (ev.key === 'Escape') close()
    }
    document.addEventListener('mousedown', onDocClick)
    document.addEventListener('keydown', onKey)
    return () => {
      document.removeEventListener('mousedown', onDocClick)
      document.removeEventListener('keydown', onKey)
    }
  }, [open, close])

  const originClass =
    placement.vertical === 'bottom'
      ? placement.horizontal === 'right'
        ? 'origin-top-right top-full mt-1.5 right-0'
        : 'origin-top-left top-full mt-1.5 left-0'
      : placement.horizontal === 'right'
        ? 'origin-bottom-right bottom-full mb-1.5 right-0'
        : 'origin-bottom-left bottom-full mb-1.5 left-0'

  return (
    <div ref={containerRef} className="relative inline-block">
      {trigger({ onClick: toggle, ariaExpanded: open })}
      {open && (
        <div
          role="menu"
          onClick={(e) => {
            e.preventDefault()
            e.stopPropagation()
          }}
          style={{ minWidth: menuWidthPx }}
          className={`absolute z-50 rounded-xl bg-[#FFFCF5] border border-[#E5DED1] shadow-lg p-1.5 fm-menu-enter ${originClass}`}
        >
          {children(close)}
        </div>
      )}
    </div>
  )
}

/* ==========================================================================
   #9 Hold to Confirm
   Prevents accidental destructive actions. Requires holding for holdMs (default 900ms)
   with visible progress bar; cancels immediately if released early.
   ========================================================================== */
interface HoldToConfirmButtonProps {
  onConfirm: () => void | Promise<void>
  holdMs?: number
  disabled?: boolean
  label: string
  confirmingLabel?: string
  className?: string
  children: React.ReactNode
}

export function HoldToConfirmButton({
  onConfirm,
  holdMs = 900,
  disabled = false,
  label,
  confirmingLabel = 'Keep holding to delete…',
  className = '',
  children,
}: HoldToConfirmButtonProps) {
  const [holding, setHolding] = useState(false)
  const [progress, setProgress] = useState(0)
  const rafRef = useRef<number | null>(null)
  const startRef = useRef<number>(0)
  const triggeredRef = useRef(false)

  const cancelHold = useCallback(() => {
    if (rafRef.current !== null) {
      cancelAnimationFrame(rafRef.current)
      rafRef.current = null
    }
    setHolding(false)
    setProgress(0)
    triggeredRef.current = false
  }, [])

  const startHold = useCallback(
    (e: React.PointerEvent | React.KeyboardEvent) => {
      e.preventDefault()
      e.stopPropagation()
      if (disabled || holding) return
      setHolding(true)
      triggeredRef.current = false
      startRef.current = performance.now()

      const tick = (now: number) => {
        const pct = Math.min(100, ((now - startRef.current) / holdMs) * 100)
        setProgress(pct)
        if (pct >= 100) {
          if (!triggeredRef.current) {
            triggeredRef.current = true
            setHolding(false)
            setProgress(0)
            rafRef.current = null
            void onConfirm()
          }
          return
        }
        rafRef.current = requestAnimationFrame(tick)
      }
      rafRef.current = requestAnimationFrame(tick)
    },
    [disabled, holding, holdMs, onConfirm]
  )

  useEffect(() => cancelHold, [cancelHold])

  return (
    <button
      type="button"
      disabled={disabled}
      aria-label={holding ? confirmingLabel : label}
      title={holding ? confirmingLabel : label}
      onPointerDown={startHold}
      onPointerUp={cancelHold}
      onPointerLeave={cancelHold}
      onPointerCancel={cancelHold}
      onKeyDown={(e) => {
        if ((e.key === ' ' || e.key === 'Enter') && !e.repeat) startHold(e)
      }}
      onKeyUp={(e) => {
        if (e.key === ' ' || e.key === 'Enter') cancelHold()
      }}
      onClick={(e) => {
        e.preventDefault()
        e.stopPropagation()
      }}
      className={`relative overflow-hidden select-none focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#B91C1C]/50 ${className}`}
    >
      <span
        aria-hidden="true"
        style={{ transform: `scaleX(${progress / 100})` }}
        className="pointer-events-none absolute inset-0 origin-left bg-[#B91C1C]/15 transition-none"
      />
      <span className="relative z-10 inline-flex items-center gap-1.5 w-full">
        {children}
      </span>
    </button>
  )
}

/* ==========================================================================
   #10 Liquid Heart Button
   Persists favorite document IDs in localStorage ('filemind:favorites:v1') and
   synchronizes across cards via custom events. (DB column migration deferred.)
   ========================================================================== */
const FAVORITES_STORAGE_KEY = 'filemind:favorites:v1'
const FAVORITES_EVENT = 'filemind:favorites-changed'

function readFavoritesSet(): Set<string> {
  if (typeof window === 'undefined') return new Set()
  try {
    const raw = window.localStorage.getItem(FAVORITES_STORAGE_KEY)
    const parsed = raw ? JSON.parse(raw) : []
    return new Set(Array.isArray(parsed) ? parsed.filter((x) => typeof x === 'string') : [])
  } catch {
    return new Set()
  }
}

export function LiquidHeartButton({
  documentId,
  className = '',
}: {
  documentId: string
  className?: string
}) {
  const [favorited, setFavorited] = useState(false)
  const [animKey, setAnimKey] = useState(0)

  useEffect(() => {
    const sync = () => setFavorited(readFavoritesSet().has(documentId))
    sync()
    window.addEventListener(FAVORITES_EVENT, sync)
    return () => window.removeEventListener(FAVORITES_EVENT, sync)
  }, [documentId])

  const toggleFavorite = (e: React.MouseEvent) => {
    e.preventDefault()
    e.stopPropagation()
    const next = readFavoritesSet()
    const willFavorite = !next.has(documentId)
    if (willFavorite) next.add(documentId)
    else next.delete(documentId)
    try {
      window.localStorage.setItem(FAVORITES_STORAGE_KEY, JSON.stringify(Array.from(next)))
    } catch {}
    setFavorited(willFavorite)
    if (willFavorite) setAnimKey((k) => k + 1)
    window.dispatchEvent(new CustomEvent(FAVORITES_EVENT))
  }

  return (
    <button
      type="button"
      onClick={toggleFavorite}
      aria-pressed={favorited}
      aria-label={favorited ? 'Remove from favorites' : 'Add to favorites'}
      title={favorited ? 'Favorited (saved locally)' : 'Favorite document'}
      className={`p-1.5 rounded-lg transition-colors cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#C5A878] ${
        favorited
          ? 'text-[#B91C1C] bg-[#FDF2F2]'
          : 'text-[#777064] hover:text-[#B91C1C] hover:bg-[#FDF2F2]'
      } ${className}`}
    >
      <Heart
        key={animKey}
        className={`h-3.5 w-3.5 transition-all duration-200 ${
          favorited ? 'fill-[#B91C1C] text-[#B91C1C]' : 'fill-transparent'
        } ${animKey > 0 && favorited ? 'fm-heart-pop' : ''}`}
      />
    </button>
  )
}

/* ==========================================================================
   #7 Button to Progress
   Shows real % progress when provided or an indeterminate sweep otherwise.
   ========================================================================== */
export type ButtonProgressState = 'idle' | 'loading' | 'success' | 'error'

interface ProgressActionButtonProps extends React.ButtonHTMLAttributes<HTMLButtonElement> {
  state: ButtonProgressState
  progress?: number | null
  loadingLabel?: string
  successLabel?: string
  errorLabel?: string
}

export function ProgressActionButton({
  state,
  progress = null,
  loadingLabel = 'Working…',
  successLabel = 'Done',
  errorLabel = 'Failed',
  className = '',
  children,
  disabled,
  ...rest
}: ProgressActionButtonProps) {
  const isBusy = state === 'loading'
  const hasRealProgress = typeof progress === 'number' && Number.isFinite(progress) && progress >= 0

  return (
    <button
      disabled={disabled || isBusy}
      aria-busy={isBusy}
      className={`relative overflow-hidden transition-all duration-200 ${className}`}
      {...rest}
    >
      {isBusy && (
        <span
          aria-hidden="true"
          className={`pointer-events-none absolute inset-x-0 bottom-0 h-0.5 bg-[#FFFCF5]/70 ${
            hasRealProgress ? 'origin-left transition-transform duration-200' : 'fm-indeterminate'
          }`}
          style={
            hasRealProgress
              ? { transform: `scaleX(${Math.max(0, Math.min(100, progress)) / 100})` }
              : undefined
          }
        />
      )}
      <span className="relative z-10 inline-flex items-center justify-center gap-1.5">
        {state === 'loading' && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
        {state === 'success' && <Check className="h-3.5 w-3.5" />}
        {state === 'error' && <AlertCircle className="h-3.5 w-3.5" />}
        {state === 'idle' && children}
        {state === 'loading' && (
          <span>{hasRealProgress ? `${Math.round(progress)}%` : loadingLabel}</span>
        )}
        {state === 'success' && <span>{successLabel}</span>}
        {state === 'error' && <span>{errorLabel}</span>}
      </span>
    </button>
  )
}

/* ==========================================================================
   #2 Skeleton Handoff Placeholders
   ========================================================================== */
export function SkeletonDocumentCard() {
  return (
    <div
      aria-hidden="true"
      className="h-full flex flex-col justify-between rounded-2xl p-5 bg-[#FFFCF5] border border-[#E5DED1]"
    >
      <div>
        <div className="flex items-start justify-between gap-2 mb-4">
          <div className="h-10 w-10 rounded-xl fm-shimmer" />
          <div className="h-5 w-16 rounded-full fm-shimmer" />
        </div>
        <div className="h-4 w-4/5 rounded-md fm-shimmer mb-2" />
        <div className="h-3 w-3/5 rounded-md fm-shimmer mb-3" />
        <div className="h-3 w-full rounded-md fm-shimmer mb-1.5" />
        <div className="h-3 w-2/3 rounded-md fm-shimmer" />
      </div>
      <div className="flex items-center justify-between pt-3.5 border-t border-[#E5DED1] mt-4">
        <div className="h-5 w-24 rounded-md fm-shimmer" />
        <div className="h-7 w-7 rounded-lg fm-shimmer" />
      </div>
    </div>
  )
}

export function SkeletonAiMessage() {
  return (
    <div
      aria-hidden="true"
      className="rounded-2xl p-4 bg-[#FFFCF5] border border-[#E5DED1] space-y-2.5 max-w-2xl"
    >
      <div className="h-3 w-24 rounded-md fm-shimmer" />
      <div className="h-3 w-full rounded-md fm-shimmer" />
      <div className="h-3 w-11/12 rounded-md fm-shimmer" />
      <div className="h-3 w-3/4 rounded-md fm-shimmer" />
    </div>
  )
}
