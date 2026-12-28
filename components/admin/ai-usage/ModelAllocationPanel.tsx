'use client'

import React, { useCallback, useEffect, useMemo, useState } from 'react'
import {
  AlertTriangle,
  Bot,
  CalendarClock,
  CheckCircle2,
  Database,
  Save,
  Search,
  Settings2,
} from 'lucide-react'
import type {
  AgentUsageRow,
  BillingPeriodInfo,
  ModelUsageRow,
} from '@/lib/admin/model-allocation-core'
import { formatCompactTokens, formatFeatureLabel, formatInr, formatShortTime, formatUsd } from './formatters'

interface ModelAllocationPanelProps {
  range: string
  providerFilter: string
  featureFilter: string
  showInr: boolean
  refreshToken: number
  onUpdated: () => void
}

interface AllocationApiResponse {
  migration25Pending: boolean
  billingPeriod: BillingPeriodInfo
  syncedAt: string
  summary: {
    totalAllocatedTokens: number | null
    totalConsumedTokens: number
    remainingAllocatedTokens: number | null
    totalInputTokens: number
    totalOutputTokens: number
    estimatedCostUsd: number
    estimatedCostInr: number
    totalSuccessRequests: number
    totalFailedRequests: number
    unreportedEventsCount: number
  }
  models: ModelUsageRow[]
  agents: AgentUsageRow[]
}

function getLevelBadge(level: ModelUsageRow['alertLevel']) {
  switch (level) {
    case 'exceeded_100':
      return { text: 'Exceeded (100%+)', cls: 'bg-red-100 text-red-700 border-red-200' }
    case 'threshold_90':
      return { text: 'Critical (≥90%)', cls: 'bg-red-50 text-red-700 border-red-200' }
    case 'threshold_75':
      return { text: 'Warning (≥75%)', cls: 'bg-amber-100 text-amber-800 border-amber-300' }
    case 'threshold_50':
      return { text: 'Notice (≥50%)', cls: 'bg-yellow-50 text-yellow-800 border-yellow-200' }
    case 'healthy':
      return { text: 'Healthy', cls: 'bg-emerald-50 text-emerald-700 border-emerald-200' }
    default:
      return { text: 'Allocation not configured', cls: 'bg-[#FAF6EE] text-[#777064] border-[#E5DED1]' }
  }
}

