'use client'

import React, { useCallback, useEffect, useRef, useState } from 'react'
import {
  Activity,
  AlertTriangle,
  BarChart3,
  Clock,
  Coins,
  Cpu,
  Database,
  IndianRupee,
  RefreshCw,
  ShieldAlert,
  Sparkles,
  Users,
  Wifi,
  WifiOff,
  Zap,
} from 'lucide-react'
import type {
  AiUsageSnapshot,
  AiUsageUserConsumptionRow,
  LiveBroadcastPulse,
  SafeActivityFeedItem,
} from './types'
import {
  formatCompactTokens,
  formatFeatureLabel,
  formatInr,
  formatShortTime,
  formatUsd,
} from './formatters'
import { useAdminAiRealtime } from './useAdminAiRealtime'
import { UsageChartsPanel } from './UsageChartsPanel'
import { UsersConsumptionPanel } from './UsersConsumptionPanel'
import { FinanceAndLimitsPanel } from './FinanceAndLimitsPanel'
import { HealthFeedAlertsPanel } from './HealthFeedAlertsPanel'
import { UserDetailDrawer } from './UserDetailDrawer'
import { TokenBudgetCenter } from './TokenBudgetCenter'
import { ProviderCommandPanel } from './ProviderCommandPanel'
import { CommandCenterInsightsPanel } from './CommandCenterInsightsPanel'
import { OperationsExplorerPanel } from './OperationsExplorerPanel'
import { ModelAllocationPanel } from './ModelAllocationPanel'
import type { AiCommandCenterSnapshot } from '@/lib/admin/ai-command-center-data'

interface AiUsageDashboardProps {
  initialSnapshot: AiUsageSnapshot
  initialCommandCenter: AiCommandCenterSnapshot
  initialUsers: {
    users: AiUsageUserConsumptionRow[]
    total: number
    page: number
    totalPages: number
  }
}

type DashboardTab =
  | 'overview'
  | 'model_allocations'
  | 'providers'
  | 'insights'
  | 'users_limits'
  | 'leaderboards_finance'
  | 'health_alerts'

