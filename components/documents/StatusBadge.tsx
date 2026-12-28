import React from 'react'
import { Loader2 } from 'lucide-react'
import type { DocumentStatus } from '@/types'
import { getPausedCheckpointPageCount } from '@/lib/ai/extraction-budget'
import { isFreeTierStorageDocument } from '@/lib/ai/indexing-budget'

export type { DocumentStatus }

interface StatusBadgeProps {
  status: DocumentStatus
  embeddingStatus?: 'pending' | 'processing' | 'completed' | 'failed' | null
  processingStage?: string | null
  isStalled?: boolean
  isIndexingStalled?: boolean
  tags?: string[] | null
  extractedData?: Record<string, unknown> | null
}

export const StatusBadge = React.memo(function StatusBadge({
  status,
  embeddingStatus,
  processingStage,
  isStalled = false,
  isIndexingStalled = false,
  tags,
  extractedData,
}: StatusBadgeProps) {
  const isFreeTierStorage =
    status === 'completed' &&
    isFreeTierStorageDocument({ tags, extractedData })
  const isIndexingFailed = !isFreeTierStorage && status === 'completed' && embeddingStatus === 'failed'
  const isIndexingPending = !isFreeTierStorage && status === 'completed' && embeddingStatus === 'pending'
  const isIndexingProcessing = !isFreeTierStorage && status === 'completed' && embeddingStatus === 'processing'
  const isExtractionStalled = status === 'processing' && isStalled

  const pausedPages = getPausedCheckpointPageCount(processingStage)
  let processingLabel = 'Analyzing document...'
  if (pausedPages) {
    processingLabel = `Resuming (${pausedPages} pages)...`
  } else if (processingStage === 'retrying_after_timeout') {
    processingLabel = 'Retrying analysis...'
  } else if (processingStage === 'extracting') {
    processingLabel = 'Extracting content...'
  } else if (processingStage === 'analyzing' || processingStage?.includes('segment')) {
    processingLabel = 'AI analyzing document...'
  } else if (processingStage === 'finalizing') {
    processingLabel = 'Finalizing...'
  }

  const configs = {
    pending: {
      label: 'Queued',
      className: 'bg-[#FEF8EC] text-[#B45309] border-[#FDE68A]',
      dotColor: 'bg-[#D97706] animate-pulse',
      isSpinning: false,
    },
    processing: {
      label: processingLabel,
      className: 'bg-[#FAF5EC] text-[#9C7D47] border-[#E5DED1]',
      dotColor: '',
      isSpinning: true,
    },
    extraction_stalled: {
      label: 'Analysis Stalled',
      className: 'bg-[#FEF8EC] text-[#B45309] border-[#FDE68A]',
      dotColor: 'bg-[#D97706]',
      isSpinning: false,
    },
    completed: {
      label: 'Ready',
      className: 'bg-[#EBF7EE] text-[#1E7E34] border-[#C3E6CB]',
      dotColor: 'bg-[#1E7E34]',
      isSpinning: false,
    },
    free_tier_stored: {
      label: 'Free Tier · Stored',
      className: 'bg-[#FAF5EC] text-[#777064] border-[#E5DED1]',
      dotColor: 'bg-[#1E7E34]',
      isSpinning: false,
    },
    indexing_pending: {
      label: 'Indexing Queued',
      className: 'bg-[#FEF8EC] text-[#B45309] border-[#FDE68A]',
      dotColor: 'bg-[#D97706]',
      isSpinning: false,
    },
    indexing_processing: {
      label: 'Generating embeddings...',
      className: 'bg-[#FAF5EC] text-[#856837] border-[#E5DED1]',
      dotColor: '',
      isSpinning: true,
    },
    indexing_stalled: {
      label: 'Indexing Stalled',
      className: 'bg-[#FEF8EC] text-[#B45309] border-[#FDE68A]',
      dotColor: 'bg-[#D97706]',
      isSpinning: false,
    },
    indexing_failed: {
      label: 'Indexing Failed',
      className: 'bg-[#FDF2F2] text-[#B91C1C] border-[#F8D7DA]',
      dotColor: 'bg-[#DC2626]',
      isSpinning: false,
    },
    failed: {
      label: 'Failed',
      className: 'bg-[#FDF2F2] text-[#B91C1C] border-[#F8D7DA]',
      dotColor: 'bg-[#DC2626]',
      isSpinning: false,
    },
  }

  let configKey: keyof typeof configs = status
  if (isFreeTierStorage) {
    configKey = 'free_tier_stored'
  } else if (isIndexingFailed) {
    configKey = 'indexing_failed'
  } else if (isIndexingProcessing) {
    configKey = isIndexingStalled ? 'indexing_stalled' : 'indexing_processing'
  } else if (isIndexingPending) {
    configKey = 'indexing_pending'
  } else if (isExtractionStalled) {
    configKey = 'extraction_stalled'
  }

  const current = configs[configKey] || configs.pending

  return (
    <span
      className={`inline-flex items-center gap-1.5 px-2.5 py-0.5 rounded-full text-[11px] font-medium border select-none transition-colors ${current.className}`}
    >
      {current.isSpinning ? (
        <Loader2 className="h-3 w-3 animate-spin text-current" />
      ) : (
        <span className={`h-1.5 w-1.5 rounded-full flex-shrink-0 ${current.dotColor}`} />
      )}
      <span>{current.label}</span>
    </span>
  )
})
