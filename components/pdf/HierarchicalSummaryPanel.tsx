'use client'

import React, { useEffect, useState } from 'react'
import {
  BookOpen,
  ChevronDown,
  ChevronUp,
  Loader2,
  RefreshCw,
  Search,
  Sparkles,
} from 'lucide-react'
import { Button } from '@/components/ui/Button'
import type {
  HierarchicalSummaryData,
  SummaryLevel,
  TopicExplanation,
} from '@/lib/ai/hierarchical-summary-utils'

interface HierarchicalSummaryPanelProps {
  documentId: string
  legacySummary?: string | null
  initialHierarchical?: HierarchicalSummaryData | null
  onJumpToPage?: (page: number) => void
}

const TABS: Array<{ id: SummaryLevel; label: string; subtitle: string }> = [
  { id: 'quick', label: 'Quick', subtitle: '100–150 word summary' },
  { id: 'detailed', label: 'Detailed', subtitle: '400–700 word overview' },
  { id: 'chapters', label: 'Chapters', subtitle: 'Chapter-wise notes & pages' },
  { id: 'topics', label: 'Topics', subtitle: 'In-depth grounded explanations' },
]

export function HierarchicalSummaryPanel({
  documentId,
  legacySummary,
  initialHierarchical = null,
  onJumpToPage,
}: HierarchicalSummaryPanelProps) {
  const [activeTab, setActiveTab] = useState<SummaryLevel>('quick')
  const [expanded, setExpanded] = useState(false)
  const [summary, setSummary] = useState<HierarchicalSummaryData | null>(initialHierarchical)
  const [loadingLevel, setLoadingLevel] = useState<SummaryLevel | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [remainingChapters, setRemainingChapters] = useState<number>(0)
  const [topicInput, setTopicInput] = useState('')
  const [selectedTopicKey, setSelectedTopicKey] = useState<string | null>(null)

  useEffect(() => {
    let cancelled = false
    fetch(`/api/documents/${documentId}/summary`, { cache: 'no-store' })
      .then((res) => (res.ok ? res.json() : null))
      .then((data) => {
        if (!cancelled && data?.summary) {
          setSummary(data.summary as HierarchicalSummaryData)
        }
      })
      .catch(() => {})
    return () => {
      cancelled = true
    }
  }, [documentId])

  const generate = async (level: SummaryLevel, opts?: { topic?: string; force?: boolean }) => {
    setLoadingLevel(level)
    setError(null)
    try {
      const res = await fetch(`/api/documents/${documentId}/summary`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          level,
          topic: opts?.topic,
          force: opts?.force,
        }),
      })
      const data = await res.json().catch(() => ({}))
      if (!res.ok) {
        throw new Error(data.error || 'Failed to generate summary')
      }
      if (data.summary) {
        setSummary(data.summary as HierarchicalSummaryData)
      }
      if (typeof data.remainingChapters === 'number') {
        setRemainingChapters(data.remainingChapters)
      }
      if (level === 'topics' && opts?.topic) {
        const key = opts.topic.trim().toLowerCase().replace(/\s+/g, ' ').slice(0, 80)
        setSelectedTopicKey(key)
      }
      setExpanded(true)
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : 'Unable to generate summary.')
    } finally {
      setLoadingLevel(null)
    }
  }

  const quickText = summary?.quick?.text || legacySummary || null
  const detailedText = summary?.detailed?.text || null
  const chapters = summary?.chapters || []
  const detectedChapters = summary?.detectedChapters || []
  const topicsMap = summary?.topics || {}
  const topicEntries = Object.entries(topicsMap)
  const activeTopic: TopicExplanation | null =
    (selectedTopicKey && topicsMap[selectedTopicKey]) ||
    (topicEntries.length > 0 ? topicEntries[topicEntries.length - 1][1] : null)

  return (
    <div className="px-4 sm:px-5 py-3 bg-[#FFFCF5] border-b border-[#E5DED1] text-xs">
      {/* Compact Header & Tab Bar */}
      <div className="flex flex-wrap items-center justify-between gap-2.5">
        <div className="flex flex-wrap items-center gap-2">
          <span className="inline-flex items-center gap-1.5 font-bold text-[#292720] mr-1">
            <Sparkles className="h-3.5 w-3.5 text-[#9C7D47]" />
            <span>AI Summary</span>
          </span>

          <div className="inline-flex items-center p-0.5 rounded-xl bg-[#FAF5EC] border border-[#E5DED1]">
            {TABS.map((tab) => {
              const isActive = activeTab === tab.id
              return (
                <button
                  key={tab.id}
                  type="button"
                  onClick={() => {
                    setActiveTab(tab.id)
                    if (!expanded) setExpanded(true)
                    setError(null)
                  }}
                  title={tab.subtitle}
                  className={`px-2.5 py-1 rounded-lg text-xs font-semibold transition-all cursor-pointer ${
                    isActive
                      ? 'bg-[#292720] text-[#FFFCF5] shadow-2xs'
                      : 'text-[#777064] hover:text-[#292720]'
                  }`}
                >
                  {tab.label}
                </button>
              )
            })}
          </div>
        </div>

        <button
          type="button"
          onClick={() => setExpanded((prev) => !prev)}
          className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg border border-[#E5DED1] bg-[#FAF5EC] hover:bg-[#F3EFE5] text-[#292720] font-medium transition-colors cursor-pointer"
        >
          <span>{expanded ? 'Compact' : 'Expand'}</span>
          {expanded ? <ChevronUp className="h-3.5 w-3.5" /> : <ChevronDown className="h-3.5 w-3.5" />}
        </button>
      </div>

      {/* Compact preview when collapsed */}
      {!expanded && quickText && (
        <p className="mt-2 text-[#777064] line-clamp-2 leading-relaxed">{quickText}</p>
      )}

      {error && (
        <div className="mt-2.5 px-3 py-2 rounded-xl bg-[#FEF2F2] border border-[#FECACA] text-[#B91C1C]">
          {error}
        </div>
      )}

      {/* Expanded Content */}
      {expanded && (
        <div className="mt-3 pt-3 border-t border-[#E5DED1] space-y-3">
          {/* LEVEL 1: QUICK */}
          {activeTab === 'quick' && (
            <div className="space-y-2.5">
              {quickText ? (
                <p className="text-[#292720] leading-relaxed whitespace-pre-line">{quickText}</p>
              ) : (
                <p className="text-[#777064]">Generate a grounded 100–150 word quick summary for this document.</p>
              )}
              <div className="flex flex-wrap items-center gap-2">
                <Button
                  size="sm"
                  variant={summary?.quick ? 'secondary' : 'primary'}
                  disabled={loadingLevel === 'quick'}
                  onClick={() => generate('quick', { force: Boolean(summary?.quick) })}
                  className="h-7 text-xs gap-1.5 rounded-lg"
                >
                  {loadingLevel === 'quick' ? (
                    <Loader2 className="h-3 w-3 animate-spin" />
                  ) : (
                    <RefreshCw className="h-3 w-3" />
                  )}
                  <span>{summary?.quick ? 'Regenerate Quick Summary' : 'Generate Quick Summary'}</span>
                </Button>
                {summary?.quick && (
                  <span className="text-[11px] text-[#777064]">
                    Cached · {summary.quick.provider} ({summary.quick.model})
                  </span>
                )}
              </div>
            </div>
          )}

          {/* LEVEL 2: DETAILED */}
          {activeTab === 'detailed' && (
            <div className="space-y-2.5">
              {detailedText ? (
                <div className="max-h-72 overflow-y-auto pr-1 text-[#292720] leading-relaxed whitespace-pre-line">
                  {detailedText}
                </div>
              ) : (
                <p className="text-[#777064]">
                  Generate a structured 400–700 word overview built hierarchically from extracted sections.
                </p>
              )}
              <div className="flex flex-wrap items-center gap-2">
                <Button
                  size="sm"
                  variant={detailedText ? 'secondary' : 'primary'}
                  disabled={loadingLevel === 'detailed'}
                  onClick={() => generate('detailed', { force: Boolean(detailedText) })}
                  className="h-7 text-xs gap-1.5 rounded-lg"
                >
                  {loadingLevel === 'detailed' ? (
                    <Loader2 className="h-3 w-3 animate-spin" />
                  ) : (
                    <Sparkles className="h-3 w-3" />
                  )}
                  <span>{detailedText ? 'Regenerate Detailed Overview' : 'Generate Detailed Overview'}</span>
                </Button>
                {summary?.detailed && (
                  <span className="text-[11px] text-[#777064]">
                    Cached · {summary.detailed.provider} ({summary.detailed.model})
                  </span>
                )}
              </div>
            </div>
          )}

          {/* LEVEL 3: CHAPTERS */}
          {activeTab === 'chapters' && (
            <div className="space-y-3">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="text-[#777064]">
                  {chapters.length > 0
                    ? `${chapters.length} of ${detectedChapters.length || chapters.length} chapters summarized`
                    : 'Detect real chapters from extracted PDF headings and summarize them in grounded batches.'}
                </span>
                <Button
                  size="sm"
                  variant="primary"
                  disabled={loadingLevel === 'chapters'}
                  onClick={() => generate('chapters')}
                  className="h-7 text-xs gap-1.5 rounded-lg"
                >
                  {loadingLevel === 'chapters' ? (
                    <Loader2 className="h-3 w-3 animate-spin" />
                  ) : (
                    <BookOpen className="h-3 w-3" />
                  )}
                  <span>
                    {chapters.length === 0
                      ? 'Generate Chapter Summaries'
                      : remainingChapters > 0
                        ? `Summarize Next Batch (${remainingChapters} left)`
                        : 'Check / Complete Chapters'}
                  </span>
                </Button>
              </div>

              {chapters.length > 0 && (
                <div className="max-h-80 overflow-y-auto space-y-2.5 pr-1">
                  {chapters.map((ch) => (
                    <div
                      key={ch.index}
                      className="p-3 rounded-xl bg-[#FAF5EC] border border-[#E5DED1] space-y-2"
                    >
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <span className="font-bold text-[#292720]">{ch.title}</span>
                        <button
                          type="button"
                          onClick={() => onJumpToPage?.(ch.startPage)}
                          className="px-2 py-0.5 rounded-full bg-[#FFFCF5] border border-[#E5DED1] text-[11px] font-semibold text-[#9C7D47] hover:bg-[#F3EFE5] cursor-pointer"
                        >
                          pp. {ch.startPage}–{ch.endPage}
                        </button>
                      </div>
                      <p className="text-[#292720] leading-relaxed">{ch.summary}</p>
                      {ch.definitions.length > 0 && (
                        <div className="text-[11px] text-[#777064]">
                          <span className="font-semibold text-[#292720]">Definitions: </span>
                          {ch.definitions.join(' · ')}
                        </div>
                      )}
                      {ch.formulas.length > 0 && (
                        <div className="flex flex-wrap gap-1.5">
                          {ch.formulas.map((f, i) => (
                            <code
                              key={i}
                              className="px-2 py-0.5 rounded bg-[#FFFCF5] border border-[#E5DED1] text-[11px] text-[#292720]"
                            >
                              {f}
                            </code>
                          ))}
                        </div>
                      )}
                    </div>
                  ))}
                </div>
              )}
            </div>
          )}

          {/* LEVEL 4: TOPICS */}
          {activeTab === 'topics' && (
            <div className="space-y-3">
              <form
                onSubmit={(e) => {
                  e.preventDefault()
                  if (topicInput.trim().length >= 2) {
                    void generate('topics', { topic: topicInput.trim() })
                  }
                }}
                className="flex flex-wrap sm:flex-nowrap items-center gap-2"
              >
                <div className="relative flex-1 min-w-[180px]">
                  <Search className="h-3.5 w-3.5 text-[#777064] absolute left-2.5 top-1/2 -translate-y-1/2" />
                  <input
                    type="text"
                    value={topicInput}
                    onChange={(e) => setTopicInput(e.target.value)}
                    placeholder="Explore any topic (e.g., Laplace Transform, Matrices)..."
                    className="w-full h-8 pl-8 pr-3 rounded-lg border border-[#E5DED1] bg-[#FAF5EC] text-xs text-[#292720] placeholder:text-[#777064] focus:outline-none focus:border-[#9C7D47]"
                  />
                </div>
                <Button
                  type="submit"
                  size="sm"
                  variant="primary"
                  disabled={loadingLevel === 'topics' || topicInput.trim().length < 2}
                  className="h-8 text-xs gap-1.5 rounded-lg"
                >
                  {loadingLevel === 'topics' ? (
                    <Loader2 className="h-3 w-3 animate-spin" />
                  ) : (
                    <Sparkles className="h-3 w-3" />
                  )}
                  <span>Explain Topic</span>
                </Button>
              </form>

              {summary?.suggestedTopics && summary.suggestedTopics.length > 0 && (
                <div className="flex flex-wrap items-center gap-1.5">
                  <span className="text-[11px] text-[#777064]">Suggested:</span>
                  {summary.suggestedTopics.slice(0, 8).map((t) => (
                    <button
                      key={t}
                      type="button"
                      onClick={() => {
                        setTopicInput(t)
                        void generate('topics', { topic: t })
                      }}
                      className="px-2 py-0.5 rounded-full bg-[#FAF5EC] hover:bg-[#F3EFE5] border border-[#E5DED1] text-[11px] text-[#292720] font-medium cursor-pointer"
                    >
                      {t}
                    </button>
                  ))}
                </div>
              )}

              {activeTopic && (
                <div className="p-3 rounded-xl bg-[#FAF5EC] border border-[#E5DED1] space-y-2 max-h-80 overflow-y-auto">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <span className="font-bold text-[#292720]">{activeTopic.topic}</span>
                    {activeTopic.pageRefs.length > 0 && (
                      <div className="flex flex-wrap items-center gap-1">
                        {activeTopic.pageRefs.map((p) => (
                          <button
                            key={p}
                            type="button"
                            onClick={() => onJumpToPage?.(p)}
                            className="px-1.5 py-0.5 rounded bg-[#FFFCF5] border border-[#E5DED1] text-[10px] font-semibold text-[#9C7D47] hover:bg-[#F3EFE5] cursor-pointer"
                          >
                            p. {p}
                          </button>
                        ))}
                      </div>
                    )}
                  </div>
                  <p className="text-[#292720] leading-relaxed whitespace-pre-line">{activeTopic.explanation}</p>
                  {activeTopic.definitions.length > 0 && (
                    <div className="text-[11px] text-[#777064]">
                      <span className="font-semibold text-[#292720]">Definitions: </span>
                      {activeTopic.definitions.join(' · ')}
                    </div>
                  )}
                  {activeTopic.formulas.length > 0 && (
                    <div className="flex flex-wrap gap-1.5">
                      {activeTopic.formulas.map((f, i) => (
                        <code
                          key={i}
                          className="px-2 py-0.5 rounded bg-[#FFFCF5] border border-[#E5DED1] text-[11px] text-[#292720]"
                        >
                          {f}
                        </code>
                      ))}
                    </div>
                  )}
                  {activeTopic.examples.length > 0 && (
                    <div className="text-[11px] text-[#777064]">
                      <span className="font-semibold text-[#292720]">Examples: </span>
                      {activeTopic.examples.join(' · ')}
                    </div>
                  )}
                </div>
              )}
            </div>
          )}
        </div>
      )}
    </div>
  )
}