export function AiUsageDashboard({
  initialSnapshot,
  initialCommandCenter,
  initialUsers,
}: AiUsageDashboardProps) {
  const [snapshot, setSnapshot] = useState<AiUsageSnapshot>(initialSnapshot)
  const [commandCenter, setCommandCenter] = useState<AiCommandCenterSnapshot>(initialCommandCenter)
  const [refreshTick, setRefreshTick] = useState(0)
  const [liveFeed, setLiveFeed] = useState<SafeActivityFeedItem[]>(initialSnapshot.activityFeed)

  const [usersData, setUsersData] = useState(initialUsers)
  const [usersLoading, setUsersLoading] = useState(false)

  const [activeTab, setActiveTab] = useState<DashboardTab>('overview')
  const [showInr, setShowInr] = useState(true)
  const [isRefreshing, setIsRefreshing] = useState(false)

  // Filters
  const [range, setRange] = useState<string>(initialSnapshot.window.range || '24h')
  const [customFrom, setCustomFrom] = useState<string>('')
  const [customTo, setCustomTo] = useState<string>('')
  const [planFilter, setPlanFilter] = useState<string>('all')
  const [featureFilter, setFeatureFilter] = useState<string>('all')
  const [providerFilter, setProviderFilter] = useState<string>('all')

  // Users pagination & search
  const [userSearch, setUserSearch] = useState('')
  const [userSort, setUserSort] = useState('tokens_desc')
  const [userPage, setUserPage] = useState(1)
  const [selectedUserId, setSelectedUserId] = useState<string | null>(null)

  const filtersRef = useRef({
    range,
    customFrom,
    customTo,
    planFilter,
    featureFilter,
    providerFilter,
    userSearch,
    userSort,
    userPage,
  })
  useEffect(() => {
    filtersRef.current = {
      range,
      customFrom,
      customTo,
      planFilter,
      featureFilter,
      providerFilter,
      userSearch,
      userSort,
      userPage,
    }
  }, [
    range,
    customFrom,
    customTo,
    planFilter,
    featureFilter,
    providerFilter,
    userSearch,
    userSort,
    userPage,
  ])

  const refreshSnapshot = useCallback(async (showSpinner = true) => {
    const f = filtersRef.current
    if (showSpinner) setIsRefreshing(true)
    try {
      const qs = new URLSearchParams({
        range: f.range,
        plan: f.planFilter,
        feature: f.featureFilter,
        provider: f.providerFilter,
      })
      if (f.range === 'custom' && f.customFrom && f.customTo) {
        qs.set('from', f.customFrom)
        qs.set('to', f.customTo)
      }
      const res = await fetch(`/api/admin/ai-usage?${qs.toString()}`)
      if (res.ok) {
        const nextSnap = (await res.json()) as AiUsageSnapshot
        setSnapshot(nextSnap)
        setLiveFeed(nextSnap.activityFeed)
      }
    } catch {}
    finally {
      setIsRefreshing(false)
    }
  }, [])

  const refreshUsers = useCallback(async (showSpinner = true) => {
    const f = filtersRef.current
    if (showSpinner) setUsersLoading(true)
    try {
      const qs = new URLSearchParams({
        plan: f.planFilter,
        feature: f.featureFilter,
        range: f.range,
        sort: f.userSort,
        page: String(f.userPage),
        limit: '25',
      })
      if (f.userSearch.trim()) qs.set('search', f.userSearch.trim())
      if (f.range === 'custom' && f.customFrom && f.customTo) {
        qs.set('from', f.customFrom)
        qs.set('to', f.customTo)
      }
      const res = await fetch(`/api/admin/ai-usage/users?${qs.toString()}`)
      if (res.ok) {
        const nextUsers = await res.json()
        setUsersData({
          users: nextUsers.users || [],
          total: nextUsers.total || 0,
          page: nextUsers.page || 1,
          totalPages: nextUsers.totalPages || 1,
        })
      }
    } catch {}
    finally {
      setUsersLoading(false)
    }
  }, [])

  const refreshCommandCenter = useCallback(async () => {
    const f = filtersRef.current
    try {
      const qs = new URLSearchParams({ range: f.range })
      if (f.range === 'custom' && f.customFrom && f.customTo) {
        qs.set('from', f.customFrom)
        qs.set('to', f.customTo)
      }
      const res = await fetch(`/api/admin/ai-usage/command-center?${qs.toString()}`)
      if (res.ok) {
        const nextCc = (await res.json()) as AiCommandCenterSnapshot
        setCommandCenter(nextCc)
      }
    } catch {}
  }, [])

  const handleFullRefresh = useCallback(() => {
    void refreshSnapshot()
    void refreshUsers()
    void refreshCommandCenter()
    setRefreshTick((t) => t + 1)
  }, [refreshSnapshot, refreshUsers, refreshCommandCenter])

  const handleRealtimePulse = useCallback((pulse: LiveBroadcastPulse) => {
    const p = pulse.payload

    if (
      pulse.event === 'request_started' ||
      pulse.event === 'request_completed' ||
      pulse.event === 'request_failed'
    ) {
      const incomingId = String(p.id || `${p.request_id}-${p.attempt_number || 1}`)
      const item: SafeActivityFeedItem = {
        id: incomingId,
        requestId: String(p.request_id || incomingId),
        attemptNumber: Number(p.attempt_number || 1),
        userId: p.user_id ? String(p.user_id) : null,
        userEmail: p.user_id ? String(p.user_id).slice(0, 8) + '...' : 'System / Worker',
        userName: p.user_id ? 'User' : 'System',
        provider: String(p.provider || 'gemini'),
        requestedModel: String(p.requested_model || p.actual_model || ''),
        actualModel: String(p.actual_model || ''),
        feature: String(p.feature || 'ai_operation'),
        operationType: String(p.operation_type || 'generate'),
        triggerSource: p.trigger_source ? String(p.trigger_source) : null,
        isFallback: Boolean(p.is_fallback),
        isByok: Boolean(p.is_byok),
        requestStatus: String(
          p.request_status || (pulse.event === 'request_started' ? 'active' : 'completed')
        ),
        inputTokens: p.input_tokens != null ? Number(p.input_tokens) : null,
        outputTokens: p.output_tokens != null ? Number(p.output_tokens) : null,
        thinkingTokens: p.thinking_tokens != null ? Number(p.thinking_tokens) : null,
        cachedTokens: p.cached_tokens != null ? Number(p.cached_tokens) : null,
        embeddingTokens: p.embedding_tokens != null ? Number(p.embedding_tokens) : null,
        totalTokens: p.total_tokens != null ? Number(p.total_tokens) : null,
        audioSeconds: p.audio_seconds != null ? Number(p.audio_seconds) : null,
        ttsCharacters: p.tts_characters != null ? Number(p.tts_characters) : null,
        tokenAccuracy: String(p.token_accuracy || 'provider_reported'),
        estimatedCostUsd: p.estimated_cost_usd != null ? Number(p.estimated_cost_usd) : null,
        estimatedCostInr: p.estimated_cost_inr != null ? Number(p.estimated_cost_inr) : null,
        costStatus: String(p.cost_status || 'estimated'),
        durationMs: p.duration_ms != null ? Number(p.duration_ms) : null,
        httpStatus: p.http_status != null ? Number(p.http_status) : null,
        errorCode: p.error_code ? String(p.error_code) : null,
        errorSummary: p.error_summary ? String(p.error_summary) : null,
        createdAt: pulse.emitted_at,
        completedAt: pulse.event === 'request_started' ? null : pulse.emitted_at,
      }

      setLiveFeed((prev) => {
        const filtered = prev.filter(
          (row) =>
            !(
              row.requestId === item.requestId &&
              row.attemptNumber === item.attemptNumber
            )
        )
        return [item, ...filtered].slice(0, 50)
      })

      setSnapshot((prev) => {
        const nextOverview = { ...prev.overview }
        if (pulse.event === 'request_started') {
          nextOverview.currentlyActiveRequests += 1
        } else {
          nextOverview.currentlyActiveRequests = Math.max(
            0,
            nextOverview.currentlyActiveRequests - 1
          )
        }
        return { ...prev, overview: nextOverview }
      })
    } else if (pulse.event === 'job_status_changed') {
      const jobItem: SafeActivityFeedItem = {
        id: `job-${pulse.emitted_at}-${Math.random()}`,
        requestId: String(p.document_id || pulse.emitted_at),
        attemptNumber: 1,
        userId: p.user_id ? String(p.user_id) : null,
        userEmail: p.user_id ? String(p.user_id).slice(0, 8) + '...' : 'System Worker',
        userName: 'Pipeline',
        provider: 'filemind',
        requestedModel: String(p.status || 'job_update'),
        actualModel: String(p.detail || p.status || 'pipeline'),
        feature: String(p.feature || 'document_extraction'),
        operationType: String(p.status || 'job_status_changed'),
        triggerSource: 'pipeline',
        isFallback: false,
        isByok: false,
        requestStatus: String(p.status || '').includes('fail') ? 'failed' : 'completed',
        inputTokens: null,
        outputTokens: null,
        thinkingTokens: null,
        cachedTokens: null,
        embeddingTokens: null,
        totalTokens: null,
        audioSeconds: null,
        ttsCharacters: null,
        tokenAccuracy: 'provider_reported',
        estimatedCostUsd: null,
        estimatedCostInr: null,
        costStatus: 'estimated',
        durationMs: null,
        httpStatus: null,
        errorCode: null,
        errorSummary: String(p.status || '').includes('fail') ? String(p.detail || '') : null,
        createdAt: pulse.emitted_at,
        completedAt: pulse.emitted_at,
      }
      setLiveFeed((prev) => [jobItem, ...prev].slice(0, 50))
    }
  }, [])

  const { connectionStatus, lastEventAt, eventsReceived } = useAdminAiRealtime({
    enabled: !snapshot.migrationPending,
    onPulse: handleRealtimePulse,
    onRefreshRequested: handleFullRefresh,
  })

  // Trigger snapshot refresh cleanly when filters change
  const isFirstRender = useRef(true)
  useEffect(() => {
    if (isFirstRender.current) {
      isFirstRender.current = false
      return
    }
    if (range === 'custom' && (!customFrom || !customTo)) return
    const t = setTimeout(() => {
      void refreshSnapshot(false)
      void refreshUsers(false)
      void refreshCommandCenter()
    }, 0)
    return () => clearTimeout(t)
  }, [range, customFrom, customTo, planFilter, featureFilter, providerFilter, refreshSnapshot, refreshUsers, refreshCommandCenter])

  // Debounce user search / sort / page changes
  const isFirstUsersRender = useRef(true)
  useEffect(() => {
    if (isFirstUsersRender.current) {
      isFirstUsersRender.current = false
      return
    }
    const t = setTimeout(() => {
      void refreshUsers()
    }, 220)
    return () => clearTimeout(t)
  }, [userSearch, userSort, userPage, refreshUsers])

  const ov = snapshot.overview
  const openAlertCount = snapshot.alerts.filter((a) => a.status === 'open').length

  const kpiCards = [
    { label: 'Input Tokens Today', value: formatCompactTokens(ov.totalInputTokensToday), sub: `${ov.totalInputTokensToday.toLocaleString()} exact` },
    { label: 'Output Tokens Today', value: formatCompactTokens(ov.totalOutputTokensToday), sub: `${ov.totalOutputTokensToday.toLocaleString()} exact` },
    { label: 'Thinking Tokens', value: formatCompactTokens(ov.totalThinkingTokensToday), sub: 'Billable reasoning tokens' },
    { label: 'Cached Tokens', value: formatCompactTokens(ov.totalCachedTokensToday), sub: 'Cache-hit input tokens' },
    { label: 'Embedding Tokens', value: formatCompactTokens(ov.totalEmbeddingTokensToday), sub: 'Vectors + search queries' },
    { label: 'Combined AI Tokens', value: formatCompactTokens(ov.combinedTokensToday), sub: 'Total platform consumption today', accent: true },
    { label: 'Est. Spend Today', value: formatUsd(ov.estimatedCostTodayUsd), sub: showInr ? formatInr(ov.estimatedCostTodayInr) : 'USD estimate only', accent: true },
    { label: 'Est. Spend This Month', value: formatUsd(ov.estimatedCostMonthUsd), sub: showInr ? formatInr(ov.estimatedCostMonthInr) : 'Monthly estimated run-rate' },
    { label: 'Total AI Requests', value: ov.totalRequestsToday.toLocaleString(), sub: `${ov.successfulRequestsToday} ok / ${ov.failedRequestsToday} fail` },
    { label: 'Active AI Requests', value: ov.currentlyActiveRequests.toLocaleString(), sub: `${ov.activeUsersToday} active users today`, pulse: ov.currentlyActiveRequests > 0 },
    { label: 'Quota Errors (429)', value: ov.quotaErrors429Today.toLocaleString(), sub: `${ov.serverErrors5xxToday} HTTP 5xx errors`, danger: ov.quotaErrors429Today > 0 },
    { label: 'Avg Response Time', value: ov.avgResponseTimeMsToday != null ? `${ov.avgResponseTimeMsToday} ms` : 'N/A', sub: 'Mean provider latency today' },
  ]

  return (
    <div className="space-y-6">
      {/* Header Banner */}
      <div className="bg-[#FFFCF5] border border-[#E5DED1] rounded-2xl p-6 shadow-2xs space-y-4">
        <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-4">
          <div className="space-y-1">
            <div className="flex flex-wrap items-center gap-2">
              <span className="inline-flex items-center gap-1.5 px-2.5 py-0.5 rounded-full bg-[#9C7D47]/15 border border-[#9C7D47]/30 text-[10px] font-bold text-[#9C7D47] uppercase tracking-wider">
                <Cpu className="h-3 w-3" /> AI Telemetry & Cost Intelligence
              </span>
              <span
                className={`inline-flex items-center gap-1.5 px-2.5 py-0.5 rounded-full text-[10px] font-bold uppercase tracking-wider border ${
                  connectionStatus === 'connected'
                    ? 'bg-emerald-50 border-emerald-200 text-emerald-700'
                    : connectionStatus === 'migration_pending'
                      ? 'bg-amber-50 border-amber-200 text-amber-800'
                      : 'bg-amber-50 border-amber-200 text-amber-700'
                }`}
              >
                {connectionStatus === 'connected' ? (
                  <>
                    <Wifi className="h-3 w-3" />
                    <span className="h-1.5 w-1.5 rounded-full bg-emerald-500 animate-pulse" />
                    LIVE STREAMING ({eventsReceived})
                  </>
                ) : connectionStatus === 'migration_pending' ? (
                  <>
                    <Database className="h-3 w-3" /> Migration 19 Pending
                  </>
                ) : (
                  <>
                    <WifiOff className="h-3 w-3" /> {connectionStatus}
                  </>
                )}
              </span>
              {lastEventAt && (
                <span className="text-[10px] text-[#777064] inline-flex items-center gap-1">
                  <Clock className="h-3 w-3" /> Last push: {formatShortTime(lastEventAt)}
                </span>
              )}
            </div>
            <h1 className="text-2xl font-extrabold tracking-tight text-[#292720]">
              Live AI Usage, Token Analytics & Cost Intelligence
            </h1>
            <p className="text-xs text-[#777064]">
              Real-time monitoring across Gemini, NVIDIA NIM, and Deepgram operations, per-user limits, pricing versions, provider health, and alerts.
            </p>
          </div>

          <div className="flex flex-wrap items-center gap-2 self-start lg:self-center">
            <button
              type="button"
              onClick={() => setShowInr((v) => !v)}
              className={`inline-flex items-center gap-1.5 px-3 py-2 rounded-xl border text-xs font-bold transition-all ${
                showInr
                  ? 'bg-[#292720] border-[#292720] text-[#FAF6EE]'
                  : 'bg-[#FAF6EE] border-[#E5DED1] text-[#292720]'
              }`}
            >
              <IndianRupee className="h-3.5 w-3.5" />
              USD + INR (₹{snapshot.fxRate.rate.toFixed(2)})
            </button>

            <button
              type="button"
              onClick={() => {
                void refreshSnapshot(true)
                void refreshUsers(true)
              }}
              disabled={isRefreshing}
              className="inline-flex items-center gap-1.5 px-3 py-2 rounded-xl border border-[#E5DED1] bg-[#FAF6EE] hover:bg-[#EFE9DC] text-xs font-bold text-[#292720]"
            >
              <RefreshCw className={`h-3.5 w-3.5 ${isRefreshing ? 'animate-spin' : ''}`} />
              Sync Snapshot
            </button>
          </div>
        </div>

        {/* Notices: Migration Pending + Estimated vs Actual Cost Disclaimer */}
        {snapshot.migrationPending && (
          <div className="p-3.5 rounded-xl bg-amber-50 border border-amber-300 text-xs text-amber-900 flex items-start gap-2.5">
            <AlertTriangle className="h-4 w-4 text-amber-700 shrink-0 mt-0.5" />
            <div>
              <strong>Database Migration Pending:</strong>{' '}
              <code>supabase/migrations/19_ai_usage_cost_intelligence.sql</code> has not been applied to your Supabase database yet. Once applied, historical rollups, atomic quotas, pricing versions, alerts, and live Broadcast updates become active immediately.
            </div>
          </div>
        )}

        <div className="px-3.5 py-2 rounded-xl bg-[#FAF6EE] border border-[#E5DED1] text-[11px] text-[#5A5448] flex flex-wrap items-center justify-between gap-2">
          <span>
            <strong>Cost Disclosure:</strong> {snapshot.costBillingNotice}
          </span>
          <span className="text-[10px] text-[#777064]">
            FX Source: {snapshot.fxRate.source} ({formatShortTime(snapshot.fxRate.recorded_at)})
          </span>
        </div>

        {/* Global Filters & Navigation Tabs */}
        <div className="flex flex-col xl:flex-row xl:items-center justify-between gap-3 pt-1">
          <div className="flex flex-wrap items-center gap-1.5">
            {[
              { id: 'overview', label: 'Executive Overview', icon: BarChart3 },
              { id: 'model_allocations', label: 'Model Allocations & Agents', icon: Database },
              { id: 'providers', label: 'Provider Intelligence', icon: Cpu },
              { id: 'insights', label: 'Cost, Docs & Latency', icon: Activity },
              { id: 'users_limits', label: 'Users & Limits', icon: Users },
              { id: 'leaderboards_finance', label: 'Leaderboards & Pricing', icon: Coins },
              { id: 'health_alerts', label: `Operations & Alerts${openAlertCount > 0 ? ` (${openAlertCount})` : ''}`, icon: ShieldAlert },
            ].map((t) => {
              const Icon = t.icon
              const active = activeTab === t.id
              return (
                <button
                  key={t.id}
                  type="button"
                  onClick={() => setActiveTab(t.id as DashboardTab)}
                  className={`inline-flex items-center gap-1.5 px-3.5 py-2 rounded-xl text-xs font-bold transition-all ${
                    active
                      ? 'bg-[#9C7D47] text-white shadow-xs'
                      : 'bg-[#FAF6EE] border border-[#E5DED1] text-[#5A5448] hover:text-[#292720]'
                  }`}
                >
                  <Icon className="h-3.5 w-3.5" />
                  {t.label}
                </button>
              )
            })}
          </div>

          <div className="flex flex-wrap items-center gap-2 text-xs">
            <select
              value={range}
              onChange={(e) => setRange(e.target.value)}
              className="rounded-xl border border-[#E5DED1] bg-[#FAF6EE] px-2.5 py-1.5 font-semibold text-[#292720]"
            >
              <option value="1h">Last 1 Hour</option>
              <option value="today">Today</option>
              <option value="24h">Last 24 Hours</option>
              <option value="7d">Last 7 Days</option>
              <option value="30d">Last 30 Days</option>
              <option value="this_month">This Month</option>
              <option value="all_time">All Time</option>
              <option value="custom">Custom Range</option>
            </select>

            {range === 'custom' && (
              <>
                <input
                  type="date"
                  value={customFrom}
                  onChange={(e) => setCustomFrom(e.target.value)}
                  className="rounded-xl border border-[#E5DED1] bg-[#FAF6EE] px-2 py-1.5 text-xs"
                />
                <input
                  type="date"
                  value={customTo}
                  onChange={(e) => setCustomTo(e.target.value)}
                  className="rounded-xl border border-[#E5DED1] bg-[#FAF6EE] px-2 py-1.5 text-xs"
                />
              </>
            )}

            <select
              value={planFilter}
              onChange={(e) => setPlanFilter(e.target.value)}
              className="rounded-xl border border-[#E5DED1] bg-[#FAF6EE] px-2.5 py-1.5 font-semibold text-[#292720]"
            >
              <option value="all">All Plans</option>
              <option value="free">Free</option>
              <option value="pro">Pro</option>
              <option value="elite">Elite</option>
            </select>

            <select
              value={providerFilter}
              onChange={(e) => setProviderFilter(e.target.value)}
              className="rounded-xl border border-[#E5DED1] bg-[#FAF6EE] px-2.5 py-1.5 font-semibold text-[#292720]"
            >
              <option value="all">All Providers</option>
              <option value="gemini">Gemini</option>
              <option value="nvidia">NVIDIA NIM</option>
              <option value="deepgram">Deepgram</option>
            </select>

            <select
              value={featureFilter}
              onChange={(e) => setFeatureFilter(e.target.value)}
              className="rounded-xl border border-[#E5DED1] bg-[#FAF6EE] px-2.5 py-1.5 font-semibold text-[#292720]"
            >
              <option value="all">All AI Features</option>
              <option value="ask_ai">Ask AI Generation</option>
              <option value="ask_ai_retrieval_embedding">Ask AI Query Embedding</option>
              <option value="semantic_search_embedding">Semantic Search Embedding</option>
              <option value="semantic_indexing_embedding">Vector Indexing Embedding</option>
              <option value="pdf_ocr_extraction">PDF Vision OCR</option>
              <option value="pdf_ocr_bisection">PDF Bisection OCR</option>
              <option value="document_metadata_synthesis">Metadata Synthesis</option>
              <option value="image_ocr_analysis">Image Vision OCR</option>
              <option value="audio_stt">Voice STT</option>
              <option value="audio_tts">Voice TTS</option>
            </select>
          </div>
        </div>
      </div>

      {/* Prominent Live Token Budget & Consumption Center */}
      <TokenBudgetCenter
        data={commandCenter.tokenBudgets}
        onUpdated={handleFullRefresh}
      />

      {/* Section A: Live Overview KPI Grid */}
      <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-4 xl:grid-cols-6 gap-3">
        {kpiCards.map((c) => (
          <div
            key={c.label}
            className={`rounded-2xl p-4 border shadow-2xs space-y-1 ${
              c.danger
                ? 'bg-red-50/70 border-red-200'
                : c.accent
                  ? 'bg-[#FFFCF5] border-[#9C7D47]/40'
                  : 'bg-[#FFFCF5] border-[#E5DED1]'
            }`}
          >
            <div className="text-[10px] font-bold uppercase tracking-wider text-[#777064] flex items-center justify-between gap-1">
              <span className="truncate">{c.label}</span>
              {c.pulse && (
                <Zap className="h-3 w-3 text-[#10B981] animate-pulse shrink-0" />
              )}
            </div>
            <div className="text-xl font-extrabold text-[#292720] tracking-tight">
              {c.value}
            </div>
            <div className="text-[10px] text-[#777064] truncate">{c.sub}</div>
          </div>
        ))}
      </div>

      {/* Tab Content */}
      {activeTab === 'overview' && (
        <div className="space-y-6">
          <UsageChartsPanel
            timeSeries={snapshot.timeSeries}
            byModel={snapshot.byModel}
            byFeature={snapshot.byFeature}
            byPlan={snapshot.byPlan}
            showInr={showInr}
          />

          {/* Compact Live Pulse Preview */}
          <div className="bg-[#FFFCF5] border border-[#E5DED1] rounded-2xl p-5 shadow-2xs space-y-3">
            <div className="flex items-center justify-between border-b border-[#E5DED1] pb-2.5">
              <h3 className="text-xs font-bold uppercase tracking-wider text-[#292720] flex items-center gap-2">
                <Activity className="h-4 w-4 text-[#10B981]" />
                Recent Live AI Operations ({liveFeed.length})
              </h3>
              <button
                type="button"
                onClick={() => setActiveTab('health_alerts')}
                className="text-xs font-bold text-[#9C7D47] hover:underline flex items-center gap-1"
              >
                <Sparkles className="h-3.5 w-3.5" /> Open Full Activity Feed & Provider Health
              </button>
            </div>
            {liveFeed.length === 0 ? (
              <p className="text-xs text-[#777064] py-4 text-center">
                No AI telemetry events recorded yet. Events stream here live without refreshing.
              </p>
            ) : (
              <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-2.5">
                {liveFeed.slice(0, 6).map((ev) => (
                  <div
                    key={`${ev.id}-${ev.requestStatus}`}
                    className="p-3 rounded-xl bg-[#FAF6EE] border border-[#E5DED1] text-xs flex items-center justify-between gap-2"
                  >
                    <div className="min-w-0">
                      <div className="font-bold text-[#292720] truncate">
                        {formatFeatureLabel(ev.feature)}
                      </div>
                      <div className="text-[10px] text-[#777064] truncate">
                        {ev.userEmail} • {ev.actualModel}
                      </div>
                    </div>
                    <div className="text-right shrink-0">
                      <span
                        className={`px-1.5 py-0.5 rounded-full text-[9px] font-bold uppercase ${
                          ev.requestStatus === 'completed'
                            ? 'bg-emerald-100 text-emerald-700'
                            : ev.requestStatus === 'active'
                              ? 'bg-amber-100 text-amber-800'
                              : 'bg-red-100 text-red-700'
                        }`}
                      >
                        {ev.requestStatus}
                      </span>
                      <div className="text-[10px] font-semibold text-[#292720] mt-0.5">
                        {ev.totalTokens != null ? `${formatCompactTokens(ev.totalTokens)} tok` : formatShortTime(ev.createdAt)}
                      </div>
                    </div>
                  </div>
                ))}
              </div>
            )}
          </div>
        </div>
      )}

      {activeTab === 'users_limits' && (
        <div className="space-y-6">
          <UsersConsumptionPanel
            users={usersData.users}
            total={usersData.total}
            page={usersData.page}
            totalPages={usersData.totalPages}
            loading={usersLoading}
            search={userSearch}
            sort={userSort}
            showInr={showInr}
            onSearchChange={(val) => {
              setUserSearch(val)
              setUserPage(1)
            }}
            onSortChange={(val) => {
              setUserSort(val)
              setUserPage(1)
            }}
            onPageChange={setUserPage}
            onSelectUser={setSelectedUserId}
          />
          <FinanceAndLimitsPanel
            snapshot={snapshot}
            showInr={showInr}
            mode="plan_limits"
            onUpdated={handleFullRefresh}
          />
        </div>
      )}

      {activeTab === 'leaderboards_finance' && (
        <FinanceAndLimitsPanel
          snapshot={snapshot}
          showInr={showInr}
          mode="leaderboards_finance"
          onUpdated={handleFullRefresh}
        />
      )}

      {activeTab === 'model_allocations' && (
        <ModelAllocationPanel
          range={range}
          providerFilter={providerFilter}
          featureFilter={featureFilter}
          showInr={showInr}
          refreshToken={refreshTick}
          onUpdated={handleFullRefresh}
        />
      )}

      {activeTab === 'providers' && (
        <ProviderCommandPanel
          providers={commandCenter.providers}
          fallbackChains={commandCenter.fallbackChains}
          totalFallbackChains={commandCenter.totalFallbackChains}
        />
      )}

      {activeTab === 'insights' && (
        <CommandCenterInsightsPanel
          snapshot={commandCenter}
          showInr={showInr}
        />
      )}

      {activeTab === 'health_alerts' && (
        <div className="space-y-6">
          <OperationsExplorerPanel
            range={range}
            providerFilter={providerFilter}
            featureFilter={featureFilter}
            refreshToken={refreshTick}
          />
          <HealthFeedAlertsPanel
            snapshot={snapshot}
            liveEvents={liveFeed}
            onUpdated={handleFullRefresh}
          />
        </div>
      )}

      <UserDetailDrawer
        key={selectedUserId || 'closed'}
        userId={selectedUserId}
        showInr={showInr}
        onClose={() => setSelectedUserId(null)}
        onLimitsUpdated={handleFullRefresh}
      />
    </div>
  )
}
