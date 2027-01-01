'use client'

import React, { useEffect, useState } from 'react'
import {
  Activity,
  AlertCircle,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  Clock,
  Loader2,
  PauseCircle,
  RefreshCw,
} from 'lucide-react'
import { Button } from '@/components/ui/Button'

export type DocumentProgressState =
  | 'Processing'
  | 'Waiting'
  | 'Retrying'
  | 'Paused'
  | 'Failed'
  | 'Completed'

export interface DocumentProgressPayload {
  documentId: string
  state: DocumentProgressState
  status: string
  embeddingStatus: string | null
  stage: string
  totalPages: number
  processedPages: number
  totalChunks: number
  embeddedChunks: number
  remainingChunks: number
  failedChunks: number
  percentComplete: number
  provider: string
  model: string
  retryCount: number
  extractionAttempts: number
  embeddingAttempts: number
  lastCheckpointAt: string | null
  processingDurationMs: number
  errorMessage: string | null
  embeddingError: string | null
}

function formatDuration(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return '0s'
  const totalSec = Math.floor(ms / 1000)
  const h = Math.floor(totalSec / 3600)
  const m = Math.floor((totalSec % 3600) / 60)
  const s = totalSec % 60
  if (h > 0) return `${h}h ${m}m ${s}s`
  if (m > 0) return `${m}m ${s}s`
  return `${s}s`
}

function formatRelativeTime(iso: string | null): string {
  if (!iso) return '—'
  const d = new Date(iso)
  if (Number.isNaN(d.getTime())) return '—'
  const diffSec = Math.max(0, Math.floor((Date.now() - d.getTime()) / 1000))
  if (diffSec < 60) return `${diffSec}s ago`
  const diffMin = Math.floor(diffSec / 60)
  if (diffMin < 60) return `${diffMin}m ago`
  const diffHr = Math.floor(diffMin / 60)
  if (diffHr < 24) return `${diffHr}h ago`
  return d.toLocaleDateString()
}

function getStateBadge(state: DocumentProgressState): {
  bg: string
  text: string
  border: string
  icon: React.ReactNode
} {
  switch (state) {
    case 'Completed':
      return {
        bg: 'bg-[#ECFDF5]',
        text: 'text-[#047857]',
        border: 'border-[#A7F3D0]',
        icon: <CheckCircle2 className="h-3.5 w-3.5" />,
      }
    case 'Processing':
      return {
        bg: 'bg-[#FEF8EC]',
        text: 'text-[#856837]',
        border: 'border-[#FDE68A]',
        icon: <Loader2 className="h-3.5 w-3.5 animate-spin" />,
      }
    case 'Retrying':
      return {
        bg: 'bg-[#FEF8EC]',
        text: 'text-[#B45309]',
        border: 'border-[#FCD34D]',
        icon: <RefreshCw className="h-3.5 w-3.5 animate-spin" />,
      }
    case 'Paused':
      return {
        bg: 'bg-[#FFFBEB]',
        text: 'text-[#92400E]',
        border: 'border-[#FDE68A]',
        icon: <PauseCircle className="h-3.5 w-3.5" />,
      }
    case 'Failed':
      return {
        bg: 'bg-[#FEF2F2]',
        text: 'text-[#B91C1C]',
        border: 'border-[#FECACA]',
        icon: <AlertCircle className="h-3.5 w-3.5" />,
      }
    default:
      return {
        bg: 'bg-[#FAF5EC]',
        text: 'text-[#777064]',
        border: 'border-[#E5DED1]',
        icon: <Clock className="h-3.5 w-3.5" />,
      }
  }
}

interface DocumentProgressPanelProps {
  documentId: string
  isActive: boolean
  onResume?: () => void
  resuming?: boolean
  resumeMessage?: string | null
}

