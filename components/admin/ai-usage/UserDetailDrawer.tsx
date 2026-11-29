'use client'

import React, { useEffect, useState } from 'react'
import {
  AlertTriangle,
  CheckCircle2,
  Loader2,
  RotateCcw,
  Save,
  Shield,
  X,
} from 'lucide-react'
import type { AiUsageUserDetailResponse } from './types'
import {
  formatCompactTokens,
  formatExactTokens,
  formatFeatureLabel,
  formatInr,
  formatShortTime,
  formatUsd,
} from './formatters'

interface UserDetailDrawerProps {
  userId: string | null
  showInr: boolean
  onClose: () => void
  onLimitsUpdated: () => void
}

function nullableIntInput(val: string): number | null {
  const trimmed = val.trim()
  if (!trimmed) return null
  const num = Number(trimmed)
  if (!Number.isFinite(num) || num < 0) return null
  return Math.round(num)
}

function nullableFloatInput(val: string): number | null {
  const trimmed = val.trim()
  if (!trimmed) return null
  const num = Number(trimmed)
  if (!Number.isFinite(num) || num < 0) return null
  return Number(num.toFixed(4))
}

export function UserDetailDrawer({
  userId,
  showInr,
  onClose,
  onLimitsUpdated,
}: UserDetailDrawerProps) {
  const [detail, setDetail] = useState<AiUsageUserDetailResponse | null>(null)
  const [loading, setLoading] = useState(Boolean(userId))
  const [error, setError] = useState<string | null>(null)
  const [saving, setSaving] = useState(false)
  const [saveNotice, setSaveNotice] = useState<string | null>(null)

  const [dailyTokenLimit, setDailyTokenLimit] = useState('')
  const [monthlyTokenLimit, setMonthlyTokenLimit] = useState('')
  const [dailyRequestLimit, setDailyRequestLimit] = useState('')
  const [monthlyRequestLimit, setMonthlyRequestLimit] = useState('')
  const [monthlySpendLimitUsd, setMonthlySpendLimitUsd] = useState('')
  const [hardLimitEnabled, setHardLimitEnabled] = useState(true)
  const [notes, setNotes] = useState('')

  useEffect(() => {
    if (!userId) return

    let cancelled = false

    fetch(`/api/admin/ai-usage/users/${userId}`)
      .then(async (res) => {
        if (!res.ok) {
          const j = await res.json().catch(() => ({}))
          throw new Error(j.error || `HTTP ${res.status}`)
        }
        return res.json() as Promise<AiUsageUserDetailResponse>
      })
      .then((data) => {
        if (cancelled) return
        setDetail(data)
        const ovr = data.rawOverride || {}
        setDailyTokenLimit(ovr.daily_token_limit != null ? String(ovr.daily_token_limit) : '')
        setMonthlyTokenLimit(ovr.monthly_token_limit != null ? String(ovr.monthly_token_limit) : '')
        setDailyRequestLimit(ovr.daily_request_limit != null ? String(ovr.daily_request_limit) : '')
        setMonthlyRequestLimit(ovr.monthly_request_limit != null ? String(ovr.monthly_request_limit) : '')
        setMonthlySpendLimitUsd(
          ovr.monthly_spend_limit_usd != null ? String(ovr.monthly_spend_limit_usd) : ''
        )
        setHardLimitEnabled(
          ovr.hard_limit_enabled != null
            ? Boolean(ovr.hard_limit_enabled)
            : data.effectiveLimits.hardLimitEnabled
        )
        setNotes(ovr.notes ? String(ovr.notes) : '')
      })
      .catch((err) => {
        if (!cancelled) setError(err instanceof Error ? err.message : 'Failed loading profile')
      })
      .finally(() => {
        if (!cancelled) setLoading(false)
      })

    return () => {
      cancelled = true
    }
  }, [userId])

  if (!userId) return null

  const saveOverride = async (resetToPlanDefaults = false) => {
    setSaving(true)
    setSaveNotice(null)
    try {
      const res = await fetch('/api/admin/ai-usage/limits', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          targetType: 'user',
          userId,
          resetToPlanDefaults,
          dailyTokenLimit: nullableIntInput(dailyTokenLimit),
          monthlyTokenLimit: nullableIntInput(monthlyTokenLimit),
          dailyRequestLimit: nullableIntInput(dailyRequestLimit),
          monthlyRequestLimit: nullableIntInput(monthlyRequestLimit),
          monthlySpendLimitUsd: nullableFloatInput(monthlySpendLimitUsd),
          hardLimitEnabled,
          notes: notes.trim() || null,
          reason: resetToPlanDefaults
            ? 'Reset individual user limits to plan default'
            : 'Saved custom per-user AI limit overrides',
        }),
      })
      const j = await res.json()
      if (!res.ok) throw new Error(j.error || 'Update failed')

      setSaveNotice(
        resetToPlanDefaults ? 'Reset user to subscription plan defaults.' : 'User limits saved and enforced.'
      )
      onLimitsUpdated()

      // Refresh drawer profile immediately
      const refreshed = await fetch(`/api/admin/ai-usage/users/${userId}`).then((r) => r.json())
      setDetail(refreshed)
      if (resetToPlanDefaults) {
        setDailyTokenLimit('')
        setMonthlyTokenLimit('')
        setDailyRequestLimit('')
        setMonthlyRequestLimit('')
        setMonthlySpendLimitUsd('')
        setNotes('')
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed saving limits')
    } finally {
      setSaving(false)
    }
  }

  return (
    <div className="fixed inset-0 z-50 flex justify-end bg-[#1B1D21]/60 backdrop-blur-xs">
      <div className="w-full max-w-2xl bg-[#FAF6EE] h-full overflow-y-auto shadow-2xl border-l border-[#E5DED1] flex flex-col">
        {/* Drawer Header */}
        <div className="sticky top-0 z-10 bg-[#FFFCF5] border-b border-[#E5DED1] px-6 py-4 flex items-center justify-between gap-4">
          <div>
            <div className="text-[10px] font-bold uppercase tracking-wider text-[#9C7D47]">
              Individual AI Consumption & Quota Control
            </div>
            <h2 className="text-lg font-extrabold text-[#292720] truncate max-w-md">
              {detail?.user.fullName || 'Loading profile...'}
            </h2>
            {detail && (
              <p className="text-xs text-[#777064]">
                {detail.user.email} • <span className="font-mono text-[10px]">{detail.user.id}</span>
              </p>
            )}
          </div>
          <button
            type="button"
            onClick={onClose}
            className="p-2 rounded-xl border border-[#E5DED1] bg-[#FAF6EE] hover:bg-[#EFE9DC] text-[#292720]"
            aria-label="Close user detail drawer"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        <div className="p-6 space-y-6 flex-1">
          {loading && (
            <div className="py-16 flex items-center justify-center gap-2 text-xs text-[#777064]">
              <Loader2 className="h-4 w-4 animate-spin text-[#9C7D47]" />
              Loading detailed user telemetry...
            </div>
          )}

          {error && (
            <div className="p-4 rounded-xl bg-red-50 border border-red-200 text-xs text-red-700 flex items-center gap-2">
              <AlertTriangle className="h-4 w-4 shrink-0" />
              {error}
            </div>
          )}

          {detail && !loading && (
            <>
              {/* Plan & Status Banner */}
              <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
                <div className="p-3 rounded-xl bg-[#FFFCF5] border border-[#E5DED1]">
                  <div className="text-[10px] uppercase text-[#777064] font-semibold">Plan Tier</div>
                  <div className="text-sm font-extrabold uppercase text-[#292720] mt-0.5">
                    {detail.user.tier}
                  </div>
                </div>
                <div className="p-3 rounded-xl bg-[#FFFCF5] border border-[#E5DED1]">
                  <div className="text-[10px] uppercase text-[#777064] font-semibold">Quota Utilization</div>
                  <div className="text-sm font-extrabold text-[#9C7D47] mt-0.5">
                    {detail.quotaStatus.highestPct.toFixed(1)}%
                  </div>
                </div>
                <div className="p-3 rounded-xl bg-[#FFFCF5] border border-[#E5DED1]">
                  <div className="text-[10px] uppercase text-[#777064] font-semibold">Month Tokens</div>
                  <div className="text-sm font-extrabold text-[#292720] mt-0.5">
                    {formatCompactTokens(detail.quotaStatus.monthlyTokens.used)}
                  </div>
                </div>
                <div className="p-3 rounded-xl bg-[#FFFCF5] border border-[#E5DED1]">
                  <div className="text-[10px] uppercase text-[#777064] font-semibold">Month Est. Spend</div>
                  <div className="text-sm font-extrabold text-[#10B981] mt-0.5">
                    {formatUsd(detail.quotaStatus.monthlySpendUsd.used)}
                  </div>
                </div>
              </div>

              {/* Active Allowance Bars */}
              <div className="bg-[#FFFCF5] border border-[#E5DED1] rounded-2xl p-5 space-y-3">
                <h3 className="text-xs font-bold uppercase tracking-wider text-[#292720]">
                  Current Period Allowances & Remaining Balances
                </h3>
                {[
                  {
                    label: 'Daily Tokens',
                    m: detail.quotaStatus.dailyTokens,
                    fmt: formatExactTokens,
                  },
                  {
                    label: 'Monthly Tokens',
                    m: detail.quotaStatus.monthlyTokens,
                    fmt: formatExactTokens,
                  },
                  {
                    label: 'Daily Requests',
                    m: detail.quotaStatus.dailyRequests,
                    fmt: (v: number | null) => (v == null ? 'Unlimited' : String(v)),
                  },
                  {
                    label: 'Monthly Requests',
                    m: detail.quotaStatus.monthlyRequests,
                    fmt: (v: number | null) => (v == null ? 'Unlimited' : String(v)),
                  },
                  {
                    label: 'Monthly Spend Cap (USD)',
                    m: detail.quotaStatus.monthlySpendUsd,
                    fmt: (v: number | null) => (v == null ? 'Unlimited' : formatUsd(v)),
                  },
                ].map(({ label, m, fmt }) => {
                  const pct = m.pct ?? 0
                  const barColor =
                    pct >= 100 ? 'bg-red-500' : pct >= 90 ? 'bg-amber-500' : pct >= 75 ? 'bg-[#D4AF37]' : 'bg-[#10B981]'
                  return (
                    <div key={label} className="space-y-1">
                      <div className="flex items-center justify-between text-xs">
                        <span className="font-semibold text-[#292720]">{label}</span>
                        <span className="text-[#5A5448]">
                          {fmt(m.used)} / {m.limit !== null ? fmt(m.limit) : 'Unlimited'}{' '}
                          {m.remaining !== null && `(Remaining: ${fmt(m.remaining)})`}
                        </span>
                      </div>
                      <div className="w-full h-2 rounded-full bg-[#EFE9DC] overflow-hidden">
                        <div
                          className={`h-full rounded-full ${barColor}`}
                          style={{ width: `${Math.min(100, pct)}%` }}
                        />
                      </div>
                    </div>
                  )
                })}
              </div>

              {/* Per-User Limit Override Form */}
              <div className="bg-[#FFFCF5] border border-[#E5DED1] rounded-2xl p-5 space-y-4">
                <div className="flex items-center justify-between">
                  <div>
                    <h3 className="text-xs font-bold uppercase tracking-wider text-[#292720] flex items-center gap-1.5">
                      <Shield className="h-3.5 w-3.5 text-[#9C7D47]" />
                      Individual Limit Override
                    </h3>
                    <p className="text-[11px] text-[#777064]">
                      Leave fields blank to inherit the user&apos;s {detail.user.tier.toUpperCase()} plan defaults.
                    </p>
                  </div>
                  {detail.effectiveLimits.hasUserOverride && (
                    <span className="px-2 py-0.5 rounded-full bg-[#D4AF37]/20 text-[#9C7D47] text-[10px] font-bold">
                      CUSTOM OVERRIDE ACTIVE
                    </span>
                  )}
                </div>

                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 text-xs">
                  <label className="space-y-1">
                    <span className="font-semibold text-[#5A5448]">Daily Token Limit</span>
                    <input
                      type="number"
                      min={0}
                      placeholder={`Plan default: ${detail.effectiveLimits.dailyTokenLimit ?? 'Unlimited'}`}
                      value={dailyTokenLimit}
                      onChange={(e) => setDailyTokenLimit(e.target.value)}
                      className="w-full rounded-xl border border-[#E5DED1] bg-[#FAF6EE] px-3 py-2 text-xs text-[#292720]"
                    />
                  </label>
                  <label className="space-y-1">
                    <span className="font-semibold text-[#5A5448]">Monthly Token Limit</span>
                    <input
                      type="number"
                      min={0}
                      placeholder={`Plan default: ${detail.effectiveLimits.monthlyTokenLimit ?? 'Unlimited'}`}
                      value={monthlyTokenLimit}
                      onChange={(e) => setMonthlyTokenLimit(e.target.value)}
                      className="w-full rounded-xl border border-[#E5DED1] bg-[#FAF6EE] px-3 py-2 text-xs text-[#292720]"
                    />
                  </label>
                  <label className="space-y-1">
                    <span className="font-semibold text-[#5A5448]">Daily Request Limit</span>
                    <input
                      type="number"
                      min={0}
                      placeholder={`Plan default: ${detail.effectiveLimits.dailyRequestLimit ?? 'Unlimited'}`}
                      value={dailyRequestLimit}
                      onChange={(e) => setDailyRequestLimit(e.target.value)}
                      className="w-full rounded-xl border border-[#E5DED1] bg-[#FAF6EE] px-3 py-2 text-xs text-[#292720]"
                    />
                  </label>
                  <label className="space-y-1">
                    <span className="font-semibold text-[#5A5448]">Monthly Request Limit</span>
                    <input
                      type="number"
                      min={0}
                      placeholder={`Plan default: ${detail.effectiveLimits.monthlyRequestLimit ?? 'Unlimited'}`}
                      value={monthlyRequestLimit}
                      onChange={(e) => setMonthlyRequestLimit(e.target.value)}
                      className="w-full rounded-xl border border-[#E5DED1] bg-[#FAF6EE] px-3 py-2 text-xs text-[#292720]"
                    />
                  </label>
                  <label className="space-y-1">
                    <span className="font-semibold text-[#5A5448]">Monthly Spend Cap (USD)</span>
                    <input
                      type="number"
                      step="0.01"
                      min={0}
                      placeholder={`Plan default: $${detail.effectiveLimits.monthlySpendLimitUsd ?? 'Unlimited'}`}
                      value={monthlySpendLimitUsd}
                      onChange={(e) => setMonthlySpendLimitUsd(e.target.value)}
                      className="w-full rounded-xl border border-[#E5DED1] bg-[#FAF6EE] px-3 py-2 text-xs text-[#292720]"
                    />
                  </label>
                  <label className="flex items-center gap-2 pt-5 cursor-pointer">
                    <input
                      type="checkbox"
                      checked={hardLimitEnabled}
                      onChange={(e) => setHardLimitEnabled(e.target.checked)}
                      className="h-4 w-4 accent-[#9C7D47]"
                    />
                    <span className="font-semibold text-[#292720]">
                      Enforce Hard Block on Server
                    </span>
                  </label>
                </div>

                <label className="block space-y-1 text-xs">
                  <span className="font-semibold text-[#5A5448]">Admin Note</span>
                  <input
                    type="text"
                    value={notes}
                    onChange={(e) => setNotes(e.target.value)}
                    placeholder="Reason for custom allowance or throttling..."
                    className="w-full rounded-xl border border-[#E5DED1] bg-[#FAF6EE] px-3 py-2 text-xs text-[#292720]"
                  />
                </label>

                {saveNotice && (
                  <div className="p-2.5 rounded-xl bg-emerald-50 border border-emerald-200 text-xs text-emerald-700 flex items-center gap-2">
                    <CheckCircle2 className="h-4 w-4" /> {saveNotice}
                  </div>
                )}

                <div className="flex flex-wrap items-center justify-end gap-2">
                  <button
                    type="button"
                    disabled={saving}
                    onClick={() => void saveOverride(true)}
                    className="inline-flex items-center gap-1.5 px-3 py-2 rounded-xl border border-[#E5DED1] bg-[#FAF6EE] hover:bg-[#EFE9DC] text-xs font-semibold text-[#5A5448]"
                  >
                    <RotateCcw className="h-3.5 w-3.5" /> Reset to Defaults
                  </button>
                  <button
                    type="button"
                    disabled={saving}
                    onClick={() => void saveOverride(false)}
                    className="inline-flex items-center gap-1.5 px-4 py-2 rounded-xl bg-[#292720] hover:bg-[#1B1D21] text-xs font-bold text-[#FAF6EE]"
                  >
                    <Save className="h-3.5 w-3.5" /> {saving ? 'Saving...' : 'Save Limits'}
                  </button>
                </div>
              </div>

              {/* Breakdown by Feature & Recent Telemetry (Privacy-Safe) */}
              <div className="bg-[#FFFCF5] border border-[#E5DED1] rounded-2xl p-5 space-y-3">
                <h3 className="text-xs font-bold uppercase tracking-wider text-[#292720]">
                  30-Day Feature & Model Breakdown
                </h3>
                {detail.byFeature.length === 0 ? (
                  <p className="text-xs text-[#777064]">No AI events recorded for this user in the past 30 days.</p>
                ) : (
                  <div className="divide-y divide-[#E5DED1] text-xs">
                    {detail.byFeature.map((f) => (
                      <div key={f.key} className="py-2 flex items-center justify-between gap-2">
                        <div>
                          <div className="font-semibold text-[#292720]">{formatFeatureLabel(f.key)}</div>
                          <div className="text-[11px] text-[#777064]">
                            {f.requests} calls • In {formatCompactTokens(f.inputTokens)} / Out {formatCompactTokens(f.outputTokens)} / Emb {formatCompactTokens(f.embeddingTokens)}
                          </div>
                        </div>
                        <div className="text-right font-bold text-[#9C7D47]">
                          {formatUsd(f.estimatedCostUsd)}
                          {showInr && (
                            <div className="text-[10px] font-normal text-[#777064]">
                              {formatInr(f.estimatedCostInr)}
                            </div>
                          )}
                        </div>
                      </div>
                    ))}
                  </div>
                )}
              </div>

              <div className="bg-[#FFFCF5] border border-[#E5DED1] rounded-2xl p-5 space-y-3">
                <h3 className="text-xs font-bold uppercase tracking-wider text-[#292720]">
                  Recent AI Requests (Prompts & Document Text Redacted)
                </h3>
                {detail.recentEvents.length === 0 ? (
                  <p className="text-xs text-[#777064]">No recorded AI attempts yet.</p>
                ) : (
                  <div className="space-y-2 max-h-80 overflow-y-auto">
                    {detail.recentEvents.map((ev) => (
                      <div
                        key={ev.id}
                        className="p-2.5 rounded-xl bg-[#FAF6EE] border border-[#E5DED1] text-[11px] flex items-center justify-between gap-2"
                      >
                        <div className="min-w-0">
                          <div className="font-semibold text-[#292720] truncate">
                            {formatFeatureLabel(ev.feature)} • <span className="font-mono text-[10px]">{ev.actualModel}</span>
                          </div>
                          <div className="text-[#777064]">
                            {formatShortTime(ev.createdAt)} • Attempt #{ev.attemptNumber}
                            {ev.isFallback ? ' (Fallback)' : ''}
                            {ev.durationMs != null ? ` • ${ev.durationMs}ms` : ''}
                          </div>
                          {ev.errorSummary && (
                            <div className="text-red-600 truncate">{ev.errorSummary}</div>
                          )}
                        </div>
                        <div className="text-right shrink-0">
                          <span
                            className={`inline-block px-2 py-0.5 rounded-full text-[10px] font-bold uppercase ${
                              ev.requestStatus === 'completed'
                                ? 'bg-emerald-100 text-emerald-700'
                                : ev.requestStatus === 'failed'
                                  ? 'bg-red-100 text-red-700'
                                  : 'bg-amber-100 text-amber-700'
                            }`}
                          >
                            {ev.requestStatus}
                          </span>
                          <div className="text-[#292720] font-semibold mt-0.5">
                            {ev.totalTokens != null ? `${formatCompactTokens(ev.totalTokens)} tok` : ev.tokenAccuracy}
                          </div>
                          <div className="text-[#777064]">
                            {formatUsd(ev.estimatedCostUsd)}
                          </div>
                        </div>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            </>
          )}
        </div>
      </div>
    </div>
  )
}
