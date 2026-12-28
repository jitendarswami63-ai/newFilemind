'use client'

import React, { useState } from 'react'
import {
  AlertTriangle,
  AudioWaveform,
  CheckCircle2,
  Coins,
  Database,
  Save,
  Settings2,
} from 'lucide-react'
import type { AiCommandCenterSnapshot } from '@/lib/admin/ai-command-center-data'
import type { TokenBudgetSummary } from '@/lib/admin/ai-command-center-core'
import { formatCompactTokens } from './formatters'

interface TokenBudgetCenterProps {
  data: AiCommandCenterSnapshot['tokenBudgets']
  onUpdated: () => void
}

function getBudgetBadge(status: TokenBudgetSummary['status']) {
  switch (status) {
    case 'exceeded':
      return { label: 'Exceeded', cls: 'bg-red-100 text-red-700 border-red-200', bar: 'bg-red-500' }
    case 'critical':
      return { label: 'Critical', cls: 'bg-red-50 text-red-700 border-red-200', bar: 'bg-red-500' }
    case 'warning':
      return { label: 'Warning', cls: 'bg-amber-100 text-amber-800 border-amber-300', bar: 'bg-amber-500' }
    case 'healthy':
      return { label: 'Healthy', cls: 'bg-emerald-50 text-emerald-700 border-emerald-200', bar: 'bg-emerald-500' }
    default:
      return { label: 'Budget Not Configured', cls: 'bg-[#FAF6EE] text-[#777064] border-[#E5DED1]', bar: 'bg-[#C5A878]' }
  }
}

function BudgetCard({ summary }: { summary: TokenBudgetSummary }) {
  const badge = getBudgetBadge(summary.status)
  const pct = summary.consumptionPct != null ? Math.min(100, Math.max(0, summary.consumptionPct)) : 0

  return (
    <div className="rounded-2xl border border-[#E5DED1] bg-[#FFFCF5] p-4 shadow-2xs space-y-3">
      <div className="flex items-start justify-between gap-2">
        <div className="min-w-0">
          <div className="text-[11px] font-bold uppercase tracking-wider text-[#292720] truncate">
            {summary.label}
          </div>
          <div className="text-[10px] text-[#777064]">
            Period: {summary.period} • Source:{' '}
            {summary.source === 'admin_config'
              ? 'Admin Configured'
              : summary.source === 'subscription_pool'
                ? 'Active Subscription Pool'
                : 'Not Set'}
          </div>
        </div>
        <span className={`px-2 py-0.5 rounded-full text-[9px] font-bold uppercase border shrink-0 ${badge.cls}`}>
          {badge.label}
        </span>
      </div>

      <div className="grid grid-cols-3 gap-2 text-xs">
        <div className="p-2 rounded-xl bg-[#FAF6EE] border border-[#E5DED1]">
          <div className="text-[9px] font-bold uppercase text-[#777064]">Allocated</div>
          <div className="font-extrabold text-[#292720] mt-0.5">
            {summary.allocated !== null ? formatCompactTokens(summary.allocated) : 'Not Set'}
          </div>
        </div>
        <div className="p-2 rounded-xl bg-[#FAF6EE] border border-[#E5DED1]">
          <div className="text-[9px] font-bold uppercase text-[#777064]">Consumed</div>
          <div className="font-extrabold text-[#292720] mt-0.5">
            {formatCompactTokens(summary.consumed)}
          </div>
        </div>
        <div className="p-2 rounded-xl bg-[#FAF6EE] border border-[#E5DED1]">
          <div className="text-[9px] font-bold uppercase text-[#777064]">Remaining</div>
          <div
            className={`font-extrabold mt-0.5 ${
              summary.remaining !== null && summary.remaining < 0
                ? 'text-red-700'
                : 'text-[#292720]'
            }`}
          >
            {summary.remaining !== null ? formatCompactTokens(summary.remaining) : '—'}
          </div>
        </div>
      </div>

      {summary.allocated !== null ? (
        <div className="space-y-1">
          <div className="flex items-center justify-between text-[10px] font-semibold text-[#5A5448]">
            <span>Consumption: {summary.consumptionPct?.toFixed(2)}%</span>
            <span>
              {summary.remaining !== null
                ? summary.remaining >= 0
                  ? `${((100 - (summary.consumptionPct ?? 0)) > 0 ? (100 - (summary.consumptionPct ?? 0)).toFixed(1) : '0.0')}% left`
                  : 'Over budget'
                : ''}
            </span>
          </div>
          <div className="h-2 w-full rounded-full bg-[#EFE9DD] overflow-hidden">
            <div
              className={`h-full rounded-full transition-all duration-300 ${badge.bar}`}
              style={{ width: `${pct}%` }}
            />
          </div>
        </div>
      ) : (
        <div className="text-[10px] text-[#777064] italic">
          No token allocation configured. Set a budget below to track Remaining = Allocated − Consumed.
        </div>
      )}
    </div>
  )
}

