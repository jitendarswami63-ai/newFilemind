'use client'

import React, { useMemo, useState } from 'react'
import {
  CheckCircle2,
  Coins,
  Crown,
  Layers,
  Plus,
  RefreshCw,
  Save,
  Trophy,
} from 'lucide-react'
import type {
  AiUsageSnapshot,
  PlanDefaultLimitRow,
} from './types'
import {
  formatCompactTokens,
  formatFeatureLabel,
  formatInr,
  formatShortTime,
  formatUsd,
} from './formatters'

interface FinanceAndLimitsPanelProps {
  snapshot: AiUsageSnapshot
  showInr: boolean
  mode: 'leaderboards_finance' | 'plan_limits'
  onUpdated: () => void
}

export function FinanceAndLimitsPanel({
  snapshot,
  showInr,
  mode,
  onUpdated,
}: FinanceAndLimitsPanelProps) {
  const [savingPlan, setSavingPlan] = useState<string | null>(null)
  const [savingFx, setSavingFx] = useState(false)
  const [savingPricing, setSavingPricing] = useState(false)
  const [bannerMsg, setBannerMsg] = useState<string | null>(null)
  const [errMsg, setErrMsg] = useState<string | null>(null)

  const [fxRateEdit, setFxRateEdit] = useState<string | null>(null)
  const [fxSourceEdit, setFxSourceEdit] = useState<string | null>(null)
  const fxRateInput = fxRateEdit ?? String(snapshot.fxRate.rate)
  const fxSourceInput = fxSourceEdit ?? snapshot.fxRate.source
  const setFxRateInput = setFxRateEdit
  const setFxSourceInput = setFxSourceEdit

  const defaultPlanMap = useMemo(() => {
    const base: Record<string, PlanDefaultLimitRow> = {}
    for (const p of snapshot.planDefaultLimits) {
      base[p.tier] = { ...p }
    }
    return base
  }, [snapshot.planDefaultLimits])

  const [planOverrides, setPlanOverrides] = useState<Record<string, PlanDefaultLimitRow>>({})
  const planEdits = useMemo(
    () => ({ ...defaultPlanMap, ...planOverrides }),
    [defaultPlanMap, planOverrides]
  )
  const setPlanEdits = (
    updater: (prev: Record<string, PlanDefaultLimitRow>) => Record<string, PlanDefaultLimitRow>
  ) => {
    setPlanOverrides((prev) => updater({ ...defaultPlanMap, ...prev }))
  }

  const [newPricing, setNewPricing] = useState({
    provider: 'gemini' as 'gemini' | 'nvidia' | 'deepgram',
    modelId: 'gemini-flash-lite-latest',
    billingTier: 'paid' as 'free' | 'paid' | 'all',
    inputPricePer1mUsd: '0.10',
    outputPricePer1mUsd: '0.40',
    thinkingPricePer1mUsd: '0.40',
    cachedInputPricePer1mUsd: '0.025',
    embeddingPricePer1mUsd: '0',
    toolUnitType: '' as '' | 'audio_second' | 'tts_char' | 'tool_token',
    toolUnitPriceUsd: '0',
    pricingSource: 'Admin Published Rate Sheet',
    pricingVersion: `v${new Date().toISOString().slice(0, 10)}`,
    notes: '',
  })

  const savePlanLimit = async (tier: 'free' | 'pro' | 'elite') => {
    const row = planEdits[tier]
    if (!row) return
    setSavingPlan(tier)
    setBannerMsg(null)
    setErrMsg(null)
    try {
      const res = await fetch('/api/admin/ai-usage/limits', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          targetType: 'plan',
          tier,
          dailyTokenLimit: row.daily_token_limit,
          monthlyTokenLimit: row.monthly_token_limit,
          dailyRequestLimit: row.daily_request_limit,
          monthlyRequestLimit: row.monthly_request_limit,
          monthlySpendLimitUsd: row.monthly_spend_limit_usd,
          warningThresholds: row.warning_thresholds || [75, 90, 100],
          hardLimitEnabled: row.hard_limit_enabled ?? true,
        }),
      })
      const j = await res.json()
      if (!res.ok) throw new Error(j.error || 'Failed updating plan limit')
      setBannerMsg(`Saved ${tier.toUpperCase()} tier default AI limits.`)
      onUpdated()
    } catch (e) {
      setErrMsg(e instanceof Error ? e.message : 'Save error')
    } finally {
      setSavingPlan(null)
    }
  }

  const updateFxRate = async (e: React.FormEvent) => {
    e.preventDefault()
    setSavingFx(true)
    setBannerMsg(null)
    setErrMsg(null)
    try {
      const rate = Number(fxRateInput)
      if (!Number.isFinite(rate) || rate <= 0) {
        throw new Error('Exchange rate must be greater than 0')
      }
      const res = await fetch('/api/admin/ai-usage/pricing', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ rate, source: fxSourceInput.trim() || 'Manual Admin Update' }),
      })
      const j = await res.json()
      if (!res.ok) throw new Error(j.error || 'Failed saving FX rate')
      setBannerMsg(`Updated USD → INR exchange rate to ₹${rate.toFixed(4)}.`)
      onUpdated()
    } catch (e) {
      setErrMsg(e instanceof Error ? e.message : 'FX update error')
    } finally {
      setSavingFx(false)
    }
  }

  const publishPricingVersion = async (e: React.FormEvent) => {
    e.preventDefault()
    setSavingPricing(true)
    setBannerMsg(null)
    setErrMsg(null)
    try {
      const res = await fetch('/api/admin/ai-usage/pricing', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          provider: newPricing.provider,
          modelId: newPricing.modelId.trim(),
          billingTier: newPricing.billingTier,
          inputPricePer1mUsd: Number(newPricing.inputPricePer1mUsd || 0),
          outputPricePer1mUsd: Number(newPricing.outputPricePer1mUsd || 0),
          thinkingPricePer1mUsd: Number(newPricing.thinkingPricePer1mUsd || 0),
          cachedInputPricePer1mUsd: Number(newPricing.cachedInputPricePer1mUsd || 0),
          embeddingPricePer1mUsd: Number(newPricing.embeddingPricePer1mUsd || 0),
          toolUnitType: newPricing.toolUnitType || null,
          toolUnitPriceUsd: Number(newPricing.toolUnitPriceUsd || 0),
          pricingSource: newPricing.pricingSource.trim(),
          pricingVersion: newPricing.pricingVersion.trim(),
          notes: newPricing.notes.trim() || undefined,
        }),
      })
      const j = await res.json()
      if (!res.ok) throw new Error(j.error || 'Failed publishing pricing version')
      setBannerMsg(
        `Published ${newPricing.pricingVersion} for ${newPricing.provider}/${newPricing.modelId}.`
      )
      onUpdated()
    } catch (e) {
      setErrMsg(e instanceof Error ? e.message : 'Pricing update error')
    } finally {
      setSavingPricing(false)
    }
  }

  if (mode === 'plan_limits') {
    const tiers: Array<'free' | 'pro' | 'elite'> = ['free', 'pro', 'elite']
    return (
      <div className="bg-[#FFFCF5] border border-[#E5DED1] rounded-2xl p-6 shadow-2xs space-y-5">
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2 border-b border-[#E5DED1] pb-4">
          <div>
            <h3 className="font-bold text-sm text-[#292720] flex items-center gap-2">
              <Layers className="h-4 w-4 text-[#9C7D47]" />
              Plan-Based Default AI Limits (Server-Enforced)
            </h3>
            <p className="text-xs text-[#777064]">
              Configure default daily/monthly token, request, and USD spend caps for Free, Pro, and Elite tiers. Individual user overrides take priority cleanly.
            </p>
          </div>
        </div>

        {bannerMsg && (
          <div className="p-3 rounded-xl bg-emerald-50 border border-emerald-200 text-xs text-emerald-700 flex items-center gap-2">
            <CheckCircle2 className="h-4 w-4 shrink-0" /> {bannerMsg}
          </div>
        )}
        {errMsg && (
          <div className="p-3 rounded-xl bg-red-50 border border-red-200 text-xs text-red-700">
            {errMsg}
          </div>
        )}

        <div className="grid grid-cols-1 lg:grid-cols-3 gap-4">
          {tiers.map((tier) => {
            const row = planEdits[tier]
            if (!row) return null
            const setField = (key: keyof PlanDefaultLimitRow, raw: string) => {
              const trimmed = raw.trim()
              const parsedVal = trimmed === '' ? null : Number(trimmed)
              setPlanEdits((prev) => ({
                ...prev,
                [tier]: {
                  ...prev[tier],
                  [key]: parsedVal !== null && Number.isFinite(parsedVal) ? parsedVal : null,
                },
              }))
            }

            return (
              <div
                key={tier}
                className="p-4 rounded-xl border border-[#E5DED1] bg-[#FAF6EE]/60 space-y-3"
              >
                <div className="flex items-center justify-between">
                  <span className="inline-flex items-center gap-1.5 text-xs font-extrabold uppercase tracking-wider text-[#292720]">
                    <Crown className="h-3.5 w-3.5 text-[#D4AF37]" /> {tier} Tier
                  </span>
                  <label className="inline-flex items-center gap-1.5 text-[11px] font-semibold text-[#5A5448]">
                    <input
                      type="checkbox"
                      checked={Boolean(row.hard_limit_enabled)}
                      onChange={(e) =>
                        setPlanEdits((prev) => ({
                          ...prev,
                          [tier]: { ...prev[tier], hard_limit_enabled: e.target.checked },
                        }))
                      }
                      className="accent-[#9C7D47]"
                    />
                    Hard Block
                  </label>
                </div>

                <div className="grid grid-cols-2 gap-2.5 text-[11px]">
                  <label className="space-y-1">
                    <span className="text-[#5A5448] font-medium">Daily Tokens</span>
                    <input
                      type="number"
                      min={0}
                      placeholder="Unlimited"
                      value={row.daily_token_limit ?? ''}
                      onChange={(e) => setField('daily_token_limit', e.target.value)}
                      className="w-full rounded-lg border border-[#E5DED1] bg-[#FFFCF5] px-2.5 py-1.5 text-xs text-[#292720]"
                    />
                  </label>
                  <label className="space-y-1">
                    <span className="text-[#5A5448] font-medium">Monthly Tokens</span>
                    <input
                      type="number"
                      min={0}
                      placeholder="Unlimited"
                      value={row.monthly_token_limit ?? ''}
                      onChange={(e) => setField('monthly_token_limit', e.target.value)}
                      className="w-full rounded-lg border border-[#E5DED1] bg-[#FFFCF5] px-2.5 py-1.5 text-xs text-[#292720]"
                    />
                  </label>
                  <label className="space-y-1">
                    <span className="text-[#5A5448] font-medium">Daily Requests</span>
                    <input
                      type="number"
                      min={0}
                      placeholder="Unlimited"
                      value={row.daily_request_limit ?? ''}
                      onChange={(e) => setField('daily_request_limit', e.target.value)}
                      className="w-full rounded-lg border border-[#E5DED1] bg-[#FFFCF5] px-2.5 py-1.5 text-xs text-[#292720]"
                    />
                  </label>
                  <label className="space-y-1">
                    <span className="text-[#5A5448] font-medium">Monthly Requests</span>
                    <input
                      type="number"
                      min={0}
                      placeholder="Unlimited"
                      value={row.monthly_request_limit ?? ''}
                      onChange={(e) => setField('monthly_request_limit', e.target.value)}
                      className="w-full rounded-lg border border-[#E5DED1] bg-[#FFFCF5] px-2.5 py-1.5 text-xs text-[#292720]"
                    />
                  </label>
                </div>

                <label className="block space-y-1 text-[11px]">
                  <span className="text-[#5A5448] font-medium">Monthly Spend Cap (USD)</span>
                  <input
                    type="number"
                    step="0.5"
                    min={0}
                    placeholder="Unlimited"
                    value={row.monthly_spend_limit_usd ?? ''}
                    onChange={(e) => setField('monthly_spend_limit_usd', e.target.value)}
                    className="w-full rounded-lg border border-[#E5DED1] bg-[#FFFCF5] px-2.5 py-1.5 text-xs text-[#292720]"
                  />
                </label>

                <button
                  type="button"
                  disabled={savingPlan === tier}
                  onClick={() => void savePlanLimit(tier)}
                  className="w-full inline-flex items-center justify-center gap-1.5 rounded-xl bg-[#292720] hover:bg-[#1B1D21] px-3 py-2 text-xs font-bold text-[#FAF6EE]"
                >
                  <Save className="h-3.5 w-3.5" />
                  {savingPlan === tier ? 'Saving...' : `Update ${tier.toUpperCase()} Defaults`}
                </button>
              </div>
            )
          })}
        </div>
      </div>
    )
  }

  // Leaderboards & Financial Intelligence Mode
  return (
    <div className="space-y-6">
      {/* Section D: Top 10 Leaderboards */}
      <div className="grid grid-cols-1 lg:grid-cols-3 gap-6">
        {[
          {
            title: 'Top 10 Users by Total Tokens',
            rows: snapshot.leaderboards.topUsersByTokens,
            metric: (u: typeof snapshot.leaderboards.topUsersByTokens[number]) =>
              `${formatCompactTokens(u.totalTokens)} tok`,
            sub: (u: typeof snapshot.leaderboards.topUsersByTokens[number]) =>
              `${u.requests} reqs • ${formatUsd(u.estimatedCostUsd)}`,
          },
          {
            title: 'Top 10 Users by Estimated Cost',
            rows: snapshot.leaderboards.topUsersByCost,
            metric: (u: typeof snapshot.leaderboards.topUsersByCost[number]) =>
              showInr ? `${formatUsd(u.estimatedCostUsd)} (${formatInr(u.estimatedCostInr)})` : formatUsd(u.estimatedCostUsd),
            sub: (u: typeof snapshot.leaderboards.topUsersByCost[number]) =>
              `${formatCompactTokens(u.totalTokens)} tok • ${u.plan.toUpperCase()}`,
          },
          {
            title: 'Top 10 Users by AI Requests',
            rows: snapshot.leaderboards.topUsersByRequests,
            metric: (u: typeof snapshot.leaderboards.topUsersByRequests[number]) =>
              `${u.requests.toLocaleString()} reqs`,
            sub: (u: typeof snapshot.leaderboards.topUsersByRequests[number]) =>
              `${formatCompactTokens(u.totalTokens)} tok`,
          },
        ].map((board) => (
          <div
            key={board.title}
            className="bg-[#FFFCF5] border border-[#E5DED1] rounded-2xl p-5 shadow-2xs space-y-3"
          >
            <h4 className="font-bold text-xs uppercase tracking-wider text-[#292720] flex items-center gap-2 border-b border-[#E5DED1] pb-2.5">
              <Trophy className="h-3.5 w-3.5 text-[#D4AF37]" />
              {board.title}
            </h4>
            {board.rows.length === 0 ? (
              <p className="text-xs text-[#777064] py-4 text-center">No usage recorded yet.</p>
            ) : (
              <div className="space-y-2">
                {board.rows.map((u, idx) => (
                  <div
                    key={u.userId}
                    className="flex items-center justify-between gap-2 text-xs py-1 border-b border-[#EFE9DC] last:border-none"
                  >
                    <div className="min-w-0">
                      <div className="font-semibold text-[#292720] truncate">
                        <span className="text-[#9C7D47] font-mono mr-1.5">#{idx + 1}</span>
                        {u.email}
                      </div>
                      <div className="text-[10px] text-[#777064]">{board.sub(u)}</div>
                    </div>
                    <div className="text-right font-bold text-[#292720] shrink-0">
                      {board.metric(u)}
                    </div>
                  </div>
                ))}
              </div>
            )}
          </div>
        ))}
      </div>

      {/* Section F: Financial Intelligence, Exchange Rate & Versioned Model Pricing */}
      <div className="grid grid-cols-1 lg:grid-cols-3 gap-6">
        {/* FX Rate & Billing Notice Card */}
        <div className="bg-[#FFFCF5] border border-[#E5DED1] rounded-2xl p-5 shadow-2xs space-y-4">
          <div className="border-b border-[#E5DED1] pb-3">
            <h4 className="font-bold text-xs uppercase tracking-wider text-[#292720] flex items-center gap-2">
              <Coins className="h-4 w-4 text-[#9C7D47]" />
              USD → INR Exchange Rate Config
            </h4>
            <p className="text-[11px] text-[#777064] mt-0.5">
              Recorded FX Timestamp: {formatShortTime(snapshot.fxRate.recorded_at)}
            </p>
          </div>

          <form onSubmit={updateFxRate} className="space-y-3 text-xs">
            <label className="block space-y-1">
              <span className="font-semibold text-[#5A5448]">1 USD = INR Rate (₹)</span>
              <input
                type="number"
                step="0.01"
                value={fxRateInput}
                onChange={(e) => setFxRateInput(e.target.value)}
                className="w-full rounded-xl border border-[#E5DED1] bg-[#FAF6EE] px-3 py-2 text-xs text-[#292720]"
              />
            </label>
            <label className="block space-y-1">
              <span className="font-semibold text-[#5A5448]">FX Source Reference</span>
              <input
                type="text"
                value={fxSourceInput}
                onChange={(e) => setFxSourceInput(e.target.value)}
                className="w-full rounded-xl border border-[#E5DED1] bg-[#FAF6EE] px-3 py-2 text-xs text-[#292720]"
              />
            </label>
            <button
              type="submit"
              disabled={savingFx}
              className="w-full inline-flex items-center justify-center gap-1.5 rounded-xl bg-[#292720] hover:bg-[#1B1D21] px-4 py-2 text-xs font-bold text-[#FAF6EE]"
            >
              <RefreshCw className={`h-3.5 w-3.5 ${savingFx ? 'animate-spin' : ''}`} />
              {savingFx ? 'Updating FX...' : 'Save Exchange Rate'}
            </button>
          </form>

          <div className="p-3 rounded-xl bg-[#FAF6EE] border border-[#E5DED1] text-[11px] text-[#5A5448]">
            <strong>Most Expensive Features:</strong>
            <div className="mt-1.5 space-y-1">
              {snapshot.leaderboards.mostExpensiveFeatures.slice(0, 4).map((f) => (
                <div key={f.key} className="flex justify-between">
                  <span className="truncate max-w-[160px]">{formatFeatureLabel(f.key)}</span>
                  <span className="font-bold text-[#292720]">{formatUsd(f.estimatedCostUsd)}</span>
                </div>
              ))}
            </div>
          </div>
        </div>

        {/* Publish New Model Pricing Version */}
        <div className="lg:col-span-2 bg-[#FFFCF5] border border-[#E5DED1] rounded-2xl p-5 shadow-2xs space-y-4">
          <div className="border-b border-[#E5DED1] pb-3 flex items-center justify-between">
            <div>
              <h4 className="font-bold text-xs uppercase tracking-wider text-[#292720] flex items-center gap-2">
                <Plus className="h-4 w-4 text-[#9C7D47]" />
                Publish Versioned Model Rate (USD / 1M Tokens)
              </h4>
              <p className="text-[11px] text-[#777064]">
                Creates a new active pricing version while preserving prior snapshot FKs for historical events.
              </p>
            </div>
          </div>

          {bannerMsg && (
            <div className="p-2.5 rounded-xl bg-emerald-50 border border-emerald-200 text-xs text-emerald-700">
              {bannerMsg}
            </div>
          )}
          {errMsg && (
            <div className="p-2.5 rounded-xl bg-red-50 border border-red-200 text-xs text-red-700">
              {errMsg}
            </div>
          )}

          <form onSubmit={publishPricingVersion} className="grid grid-cols-2 sm:grid-cols-4 gap-3 text-xs">
            <label className="space-y-1">
              <span className="font-semibold text-[#5A5448]">Provider</span>
              <select
                value={newPricing.provider}
                onChange={(e) =>
                  setNewPricing((p) => ({
                    ...p,
                    provider: e.target.value as 'gemini' | 'nvidia' | 'deepgram',
                  }))
                }
                className="w-full rounded-xl border border-[#E5DED1] bg-[#FAF6EE] px-2.5 py-2 text-xs text-[#292720]"
              >
                <option value="gemini">gemini</option>
                <option value="nvidia">nvidia</option>
                <option value="deepgram">deepgram</option>
              </select>
            </label>
            <label className="space-y-1 sm:col-span-2">
              <span className="font-semibold text-[#5A5448]">Model Identifier</span>
              <input
                type="text"
                value={newPricing.modelId}
                onChange={(e) => setNewPricing((p) => ({ ...p, modelId: e.target.value }))}
                className="w-full rounded-xl border border-[#E5DED1] bg-[#FAF6EE] px-2.5 py-2 text-xs text-[#292720]"
              />
            </label>
            <label className="space-y-1">
              <span className="font-semibold text-[#5A5448]">Billing Tier</span>
              <select
                value={newPricing.billingTier}
                onChange={(e) =>
                  setNewPricing((p) => ({
                    ...p,
                    billingTier: e.target.value as 'free' | 'paid' | 'all',
                  }))
                }
                className="w-full rounded-xl border border-[#E5DED1] bg-[#FAF6EE] px-2.5 py-2 text-xs text-[#292720]"
              >
                <option value="paid">paid</option>
                <option value="free">free</option>
                <option value="all">all</option>
              </select>
            </label>
            <label className="space-y-1">
              <span className="font-semibold text-[#5A5448]">Input $/1M</span>
              <input
                type="number"
                step="0.001"
                value={newPricing.inputPricePer1mUsd}
                onChange={(e) => setNewPricing((p) => ({ ...p, inputPricePer1mUsd: e.target.value }))}
                className="w-full rounded-xl border border-[#E5DED1] bg-[#FAF6EE] px-2.5 py-2 text-xs text-[#292720]"
              />
            </label>
            <label className="space-y-1">
              <span className="font-semibold text-[#5A5448]">Output $/1M</span>
              <input
                type="number"
                step="0.001"
                value={newPricing.outputPricePer1mUsd}
                onChange={(e) => setNewPricing((p) => ({ ...p, outputPricePer1mUsd: e.target.value }))}
                className="w-full rounded-xl border border-[#E5DED1] bg-[#FAF6EE] px-2.5 py-2 text-xs text-[#292720]"
              />
            </label>
            <label className="space-y-1">
              <span className="font-semibold text-[#5A5448]">Cached $/1M</span>
              <input
                type="number"
                step="0.001"
                value={newPricing.cachedInputPricePer1mUsd}
                onChange={(e) =>
                  setNewPricing((p) => ({ ...p, cachedInputPricePer1mUsd: e.target.value }))
                }
                className="w-full rounded-xl border border-[#E5DED1] bg-[#FAF6EE] px-2.5 py-2 text-xs text-[#292720]"
              />
            </label>
            <label className="space-y-1">
              <span className="font-semibold text-[#5A5448]">Embed $/1M</span>
              <input
                type="number"
                step="0.001"
                value={newPricing.embeddingPricePer1mUsd}
                onChange={(e) =>
                  setNewPricing((p) => ({ ...p, embeddingPricePer1mUsd: e.target.value }))
                }
                className="w-full rounded-xl border border-[#E5DED1] bg-[#FAF6EE] px-2.5 py-2 text-xs text-[#292720]"
              />
            </label>
            <label className="space-y-1 sm:col-span-2">
              <span className="font-semibold text-[#5A5448]">Pricing Source</span>
              <input
                type="text"
                value={newPricing.pricingSource}
                onChange={(e) => setNewPricing((p) => ({ ...p, pricingSource: e.target.value }))}
                className="w-full rounded-xl border border-[#E5DED1] bg-[#FAF6EE] px-2.5 py-2 text-xs text-[#292720]"
              />
            </label>
            <label className="space-y-1">
              <span className="font-semibold text-[#5A5448]">Version Tag</span>
              <input
                type="text"
                value={newPricing.pricingVersion}
                onChange={(e) => setNewPricing((p) => ({ ...p, pricingVersion: e.target.value }))}
                className="w-full rounded-xl border border-[#E5DED1] bg-[#FAF6EE] px-2.5 py-2 text-xs text-[#292720]"
              />
            </label>
            <div className="flex items-end">
              <button
                type="submit"
                disabled={savingPricing}
                className="w-full rounded-xl bg-[#9C7D47] hover:bg-[#826636] px-3 py-2 text-xs font-bold text-white"
              >
                {savingPricing ? 'Publishing...' : 'Publish Rate'}
              </button>
            </div>
          </form>

          {/* Active & Historical Pricing Table */}
          <div className="overflow-x-auto border border-[#E5DED1] rounded-xl">
            <table className="w-full text-left text-[11px]">
              <thead className="bg-[#FAF6EE] border-b border-[#E5DED1] text-[#5A5448] font-bold">
                <tr>
                  <th className="py-2 px-3">Provider / Model</th>
                  <th className="py-2 px-3">Tier</th>
                  <th className="py-2 px-3">Input / 1M</th>
                  <th className="py-2 px-3">Output / 1M</th>
                  <th className="py-2 px-3">Cached / Embed</th>
                  <th className="py-2 px-3">Version & Source</th>
                  <th className="py-2 px-3">Status</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[#EFE9DC]">
                {snapshot.pricingCatalog.slice(0, 18).map((row, idx) => (
                  <tr key={row.id || `${row.model_id}-${idx}`} className="hover:bg-[#FAF6EE]/60">
                    <td className="py-2 px-3 font-mono text-[#292720]">
                      <span className="uppercase text-[9px] font-bold px-1.5 py-0.5 rounded bg-[#EFE9DC] mr-1.5">
                        {row.provider}
                      </span>
                      {row.model_id}
                    </td>
                    <td className="py-2 px-3 uppercase">{row.billing_tier}</td>
                    <td className="py-2 px-3">${row.input_price_per_1m_usd}</td>
                    <td className="py-2 px-3">${row.output_price_per_1m_usd}</td>
                    <td className="py-2 px-3">
                      {row.tool_unit_type
                        ? `${row.tool_unit_type}: $${row.tool_unit_price_usd}`
                        : `$${row.cached_input_price_per_1m_usd} / $${row.embedding_price_per_1m_usd}`}
                    </td>
                    <td className="py-2 px-3">
                      <span className="font-semibold">{row.pricing_version}</span>
                      <div className="text-[10px] text-[#777064] truncate max-w-[180px]">
                        {row.pricing_source}
                      </div>
                    </td>
                    <td className="py-2 px-3">
                      <span
                        className={`px-2 py-0.5 rounded-full text-[9px] font-bold uppercase ${
                          row.is_active
                            ? 'bg-emerald-100 text-emerald-700'
                            : 'bg-gray-100 text-gray-500'
                        }`}
                      >
                        {row.is_active ? 'Active' : 'Archived'}
                      </span>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      </div>
    </div>
  )
}