export function DocumentProgressPanel({
  documentId,
  isActive,
  onResume,
  resuming = false,
  resumeMessage,
}: DocumentProgressPanelProps) {
  const [progress, setProgress] = useState<DocumentProgressPayload | null>(null)
  const [expanded, setExpanded] = useState(isActive)

  useEffect(() => {
    let cancelled = false

    const fetchProgress = async () => {
      try {
        const res = await fetch(`/api/documents/${documentId}/progress`, { cache: 'no-store' })
        if (!res.ok || cancelled) return
        const data = (await res.json()) as DocumentProgressPayload
        if (!cancelled) {
          setProgress(data)
        }
      } catch {
        // Keep last verified DB snapshot on transient network hiccups
      }
    }

    void fetchProgress()
    if (!isActive) return

    const interval = setInterval(fetchProgress, 4000)
    return () => {
      cancelled = true
      clearInterval(interval)
    }
  }, [documentId, isActive])

  if (!progress) return null

  const badge = getStateBadge(progress.state)
  const isCompleted = progress.state === 'Completed'
  const showResumeBtn =
    Boolean(onResume) && (progress.state === 'Paused' || progress.state === 'Failed' || progress.state === 'Waiting')

  return (
    <div className="px-4 sm:px-5 py-2.5 bg-[#FAF5EC] border-b border-[#E5DED1] text-xs">
      <div className="flex flex-wrap items-center justify-between gap-2.5">
        <div className="flex flex-wrap items-center gap-2.5 min-w-0">
          <span
            className={`inline-flex items-center gap-1.5 px-2.5 py-0.5 rounded-full border font-semibold ${badge.bg} ${badge.text} ${badge.border}`}
          >
            {badge.icon}
            <span>{progress.state}</span>
          </span>

          <span className="text-[#292720] font-semibold">
            {progress.totalChunks > 0
              ? `${progress.embeddedChunks.toLocaleString()} / ${progress.totalChunks.toLocaleString()} chunks`
              : `${progress.processedPages.toLocaleString()} / ${progress.totalPages.toLocaleString()} pages`}
          </span>

          <span className="text-[#777064] font-mono">
            {progress.percentComplete.toFixed(1)}%
          </span>

          {!isCompleted && (
            <span className="hidden md:inline-flex items-center gap-1 text-[#777064]">
              <Activity className="h-3 w-3 text-[#9C7D47]" />
              <span>{progress.model}</span>
            </span>
          )}
        </div>

        <div className="flex items-center gap-2">
          {showResumeBtn && (
            <Button
              onClick={onResume}
              disabled={resuming}
              size="sm"
              variant="secondary"
              className="h-7 text-xs gap-1.5 border-[#E5DED1] text-[#856837] hover:bg-[#F3EFE5] rounded-lg bg-[#FFFCF5]"
            >
              {resuming ? <Loader2 className="h-3 w-3 animate-spin" /> : <RefreshCw className="h-3 w-3" />}
              <span>{progress.state === 'Failed' ? 'Retry Indexing' : 'Resume Now'}</span>
            </Button>
          )}
          <button
            type="button"
            onClick={() => setExpanded((prev) => !prev)}
            className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg border border-[#E5DED1] bg-[#FFFCF5] hover:bg-[#F3EFE5] text-[#292720] font-medium transition-colors cursor-pointer"
          >
            <span>{expanded ? 'Hide Details' : 'Indexing Details'}</span>
            {expanded ? <ChevronUp className="h-3.5 w-3.5" /> : <ChevronDown className="h-3.5 w-3.5" />}
          </button>
        </div>
      </div>

      {/* Real progress bar */}
      {!isCompleted && (
        <div className="mt-2 h-1.5 w-full rounded-full bg-[#E5DED1] overflow-hidden">
          <div
            className={`h-full rounded-full transition-all duration-500 ${
              progress.state === 'Failed' ? 'bg-[#B91C1C]' : 'bg-[#9C7D47]'
            }`}
            style={{ width: `${Math.max(2, Math.min(100, progress.percentComplete))}%` }}
          />
        </div>
      )}

      {resumeMessage && (
        <p className="mt-1.5 text-[11px] text-[#856837] font-medium">{resumeMessage}</p>
      )}

      {expanded && (
        <div className="mt-3 pt-3 border-t border-[#E5DED1] grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-5 gap-2.5">
          <StatItem label="Pages" value={`${progress.processedPages} / ${progress.totalPages}`} />
          <StatItem label="Embedded Chunks" value={`${progress.embeddedChunks} / ${progress.totalChunks}`} />
          <StatItem label="Remaining Chunks" value={progress.remainingChunks.toLocaleString()} />
          <StatItem label="Failed Chunks" value={progress.failedChunks.toLocaleString()} />
          <StatItem label="Stage" value={progress.stage} />
          <StatItem label="Provider / Model" value={`${progress.provider} · ${progress.model}`} />
          <StatItem label="Retries" value={String(progress.retryCount)} />
          <StatItem label="Last Checkpoint" value={formatRelativeTime(progress.lastCheckpointAt)} />
          <StatItem label="Duration" value={formatDuration(progress.processingDurationMs)} />
          <StatItem label="Progress" value={`${progress.percentComplete.toFixed(1)}%`} />
        </div>
      )}

      {expanded && (progress.embeddingError || progress.errorMessage) && (
        <div className="mt-2.5 px-3 py-2 rounded-xl bg-[#FFFCF5] border border-[#E5DED1] text-[11px] text-[#777064]">
          {progress.embeddingError || progress.errorMessage}
        </div>
      )}
    </div>
  )
}

function StatItem({ label, value }: { label: string; value: string }) {
  return (
    <div className="px-2.5 py-2 rounded-xl bg-[#FFFCF5] border border-[#E5DED1]">
      <div className="text-[10px] uppercase tracking-wider text-[#777064] font-semibold">{label}</div>
      <div className="mt-0.5 text-xs font-semibold text-[#292720] truncate" title={value}>
        {value}
      </div>
    </div>
  )
}