export function ModelAllocationPanel({
  range,
  providerFilter,
  featureFilter,
  showInr,
  refreshToken,
  onUpdated,
}: ModelAllocationPanelProps) {
  const [data, setData] = useState<AllocationApiResponse | null>(null)
  const [loading, setLoading] = useState(false)
  const [search, setSearch] = useState('')
  const [sortBy, setSortBy] = useState<'tokens' | 'cost' | 'requests' | 'remaining'>('tokens')
  const [editingModel, setEditingModel] = useState<ModelUsageRow | null>(null)
  const [monthlyLimitInput, setMonthlyLimitInput] = useState('')
  const [dailyLimitInput, setDailyLimitInput] = useState('')
  const [thresholdsInput, setThresholdsInput] = useState('50, 75, 90, 100')
  const [hardLimit, setHardLimit] = useState(false)
  const [saving, setSaving] = useState(false)
  const [feedback, setFeedback] = useState<{ type: 'ok' | 'err'; text: string } | null>(null)

  const loadData = useCallback(async () => {
    setLoading(true)
    try {
      const res = await fetch(`/api/admin/ai-usage/model-allocations?range=${encodeURIComponent(range)}`)
      if (res.ok) {
        setData((await res.json()) as AllocationApiResponse)
      }
    } catch {}
    finally {
      setLoading(false)
    }
  }, [range])

  useEffect(() => {
    const t = setTimeout(() => {
      void loadData()
    }, 0)
    return () => clearTimeout(t)
  }, [loadData, refreshToken])

  const openEditor = (m: ModelUsageRow) => {
    setEditingModel(m)
    setMonthlyLimitInput(m.monthlyAllocatedTokens != null ? String(m.monthlyAllocatedTokens) : '')
    setDailyLimitInput(m.dailyAllocatedTokens != null ? String(m.dailyAllocatedTokens) : '')
    setThresholdsInput(m.alertThresholds.join(', '))
    setHardLimit(m.hardLimitEnabled)
    setFeedback(null)
  }

  const handleSaveAllocation = async () => {
    if (!editingModel) return
    setSaving(true)
    setFeedback(null)
    try {
      const parseNullable = (v: string) => {
        const t = v.trim()
        if (!t) return null
        const n = Number(t)
        return Number.isFinite(n) && n >= 0 ? Math.round(n) : null
      }
      const thresholds = thresholdsInput
        .split(',')
        .map((s) => Math.round(Number(s.trim())))
        .filter((n) => Number.isFinite(n) && n > 0 && n <= 200)

      const res = await fetch('/api/admin/ai-usage/model-allocations', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          provider: editingModel.provider,
          modelId: editingModel.modelId,
          monthlyTokenLimit: parseNullable(monthlyLimitInput),
          dailyTokenLimit: parseNullable(dailyLimitInput),
          alertThresholds: thresholds.length > 0 ? thresholds : [50, 75, 90, 100],
          hardLimitEnabled: hardLimit,
        }),
      })
      const json = await res.json().catch(() => ({}))
      if (!res.ok) {
        setFeedback({ type: 'err', text: json.error || 'Failed to save allocation.' })
      } else {
        setFeedback({ type: 'ok', text: `Saved allocation for ${editingModel.modelId}.` })
        setEditingModel(null)
        await loadData()
        onUpdated()
      }
    } catch {
      setFeedback({ type: 'err', text: 'Network error while saving model allocation.' })
    } finally {
      setSaving(false)
    }
  }

  const filteredModels = useMemo(() => {
    const list = data?.models || []
    const q = search.trim().toLowerCase()
    return list
      .filter((m) => {
        if (providerFilter !== 'all' && m.provider !== providerFilter) return false
        if (featureFilter !== 'all' && !m.features.includes(featureFilter)) return false
        if (q) {
          return (
            m.modelId.toLowerCase().includes(q) ||
            m.provider.toLowerCase().includes(q) ||
            m.features.some((f) => f.toLowerCase().includes(q))
          )
        }
        return true
      })
      .sort((a, b) => {
        if (sortBy === 'cost') return b.estimatedCostUsd - a.estimatedCostUsd
        if (sortBy === 'requests') return b.totalRequests - a.totalRequests
        if (sortBy === 'remaining') {
          return (a.remainingMonthlyTokens ?? Number.MAX_SAFE_INTEGER) - (b.remainingMonthlyTokens ?? Number.MAX_SAFE_INTEGER)
        }
        return b.totalTokens - a.totalTokens || b.totalRequests - a.totalRequests
      })
  }, [data?.models, providerFilter, featureFilter, search, sortBy])

  if (!data && loading) {
    return (
      <div className="bg-[#FFFCF5] border border-[#E5DED1] rounded-2xl p-8 text-center text-xs text-[#777064]">
        Loading real-time model token allocations & agent consumption...
      </div>
    )
  }

  if (!data) return null

  const s = data.summary

  return (
    <div className="space-y-5">
      {/* Billing Period & Migration Notice */}
      <div className="bg-[#FFFCF5] border border-[#E5DED1] rounded-2xl p-4 shadow-2xs flex flex-wrap items-center justify-between gap-3 text-xs">
        <div className="flex items-center gap-2 text-[#292720] font-semibold">
          <CalendarClock className="h-4 w-4 text-[#9C7D47]" />
          <span>
            Billing Cycle: <strong>{data.billingPeriod.currentMonthKey}</strong> • Next Monthly Reset:{' '}
            <strong>{data.billingPeriod.nextResetLabel}</strong> ({data.billingPeriod.daysUntilReset}d remaining)
          </span>
        </div>
        <span className="text-[10px] text-[#777064]">
          Last synced: {formatShortTime(data.syncedAt)} • Historical records are never deleted on reset
        </span>
      </div>

      {data.migration25Pending && (
        <div className="p-3 rounded-xl bg-amber-50 border border-amber-200 text-xs text-amber-900 flex items-center gap-2">
          <Database className="h-4 w-4 shrink-0" />
          <span>
            Apply <code>supabase/migrations/25_model_token_allocations_and_agents.sql</code> in Supabase SQL Editor to persist per-model token allocations and custom alert thresholds.
          </span>
        </div>
      )}

      {feedback && (
        <div
          className={`p-3 rounded-xl border text-xs flex items-center gap-2 ${
            feedback.type === 'ok'
              ? 'bg-emerald-50 border-emerald-200 text-emerald-800'
              : 'bg-red-50 border-red-200 text-red-700'
          }`}
        >
          {feedback.type === 'ok' ? <CheckCircle2 className="h-4 w-4" /> : <AlertTriangle className="h-4 w-4" />}
          <span>{feedback.text}</span>
        </div>
      )}

      {/* 8 Overview Cards */}
      <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
        {[
          {
            label: 'Total Tokens Allocated',
            value: s.totalAllocatedTokens !== null ? formatCompactTokens(s.totalAllocatedTokens) : 'Not configured',
            sub: 'Sum of internal model budgets',
          },
          {
            label: 'Total Tokens Consumed',
            value: formatCompactTokens(s.totalConsumedTokens),
            sub: `${s.unreportedEventsCount} unreported event(s)`,
          },
          {
            label: 'Remaining Allocated',
            value: s.remainingAllocatedTokens !== null ? formatCompactTokens(s.remainingAllocatedTokens) : '—',
            sub: 'Allocated − Actual Consumed',
          },
          {
            label: 'Total Input Tokens',
            value: formatCompactTokens(s.totalInputTokens),
            sub: 'Provider-reported input',
          },
          {
            label: 'Total Output Tokens',
            value: formatCompactTokens(s.totalOutputTokens),
            sub: 'Provider-reported output',
          },
          {
            label: 'Est. Expenditure',
            value: showInr ? formatInr(s.estimatedCostInr) : formatUsd(s.estimatedCostUsd),
            sub: showInr ? formatUsd(s.estimatedCostUsd) : formatInr(s.estimatedCostInr),
          },
          {
            label: 'Successful Requests',
            value: s.totalSuccessRequests.toLocaleString(),
            sub: 'Completed provider calls',
          },
          {
            label: 'Failed Requests',
            value: s.totalFailedRequests.toLocaleString(),
            sub: 'Tracked separately',
          },
        ].map((card) => (
          <div key={card.label} className="bg-[#FFFCF5] border border-[#E5DED1] rounded-2xl p-4 shadow-2xs">
            <div className="text-[10px] font-bold uppercase tracking-wider text-[#777064]">{card.label}</div>
            <div className="text-lg font-extrabold text-[#292720] mt-1">{card.value}</div>
            <div className="text-[10px] text-[#777064]">{card.sub}</div>
          </div>
        ))}
      </div>

      {/* Inline Allocation Editor Modal/Card */}
      {editingModel && (
        <div className="bg-[#FAF6EE] border border-[#9C7D47]/50 rounded-2xl p-4 space-y-3">
          <div className="flex items-center justify-between">
            <div className="text-xs font-extrabold text-[#292720]">
              Configure Token Allocation: <span className="font-mono text-[#9C7D47]">{editingModel.provider}/{editingModel.modelId}</span>
            </div>
            <button
              type="button"
              onClick={() => setEditingModel(null)}
              className="text-[11px] font-semibold text-[#777064] hover:text-[#292720] cursor-pointer"
            >
              Cancel
            </button>
          </div>
          <div className="grid grid-cols-1 sm:grid-cols-4 gap-3 text-xs">
            <label className="space-y-1">
              <span className="font-bold text-[#5A5448]">Monthly Token Limit</span>
              <input
                type="number"
                min={0}
                placeholder="Leave blank = unconfigured"
                value={monthlyLimitInput}
                onChange={(e) => setMonthlyLimitInput(e.target.value)}
                className="w-full rounded-xl border border-[#E5DED1] bg-[#FFFCF5] px-2.5 py-1.5"
              />
            </label>
            <label className="space-y-1">
              <span className="font-bold text-[#5A5448]">Daily Token Limit</span>
              <input
                type="number"
                min={0}
                placeholder="Optional"
                value={dailyLimitInput}
                onChange={(e) => setDailyLimitInput(e.target.value)}
                className="w-full rounded-xl border border-[#E5DED1] bg-[#FFFCF5] px-2.5 py-1.5"
              />
            </label>
            <label className="space-y-1">
              <span className="font-bold text-[#5A5448]">Alert Thresholds (%)</span>
              <input
                type="text"
                value={thresholdsInput}
                onChange={(e) => setThresholdsInput(e.target.value)}
                className="w-full rounded-xl border border-[#E5DED1] bg-[#FFFCF5] px-2.5 py-1.5"
              />
            </label>
            <label className="flex items-center gap-2 pt-5 cursor-pointer">
              <input
                type="checkbox"
                checked={hardLimit}
                onChange={(e) => setHardLimit(e.target.checked)}
              />
              <span className="font-semibold text-[#292720]">Enforce hard budget cap</span>
            </label>
          </div>
          <div className="flex justify-end">
            <button
              type="button"
              disabled={saving}
              onClick={() => void handleSaveAllocation()}
              className="inline-flex items-center gap-1.5 px-4 py-2 rounded-xl bg-[#9C7D47] hover:bg-[#856837] text-white text-xs font-bold disabled:opacity-50 cursor-pointer"
            >
              <Save className="h-3.5 w-3.5" />
              {saving ? 'Saving...' : 'Save Model Allocation'}
            </button>
          </div>
        </div>
      )}

      {/* Model-Wise Usage Table */}
      <div className="bg-[#FFFCF5] border border-[#E5DED1] rounded-2xl p-5 shadow-2xs space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-3 border-b border-[#E5DED1] pb-3">
          <h3 className="text-xs font-bold uppercase tracking-wider text-[#292720]">
            Model-Wise Token Usage & Allocations ({filteredModels.length})
          </h3>
          <div className="flex flex-wrap items-center gap-2 text-xs">
            <div className="relative">
              <Search className="h-3.5 w-3.5 text-[#777064] absolute left-2.5 top-2" />
              <input
                type="text"
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                placeholder="Search model or feature..."
                className="pl-8 pr-2.5 py-1.5 rounded-xl border border-[#E5DED1] bg-[#FAF6EE] text-xs w-48"
              />
            </div>
            <select
              value={sortBy}
              onChange={(e) => setSortBy(e.target.value as typeof sortBy)}
              className="rounded-xl border border-[#E5DED1] bg-[#FAF6EE] px-2.5 py-1.5 font-semibold"
            >
              <option value="tokens">Sort: Total Tokens</option>
              <option value="cost">Sort: Est. Cost</option>
              <option value="requests">Sort: Requests</option>
              <option value="remaining">Sort: Lowest Remaining</option>
            </select>
          </div>
        </div>

        <div className="overflow-x-auto">
          <table className="w-full text-xs text-left">
            <thead>
              <tr className="border-b border-[#E5DED1] text-[10px] uppercase text-[#777064]">
                <th className="py-2 pr-2">Provider</th>
                <th className="py-2 px-2">Model</th>
                <th className="py-2 px-2">Feature(s)</th>
                <th className="py-2 px-2 text-right">OK / Fail</th>
                <th className="py-2 px-2 text-right">Input</th>
                <th className="py-2 px-2 text-right">Output</th>
                <th className="py-2 px-2 text-right">Total</th>
                <th className="py-2 px-2 text-right">Allocated</th>
                <th className="py-2 px-2 text-right">Remaining</th>
                <th className="py-2 px-2 text-right">Cost</th>
                <th className="py-2 px-2">Status</th>
                <th className="py-2 pl-2 text-right">Budget</th>
              </tr>
            </thead>
            <tbody>
              {filteredModels.map((m) => {
                const badge = getLevelBadge(m.alertLevel)
                return (
                  <tr key={m.key} className="border-b border-[#EFE9DD] hover:bg-[#FAF6EE]/60">
                    <td className="py-2.5 pr-2 font-bold uppercase text-[#5A5448]">{m.provider}</td>
                    <td className="py-2.5 px-2">
                      <div className="font-mono font-semibold text-[#292720]">{m.modelId}</div>
                      {m.usageStatus === 'unavailable' && (
                        <span className="text-[9px] text-amber-800 font-semibold">Usage unavailable</span>
                      )}
                      {m.usageStatus === 'partial' && (
                        <span className="text-[9px] text-[#777064]">{m.unreportedEvents} unreported</span>
                      )}
                    </td>
                    <td className="py-2.5 px-2 text-[10px] text-[#777064] max-w-[160px] truncate">
                      {m.features.length > 0 ? m.features.map(formatFeatureLabel).join(', ') : '—'}
                    </td>
                    <td className="py-2.5 px-2 text-right whitespace-nowrap">
                      <span className="text-emerald-700 font-semibold">{m.successCount}</span>
                      {' / '}
                      <span className="text-red-600 font-semibold">{m.failedCount}</span>
                    </td>
                    <td className="py-2.5 px-2 text-right">{formatCompactTokens(m.inputTokens)}</td>
                    <td className="py-2.5 px-2 text-right">{formatCompactTokens(m.outputTokens)}</td>
                    <td className="py-2.5 px-2 text-right font-bold text-[#292720]">
                      {m.usageStatus === 'unavailable' ? 'N/A' : formatCompactTokens(m.totalTokens)}
                    </td>
                    <td className="py-2.5 px-2 text-right">
                      {m.monthlyAllocatedTokens !== null ? formatCompactTokens(m.monthlyAllocatedTokens) : '—'}
                    </td>
                    <td className={`py-2.5 px-2 text-right font-semibold ${m.remainingMonthlyTokens !== null && m.remainingMonthlyTokens < 0 ? 'text-red-700' : ''}`}>
                      {m.remainingMonthlyTokens !== null ? formatCompactTokens(m.remainingMonthlyTokens) : '—'}
                    </td>
                    <td className="py-2.5 px-2 text-right font-bold text-[#9C7D47] whitespace-nowrap">
                      {showInr ? formatInr(m.estimatedCostInr) : formatUsd(m.estimatedCostUsd)}
                    </td>
                    <td className="py-2.5 px-2">
                      <span className={`px-2 py-0.5 rounded-full text-[9px] font-bold uppercase border whitespace-nowrap ${badge.cls}`}>
                        {badge.text}
                      </span>
                    </td>
                    <td className="py-2.5 pl-2 text-right">
                      <button
                        type="button"
                        onClick={() => openEditor(m)}
                        className="inline-flex items-center gap-1 px-2 py-1 rounded-lg border border-[#E5DED1] bg-[#FAF6EE] hover:border-[#9C7D47] text-[10px] font-bold cursor-pointer"
                      >
                        <Settings2 className="h-3 w-3 text-[#9C7D47]" /> Edit
                      </button>
                    </td>
                  </tr>
                )
              })}
            </tbody>
          </table>
        </div>
      </div>

      {/* Agent-Level Consumption Table */}
      <div className="bg-[#FFFCF5] border border-[#E5DED1] rounded-2xl p-5 shadow-2xs space-y-3">
        <div className="flex items-center justify-between border-b border-[#E5DED1] pb-2.5">
          <h3 className="text-xs font-bold uppercase tracking-wider text-[#292720] flex items-center gap-2">
            <Bot className="h-4 w-4 text-[#9C7D47]" />
            Agent-Level Consumption & Cost Attribution ({data.agents.length})
          </h3>
          <span className="text-[10px] text-[#777064]">
            Distinguishes every internal AI agent sharing the same underlying model
          </span>
        </div>

        <div className="overflow-x-auto">
          <table className="w-full text-xs text-left">
            <thead>
              <tr className="border-b border-[#E5DED1] text-[10px] uppercase text-[#777064]">
                <th className="py-2 pr-2">Agent</th>
                <th className="py-2 px-2">Models Used</th>
                <th className="py-2 px-2 text-right">Requests</th>
                <th className="py-2 px-2 text-right">Input</th>
                <th className="py-2 px-2 text-right">Output</th>
                <th className="py-2 px-2 text-right">Embedding</th>
                <th className="py-2 px-2 text-right">Total Tokens</th>
                <th className="py-2 px-2 text-right">Customers / Docs</th>
                <th className="py-2 pl-2 text-right">Est. Cost</th>
              </tr>
            </thead>
            <tbody>
              {data.agents.map((ag) => (
                <tr key={ag.agentId} className="border-b border-[#EFE9DD]">
                  <td className="py-2.5 pr-2">
                    <div className="font-bold text-[#292720]">{ag.agentName}</div>
                    <div className="text-[9px] font-mono text-[#777064]">{ag.agentId}</div>
                  </td>
                  <td className="py-2.5 px-2 text-[10px] font-mono text-[#5A5448] max-w-[200px] truncate">
                    {ag.models.join(', ')}
                  </td>
                  <td className="py-2.5 px-2 text-right">
                    {ag.totalRequests}{' '}
                    <span className="text-[10px] text-[#777064]">({ag.failedCount} fail)</span>
                  </td>
                  <td className="py-2.5 px-2 text-right">{formatCompactTokens(ag.inputTokens)}</td>
                  <td className="py-2.5 px-2 text-right">{formatCompactTokens(ag.outputTokens)}</td>
                  <td className="py-2.5 px-2 text-right">{formatCompactTokens(ag.embeddingTokens)}</td>
                  <td className="py-2.5 px-2 text-right font-bold text-[#292720]">
                    {formatCompactTokens(ag.totalTokens)}
                    {ag.unreportedEvents > 0 && (
                      <span className="block text-[9px] font-normal text-amber-800">
                        +{ag.unreportedEvents} unreported
                      </span>
                    )}
                  </td>
                  <td className="py-2.5 px-2 text-right text-[#777064]">
                    {ag.uniqueCustomers} / {ag.uniqueDocuments}
                  </td>
                  <td className="py-2.5 pl-2 text-right font-bold text-[#9C7D47] whitespace-nowrap">
                    {showInr ? formatInr(ag.estimatedCostInr) : formatUsd(ag.estimatedCostUsd)}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </div>
    </div>
  )
}
