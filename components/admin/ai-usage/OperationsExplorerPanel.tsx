'use client'

import React, { useCallback, useEffect, useState } from 'react'
import { ChevronDown, ChevronRight, GitBranch, Search } from 'lucide-react'
import type { FallbackChainRecord } from '@/lib/admin/ai-command-center-core'
import { formatCompactTokens, formatFeatureLabel, formatShortTime, formatUsd } from './formatters'

interface OperationsExplorerPanelProps {
  range: string
  providerFilter: string
  featureFilter: string
  refreshToken: number
}

export function OperationsExplorerPanel({
  range,
  providerFilter,
  featureFilter,
  refreshToken,
}: OperationsExplorerPanelProps) {
  const [search, setSearch] = useState('')
  const [statusFilter, setStatusFilter] = useState('all')
  const [fallbacksOnly, setFallbacksOnly] = useState(false)
  const [page, setPage] = useState(1)
  const [loading, setLoading] = useState(false)
  const [ops, setOps] = useState<FallbackChainRecord[]>([])
  const [total, setTotal] = useState(0)
  const [totalPages, setTotalPages] = useState(1)
  const [expandedId, setExpandedId] = useState<string | null>(null)

  const loadOps = useCallback(async () => {
    setLoading(true)
    try {
      const qs = new URLSearchParams({
        range,
        provider: providerFilter,
        feature: featureFilter,
        status: statusFilter,
        fallbacksOnly: String(fallbacksOnly),
        page: String(page),
        limit: '25',
      })
      if (search.trim()) qs.set('search', search.trim())
      const res = await fetch(`/api/admin/ai-usage/operations?${qs.toString()}`)
      if (res.ok) {
        const json = await res.json()
        setOps(json.operations || [])
        setTotal(json.total || 0)
        setTotalPages(json.totalPages || 1)
      }
    } catch {}
    finally {
      setLoading(false)
    }
  }, [range, providerFilter, featureFilter, statusFilter, fallbacksOnly, page, search])

  useEffect(() => {
    const t = setTimeout(() => {
      void loadOps()
    }, 180)
    return () => clearTimeout(t)
  }, [loadOps, refreshToken])

  return (
    <div className="bg-[#FFFCF5] border border-[#E5DED1] rounded-2xl p-5 shadow-2xs space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-3 border-b border-[#E5DED1] pb-3">
        <div>
          <h3 className="text-xs font-bold uppercase tracking-wider text-[#292720] flex items-center gap-2">
            <GitBranch className="h-4 w-4 text-[#9C7D47]" />
            Operation Explorer & Attempt Timelines ({total})
          </h3>
          <p className="text-[10px] text-[#777064] mt-0.5">
            Click any operation to inspect every attempt, retry, failure reason, and fallback cost.
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2 text-xs">
          <div className="relative">
            <Search className="h-3.5 w-3.5 text-[#777064] absolute left-2.5 top-2" />
            <input
              type="text"
              value={search}
              onChange={(e) => {
                setSearch(e.target.value)
                setPage(1)
              }}
              placeholder="Search ID, model, error..."
              className="pl-8 pr-2.5 py-1.5 rounded-xl border border-[#E5DED1] bg-[#FAF6EE] text-xs w-48"
            />
          </div>
          <select
            value={statusFilter}
            onChange={(e) => {
              setStatusFilter(e.target.value)
              setPage(1)
            }}
            className="rounded-xl border border-[#E5DED1] bg-[#FAF6EE] px-2.5 py-1.5 font-semibold"
          >
            <option value="all">All Status</option>
            <option value="completed">Completed</option>
            <option value="failed">Failed</option>
            <option value="active">Active</option>
          </select>
          <label className="inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-xl border border-[#E5DED1] bg-[#FAF6EE] cursor-pointer">
            <input
              type="checkbox"
              checked={fallbacksOnly}
              onChange={(e) => {
                setFallbacksOnly(e.target.checked)
                setPage(1)
              }}
            />
            <span className="font-semibold">Fallbacks/Retries</span>
          </label>
        </div>
      </div>

      {loading && ops.length === 0 ? (
        <div className="py-8 text-center text-xs text-[#777064]">Loading operation timelines...</div>
      ) : ops.length === 0 ? (
        <div className="py-8 text-center text-xs text-[#777064]">No matching AI operations found.</div>
      ) : (
        <div className="space-y-2">
          {ops.map((op) => {
            const expanded = expandedId === op.requestId
            return (
              <div key={op.requestId} className="rounded-xl border border-[#E5DED1] bg-[#FAF6EE] overflow-hidden">
                <button
                  type="button"
                  onClick={() => setExpandedId(expanded ? null : op.requestId)}
                  className="w-full p-3 text-left flex flex-wrap items-center justify-between gap-2 hover:bg-[#F4EEE1] transition-colors cursor-pointer"
                >
                  <div className="flex items-center gap-2 min-w-0">
                    {expanded ? (
                      <ChevronDown className="h-3.5 w-3.5 text-[#9C7D47] shrink-0" />
                    ) : (
                      <ChevronRight className="h-3.5 w-3.5 text-[#777064] shrink-0" />
                    )}
                    <div className="min-w-0">
                      <div className="text-xs font-bold text-[#292720] truncate">
                        {formatFeatureLabel(op.feature)}{' '}
                        <span className="font-mono text-[10px] text-[#777064]">
                          {op.finalModel}
                        </span>
                      </div>
                      <div className="text-[10px] text-[#777064] truncate">
                        {op.requestId.slice(0, 12)}… • {formatShortTime(op.startedAt)}
                        {op.hadFallback ? ` • Fallback: ${op.originalProvider} → ${op.finalProvider}` : ''}
                      </div>
                    </div>
                  </div>
                  <div className="flex items-center gap-2 text-[10px] shrink-0">
                    <span className="text-[#5A5448]">{op.attemptCount}x</span>
                    <span className="font-semibold text-[#292720]">
                      {formatCompactTokens(op.totalTokens)} tok
                    </span>
                    <span className="text-[#777064]">
                      {op.totalDurationMs != null ? `${op.totalDurationMs}ms` : '—'}
                    </span>
                    <span className="font-bold text-[#9C7D47]">{formatUsd(op.totalCostUsd)}</span>
                    <span
                      className={`px-2 py-0.5 rounded-full font-bold uppercase ${
                        op.finalStatus === 'completed'
                          ? 'bg-emerald-100 text-emerald-700'
                          : op.finalStatus === 'active'
                            ? 'bg-amber-100 text-amber-800'
                            : 'bg-red-100 text-red-700'
                      }`}
                    >
                      {op.finalStatus}
                    </span>
                  </div>
                </button>

                {expanded && (
                  <div className="border-t border-[#E5DED1] bg-[#FFFCF5] p-3 space-y-2">
                    {op.attempts.map((a) => (
                      <div
                        key={a.id}
                        className="p-2.5 rounded-lg border border-[#EFE9DD] bg-[#FAF6EE] flex flex-wrap items-center justify-between gap-2 text-[10px]"
                      >
                        <div>
                          <span className="font-bold text-[#292720]">
                            Attempt #{a.attemptNumber}: {a.provider.toUpperCase()} / {a.actualModel}
                          </span>
                          {a.isFallback && (
                            <span className="ml-2 px-1.5 py-0.5 rounded bg-amber-100 text-amber-800 font-bold">
                              FALLBACK
                            </span>
                          )}
                          {a.errorSummary && (
                            <div className="text-red-700 mt-0.5">
                              [{a.httpStatus ?? a.errorCode ?? 'ERR'}] {a.errorSummary}
                            </div>
                          )}
                        </div>
                        <div className="flex items-center gap-3 text-[#5A5448]">
                          <span>In: {a.inputTokens ?? '—'}</span>
                          <span>Out: {a.outputTokens ?? '—'}</span>
                          <span>Emb: {a.embeddingTokens ?? '—'}</span>
                          <span>{a.durationMs != null ? `${a.durationMs}ms` : '—'}</span>
                          <span className="font-bold text-[#292720] uppercase">{a.requestStatus}</span>
                        </div>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            )
          })}
        </div>
      )}

      {totalPages > 1 && (
        <div className="flex items-center justify-between text-xs pt-2 border-t border-[#E5DED1]">
          <span className="text-[#777064]">
            Page {page} of {totalPages}
          </span>
          <div className="flex gap-2">
            <button
              type="button"
              disabled={page <= 1}
              onClick={() => setPage((p) => Math.max(1, p - 1))}
              className="px-3 py-1 rounded-lg border border-[#E5DED1] bg-[#FAF6EE] disabled:opacity-40 cursor-pointer"
            >
              Prev
            </button>
            <button
              type="button"
              disabled={page >= totalPages}
              onClick={() => setPage((p) => Math.min(totalPages, p + 1))}
              className="px-3 py-1 rounded-lg border border-[#E5DED1] bg-[#FAF6EE] disabled:opacity-40 cursor-pointer"
            >
              Next
            </button>
          </div>
        </div>
      )}
    </div>
  )
}
