'use client'

import React, { useState, useRef, useCallback } from 'react'
import Link from 'next/link'
import dynamic from 'next/dynamic'
import { StatusBadge } from './StatusBadge'
import type { DocumentItem } from '@/types'
import { formatDate, formatFileSize } from '@/lib/utils'
import { ArrowUpRight, Trash2, Loader2, Zap, Lock, Share2, RotateCcw, MoreVertical } from 'lucide-react'
import {
  HoldToConfirmButton,
  LiquidHeartButton,
  OriginAwareMenu,
} from '@/components/ui/MotionPrimitives'
import { prefetchSignedUrl } from '@/lib/viewer/signed-url-cache'
import { getFileIconForFilename } from '@/lib/files/file-icons'
import { isExtractionStalledForUi } from '@/lib/ai/extraction-budget'
import { isFreeTierStorageDocument, isIndexingLockExpired } from '@/lib/ai/indexing-budget'

const ShareModal = dynamic(
  () => import('@/components/documents/ShareModal').then((m) => m.ShareModal),
  { ssr: false }
)

interface DocumentCardProps {
  document: DocumentItem
  nowMs?: number
  onDeleted?: (id: string) => void
  onRetried?: (id: string) => void
}

export const DocumentCard = React.memo(function DocumentCard({
  document,
  nowMs = 0,
  onDeleted,
  onRetried,
}: DocumentCardProps) {
  const [deleting, setDeleting] = useState(false)
  const [retrying, setRetrying] = useState(false)
  const [showShareModal, setShowShareModal] = useState(false)
  const [tilt, setTilt] = useState<{ rx: number; ry: number } | null>(null)
  const cardRef = useRef<HTMLAnchorElement>(null)
  const hoverTimerRef = useRef<NodeJS.Timeout | null>(null)

  const handleMouseEnter = useCallback(() => {
    if (!document.storage_path || document.is_locked) return
    hoverTimerRef.current = setTimeout(() => {
      prefetchSignedUrl(document.id, document.storage_path!)
    }, 250)
  }, [document.id, document.storage_path, document.is_locked])

  const handleMouseMove = useCallback((e: React.MouseEvent<HTMLAnchorElement>) => {
    if (
      typeof window === 'undefined' ||
      !window.matchMedia?.('(hover: hover) and (pointer: fine)').matches ||
      window.matchMedia?.('(prefers-reduced-motion: reduce)').matches ||
      !cardRef.current
    ) {
      return
    }
    const rect = cardRef.current.getBoundingClientRect()
    const px = (e.clientX - rect.left) / rect.width - 0.5
    const py = (e.clientY - rect.top) / rect.height - 0.5
    // Very subtle tilt range (±2.5 deg)
    setTilt({ rx: -py * 5, ry: px * 5 })
  }, [])

  const handleMouseLeave = useCallback(() => {
    setTilt(null)
    if (hoverTimerRef.current) {
      clearTimeout(hoverTimerRef.current)
      hoverTimerRef.current = null
    }
  }, [])

  const performDelete = async () => {
    if (deleting) return
    setDeleting(true)
    try {
      const res = await fetch(`/api/documents/${document.id}`, {
        method: 'DELETE',
      })
      if (!res.ok) {
        const data = await res.json().catch(() => ({}))
        throw new Error(data.error || 'Failed to delete')
      }
      onDeleted?.(document.id)
    } catch (err) {
      alert(err instanceof Error ? err.message : 'Deletion failed. Please try again.')
      setDeleting(false)
    }
  }

  const isStalled =
    nowMs > 0 &&
    isExtractionStalledForUi({
      status: document.status,
      processingStage: document.processing_stage,
      processingLockedAt: document.processing_locked_at,
      updatedAt: document.updated_at,
      nowMs,
    })

  const isFreeTierPlaceholder =
    document.status === 'completed' &&
    isFreeTierStorageDocument({ tags: document.tags, extractedData: document.extracted_data })

  const isIndexingFailed =
    !isFreeTierPlaceholder &&
    document.status === 'completed' &&
    document.embedding_status === 'failed'

  const isIndexingStalled =
    nowMs > 0 &&
    !isFreeTierPlaceholder &&
    document.status === 'completed' &&
    document.embedding_status === 'processing' &&
    isIndexingLockExpired(document.embedding_locked_at, nowMs)

  const canRetry =
    document.status === 'failed' ||
    isStalled ||
    isIndexingFailed ||
    isIndexingStalled

  const handleRetry = async (e: React.MouseEvent) => {
    e.preventDefault()
    e.stopPropagation()
    if (retrying) return

    setRetrying(true)
    try {
      const res = await fetch(`/api/documents/${document.id}/retry`, {
        method: 'POST',
      })
      if (!res.ok) {
        const data = await res.json().catch(() => ({}))
        throw new Error(data.error || 'Failed to retry analysis')
      }
      onRetried?.(document.id)
      window.dispatchEvent(new CustomEvent('filemind:documents-updated'))
    } catch (err) {
      alert(err instanceof Error ? err.message : 'Retry failed. Please try again.')
    } finally {
      setRetrying(false)
    }
  }

  const isOptimized =
    typeof document.original_file_size === 'number' &&
    typeof document.file_size === 'number' &&
    document.file_size < document.original_file_size

  const savingsPercent = isOptimized
    ? Math.round(
        ((document.original_file_size! - document.file_size!) /
          document.original_file_size!) *
          100
      )
    : 0

  return (
    <Link
      ref={cardRef}
      href={`/documents/${document.id}`}
      onMouseEnter={handleMouseEnter}
      onMouseMove={handleMouseMove}
      onMouseLeave={handleMouseLeave}
      style={
        tilt
          ? {
              transform: `perspective(900px) rotateX(${tilt.rx.toFixed(2)}deg) rotateY(${tilt.ry.toFixed(2)}deg) translateZ(0)`,
            }
          : undefined
      }
      className="group relative h-full flex flex-col justify-between rounded-2xl p-5 bg-[#FFFCF5] border border-[#E5DED1] hover:border-[#C5A878] hover:shadow-md transition-all duration-200 ease-out will-change-transform shadow-2xs"
    >
      <div>
        <div className="flex items-start justify-between gap-2 mb-3.5">
          {(() => {
            const theme = getFileIconForFilename(document.filename)
            const Icon = theme.icon
            return (
              <div className={`h-10 w-10 rounded-xl ${theme.bgColor} border ${theme.borderColor} flex items-center justify-center flex-shrink-0 group-hover:scale-105 transition-all shadow-2xs ${theme.textColor}`}>
                <Icon className="h-5 w-5 transition-colors" />
              </div>
            )
          })()}

          <div className="flex items-center gap-1.5 flex-shrink-0">
            <StatusBadge
              status={document.status}
              embeddingStatus={document.embedding_status}
              processingStage={document.processing_stage}
              isStalled={isStalled}
              isIndexingStalled={isIndexingStalled}
              tags={document.tags}
              extractedData={document.extracted_data}
            />

            {canRetry && (
              <button
                type="button"
                onClick={handleRetry}
                disabled={retrying}
                className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[11px] font-semibold bg-[#FAF5EC] hover:bg-[#F3E9D6] text-[#9C7D47] border border-[#E5DED1] transition-colors cursor-pointer"
                title={isStalled ? 'Analysis stalled — retry now' : 'Retry analysis'}
                aria-label="Retry analysis"
              >
                {retrying ? (
                  <Loader2 className="h-3 w-3 animate-spin" />
                ) : (
                  <RotateCcw className="h-3 w-3" />
                )}
                <span>Retry</span>
              </button>
            )}

            <LiquidHeartButton documentId={document.id} />

            <OriginAwareMenu
              menuWidthPx={205}
              trigger={({ onClick, ariaExpanded }) => (
                <button
                  type="button"
                  onClick={onClick}
                  aria-expanded={ariaExpanded}
                  aria-haspopup="menu"
                  aria-label="More document actions"
                  className="p-1.5 rounded-lg text-[#777064] hover:text-[#292720] hover:bg-[#FAF5EC] transition-colors cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#C5A878]"
                >
                  <MoreVertical className="h-3.5 w-3.5" />
                </button>
              )}
            >
              {(close) => (
                <div className="flex flex-col gap-0.5">
                  <button
                    type="button"
                    role="menuitem"
                    onClick={(e) => {
                      e.preventDefault()
                      e.stopPropagation()
                      close()
                      setShowShareModal(true)
                    }}
                    className="w-full flex items-center gap-2 px-2.5 py-2 rounded-lg text-xs font-medium text-[#292720] hover:bg-[#FAF5EC] hover:text-[#9C7D47] transition-colors cursor-pointer"
                  >
                    <Share2 className="h-3.5 w-3.5 text-[#9C7D47]" />
                    <span>Share document</span>
                  </button>

                  <HoldToConfirmButton
                    disabled={deleting}
                    holdMs={900}
                    label={`Hold to permanently delete ${document.filename}`}
                    onConfirm={async () => {
                      close()
                      await performDelete()
                    }}
                    className="w-full px-2.5 py-2 rounded-lg text-xs font-medium text-[#B91C1C] hover:bg-[#FDF2F2] transition-colors cursor-pointer disabled:opacity-50"
                  >
                    {deleting ? (
                      <Loader2 className="h-3.5 w-3.5 animate-spin flex-shrink-0" />
                    ) : (
                      <Trash2 className="h-3.5 w-3.5 flex-shrink-0" />
                    )}
                    <span>{deleting ? 'Deleting…' : 'Hold to delete'}</span>
                  </HoldToConfirmButton>
                </div>
              )}
            </OriginAwareMenu>
          </div>
        </div>

        <h3
          className="text-sm sm:text-base font-bold text-[#292720] group-hover:text-[#9C7D47] transition-colors line-clamp-2 mb-1.5 leading-snug"
          title={document.filename}
        >
          {document.filename}
        </h3>

        {typeof document.extracted_data?.smart_title === 'string' &&
          document.extracted_data.smart_title.trim() &&
          document.extracted_data.smart_title.trim() !== document.filename && (
            <p className="text-xs text-[#9C7D47] font-medium line-clamp-1 mb-1">
              {document.extracted_data.smart_title}
            </p>
          )}

        {document.status === 'failed' && document.error_message && (
          <p className="text-[11px] text-[#B91C1C] line-clamp-2 leading-relaxed mb-1.5">
            {document.error_message}
          </p>
        )}

        {(isIndexingFailed || isIndexingStalled) && document.embedding_error && (
          <p className="text-[11px] text-[#B45309] line-clamp-2 leading-relaxed mb-1.5">
            {document.embedding_error}
          </p>
        )}

        {typeof document.extracted_data?.summary === 'string' &&
          document.extracted_data.summary.trim() && (
            <p className="text-[11px] text-[#777064] line-clamp-2 leading-relaxed mb-1.5">
              {document.extracted_data.summary}
            </p>
          )}

        {(document.is_locked || document.doc_category || (document.tags && document.tags.length > 0) || (isOptimized && savingsPercent >= 1)) && (
          <div className="flex flex-wrap items-center gap-1.5 mt-2.5">
            {document.is_locked && (
              <span className="inline-flex items-center gap-1 px-2.5 py-0.5 rounded-full text-[10px] font-semibold bg-[#FEF8EC] text-[#B45309] border border-[#FDE68A] shadow-2xs">
                <Lock className="h-3 w-3 text-[#B45309]" />
                <span>Biometric Locked</span>
              </span>
            )}
            {isOptimized && savingsPercent >= 1 && (
              <span
                className="inline-flex items-center gap-1 px-2.5 py-0.5 rounded-full text-[10px] font-semibold bg-[#EBF7EE] text-[#1E7E34] border border-[#C3E6CB] shadow-2xs"
                title={`Original: ${formatFileSize(document.original_file_size!)}`}
              >
                <Zap className="h-3 w-3 text-[#1E7E34]" />
                <span>Optimized — {savingsPercent}% smaller</span>
              </span>
            )}
            {document.doc_category && (
              <span className="inline-flex items-center px-2.5 py-0.5 rounded-full text-[11px] font-medium bg-[#FAF5EC] text-[#9C7D47] border border-[#E5DED1]">
                {document.doc_category}
              </span>
            )}
            {document.tags &&
              document.tags.slice(0, 2).map((t, idx) => (
                <span key={idx} className="text-[11px] text-[#777064] font-medium">
                  #{t}
                </span>
              ))}
          </div>
        )}
      </div>

      <div className="flex items-center justify-between pt-3.5 border-t border-[#E5DED1] text-xs text-[#777064] mt-4 font-medium">
        <div className="flex items-center gap-2">
          <span className="font-mono text-[#777064] bg-[#FAF5EC] px-2 py-0.5 rounded-md border border-[#E5DED1] text-[11px]">
            {formatFileSize(document.file_size)}
          </span>
          <span className="text-[#DDD5C7]">•</span>
          <span>{formatDate(document.created_at)}</span>
        </div>

        <span className="h-7 w-7 rounded-lg bg-[#FAF5EC] border border-[#E5DED1] flex items-center justify-center text-[#777064] group-hover:text-[#9C7D47] group-hover:bg-[#F8F4EA] transition-all">
          <ArrowUpRight className="h-4 w-4" />
        </span>
      </div>

      {showShareModal && (
        <ShareModal
          isOpen={showShareModal}
          onClose={() => setShowShareModal(false)}
          documentId={document.id}
          filename={document.filename}
        />
      )}
    </Link>
  )
})
