'use client'

import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  Activity,
  AlertTriangle,
  BarChart3,
  Clock,
  Cpu,
  Database,
  FileText,
  IndianRupee,
  LayoutDashboard,
  RefreshCw,
  ShieldAlert,
  ShieldCheck,
  Users,
  Wallet,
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
  | 'budgets'
  | 'usage_analytics'
  | 'models_providers'
  | 'documents'
  | 'users_plans'
  | 'operations_alerts'
  | 'activity'

const MONTHLY_HARD_STOP_INR = 180
const MONTHLY_TARGET_INR = 200
const MONTHLY_RESERVE_INR = 20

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

  // Shared Global Filters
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
  }, [range, customFrom, customTo, planFilter, featureFilter, providerFilter, userSearch, userSort, userPage])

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
          (row) => !(row.requestId === item.requestId && row.attemptNumber === item.attemptNumber)
        )
        return [item, ...filtered].slice(0, 50)
      })

      setSnapshot((prev) => {
        const nextOverview = { ...prev.overview }
        if (pulse.event === 'request_started') {
          nextOverview.currentlyActiveRequests += 1
        } else {
          nextOverview.currentlyActiveRequests = Math.max(0, nextOverview.currentlyActiveRequests - 1)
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

  // Real provider health derived strictly from commandCenter.providers (never API key presence)
  const providerHealthCounts = useMemo(() => {
    let healthy = 0
    let degraded = 0
    let failed = 0
    for (const p of commandCenter.providers || []) {
      const s = String(p.status || '').toLowerCase()
      if (s === 'healthy' || s === 'operational') healthy++
      else if (s === 'degraded' || s === 'warning') degraded++
      else if (s === 'down' || s === 'outage' || s === 'failed' || s === 'error') failed++
      else degraded++
    }
    return { healthy, degraded, failed, total: (commandCenter.providers || []).length }
  }, [commandCenter.providers])

  const monthSpendInr = Number(ov.estimatedCostMonthInr || 0)
  const budgetRemainingInr = Math.max(0, MONTHLY_HARD_STOP_INR - monthSpendInr)
  const budgetPct = Math.min(100, (monthSpendInr / MONTHLY_HARD_STOP_INR) * 100)
  const budgetStatusLabel =
    monthSpendInr >= MONTHLY_HARD_STOP_INR
      ? 'Exhausted'
      : budgetPct >= 90
        ? 'Critical'
        : budgetPct >= 75
          ? 'Warning'
          : 'Healthy'
  const budgetToneClass =
    budgetStatusLabel === 'Exhausted' || budgetStatusLabel === 'Critical'
      ? 'bg-red-50 text-red-700 border-red-200'
      : budgetStatusLabel === 'Warning'
        ? 'bg-amber-50 text-amber-800 border-amber-200'
        : 'bg-emerald-50 text-emerald-700 border-emerald-200'

  const tabs: Array<{ id: DashboardTab; label: string; icon: React.ComponentType<{ className?: string }>; badge?: number }> = [
    { id: 'overview', label: 'Overview', icon: LayoutDashboard },
    { id: 'budgets', label: 'Budgets', icon: Wallet },
    { id: 'usage_analytics', label: 'Usage Analytics', icon: BarChart3 },
    { id: 'models_providers', label: 'Models & Providers', icon: Cpu },
    { id: 'documents', label: 'Documents', icon: FileText },
    { id: 'users_plans', label: 'Users & Plans', icon: Users },
    { id: 'operations_alerts', label: 'Operations & Alerts', icon: ShieldAlert, badge: openAlertCount },
    { id: 'activity', label: 'Activity', icon: Activity },
  ]

  return (
    <div className="space-y-6">
      {/* SECTION A — COMPACT HEADER */}
      <div className="bg-[#FFFCF5] border border-[#E5DED1] rounded-2xl p-5 shadow-2xs space-y-4">
        <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-4">
          <div className="space-y-1">
            <div className="flex flex-wrap items-center gap-2">
              <span
                className={`inline-flex items-center gap-1.5 px-2.5 py-0.5 rounded-full text-[10px] font-semibold border ${
                  connectionStatus === 'connected'
                    ? 'bg-emerald-50 border-emerald-200 text-emerald-700'
                    : 'bg-amber-50 border-amber-200 text-amber-800'
                }`}
              >
                {connectionStatus === 'connected' ? (
                  <>
                    <Wifi className="h-3 w-3" />
                    Live ({eventsReceived})
                  </>
                ) : connectionStatus === 'migration_pending' ? (
                  <>
                    <Database className="h-3 w-3" />
                    Migration Pending
                  </>
                ) : (
                  <>
                    <WifiOff className="h-3 w-3" />
                    {connectionStatus}
                  </>
                )}
              </span>
              {lastEventAt && (
                <span className="text-[11px] text-[#777064] inline-flex items-center gap-1">
                  <Clock className="h-3 w-3" />
                  Synced {formatShortTime(lastEventAt)}
                </span>
              )}
            </div>
            <h1 className="text-xl sm:text-2xl font-bold tracking-tight text-[#292720]">
              AI Usage &amp; Cost Intelligence
            </h1>
            <p className="text-xs text-[#777064]">
              Monitor AI consumption, spending, provider health and operational performance.
            </p>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <select
              value={range}
              onChange={(e) => setRange(e.target.value)}
              className="h-9 rounded-xl border border-[#E5DED1] bg-[#FAF6EE] px-2.5 text-xs font-semibold text-[#292720]"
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

            <select
              value={providerFilter}
              onChange={(e) => setProviderFilter(e.target.value)}
              className="h-9 rounded-xl border border-[#E5DED1] bg-[#FAF6EE] px-2.5 text-xs font-semibold text-[#292720]"
            >
              <option value="all">All Providers</option>
              <option value="gemini">Gemini</option>
              <option value="nvidia">NVIDIA NIM</option>
              <option value="deepgram">Deepgram</option>
            </select>

            <button
              type="button"
              onClick={() => setShowInr((v) => !v)}
              className={`h-9 inline-flex items-center gap-1.5 px-3 rounded-xl border text-xs font-semibold transition-colors cursor-pointer ${
                showInr
                  ? 'bg-[#292720] border-[#292720] text-[#FAF6EE]'
                  : 'bg-[#FAF6EE] border-[#E5DED1] text-[#292720]'
              }`}
            >
              <IndianRupee className="h-3.5 w-3.5" />
              <span>{showInr ? `USD + INR (₹${snapshot.fxRate.rate.toFixed(2)})` : 'USD Only'}</span>
            </button>

            <button
              type="button"
              onClick={handleFullRefresh}
              disabled={isRefreshing}
              className="h-9 inline-flex items-center gap-1.5 px-3 rounded-xl border border-[#E5DED1] bg-[#FAF6EE] hover:bg-[#EFE9DC] text-xs font-semibold text-[#292720] cursor-pointer"
            >
              <RefreshCw className={`h-3.5 w-3.5 ${isRefreshing ? 'animate-spin' : ''}`} />
              <span>Refresh</span>
            </button>
          </div>
        </div>

        {range === 'custom' && (
          <div className="flex flex-wrap items-center gap-2 text-xs">
            <input
              type="date"
              value={customFrom}
              onChange={(e) => setCustomFrom(e.target.value)}
              className="rounded-xl border border-[#E5DED1] bg-[#FAF6EE] px-2.5 py-1.5 text-xs"
            />
            <span className="text-[#777064]">to</span>
            <input
              type="date"
              value={customTo}
              onChange={(e) => setCustomTo(e.target.value)}
              className="rounded-xl border border-[#E5DED1] bg-[#FAF6EE] px-2.5 py-1.5 text-xs"
            />
          </div>
        )}

        {snapshot.migrationPending && (
          <div className="p-3 rounded-xl bg-amber-50 border border-amber-300 text-xs text-amber-900 flex items-start gap-2">
            <AlertTriangle className="h-4 w-4 text-amber-700 shrink-0 mt-0.5" />
            <span>
              <strong>Database Migration Pending:</strong>{' '}
              <code>19_ai_usage_cost_intelligence.sql</code> is not applied yet. Rollups, atomic quotas, and alerts activate once applied.
            </span>
          </div>
        )}

        <div className="px-3 py-1.5 rounded-xl bg-[#FAF6EE] border border-[#E5DED1] text-[11px] text-[#5A5448] flex flex-wrap items-center justify-between gap-2">
          <span>
            <strong className="text-[#292720]">Estimate Notice:</strong> {snapshot.costBillingNotice}
          </span>
          <span className="text-[10px] text-[#777064]">
            FX: {snapshot.fxRate.source}
          </span>
        </div>

        {/* CLEAN SINGLE-ROW TAB NAVIGATION */}
        <div className="overflow-x-auto pb-0.5 -mx-1 px-1">
          <div className="inline-flex items-center gap-1 min-w-max border-t border-[#E5DED1] pt-3">
            {tabs.map((t) => {
              const Icon = t.icon
              const active = activeTab === t.id
              return (
                <button
                  key={t.id}
                  type="button"
                  onClick={() => setActiveTab(t.id)}
                  className={`inline-flex items-center gap-1.5 px-3 py-2 rounded-xl text-xs font-semibold transition-all cursor-pointer whitespace-nowrap ${
                    active
                      ? 'bg-[#292720] text-[#FFFCF5] shadow-2xs'
                      : 'text-[#5A5448] hover:bg-[#FAF6EE] hover:text-[#292720]'
                  }`}
                >
                  <Icon className="h-3.5 w-3.5" />
                  <span>{t.label}</span>
                  {typeof t.badge === 'number' && t.badge > 0 && (
                    <span
                      className={`ml-0.5 px-1.5 py-0.5 rounded-full text-[10px] font-bold leading-none ${
                        active ? 'bg-[#9C7D47] text-white' : 'bg-red-100 text-red-700'
                      }`}
                    >
                      {t.badge}
                    </span>
                  )}
                </button>
              )
            })}
          </div>
        </div>
      </div>

      {/* TAB 1: OVERVIEW (Default — 6 Primary KPI Cards + Chart + Summary) */}
      {activeTab === 'overview' && (
        <div className="space-y-6">
          {/* SECTION B — 6 PRIMARY EXECUTIVE KPI CARDS */}
          <div className="grid grid-cols-1 sm:grid-cols-2 xl:grid-cols-3 gap-4">
            {/* 1. Total AI Spend */}
            <div className="rounded-2xl p-5 bg-[#FFFCF5] border border-[#9C7D47]/35 shadow-2xs flex flex-col justify-between gap-2">
              <div className="flex items-center justify-between text-[11px] font-semibold uppercase tracking-wider text-[#777064]">
                <span>Total AI Spend (Est.)</span>
                <IndianRupee className="h-4 w-4 text-[#9C7D47]" />
              </div>
              <div className="text-2xl font-bold text-[#292720] tracking-tight">
                {showInr ? formatInr(ov.estimatedCostMonthInr) : formatUsd(ov.estimatedCostMonthUsd)}
              </div>
              <div className="text-[11px] text-[#777064] flex flex-wrap items-center justify-between gap-1 pt-1 border-t border-[#E5DED1]">
                <span>Today: <strong className="text-[#292720]">{showInr ? formatInr(ov.estimatedCostTodayInr) : formatUsd(ov.estimatedCostTodayUsd)}</strong></span>
                <span className="font-mono">{formatUsd(ov.estimatedCostMonthUsd)} / mo</span>
              </div>
            </div>

            {/* 2. Total AI Tokens */}
            <div className="rounded-2xl p-5 bg-[#FFFCF5] border border-[#E5DED1] shadow-2xs flex flex-col justify-between gap-2">
              <div className="flex items-center justify-between text-[11px] font-semibold uppercase tracking-wider text-[#777064]">
                <span>Total AI Tokens (Today)</span>
                <Database className="h-4 w-4 text-[#9C7D47]" />
              </div>
              <div className="text-2xl font-bold text-[#292720] tracking-tight">
                {formatCompactTokens(ov.combinedTokensToday)}
              </div>
              <div className="text-[11px] text-[#777064] flex flex-wrap items-center gap-x-3 gap-y-0.5 pt-1 border-t border-[#E5DED1]">
                <span>In: <strong className="text-[#292720]">{formatCompactTokens(ov.totalInputTokensToday)}</strong></span>
                <span>Out: <strong className="text-[#292720]">{formatCompactTokens(ov.totalOutputTokensToday)}</strong></span>
                <span>Emb: <strong className="text-[#292720]">{formatCompactTokens(ov.totalEmbeddingTokensToday)}</strong></span>
              </div>
            </div>

            {/* 3. Total API Requests */}
            <div className="rounded-2xl p-5 bg-[#FFFCF5] border border-[#E5DED1] shadow-2xs flex flex-col justify-between gap-2">
              <div className="flex items-center justify-between text-[11px] font-semibold uppercase tracking-wider text-[#777064]">
                <span>Total API Requests</span>
                <Zap className={`h-4 w-4 ${ov.currentlyActiveRequests > 0 ? 'text-emerald-600 animate-pulse' : 'text-[#9C7D47]'}`} />
              </div>
              <div className="text-2xl font-bold text-[#292720] tracking-tight">
                {ov.totalRequestsToday.toLocaleString()}
              </div>
              <div className="text-[11px] text-[#777064] flex flex-wrap items-center gap-x-3 pt-1 border-t border-[#E5DED1]">
                <span className="text-emerald-700 font-medium">{ov.successfulRequestsToday} ok</span>
                <span className={ov.failedRequestsToday > 0 ? 'text-red-700 font-medium' : ''}>{ov.failedRequestsToday} failed</span>
                <span>{ov.currentlyActiveRequests} active</span>
              </div>
            </div>

            {/* 4. Monthly Budget (Financial Hard Cap) */}
            <div className="rounded-2xl p-5 bg-[#FFFCF5] border border-[#E5DED1] shadow-2xs flex flex-col justify-between gap-2">
              <div className="flex items-center justify-between text-[11px] font-semibold uppercase tracking-wider text-[#777064]">
                <span>Monthly Budget Guard</span>
                <span className={`px-2 py-0.5 rounded-full text-[10px] font-bold border ${budgetToneClass}`}>
                  {budgetStatusLabel}
                </span>
              </div>
              <div className="text-2xl font-bold text-[#292720] tracking-tight">
                ₹{budgetRemainingInr.toFixed(2)}{' '}
                <span className="text-xs font-medium text-[#777064]">left of ₹{MONTHLY_HARD_STOP_INR}</span>
              </div>
              <div className="space-y-1.5 pt-1 border-t border-[#E5DED1]">
                <div className="h-1.5 w-full rounded-full bg-[#EFE9DC] overflow-hidden">
                  <div
                    className={`h-full rounded-full transition-all ${
                      budgetPct >= 90 ? 'bg-red-600' : budgetPct >= 75 ? 'bg-amber-500' : 'bg-[#9C7D47]'
                    }`}
                    style={{ width: `${Math.max(2, budgetPct)}%` }}
                  />
                </div>
                <div className="text-[10px] text-[#777064] flex items-center justify-between">
                  <span>Used: ₹{monthSpendInr.toFixed(2)} ({budgetPct.toFixed(1)}%)</span>
                  <span>₹{MONTHLY_RESERVE_INR} reserve / ₹{MONTHLY_TARGET_INR}</span>
                </div>
              </div>
            </div>

            {/* 5. Average Response Time */}
            <div className="rounded-2xl p-5 bg-[#FFFCF5] border border-[#E5DED1] shadow-2xs flex flex-col justify-between gap-2">
              <div className="flex items-center justify-between text-[11px] font-semibold uppercase tracking-wider text-[#777064]">
                <span>Average Response Time</span>
                <Clock className="h-4 w-4 text-[#9C7D47]" />
              </div>
              <div className="text-2xl font-bold text-[#292720] tracking-tight">
                {ov.avgResponseTimeMsToday != null ? `${ov.avgResponseTimeMsToday.toLocaleString()} ms` : 'N/A'}
              </div>
              <div className="text-[11px] text-[#777064] flex items-center justify-between pt-1 border-t border-[#E5DED1]">
                <span>Mean provider latency today</span>
                <span>{ov.quotaErrors429Today} HTTP 429</span>
              </div>
            </div>

            {/* 6. Provider Health */}
            <div className="rounded-2xl p-5 bg-[#FFFCF5] border border-[#E5DED1] shadow-2xs flex flex-col justify-between gap-2">
              <div className="flex items-center justify-between text-[11px] font-semibold uppercase tracking-wider text-[#777064]">
                <span>Provider Health</span>
                <ShieldCheck className="h-4 w-4 text-[#9C7D47]" />
              </div>
              <div className="text-2xl font-bold text-[#292720] tracking-tight">
                {providerHealthCounts.total > 0
                  ? `${providerHealthCounts.healthy} / ${providerHealthCounts.total} Healthy`
                  : 'N/A'}
              </div>
              <div className="text-[11px] text-[#777064] flex items-center gap-x-3 pt-1 border-t border-[#E5DED1]">
                <span className="text-emerald-700 font-medium">{providerHealthCounts.healthy} healthy</span>
                <span className={providerHealthCounts.degraded > 0 ? 'text-amber-700 font-medium' : ''}>
                  {providerHealthCounts.degraded} degraded
                </span>
                <span className={providerHealthCounts.failed > 0 ? 'text-red-700 font-medium' : ''}>
                  {providerHealthCounts.failed} failed
                </span>
              </div>
            </div>
          </div>

          {/* Primary Usage Chart + Model/Feature/Plan Breakdown */}
          <UsageChartsPanel
            timeSeries={snapshot.timeSeries}
            byModel={snapshot.byModel}
            byFeature={snapshot.byFeature}
            byPlan={snapshot.byPlan}
            showInr={showInr}
          />
        </div>
      )}

      {/* TAB 2: BUDGETS (Financial Budget Guard + Token Budgets Separated) */}
      {activeTab === 'budgets' && (
        <div className="space-y-6">
          <div className="bg-[#FFFCF5] border border-[#E5DED1] rounded-2xl p-5 shadow-2xs space-y-4">
            <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[#E5DED1] pb-3">
              <div>
                <h2 className="text-sm font-bold text-[#292720]">
                  Financial Monthly Budget Guard (INR)
                </h2>
                <p className="text-xs text-[#777064]">
                  Tracked separately from token quotas. Hard stop pauses non-essential AI operations at ₹{MONTHLY_HARD_STOP_INR}, reserving ₹{MONTHLY_RESERVE_INR} for GST/FX variance inside ₹{MONTHLY_TARGET_INR}.
                </p>
              </div>
              <span className={`px-2.5 py-1 rounded-full text-xs font-bold border ${budgetToneClass}`}>
                {budgetStatusLabel}
              </span>
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-4 gap-3 text-xs">
              <div className="p-3.5 rounded-xl bg-[#FAF6EE] border border-[#E5DED1]">
                <div className="text-[10px] font-bold uppercase text-[#777064]">Target Budget</div>
                <div className="text-lg font-bold text-[#292720] mt-0.5">₹{MONTHLY_TARGET_INR.toFixed(2)}</div>
                <div className="text-[10px] text-[#777064]">Monthly ceiling</div>
              </div>
              <div className="p-3.5 rounded-xl bg-[#FAF6EE] border border-[#E5DED1]">
                <div className="text-[10px] font-bold uppercase text-[#777064]">App Hard Stop</div>
                <div className="text-lg font-bold text-[#292720] mt-0.5">₹{MONTHLY_HARD_STOP_INR.toFixed(2)}</div>
                <div className="text-[10px] text-[#777064]">₹{MONTHLY_RESERVE_INR} reserve buffered</div>
              </div>
              <div className="p-3.5 rounded-xl bg-[#FAF6EE] border border-[#E5DED1]">
                <div className="text-[10px] font-bold uppercase text-[#777064]">Consumed (Est.)</div>
                <div className="text-lg font-bold text-[#292720] mt-0.5">₹{monthSpendInr.toFixed(2)}</div>
                <div className="text-[10px] text-[#777064]">{formatUsd(ov.estimatedCostMonthUsd)}</div>
              </div>
              <div className="p-3.5 rounded-xl bg-[#FAF6EE] border border-[#E5DED1]">
                <div className="text-[10px] font-bold uppercase text-[#777064]">Remaining Before Stop</div>
                <div className="text-lg font-bold text-[#292720] mt-0.5">₹{budgetRemainingInr.toFixed(2)}</div>
                <div className="text-[10px] text-[#777064]">{budgetPct.toFixed(1)}% utilized</div>
              </div>
            </div>
          </div>

          <TokenBudgetCenter
            data={commandCenter.tokenBudgets}
            onUpdated={handleFullRefresh}
          />
        </div>
      )}

      {/* TAB 3: USAGE ANALYTICS */}
      {activeTab === 'usage_analytics' && (
        <div className="space-y-4">
          <div className="bg-[#FFFCF5] border border-[#E5DED1] rounded-2xl p-4 flex flex-wrap items-center gap-3 text-xs">
            <span className="font-semibold text-[#292720]">Refine Analytics:</span>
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
              <option value="pdf_metadata_synthesis">Metadata Synthesis</option>
              <option value="hierarchical_summary_quick">Quick Summary</option>
              <option value="hierarchical_summary_detailed">Detailed Summary</option>
              <option value="hierarchical_summary_chapter">Chapter Summary</option>
              <option value="hierarchical_summary_topic">Topic Explanation</option>
              <option value="audio_stt">Voice STT</option>
              <option value="audio_tts">Voice TTS</option>
            </select>
          </div>

          <UsageChartsPanel
            timeSeries={snapshot.timeSeries}
            byModel={snapshot.byModel}
            byFeature={snapshot.byFeature}
            byPlan={snapshot.byPlan}
            showInr={showInr}
          />
        </div>
      )}

      {/* TAB 4: MODELS & PROVIDERS */}
      {activeTab === 'models_providers' && (
        <div className="space-y-6">
          <ProviderCommandPanel
            providers={commandCenter.providers}
            fallbackChains={commandCenter.fallbackChains}
            totalFallbackChains={commandCenter.totalFallbackChains}
          />
          <ModelAllocationPanel
            range={range}
            providerFilter={providerFilter}
            featureFilter={featureFilter}
            showInr={showInr}
            refreshToken={refreshTick}
            onUpdated={handleFullRefresh}
          />
        </div>
      )}

      {/* TAB 5: DOCUMENTS (Document Cost Intelligence) */}
      {activeTab === 'documents' && (
        <CommandCenterInsightsPanel
          snapshot={commandCenter}
          showInr={showInr}
        />
      )}

      {/* TAB 6: USERS & PLANS */}
      {activeTab === 'users_plans' && (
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
          <FinanceAndLimitsPanel
            snapshot={snapshot}
            showInr={showInr}
            mode="leaderboards_finance"
            onUpdated={handleFullRefresh}
          />
        </div>
      )}

      {/* TAB 7: OPERATIONS & ALERTS */}
      {activeTab === 'operations_alerts' && (
        <HealthFeedAlertsPanel
          snapshot={snapshot}
          liveEvents={liveFeed}
          onUpdated={handleFullRefresh}
        />
      )}

      {/* TAB 8: ACTIVITY (Full Searchable, Paginated Feed) */}
      {activeTab === 'activity' && (
        <OperationsExplorerPanel
          range={range}
          providerFilter={providerFilter}
          featureFilter={featureFilter}
          refreshToken={refreshTick}
        />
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