export function TokenBudgetCenter({ data, onUpdated }: TokenBudgetCenterProps) {
  const [editing, setEditing] = useState(false)
  const [dailyInput, setDailyInput] = useState(
    data.platformDailyBudget.allocated != null ? String(data.platformDailyBudget.allocated) : ''
  )
  const [monthlyInput, setMonthlyInput] = useState(
    data.platformMonthlyBudget.allocated != null ? String(data.platformMonthlyBudget.allocated) : ''
  )
  const [providerInputs, setProviderInputs] = useState<Record<string, string>>(() => {
    const init: Record<string, string> = {}
    for (const p of data.providerBudgets) {
      init[p.provider] = p.allocated != null ? String(p.allocated) : ''
    }
    return init
  })
  const [saving, setSaving] = useState(false)
  const [msg, setMsg] = useState<{ type: 'ok' | 'err'; text: string } | null>(null)

  const handleSave = async () => {
    setSaving(true)
    setMsg(null)
    try {
      const parseNullable = (v: string): number | null => {
        const clean = v.trim()
        if (!clean) return null
        const n = Number(clean)
        return Number.isFinite(n) && n >= 0 ? Math.round(n) : null
      }

      const providerMonthlyTokenBudgets: Record<string, number | null> = {}
      for (const [k, v] of Object.entries(providerInputs)) {
        providerMonthlyTokenBudgets[k] = parseNullable(v)
      }

      const res = await fetch('/api/admin/ai-usage/budgets', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          platformDailyTokenBudget: parseNullable(dailyInput),
          platformMonthlyTokenBudget: parseNullable(monthlyInput),
          providerMonthlyTokenBudgets,
        }),
      })
      const json = await res.json().catch(() => ({}))
      if (!res.ok) {
        setMsg({ type: 'err', text: json.error || 'Failed to save budgets.' })
      } else {
        setMsg({ type: 'ok', text: 'Token budgets saved and broadcast live.' })
        setEditing(false)
        onUpdated()
      }
    } catch {
      setMsg({ type: 'err', text: 'Network error while saving token budgets.' })
    } finally {
      setSaving(false)
    }
  }

  const tc = data.tokenCategories

  return (
    <div className="space-y-4">
      <div className="bg-[#FFFCF5] border border-[#E5DED1] rounded-2xl p-5 shadow-2xs space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-3 border-b border-[#E5DED1] pb-3">
          <div>
            <h2 className="text-sm font-extrabold text-[#292720] flex items-center gap-2">
              <Coins className="h-4 w-4 text-[#9C7D47]" />
              Live Token Budget & Consumption Center
            </h2>
            <p className="text-[11px] text-[#777064] mt-0.5">
              Truthful internal accounting (Remaining = Allocated − Consumed). Internal FileMind budgets are tracked separately from upstream provider API rate limits.
            </p>
          </div>
          <button
            type="button"
            onClick={() => setEditing((e) => !e)}
            className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl bg-[#FAF6EE] border border-[#E5DED1] text-xs font-bold text-[#292720] hover:border-[#9C7D47] cursor-pointer"
          >
            <Settings2 className="h-3.5 w-3.5 text-[#9C7D47]" />
            {editing ? 'Close Budget Editor' : 'Configure Budgets'}
          </button>
        </div>

        {data.migration24Pending && (
          <div className="p-3 rounded-xl bg-amber-50 border border-amber-200 text-[11px] text-amber-900 flex items-center gap-2">
            <Database className="h-4 w-4 shrink-0" />
            <span>
              Apply <code>supabase/migrations/24_ai_command_center_budgets.sql</code> in Supabase SQL Editor to persist custom platform & provider token budgets.
            </span>
          </div>
        )}

        {msg && (
          <div
            className={`p-3 rounded-xl border text-xs flex items-center gap-2 ${
              msg.type === 'ok'
                ? 'bg-emerald-50 border-emerald-200 text-emerald-800'
                : 'bg-red-50 border-red-200 text-red-700'
            }`}
          >
            {msg.type === 'ok' ? <CheckCircle2 className="h-4 w-4" /> : <AlertTriangle className="h-4 w-4" />}
            <span>{msg.text}</span>
          </div>
        )}

        {editing && (
          <div className="p-4 rounded-xl bg-[#FAF6EE] border border-[#E5DED1] space-y-3">
            <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-5 gap-3 text-xs">
              <label className="space-y-1">
                <span className="font-bold text-[#5A5448]">Platform Daily Tokens</span>
                <input
                  type="number"
                  min={0}
                  placeholder="Not configured"
                  value={dailyInput}
                  onChange={(e) => setDailyInput(e.target.value)}
                  className="w-full rounded-xl border border-[#E5DED1] bg-[#FFFCF5] px-2.5 py-1.5"
                />
              </label>
              <label className="space-y-1">
                <span className="font-bold text-[#5A5448]">Platform Monthly Tokens</span>
                <input
                  type="number"
                  min={0}
                  placeholder="Not configured"
                  value={monthlyInput}
                  onChange={(e) => setMonthlyInput(e.target.value)}
                  className="w-full rounded-xl border border-[#E5DED1] bg-[#FFFCF5] px-2.5 py-1.5"
                />
              </label>
              {data.providerBudgets.map((pb) => (
                <label key={pb.provider} className="space-y-1">
                  <span className="font-bold text-[#5A5448] uppercase">{pb.provider} Monthly</span>
                  <input
                    type="number"
                    min={0}
                    placeholder="Not configured"
                    value={providerInputs[pb.provider] ?? ''}
                    onChange={(e) =>
                      setProviderInputs((prev) => ({ ...prev, [pb.provider]: e.target.value }))
                    }
                    className="w-full rounded-xl border border-[#E5DED1] bg-[#FFFCF5] px-2.5 py-1.5"
                  />
                </label>
              ))}
            </div>
            <div className="flex justify-end">
              <button
                type="button"
                disabled={saving}
                onClick={() => void handleSave()}
                className="inline-flex items-center gap-1.5 px-4 py-2 rounded-xl bg-[#9C7D47] hover:bg-[#856837] text-white text-xs font-bold disabled:opacity-50 cursor-pointer"
              >
                <Save className="h-3.5 w-3.5" />
                {saving ? 'Saving...' : 'Save Budgets'}
              </button>
            </div>
          </div>
        )}

        <div className="grid grid-cols-1 lg:grid-cols-3 gap-3">
          <BudgetCard summary={data.platformDailyBudget} />
          <BudgetCard summary={data.platformMonthlyBudget} />
          <BudgetCard summary={data.subscriptionPoolMonthly} />
        </div>

        {/* Provider-Specific Token Budgets */}
        <div className="grid grid-cols-1 md:grid-cols-3 gap-3">
          {data.providerBudgets.map((pb) => (
            <BudgetCard key={pb.provider} summary={pb} />
          ))}
        </div>

        {/* Token Categories & Native Non-Token Billing Units */}
        <div className="grid grid-cols-2 sm:grid-cols-4 lg:grid-cols-8 gap-2.5 pt-1">
          {[
            { label: 'Input Tokens', value: formatCompactTokens(tc.inputTokens) },
            { label: 'Output Tokens', value: formatCompactTokens(tc.outputTokens) },
            { label: 'Thinking Tokens', value: formatCompactTokens(tc.thinkingTokens) },
            { label: 'Cached Tokens', value: formatCompactTokens(tc.cachedTokens) },
            { label: 'Embedding Tokens', value: formatCompactTokens(tc.embeddingTokens) },
            { label: 'Avg / Reported Req', value: tc.avgTokensPerRequest != null ? formatCompactTokens(tc.avgTokensPerRequest) : 'N/A' },
            { label: 'Peak Single Req', value: tc.peakTokensSingleRequest != null ? formatCompactTokens(tc.peakTokensSingleRequest) : 'N/A' },
            { label: 'Unreported Events', value: tc.unreportedTokenEvents.toLocaleString() },
          ].map((item) => (
            <div key={item.label} className="p-3 rounded-xl bg-[#FAF6EE] border border-[#E5DED1]">
              <div className="text-[9px] font-bold uppercase tracking-wider text-[#777064] truncate">
                {item.label}
              </div>
              <div className="text-sm font-extrabold text-[#292720] mt-0.5">{item.value}</div>
            </div>
          ))}
        </div>

        <div className="p-3 rounded-xl bg-[#FAF6EE] border border-[#E5DED1] flex flex-wrap items-center justify-between gap-2 text-[11px] text-[#5A5448]">
          <div className="flex items-center gap-2">
            <AudioWaveform className="h-4 w-4 text-[#9C7D47] shrink-0" />
            <span>
              <strong>Native Provider Units (Deepgram):</strong>{' '}
              {data.nativeUnits.deepgramAudioSeconds.toLocaleString()} audio seconds •{' '}
              {data.nativeUnits.deepgramTtsCharacters.toLocaleString()} TTS characters
            </span>
          </div>
          <span className="text-[10px] text-[#777064]">{data.nativeUnits.note}</span>
        </div>
      </div>
    </div>
  )
}
