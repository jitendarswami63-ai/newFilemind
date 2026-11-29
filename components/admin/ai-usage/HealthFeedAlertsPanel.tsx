'use client'

import React, { useState } from 'react'
import {
  Activity,
  AlertOctagon,
  AlertTriangle,
  Bell,
  CheckCircle2,
  Pause,
  Play,
  Save,
  ServerCrash,
  ShieldAlert,
} from 'lucide-react'
import type { AiAlertConfigRow, AiUsageSnapshot, SafeActivityFeedItem } from './types'
import {
  formatCompactTokens,
  formatFeatureLabel,
  formatShortTime,
  formatUsd,
} from './formatters'

interface HealthFeedAlertsPanelProps {
  snapshot: AiUsageSnapshot
  liveEvents: SafeActivityFeedItem[]
  onUpdated: () => void
}

export function HealthFeedAlertsPanel({
  snapshot,
  liveEvents,
  onUpdated,
}: HealthFeedAlertsPanelProps) {
  const [feedPaused, setFeedPaused] = useState(false)
  const [savingAlerts, setSavingAlerts] = useState(false)
  const [alertNotice, setAlertNotice] = useState<string | null>(null)
  const [configOverride, setConfigOverride] = useState<AiAlertConfigRow | null>(null)
  const configDraft = configOverride ?? snapshot.alertConfig
  const setConfigDraft = (updater: (prev: AiAlertConfigRow) => AiAlertConfigRow) => {
    setConfigOverride((prev) => updater(prev ?? snapshot.alertConfig))
  }

  const displayedFeed = feedPaused
    ? snapshot.activityFeed
    : liveEvents.length > 0
      ? liveEvents
      : snapshot.activityFeed

  const updateAlertStatus = async (
    alertId: string,
    status: 'acknowledged' | 'resolved'
  ) => {
    try {
      const res = await fetch('/api/admin/ai-usage/alerts', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ alertId, status }),
      })
      if (res.ok) onUpdated()
    } catch {}
  }

  const saveGlobalAlertConfig = async (e: React.FormEvent) => {
    e.preventDefault()
    setSavingAlerts(true)
    setAlertNotice(null)
    try {
      const res = await fetch('/api/admin/ai-usage/alerts', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          dailySpendBudgetUsd: Number(configDraft.daily_spend_budget_usd),
          monthlySpendBudgetUsd: Number(configDraft.monthly_spend_budget_usd),
          userWarningThresholds: configDraft.user_warning_thresholds || [75, 90, 100],
          highTokenRequestThreshold: Number(configDraft.high_token_request_threshold),
          spendSpikeHourlyUsd: Number(configDraft.spend_spike_hourly_usd),
          excessiveRetryThreshold: Number(configDraft.excessive_retry_threshold),
          repeatedQuotaErrorThreshold: Number(configDraft.repeated_quota_error_threshold),
          repeatedIndexingFailThreshold: Number(configDraft.repeated_indexing_fail_threshold),
          providerOutage5xxThreshold: Number(configDraft.provider_outage_5xx_threshold),
          windowMinutes: Number(configDraft.window_minutes),
        }),
      })
      if (!res.ok) throw new Error('Save failed')
      setAlertNotice('Global alert thresholds updated.')
      onUpdated()
    } catch {
      setAlertNotice('Failed saving alert configuration.')
    } finally {
      setSavingAlerts(false)
    }
  }

  return (
    <div className="space-y-6">
      {/* Section G: Real-Time Provider Health */}
      <div className="bg-[#FFFCF5] border border-[#E5DED1] rounded-2xl p-6 shadow-2xs space-y-4">
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2 border-b border-[#E5DED1] pb-4">
          <div>
            <h3 className="font-bold text-sm text-[#292720] flex items-center gap-2">
              <ServerCrash className="h-4 w-4 text-[#9C7D47]" />
              Real-Time Provider Health & Error Diagnostics
            </h3>
            <p className="text-[11px] text-[#777064]">
              {snapshot.providerQuotaRemaining.note}
            </p>
          </div>
          <span className="px-2.5 py-1 rounded-full bg-[#FAF6EE] border border-[#E5DED1] text-[10px] font-bold text-[#777064]">
            Remaining Provider Quota: Unavailable via API
          </span>
        </div>

        <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
          {snapshot.providerHealth.map((prov) => {
            const badgeStyle =
              prov.status === 'healthy'
                ? 'bg-emerald-100 text-emerald-700'
                : prov.status === 'quota_constrained'
                  ? 'bg-amber-100 text-amber-800'
                  : 'bg-red-100 text-red-700'

            return (
              <div
                key={prov.provider}
                className="p-4 rounded-xl border border-[#E5DED1] bg-[#FAF6EE]/60 space-y-3"
              >
                <div className="flex items-center justify-between">
                  <span className="text-sm font-extrabold uppercase tracking-wider text-[#292720]">
                    {prov.provider === 'nvidia' ? 'NVIDIA NIM' : prov.provider.toUpperCase()}
                  </span>
                  <span className={`px-2 py-0.5 rounded-full text-[10px] font-bold uppercase ${badgeStyle}`}>
                    {prov.status.replace('_', ' ')}
                  </span>
                </div>

                <div className="grid grid-cols-2 gap-2 text-xs">
                  <div className="p-2 rounded-lg bg-[#FFFCF5] border border-[#E5DED1]">
                    <div className="text-[10px] text-[#777064]">Success / Failed</div>
                    <div className="font-bold text-[#292720]">
                      <span className="text-emerald-700">{prov.successCount}</span> /{' '}
                      <span className="text-red-600">{prov.failedCount}</span>
                    </div>
                  </div>
                  <div className="p-2 rounded-lg bg-[#FFFCF5] border border-[#E5DED1]">
                    <div className="text-[10px] text-[#777064]">Avg Latency</div>
                    <div className="font-bold text-[#292720]">
                      {prov.avgLatencyMs != null ? `${prov.avgLatencyMs} ms` : 'N/A'}
                    </div>
                  </div>
                  <div className="p-2 rounded-lg bg-[#FFFCF5] border border-[#E5DED1]">
                    <div className="text-[10px] text-[#777064]">HTTP 429 Quota / 5xx</div>
                    <div className="font-bold text-[#292720]">
                      <span className="text-amber-700">{prov.quotaErrors429}</span> /{' '}
                      <span className="text-red-600">{prov.serverErrors5xx}</span>
                    </div>
                  </div>
                  <div className="p-2 rounded-lg bg-[#FFFCF5] border border-[#E5DED1]">
                    <div className="text-[10px] text-[#777064]">Retries / Fallbacks</div>
                    <div className="font-bold text-[#292720]">
                      {prov.retryCount} / {prov.fallbackCount}
                    </div>
                  </div>
                </div>

                <div className="flex items-center justify-between text-[11px] text-[#777064]">
                  <span>Embed fail: {prov.embeddingFailures}</span>
                  <span>Job fail: {prov.backgroundJobFailures}</span>
                </div>
              </div>
            )
          })}
        </div>

        {/* Recent Provider Errors */}
        {snapshot.recentErrors.length > 0 && (
          <div className="border-t border-[#E5DED1] pt-3 space-y-2">
            <h4 className="text-xs font-bold uppercase tracking-wider text-red-700 flex items-center gap-1.5">
              <AlertTriangle className="h-3.5 w-3.5" /> Recent Sanitized API Errors
            </h4>
            <div className="space-y-1.5 max-h-56 overflow-y-auto">
              {snapshot.recentErrors.map((err) => (
                <div
                  key={err.id}
                  className="p-2.5 rounded-xl bg-red-50/70 border border-red-200 text-xs flex flex-col sm:flex-row sm:items-center justify-between gap-2"
                >
                  <div className="min-w-0">
                    <span className="font-bold text-red-800 uppercase mr-1.5">
                      [{err.provider} {err.httpStatus || err.errorCode || 'ERR'}]
                    </span>
                    <span className="font-mono text-[11px] text-[#292720]">{err.actualModel}</span>
                    <span className="text-[#777064] ml-2">({formatFeatureLabel(err.feature)})</span>
                    <div className="text-[11px] text-red-700 truncate">{err.errorSummary}</div>
                  </div>
                  <div className="text-[10px] text-[#777064] shrink-0">
                    {formatShortTime(err.createdAt)} • {err.userEmail}
                  </div>
                </div>
              ))}
            </div>
          </div>
        )}
      </div>

      {/* Section H & I Split: Live Activity Feed + Alerts & Alert Threshold Config */}
      <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
        {/* Live Activity Feed */}
        <div className="bg-[#FFFCF5] border border-[#E5DED1] rounded-2xl p-5 shadow-2xs space-y-4">
          <div className="flex items-center justify-between border-b border-[#E5DED1] pb-3">
            <div>
              <h4 className="font-bold text-xs uppercase tracking-wider text-[#292720] flex items-center gap-2">
                <Activity className="h-4 w-4 text-[#10B981]" />
                Live Privacy-Safe AI Activity Stream
              </h4>
              <p className="text-[10px] text-[#777064]">
                Prompts, file text, and generated answers are strictly omitted.
              </p>
            </div>
            <button
              type="button"
              onClick={() => setFeedPaused((p) => !p)}
              className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg border border-[#E5DED1] bg-[#FAF6EE] text-[11px] font-semibold text-[#292720]"
            >
              {feedPaused ? <Play className="h-3 w-3" /> : <Pause className="h-3 w-3" />}
              {feedPaused ? 'Resume' : 'Pause'}
            </button>
          </div>

          <div className="space-y-2 max-h-[520px] overflow-y-auto pr-1">
            {displayedFeed.length === 0 ? (
              <p className="text-xs text-[#777064] py-8 text-center">
                Waiting for AI events... Trigger Ask AI, document upload, search, or voice features to observe live telemetry.
              </p>
            ) : (
              displayedFeed.map((ev) => {
                const statusBadge =
                  ev.requestStatus === 'completed'
                    ? 'bg-emerald-100 text-emerald-700'
                    : ev.requestStatus === 'active'
                      ? 'bg-amber-100 text-amber-800'
                      : 'bg-red-100 text-red-700'

                return (
                  <div
                    key={`${ev.id}-${ev.requestStatus}`}
                    className="p-3 rounded-xl bg-[#FAF6EE] border border-[#E5DED1] text-xs flex items-start justify-between gap-3"
                  >
                    <div className="min-w-0 space-y-0.5">
                      <div className="font-bold text-[#292720] truncate">
                        {formatFeatureLabel(ev.feature)}
                        {ev.isFallback && (
                          <span className="ml-1.5 px-1.5 py-0.5 rounded bg-amber-100 text-amber-800 text-[9px] font-bold">
                            FALLBACK #{ev.attemptNumber}
                          </span>
                        )}
                      </div>
                      <div className="text-[11px] text-[#5A5448] truncate">
                        {ev.userEmail} • <span className="font-mono text-[10px]">{ev.actualModel}</span>
                      </div>
                      <div className="text-[10px] text-[#777064]">
                        {formatShortTime(ev.createdAt)}
                        {ev.durationMs != null ? ` • ${ev.durationMs}ms` : ''}
                        {ev.audioSeconds != null ? ` • ${ev.audioSeconds}s audio` : ''}
                        {ev.ttsCharacters != null ? ` • ${ev.ttsCharacters} chars` : ''}
                      </div>
                      {ev.errorSummary && (
                        <div className="text-[10px] text-red-600 truncate">{ev.errorSummary}</div>
                      )}
                    </div>
                    <div className="text-right shrink-0 space-y-0.5">
                      <span className={`inline-block px-2 py-0.5 rounded-full text-[9px] font-bold uppercase ${statusBadge}`}>
                        {ev.requestStatus}
                      </span>
                      <div className="text-[11px] font-bold text-[#292720]">
                        {ev.totalTokens != null ? `${formatCompactTokens(ev.totalTokens)} tok` : ev.tokenAccuracy === 'unreported_by_provider' ? 'Unreported' : '...'}
                      </div>
                      <div className="text-[10px] text-[#9C7D47] font-semibold">
                        {formatUsd(ev.estimatedCostUsd)}
                      </div>
                    </div>
                  </div>
                )
              })
            )}
          </div>
        </div>

        {/* Alerts Ledger & Global Alert Rules */}
        <div className="space-y-6">
          <div className="bg-[#FFFCF5] border border-[#E5DED1] rounded-2xl p-5 shadow-2xs space-y-3">
            <div className="border-b border-[#E5DED1] pb-3 flex items-center justify-between">
              <h4 className="font-bold text-xs uppercase tracking-wider text-[#292720] flex items-center gap-2">
                <Bell className="h-4 w-4 text-red-600" />
                Active & Historical Alerts
              </h4>
              <span className="text-[10px] font-bold text-[#777064]">
                {snapshot.alerts.filter((a) => a.status === 'open').length} open
              </span>
            </div>

            <div className="space-y-2 max-h-64 overflow-y-auto">
              {snapshot.alerts.length === 0 ? (
                <p className="text-xs text-[#777064] py-6 text-center flex flex-col items-center gap-1.5">
                  <CheckCircle2 className="h-5 w-5 text-[#10B981]" />
                  No active AI anomalies or budget alerts.
                </p>
              ) : (
                snapshot.alerts.map((al) => (
                  <div
                    key={al.id}
                    className={`p-3 rounded-xl border text-xs space-y-1.5 ${
                      al.status === 'resolved'
                        ? 'bg-[#FAF6EE]/40 border-[#E5DED1] opacity-70'
                        : al.severity === 'critical'
                          ? 'bg-red-50 border-red-200'
                          : 'bg-amber-50 border-amber-200'
                    }`}
                  >
                    <div className="flex items-start justify-between gap-2">
                      <div className="font-bold text-[#292720] flex items-center gap-1.5">
                        <AlertOctagon className="h-3.5 w-3.5 text-red-600 shrink-0" />
                        {al.title}
                        {al.occurrence_count > 1 && (
                          <span className="text-[10px] font-mono px-1.5 py-0.5 rounded bg-white/80 border">
                            x{al.occurrence_count}
                          </span>
                        )}
                      </div>
                      <span className="text-[10px] uppercase font-bold text-[#777064]">
                        {al.status}
                      </span>
                    </div>
                    <p className="text-[11px] text-[#5A5448]">{al.message}</p>
                    <div className="flex items-center justify-between pt-1">
                      <span className="text-[10px] text-[#777064]">
                        {formatShortTime(al.last_triggered_at)}
                      </span>
                      {al.status !== 'resolved' && (
                        <div className="flex items-center gap-2">
                          {al.status === 'open' && (
                            <button
                              type="button"
                              onClick={() => void updateAlertStatus(al.id, 'acknowledged')}
                              className="text-[10px] font-bold text-[#9C7D47] hover:underline"
                            >
                              Acknowledge
                            </button>
                          )}
                          <button
                            type="button"
                            onClick={() => void updateAlertStatus(al.id, 'resolved')}
                            className="text-[10px] font-bold text-emerald-700 hover:underline"
                          >
                            Resolve
                          </button>
                        </div>
                      )}
                    </div>
                  </div>
                ))
              )}
            </div>
          </div>

          {/* Global Alert Threshold Configuration */}
          <form
            onSubmit={saveGlobalAlertConfig}
            className="bg-[#FFFCF5] border border-[#E5DED1] rounded-2xl p-5 shadow-2xs space-y-3 text-xs"
          >
            <div className="border-b border-[#E5DED1] pb-2.5">
              <h4 className="font-bold text-xs uppercase tracking-wider text-[#292720] flex items-center gap-2">
                <ShieldAlert className="h-4 w-4 text-[#9C7D47]" />
                Global Alert Thresholds & Spend Budgets
              </h4>
            </div>

            {alertNotice && (
              <div className="p-2 rounded-lg bg-emerald-50 border border-emerald-200 text-emerald-700 text-[11px]">
                {alertNotice}
              </div>
            )}

            <div className="grid grid-cols-2 sm:grid-cols-3 gap-2.5">
              <label className="space-y-1">
                <span className="text-[11px] text-[#5A5448] font-medium">Daily Budget (USD)</span>
                <input
                  type="number"
                  step="0.5"
                  value={configDraft.daily_spend_budget_usd}
                  onChange={(e) =>
                    setConfigDraft((c) => ({ ...c, daily_spend_budget_usd: Number(e.target.value) }))
                  }
                  className="w-full rounded-lg border border-[#E5DED1] bg-[#FAF6EE] px-2.5 py-1.5 text-xs"
                />
              </label>
              <label className="space-y-1">
                <span className="text-[11px] text-[#5A5448] font-medium">Monthly Budget (USD)</span>
                <input
                  type="number"
                  step="1"
                  value={configDraft.monthly_spend_budget_usd}
                  onChange={(e) =>
                    setConfigDraft((c) => ({ ...c, monthly_spend_budget_usd: Number(e.target.value) }))
                  }
                  className="w-full rounded-lg border border-[#E5DED1] bg-[#FAF6EE] px-2.5 py-1.5 text-xs"
                />
              </label>
              <label className="space-y-1">
                <span className="text-[11px] text-[#5A5448] font-medium">Hourly Spike (USD)</span>
                <input
                  type="number"
                  step="0.5"
                  value={configDraft.spend_spike_hourly_usd}
                  onChange={(e) =>
                    setConfigDraft((c) => ({ ...c, spend_spike_hourly_usd: Number(e.target.value) }))
                  }
                  className="w-full rounded-lg border border-[#E5DED1] bg-[#FAF6EE] px-2.5 py-1.5 text-xs"
                />
              </label>
              <label className="space-y-1">
                <span className="text-[11px] text-[#5A5448] font-medium">Single Req Tokens</span>
                <input
                  type="number"
                  step="1000"
                  value={configDraft.high_token_request_threshold}
                  onChange={(e) =>
                    setConfigDraft((c) => ({
                      ...c,
                      high_token_request_threshold: Number(e.target.value),
                    }))
                  }
                  className="w-full rounded-lg border border-[#E5DED1] bg-[#FAF6EE] px-2.5 py-1.5 text-xs"
                />
              </label>
              <label className="space-y-1">
                <span className="text-[11px] text-[#5A5448] font-medium">429 Error Threshold</span>
                <input
                  type="number"
                  value={configDraft.repeated_quota_error_threshold}
                  onChange={(e) =>
                    setConfigDraft((c) => ({
                      ...c,
                      repeated_quota_error_threshold: Number(e.target.value),
                    }))
                  }
                  className="w-full rounded-lg border border-[#E5DED1] bg-[#FAF6EE] px-2.5 py-1.5 text-xs"
                />
              </label>
              <label className="space-y-1">
                <span className="text-[11px] text-[#5A5448] font-medium">Outage 5xx Count</span>
                <input
                  type="number"
                  value={configDraft.provider_outage_5xx_threshold}
                  onChange={(e) =>
                    setConfigDraft((c) => ({
                      ...c,
                      provider_outage_5xx_threshold: Number(e.target.value),
                    }))
                  }
                  className="w-full rounded-lg border border-[#E5DED1] bg-[#FAF6EE] px-2.5 py-1.5 text-xs"
                />
              </label>
            </div>

            <button
              type="submit"
              disabled={savingAlerts}
              className="inline-flex items-center gap-1.5 rounded-xl bg-[#292720] hover:bg-[#1B1D21] px-4 py-2 text-xs font-bold text-[#FAF6EE]"
            >
              <Save className="h-3.5 w-3.5" />
              {savingAlerts ? 'Saving...' : 'Save Alert Rules'}
            </button>
          </form>
        </div>
      </div>
    </div>
  )
}
