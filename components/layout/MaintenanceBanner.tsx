import React from 'react'
import { AlertTriangle, Mail } from 'lucide-react'
import { DEFAULT_MAINTENANCE_MESSAGE } from '@/lib/site-config-shared'

export interface MaintenanceBannerProps {
  visible?: boolean
  message?: string
  supportEmail?: string
  variant?: 'global' | 'preview'
  statusLabel?: string
}

export function MaintenanceBanner({
  visible = true,
  message,
  supportEmail,
  variant = 'global',
  statusLabel,
}: MaintenanceBannerProps) {
  if (!visible) return null

  const displayMessage = (message && message.trim()) || DEFAULT_MAINTENANCE_MESSAGE
  const trimmedEmail = supportEmail?.trim()

  if (variant === 'preview') {
    return (
      <div
        role="status"
        aria-live="polite"
        data-testid="cms-maintenance-preview-banner"
        className="w-full rounded-xl border border-[#DFC78D] bg-gradient-to-r from-[#FEF8EA] via-[#FAF3E1] to-[#FEF8EA] px-3.5 py-2.5 text-[#292720] shadow-2xs"
      >
        <div className="flex flex-col gap-1.5">
          <div className="flex items-center justify-between gap-2 flex-wrap">
            <span className="inline-flex items-center gap-1.5 px-2 py-0.5 rounded-full bg-[#B45309]/10 border border-[#B45309]/25 text-[#92400E] text-[10px] font-bold uppercase tracking-wider">
              <AlertTriangle className="h-3 w-3 text-[#B45309] flex-shrink-0" />
              <span>Maintenance Notice</span>
            </span>
            {statusLabel && (
              <span className="text-[10px] font-semibold text-[#777064]">
                {statusLabel}
              </span>
            )}
          </div>
          <p className="text-[11px] font-medium text-[#292720] leading-snug">
            {displayMessage}
          </p>
          {trimmedEmail && (
            <span className="inline-flex items-center gap-1 text-[10px] font-semibold text-[#9C7D47]">
              <Mail className="h-3 w-3 flex-shrink-0" />
              <span>{trimmedEmail}</span>
            </span>
          )}
        </div>
      </div>
    )
  }

  return (
    <div
      role="status"
      aria-live="polite"
      data-testid="maintenance-banner"
      className="relative z-40 w-full border-b border-[#DFC78D] bg-gradient-to-r from-[#FDF6E4] via-[#FAF3E1] to-[#FDF6E4] text-[#292720] shadow-2xs"
    >
      <div className="max-w-7xl mx-auto px-4 sm:px-6 lg:px-8 py-2.5 flex flex-col sm:flex-row sm:items-center justify-between gap-2 sm:gap-4">
        <div className="flex items-start sm:items-center gap-2.5 min-w-0">
          <span
            aria-hidden="true"
            className="mt-0.5 sm:mt-0 inline-flex h-6 w-6 items-center justify-center rounded-lg bg-[#B45309]/10 border border-[#B45309]/25 text-[#92400E] flex-shrink-0"
          >
            <AlertTriangle className="h-3.5 w-3.5" />
          </span>
          <div className="flex flex-wrap items-center gap-x-2 gap-y-1 min-w-0">
            <span className="inline-flex items-center px-2 py-0.5 rounded-full bg-[#B45309]/10 border border-[#B45309]/25 text-[#92400E] text-[10px] font-bold uppercase tracking-wider flex-shrink-0">
              Maintenance Mode
            </span>
            <p className="text-xs sm:text-[13px] font-medium text-[#292720] leading-snug">
              {displayMessage}
            </p>
          </div>
        </div>

        {trimmedEmail && (
          <a
            href={`mailto:${trimmedEmail}`}
            className="inline-flex items-center gap-1.5 text-xs font-semibold text-[#856837] hover:text-[#292720] transition-colors whitespace-nowrap self-start sm:self-auto flex-shrink-0 pl-8 sm:pl-0"
          >
            <Mail className="h-3.5 w-3.5 flex-shrink-0" />
            <span>{trimmedEmail}</span>
          </a>
        )}
      </div>
    </div>
  )
}
