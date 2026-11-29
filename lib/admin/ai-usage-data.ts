import 'server-only'
import { PLAN_CONFIGS, type PlanTier, getUserPlanTier } from '@/lib/subscription/plans'
import type { BillingTier } from '@/lib/ai/providers/types'
import { DEFAULT_ALERT_CONFIG, type AiAlertConfigRow } from '@/lib/ai/telemetry/alerts'
import {
  REFERENCE_FX_RATE_USD_TO_INR,
  REFERENCE_MODEL_PRICING,
  type FxRateRow,
  type ModelPricingRow,
} from '@/lib/ai/telemetry/pricing-core'
import {
  computeQuotaStatusSummary,
  getPeriodKeys,
  normalizeTierName,
  PLAN_DEFAULT_LIMITS_FALLBACK,
  resolveEffectiveLimits,
  type PlanDefaultLimitRow,
  type UserLimitOverrideRow,
} from '@/lib/ai/telemetry/quota-core'
import { isMissingMigrationError } from '@/lib/ai/telemetry/supabase-admin'
import { getAdminClient } from './data'
import {
  buildTimeSeriesFromEvents,
  buildTimeSeriesFromRollups,
  groupEventsByKey,
  groupRollupsByKey,
  resolveUsageDateWindow,
  type AiUsageTimeRange,
  type DailyRollupRow,
  type GroupedUsageMetric,
  type TelemetryEventRow,
  type TimeBucketPoint,
} from './ai-usage-aggregator'

export interface SafeAdminUserSummary {
  id: string
  email: string
  fullName: string
  tier: BillingTier
  isManualGrant: boolean
  isSuspended: boolean
  lastSignInAt: string | null
  createdAt: string
}

export interface AiUsageDashboardFilters {
  range?: AiUsageTimeRange | string
  from?: string
  to?: string
  plan?: string
  feature?: string
  provider?: string
  model?: string
  userId?: string
}

export interface AiUsageOverviewMetrics {
  totalInputTokensToday: number
  totalOutputTokensToday: number
  totalThinkingTokensToday: number
  totalCachedTokensToday: number
  totalEmbeddingTokensToday: number
  combinedTokensToday: number
  estimatedCostTodayUsd: number
  estimatedCostTodayInr: number
  estimatedCostMonthUsd: number
  estimatedCostMonthInr: number
  totalRequestsToday: number
  successfulRequestsToday: number
  failedRequestsToday: number
  currentlyActiveRequests: number
  activeUsersToday: number
  quotaErrors429Today: number
  serverErrors5xxToday: number
  avgResponseTimeMsToday: number | null
}

export interface ProviderHealthSummary {
  provider: string
  status: 'healthy' | 'degraded' | 'quota_constrained' | 'outage'
  totalRequests: number
  successCount: number
  failedCount: number
  quotaErrors429: number
  serverErrors5xx: number
  retryCount: number
  fallbackCount: number
  embeddingFailures: number
  backgroundJobFailures: number
  avgLatencyMs: number | null
  lastErrorAt: string | null
}

export interface AiUsageUserConsumptionRow {
  userId: string
  name: string
  email: string
  plan: BillingTier
  totalRequests: number
  dailyRequests: number
  monthlyRequests: number
  inputTokens: number
  outputTokens: number
  thinkingTokens: number
  cachedTokens: number
  embeddingTokens: number
  totalTokens: number
  dailyTokensUsed: number
  monthlyTokensUsed: number
  configuredDailyTokenLimit: number | null
  configuredMonthlyTokenLimit: number | null
  configuredDailyRequestLimit: number | null
  configuredMonthlyRequestLimit: number | null
  configuredMonthlySpendLimitUsd: number | null
  remainingAllowanceTokens: number | null
  usagePct: number
  estimatedCostUsd: number
  estimatedCostInr: number
  monthlyCostUsedUsd: number
  lastAiActivityAt: string | null
  accountStatus: 'active' | 'suspended' | 'over_limit'
  hasCustomOverride: boolean
  hardLimitEnabled: boolean
  warningThresholds: number[]
}

export interface SafeActivityFeedItem {
  id: string
  requestId: string
  attemptNumber: number
  userId: string | null
  userEmail: string
  userName: string
  provider: string
  requestedModel: string
  actualModel: string
  feature: string
  operationType: string
  triggerSource: string | null
  isFallback: boolean
  isByok: boolean
  requestStatus: string
  inputTokens: number | null
  outputTokens: number | null
  thinkingTokens: number | null
  cachedTokens: number | null
  embeddingTokens: number | null
  totalTokens: number | null
  audioSeconds: number | null
  ttsCharacters: number | null
  tokenAccuracy: string
  estimatedCostUsd: number | null
  estimatedCostInr: number | null
  costStatus: string
  durationMs: number | null
  httpStatus: number | null
  errorCode: string | null
  errorSummary: string | null
  createdAt: string
  completedAt: string | null
}

async function fetchUserDirectoryMap(): Promise<Map<string, SafeAdminUserSummary>> {
  const admin = getAdminClient()
  const directory = new Map<string, SafeAdminUserSummary>()

  try {
    let page = 1
    while (page <= 5) {
      const { data, error } = await admin.auth.admin.listUsers({
        page,
        perPage: 1000,
      })
      if (error || !data?.users || data.users.length === 0) break

      for (const u of data.users) {
        const appMeta = (u.app_metadata || {}) as Record<string, unknown>
        const userMeta = (u.user_metadata || {}) as Record<string, unknown>
        const tier = normalizeTierName(getUserPlanTier({ app_metadata: appMeta }))
        const name = String(userMeta.full_name || userMeta.name || '').trim()
        directory.set(u.id, {
          id: u.id,
          email: u.email || 'Unknown',
          fullName: name || (u.email ? u.email.split('@')[0] : 'User'),
          tier,
          isManualGrant: Boolean(appMeta.manual_grant),
          isSuspended: Boolean(appMeta.is_suspended),
          lastSignInAt: u.last_sign_in_at || null,
          createdAt: u.created_at,
        })
      }

      if (data.users.length < 1000) break
      page += 1
    }

    const [{ data: grants }, { data: subs }] = await Promise.all([
      admin
        .from('admin_subscription_grants')
        .select('user_id, tier, expires_at, status')
        .eq('status', 'active'),
      admin
        .from('user_subscriptions')
        .select('user_id, tier, expires_at'),
    ])

    const tierRank: Record<BillingTier, number> = { free: 0, pro: 1, elite: 2 }

    for (const s of subs || []) {
      const item = directory.get(s.user_id)
      if (!item) continue
      const expired = s.expires_at && Date.parse(s.expires_at) <= Date.now()
      if (!expired) {
        const t = normalizeTierName(s.tier)
        if (tierRank[t] > tierRank[item.tier]) item.tier = t
      }
    }

    for (const g of grants || []) {
      const item = directory.get(g.user_id)
      if (!item) continue
      const expired = g.expires_at && Date.parse(g.expires_at) <= Date.now()
      if (!expired) {
        const t = normalizeTierName(g.tier)
        if (tierRank[t] > tierRank[item.tier]) {
          item.tier = t
          item.isManualGrant = true
        }
      }
    }
  } catch (err) {
    console.warn('[AiUsageData] User directory load warning:', err)
  }

  return directory
}

function toNumber(v: unknown, fallback = 0): number {
  const n = Number(v)
  return Number.isFinite(n) ? n : fallback
}

function normalizeEventRow(raw: Record<string, unknown>): TelemetryEventRow {
  return {
    id: String(raw.id),
    request_id: String(raw.request_id),
    attempt_number: toNumber(raw.attempt_number, 1),
    user_id: raw.user_id ? String(raw.user_id) : null,
    document_id: raw.document_id ? String(raw.document_id) : null,
    billing_tier: raw.billing_tier ? String(raw.billing_tier) : null,
    provider: String(raw.provider),
    requested_model: String(raw.requested_model),
    actual_model: String(raw.actual_model),
    feature: String(raw.feature),
    operation_type: String(raw.operation_type),
    trigger_source: raw.trigger_source ? String(raw.trigger_source) : null,
    is_fallback: Boolean(raw.is_fallback),
    is_byok: Boolean(raw.is_byok),
    request_status: String(raw.request_status),
    input_tokens: raw.input_tokens != null ? toNumber(raw.input_tokens) : null,
    output_tokens: raw.output_tokens != null ? toNumber(raw.output_tokens) : null,
    thinking_tokens: raw.thinking_tokens != null ? toNumber(raw.thinking_tokens) : null,
    cached_tokens: raw.cached_tokens != null ? toNumber(raw.cached_tokens) : null,
    tool_use_tokens: raw.tool_use_tokens != null ? toNumber(raw.tool_use_tokens) : null,
    embedding_tokens: raw.embedding_tokens != null ? toNumber(raw.embedding_tokens) : null,
    total_tokens: raw.total_tokens != null ? toNumber(raw.total_tokens) : null,
    audio_seconds: raw.audio_seconds != null ? toNumber(raw.audio_seconds) : null,
    tts_characters: raw.tts_characters != null ? toNumber(raw.tts_characters) : null,
    token_accuracy: String(raw.token_accuracy || 'provider_reported'),
    pricing_version: raw.pricing_version ? String(raw.pricing_version) : null,
    estimated_cost_usd: raw.estimated_cost_usd != null ? toNumber(raw.estimated_cost_usd) : null,
    fx_rate_usd_to_inr: raw.fx_rate_usd_to_inr != null ? toNumber(raw.fx_rate_usd_to_inr) : null,
    fx_rate_recorded_at: raw.fx_rate_recorded_at ? String(raw.fx_rate_recorded_at) : null,
    estimated_cost_inr: raw.estimated_cost_inr != null ? toNumber(raw.estimated_cost_inr) : null,
    cost_status: String(raw.cost_status || 'estimated'),
    duration_ms: raw.duration_ms != null ? toNumber(raw.duration_ms) : null,
    http_status: raw.http_status != null ? toNumber(raw.http_status) : null,
    error_code: raw.error_code ? String(raw.error_code) : null,
    error_summary: raw.error_summary ? String(raw.error_summary) : null,
    created_at: String(raw.created_at),
    completed_at: raw.completed_at ? String(raw.completed_at) : null,
  }
}

function normalizeRollupRow(raw: Record<string, unknown>): DailyRollupRow {
  return {
    usage_date: String(raw.usage_date),
    user_id: raw.user_id ? String(raw.user_id) : null,
    user_bucket_key: String(raw.user_bucket_key),
    billing_tier: String(raw.billing_tier || 'free'),
    provider: String(raw.provider),
    actual_model: String(raw.actual_model),
    feature: String(raw.feature),
    request_count: toNumber(raw.request_count),
    success_count: toNumber(raw.success_count),
    failed_count: toNumber(raw.failed_count),
    quota_error_count: toNumber(raw.quota_error_count),
    server_error_count: toNumber(raw.server_error_count),
    retry_count: toNumber(raw.retry_count),
    fallback_count: toNumber(raw.fallback_count),
    input_tokens: toNumber(raw.input_tokens),
    output_tokens: toNumber(raw.output_tokens),
    thinking_tokens: toNumber(raw.thinking_tokens),
    cached_tokens: toNumber(raw.cached_tokens),
    tool_use_tokens: toNumber(raw.tool_use_tokens),
    embedding_tokens: toNumber(raw.embedding_tokens),
    total_tokens: toNumber(raw.total_tokens),
    audio_seconds: toNumber(raw.audio_seconds),
    tts_characters: toNumber(raw.tts_characters),
    estimated_cost_usd: toNumber(raw.estimated_cost_usd),
    estimated_cost_inr: toNumber(raw.estimated_cost_inr),
    total_duration_ms: toNumber(raw.total_duration_ms),
    latency_samples: toNumber(raw.latency_samples),
  }
}

function applyRollupFilters(
  rows: DailyRollupRow[],
  filters: AiUsageDashboardFilters
): DailyRollupRow[] {
  return rows.filter((r) => {
    if (filters.plan && filters.plan !== 'all' && r.billing_tier !== filters.plan) return false
    if (filters.feature && filters.feature !== 'all' && r.feature !== filters.feature) return false
    if (filters.provider && filters.provider !== 'all' && r.provider !== filters.provider) return false
    if (filters.model && filters.model !== 'all' && r.actual_model !== filters.model) return false
    if (filters.userId && filters.userId !== 'all' && r.user_id !== filters.userId) return false
    return true
  })
}

function applyEventFilters(
  rows: TelemetryEventRow[],
  filters: AiUsageDashboardFilters
): TelemetryEventRow[] {
  return rows.filter((r) => {
    if (filters.plan && filters.plan !== 'all' && (r.billing_tier || 'free') !== filters.plan) return false
    if (filters.feature && filters.feature !== 'all' && r.feature !== filters.feature) return false
    if (filters.provider && filters.provider !== 'all' && r.provider !== filters.provider) return false
    if (filters.model && filters.model !== 'all' && r.actual_model !== filters.model) return false
    if (filters.userId && filters.userId !== 'all' && r.user_id !== filters.userId) return false
    return true
  })
}

export async function getAiUsageDashboardSnapshot(filters: AiUsageDashboardFilters = {}) {
  const admin = getAdminClient()
  const now = new Date()
  const { dailyKey, monthlyKey } = getPeriodKeys(now)
  const monthStartDate = `${monthlyKey}-01`
  const window = resolveUsageDateWindow(filters.range, filters.from, filters.to, now)
  const activeCutoffIso = new Date(now.getTime() - 15 * 60_000).toISOString()

  const userDirectory = await fetchUserDirectoryMap()

  const emptyOverview: AiUsageOverviewMetrics = {
    totalInputTokensToday: 0,
    totalOutputTokensToday: 0,
    totalThinkingTokensToday: 0,
    totalCachedTokensToday: 0,
    totalEmbeddingTokensToday: 0,
    combinedTokensToday: 0,
    estimatedCostTodayUsd: 0,
    estimatedCostTodayInr: 0,
    estimatedCostMonthUsd: 0,
    estimatedCostMonthInr: 0,
    totalRequestsToday: 0,
    successfulRequestsToday: 0,
    failedRequestsToday: 0,
    currentlyActiveRequests: 0,
    activeUsersToday: 0,
    quotaErrors429Today: 0,
    serverErrors5xxToday: 0,
    avgResponseTimeMsToday: null,
  }

  const probe = await admin.from('ai_usage_daily_rollups').select('usage_date').limit(1)
  if (probe.error && isMissingMigrationError(probe.error)) {
    return {
      migrationPending: true,
      generatedAt: now.toISOString(),
      window,
      overview: emptyOverview,
      timeSeries: [] as TimeBucketPoint[],
      byModel: [] as GroupedUsageMetric[],
      byFeature: [] as GroupedUsageMetric[],
      byPlan: [] as GroupedUsageMetric[],
      leaderboards: {
        topUsersByTokens: [],
        topUsersByCost: [],
        topUsersByRequests: [],
        mostExpensiveFeatures: [],
        mostUsedModels: [],
        mostExpensiveTiers: [],
      },
      providerHealth: [] as ProviderHealthSummary[],
      recentErrors: [] as SafeActivityFeedItem[],
      providerQuotaRemaining: {
        status: 'unavailable' as const,
        note: 'Authoritative Remaining Quota: Unavailable via upstream Gemini/NVIDIA/Deepgram APIs — displaying observed 429 quota/rate-limit errors.',
      },
      activityFeed: [] as SafeActivityFeedItem[],
      pricingCatalog: REFERENCE_MODEL_PRICING,
      fxRate: REFERENCE_FX_RATE_USD_TO_INR,
      planDefaultLimits: Object.values(PLAN_DEFAULT_LIMITS_FALLBACK),
      alertConfig: DEFAULT_ALERT_CONFIG,
      alerts: [],
      costBillingNotice:
        'All displayed USD/INR figures are internal estimates calculated from FileMind versioned model rates & stored FX timestamps — not actual provider billing invoices.',
    }
  }

  const [
    todayRollupsRes,
    monthRollupsRes,
    rangeRollupsRes,
    rangeEventsRes,
    activeEventsRes,
    feedEventsRes,
    recentErrorEventsRes,
    pricingRes,
    fxRes,
    planLimitsRes,
    alertConfigRes,
    alertsRes,
  ] = await Promise.all([
    admin.from('ai_usage_daily_rollups').select('*').eq('usage_date', dailyKey),
    admin.from('ai_usage_daily_rollups').select('*').gte('usage_date', monthStartDate).lte('usage_date', dailyKey),
    window.useHourlyBuckets
      ? Promise.resolve({ data: null, error: null })
      : admin
          .from('ai_usage_daily_rollups')
          .select('*')
          .gte('usage_date', window.startDate)
          .lte('usage_date', window.endDate),
    window.useHourlyBuckets
      ? admin
          .from('ai_usage_events')
          .select('*')
          .gte('created_at', window.startIso)
          .lte('created_at', window.endIso)
          .order('created_at', { ascending: true })
          .limit(5000)
      : Promise.resolve({ data: null, error: null }),
    admin
      .from('ai_usage_events')
      .select('id', { count: 'exact', head: true })
      .eq('request_status', 'active')
      .gte('created_at', activeCutoffIso),
    admin
      .from('ai_usage_events')
      .select('*')
      .order('created_at', { ascending: false })
      .limit(50),
    admin
      .from('ai_usage_events')
      .select('*')
      .eq('request_status', 'failed')
      .order('created_at', { ascending: false })
      .limit(25),
    admin.from('ai_model_pricing').select('*').order('created_at', { ascending: false }),
    admin
      .from('ai_fx_rates')
      .select('*')
      .eq('base_currency', 'USD')
      .eq('quote_currency', 'INR')
      .eq('is_active', true)
      .order('recorded_at', { ascending: false })
      .limit(1)
      .maybeSingle(),
    admin.from('ai_plan_default_limits').select('*'),
    admin.from('ai_alert_configs').select('*').eq('id', 'global').maybeSingle(),
    admin
      .from('ai_alerts')
      .select('*')
      .order('last_triggered_at', { ascending: false })
      .limit(60),
  ])

  const todayRollups = (todayRollupsRes.data || []).map(normalizeRollupRow)
  const monthRollups = (monthRollupsRes.data || []).map(normalizeRollupRow)

  const activeUsersSet = new Set<string>()
  const overview: AiUsageOverviewMetrics = { ...emptyOverview }
  let totalDurToday = 0
  let latSamplesToday = 0

  for (const r of todayRollups) {
    overview.totalInputTokensToday += r.input_tokens
    overview.totalOutputTokensToday += r.output_tokens
    overview.totalThinkingTokensToday += r.thinking_tokens
    overview.totalCachedTokensToday += r.cached_tokens
    overview.totalEmbeddingTokensToday += r.embedding_tokens
    overview.combinedTokensToday += r.total_tokens
    overview.estimatedCostTodayUsd += r.estimated_cost_usd
    overview.estimatedCostTodayInr += r.estimated_cost_inr
    overview.totalRequestsToday += r.request_count
    overview.successfulRequestsToday += r.success_count
    overview.failedRequestsToday += r.failed_count
    overview.quotaErrors429Today += r.quota_error_count
    overview.serverErrors5xxToday += r.server_error_count
    totalDurToday += r.total_duration_ms
    latSamplesToday += r.latency_samples
    if (r.user_id) activeUsersSet.add(r.user_id)
  }

  for (const r of monthRollups) {
    overview.estimatedCostMonthUsd += r.estimated_cost_usd
    overview.estimatedCostMonthInr += r.estimated_cost_inr
  }

  overview.estimatedCostTodayUsd = Number(overview.estimatedCostTodayUsd.toFixed(6))
  overview.estimatedCostTodayInr = Number(overview.estimatedCostTodayInr.toFixed(4))
  overview.estimatedCostMonthUsd = Number(overview.estimatedCostMonthUsd.toFixed(6))
  overview.estimatedCostMonthInr = Number(overview.estimatedCostMonthInr.toFixed(4))
  overview.currentlyActiveRequests = activeEventsRes.count ?? 0
  overview.activeUsersToday = activeUsersSet.size
  overview.avgResponseTimeMsToday =
    latSamplesToday > 0 ? Math.round(totalDurToday / latSamplesToday) : null

  const filteredEvents = window.useHourlyBuckets
    ? applyEventFilters((rangeEventsRes.data || []).map(normalizeEventRow), filters)
    : []
  const filteredRollups = !window.useHourlyBuckets
    ? applyRollupFilters((rangeRollupsRes.data || []).map(normalizeRollupRow), filters)
    : []

  const timeSeries = window.useHourlyBuckets
    ? buildTimeSeriesFromEvents(filteredEvents, window.range)
    : buildTimeSeriesFromRollups(filteredRollups)

  const byModel = window.useHourlyBuckets
    ? groupEventsByKey(filteredEvents, (e) => e.actual_model)
    : groupRollupsByKey(filteredRollups, (r) => r.actual_model)

  const byFeature = window.useHourlyBuckets
    ? groupEventsByKey(filteredEvents, (e) => e.feature)
    : groupRollupsByKey(filteredRollups, (r) => r.feature)

  const byPlan = window.useHourlyBuckets
    ? groupEventsByKey(filteredEvents, (e) => e.billing_tier || 'free')
    : groupRollupsByKey(filteredRollups, (r) => r.billing_tier || 'free')

  const byUserRaw = window.useHourlyBuckets
    ? groupEventsByKey(filteredEvents.filter((e) => e.user_id), (e) => e.user_id || '')
    : groupRollupsByKey(filteredRollups.filter((r) => r.user_id), (r) => r.user_id || '')

  const enrichedUsers = byUserRaw.map((row) => {
    const info = userDirectory.get(row.key)
    return {
      userId: row.key,
      email: info?.email || 'Deleted / System User',
      name: info?.fullName || 'User',
      plan: info?.tier || 'free',
      totalTokens: row.totalTokens,
      estimatedCostUsd: row.estimatedCostUsd,
      estimatedCostInr: row.estimatedCostInr,
      requests: row.requests,
    }
  })

  const leaderboards = {
    topUsersByTokens: [...enrichedUsers].sort((a, b) => b.totalTokens - a.totalTokens).slice(0, 10),
    topUsersByCost: [...enrichedUsers].sort((a, b) => b.estimatedCostUsd - a.estimatedCostUsd).slice(0, 10),
    topUsersByRequests: [...enrichedUsers].sort((a, b) => b.requests - a.requests).slice(0, 10),
    mostExpensiveFeatures: [...byFeature].sort((a, b) => b.estimatedCostUsd - a.estimatedCostUsd).slice(0, 10),
    mostUsedModels: [...byModel].sort((a, b) => b.requests - a.requests).slice(0, 10),
    mostExpensiveTiers: [...byPlan].sort((a, b) => b.estimatedCostUsd - a.estimatedCostUsd),
  }

  // Provider Health (across selected window, or today's rollups fallback)
  const providerList = ['gemini', 'nvidia', 'deepgram']
  const providerHealthRollups = window.useHourlyBuckets ? filteredEvents : filteredRollups
  const byProviderGrouped = window.useHourlyBuckets
    ? groupEventsByKey(providerList.length ? (providerHealthRollups as TelemetryEventRow[]) : [], (e) => e.provider)
    : groupRollupsByKey(providerHealthRollups as DailyRollupRow[], (r) => r.provider)

  const recentErrorsNormalized = (recentErrorEventsRes.data || [])
    .map(normalizeEventRow)
    .map((ev): SafeActivityFeedItem => {
      const info = ev.user_id ? userDirectory.get(ev.user_id) : undefined
      return {
        id: ev.id,
        requestId: ev.request_id,
        attemptNumber: ev.attempt_number,
        userId: ev.user_id,
        userEmail: info?.email || 'System / Background',
        userName: info?.fullName || 'System',
        provider: ev.provider,
        requestedModel: ev.requested_model,
        actualModel: ev.actual_model,
        feature: ev.feature,
        operationType: ev.operation_type,
        triggerSource: ev.trigger_source,
        isFallback: ev.is_fallback,
        isByok: ev.is_byok,
        requestStatus: ev.request_status,
        inputTokens: ev.input_tokens,
        outputTokens: ev.output_tokens,
        thinkingTokens: ev.thinking_tokens,
        cachedTokens: ev.cached_tokens,
        embeddingTokens: ev.embedding_tokens,
        totalTokens: ev.total_tokens,
        audioSeconds: ev.audio_seconds,
        ttsCharacters: ev.tts_characters,
        tokenAccuracy: ev.token_accuracy,
        estimatedCostUsd: ev.estimated_cost_usd,
        estimatedCostInr: ev.estimated_cost_inr,
        costStatus: ev.cost_status,
        durationMs: ev.duration_ms,
        httpStatus: ev.http_status,
        errorCode: ev.error_code,
        errorSummary: ev.error_summary,
        createdAt: ev.created_at,
        completedAt: ev.completed_at,
      }
    })

  const providerHealth: ProviderHealthSummary[] = providerList.map((prov) => {
    const grp = byProviderGrouped.find((g) => g.key === prov)
    const provErrors = recentErrorsNormalized.filter((e) => e.provider === prov)
    const embFailCount = provErrors.filter(
      (e) => e.feature.includes('embedding') || e.feature.includes('index')
    ).length
    const bgFailCount = provErrors.filter(
      (e) =>
        e.triggerSource === 'pdf_processor' ||
        e.triggerSource === 'universal_ingestion' ||
        e.triggerSource === 'indexing_worker' ||
        e.triggerSource === 'indexing_wave'
    ).length

    const q429 = grp?.quotaErrors429 ?? 0
    const s5xx = grp?.serverErrors5xx ?? 0
    const reqs = grp?.requests ?? 0
    let status: ProviderHealthSummary['status'] = 'healthy'
    if (s5xx >= 3 && (reqs === 0 || s5xx / reqs > 0.15)) {
      status = 'outage'
    } else if (q429 >= 3) {
      status = 'quota_constrained'
    } else if ((grp?.failedCount ?? 0) > 0 && reqs > 0 && (grp!.failedCount / reqs) > 0.1) {
      status = 'degraded'
    }

    return {
      provider: prov,
      status,
      totalRequests: reqs,
      successCount: grp?.successCount ?? 0,
      failedCount: grp?.failedCount ?? 0,
      quotaErrors429: q429,
      serverErrors5xx: s5xx,
      retryCount: grp?.retryCount ?? 0,
      fallbackCount: grp?.fallbackCount ?? 0,
      embeddingFailures: embFailCount,
      backgroundJobFailures: bgFailCount,
      avgLatencyMs: grp?.avgLatencyMs ?? null,
      lastErrorAt: provErrors[0]?.createdAt ?? null,
    }
  })

  const activityFeed: SafeActivityFeedItem[] = (feedEventsRes.data || [])
    .map(normalizeEventRow)
    .map((ev) => {
      const info = ev.user_id ? userDirectory.get(ev.user_id) : undefined
      return {
        id: ev.id,
        requestId: ev.request_id,
        attemptNumber: ev.attempt_number,
        userId: ev.user_id,
        userEmail: info?.email || 'System / Background',
        userName: info?.fullName || 'System',
        provider: ev.provider,
        requestedModel: ev.requested_model,
        actualModel: ev.actual_model,
        feature: ev.feature,
        operationType: ev.operation_type,
        triggerSource: ev.trigger_source,
        isFallback: ev.is_fallback,
        isByok: ev.is_byok,
        requestStatus: ev.request_status,
        inputTokens: ev.input_tokens,
        outputTokens: ev.output_tokens,
        thinkingTokens: ev.thinking_tokens,
        cachedTokens: ev.cached_tokens,
        embeddingTokens: ev.embedding_tokens,
        totalTokens: ev.total_tokens,
        audioSeconds: ev.audio_seconds,
        ttsCharacters: ev.tts_characters,
        tokenAccuracy: ev.token_accuracy,
        estimatedCostUsd: ev.estimated_cost_usd,
        estimatedCostInr: ev.estimated_cost_inr,
        costStatus: ev.cost_status,
        durationMs: ev.duration_ms,
        httpStatus: ev.http_status,
        errorCode: ev.error_code,
        errorSummary: ev.error_summary,
        createdAt: ev.created_at,
        completedAt: ev.completed_at,
      }
    })

  const pricingCatalog: ModelPricingRow[] =
    Array.isArray(pricingRes.data) && pricingRes.data.length > 0
      ? pricingRes.data.map((r) => ({
          id: r.id,
          provider: r.provider,
          model_id: r.model_id,
          billing_tier: r.billing_tier,
          input_price_per_1m_usd: toNumber(r.input_price_per_1m_usd),
          output_price_per_1m_usd: toNumber(r.output_price_per_1m_usd),
          thinking_price_per_1m_usd: toNumber(r.thinking_price_per_1m_usd),
          cached_input_price_per_1m_usd: toNumber(r.cached_input_price_per_1m_usd),
          embedding_price_per_1m_usd: toNumber(r.embedding_price_per_1m_usd),
          tool_unit_type: r.tool_unit_type ?? null,
          tool_unit_price_usd: toNumber(r.tool_unit_price_usd),
          effective_from: r.effective_from,
          effective_to: r.effective_to,
          currency: r.currency || 'USD',
          pricing_source: r.pricing_source,
          pricing_version: r.pricing_version,
          is_active: Boolean(r.is_active),
          notes: r.notes ?? null,
        }))
      : REFERENCE_MODEL_PRICING

  const fxRate: FxRateRow = fxRes.data
    ? {
        id: fxRes.data.id,
        base_currency: fxRes.data.base_currency || 'USD',
        quote_currency: fxRes.data.quote_currency || 'INR',
        rate: toNumber(fxRes.data.rate, 86.5),
        source: fxRes.data.source,
        recorded_at: fxRes.data.recorded_at,
        is_active: Boolean(fxRes.data.is_active),
      }
    : REFERENCE_FX_RATE_USD_TO_INR

  const planDefaultLimits: PlanDefaultLimitRow[] =
    Array.isArray(planLimitsRes.data) && planLimitsRes.data.length > 0
      ? planLimitsRes.data.map((r) => ({
          tier: normalizeTierName(r.tier),
          daily_token_limit: r.daily_token_limit != null ? Number(r.daily_token_limit) : null,
          monthly_token_limit: r.monthly_token_limit != null ? Number(r.monthly_token_limit) : null,
          daily_request_limit: r.daily_request_limit != null ? Number(r.daily_request_limit) : null,
          monthly_request_limit: r.monthly_request_limit != null ? Number(r.monthly_request_limit) : null,
          monthly_spend_limit_usd:
            r.monthly_spend_limit_usd != null ? Number(r.monthly_spend_limit_usd) : null,
          warning_thresholds: Array.isArray(r.warning_thresholds)
            ? r.warning_thresholds.map(Number)
            : [75, 90, 100],
          hard_limit_enabled: Boolean(r.hard_limit_enabled),
        }))
      : Object.values(PLAN_DEFAULT_LIMITS_FALLBACK)

  const alertConfig: AiAlertConfigRow = alertConfigRes.data
    ? {
        id: alertConfigRes.data.id,
        daily_spend_budget_usd: toNumber(alertConfigRes.data.daily_spend_budget_usd, 5),
        monthly_spend_budget_usd: toNumber(alertConfigRes.data.monthly_spend_budget_usd, 50),
        user_warning_thresholds: Array.isArray(alertConfigRes.data.user_warning_thresholds)
          ? alertConfigRes.data.user_warning_thresholds.map(Number)
          : [75, 90, 100],
        high_token_request_threshold: toNumber(alertConfigRes.data.high_token_request_threshold, 150000),
        spend_spike_hourly_usd: toNumber(alertConfigRes.data.spend_spike_hourly_usd, 2),
        excessive_retry_threshold: toNumber(alertConfigRes.data.excessive_retry_threshold, 5),
        repeated_quota_error_threshold: toNumber(alertConfigRes.data.repeated_quota_error_threshold, 5),
        repeated_indexing_fail_threshold: toNumber(alertConfigRes.data.repeated_indexing_fail_threshold, 3),
        provider_outage_5xx_threshold: toNumber(alertConfigRes.data.provider_outage_5xx_threshold, 5),
        window_minutes: toNumber(alertConfigRes.data.window_minutes, 15),
        updated_by: alertConfigRes.data.updated_by ?? null,
        updated_at: alertConfigRes.data.updated_at ?? null,
      }
    : DEFAULT_ALERT_CONFIG

  return {
    migrationPending: false,
    generatedAt: now.toISOString(),
    window,
    overview,
    timeSeries,
    byModel,
    byFeature,
    byPlan,
    leaderboards,
    providerHealth,
    recentErrors: recentErrorsNormalized,
    providerQuotaRemaining: {
      status: 'unavailable' as const,
      note: 'Authoritative Remaining Quota: Unavailable via upstream Gemini/NVIDIA/Deepgram APIs — displaying observed 429 quota/rate-limit errors.',
    },
    activityFeed,
    pricingCatalog,
    fxRate,
    planDefaultLimits,
    alertConfig,
    alerts: alertsRes.data || [],
    costBillingNotice:
      'All displayed USD/INR figures are internal estimates calculated from FileMind versioned model rates & stored FX timestamps — not actual provider billing invoices.',
  }
}

export async function getAdminAiUsageUsers(params: {
  search?: string
  plan?: string
  feature?: string
  from?: string
  to?: string
  range?: string
  sort?: string
  page?: number
  limit?: number
} = {}) {
  const admin = getAdminClient()
  const now = new Date()
  const { dailyKey, monthlyKey } = getPeriodKeys(now)
  const window = resolveUsageDateWindow(params.range || '30d', params.from, params.to, now)
  const userDirectory = await fetchUserDirectoryMap()

  const page = Math.max(1, params.page || 1)
  const limit = Math.min(100, Math.max(1, params.limit || 25))

  const [planDefaultsRes, overridesRes, countersRes, rollupsRes, lastEventsRes] = await Promise.all([
    admin.from('ai_plan_default_limits').select('*'),
    admin.from('ai_user_limits').select('*'),
    admin
      .from('ai_usage_period_counters')
      .select('*')
      .in('period_key', [dailyKey, monthlyKey]),
    admin
      .from('ai_usage_daily_rollups')
      .select('*')
      .gte('usage_date', window.startDate)
      .lte('usage_date', window.endDate),
    admin
      .from('ai_usage_events')
      .select('user_id, created_at')
      .not('user_id', 'is', null)
      .order('created_at', { ascending: false })
      .limit(2000),
  ])

  const planDefaultsMap = new Map<BillingTier, PlanDefaultLimitRow>()
  if (Array.isArray(planDefaultsRes.data)) {
    for (const r of planDefaultsRes.data) {
      const t = normalizeTierName(r.tier)
      planDefaultsMap.set(t, r as PlanDefaultLimitRow)
    }
  }

  const overridesMap = new Map<string, UserLimitOverrideRow>()
  if (Array.isArray(overridesRes.data)) {
    for (const r of overridesRes.data) {
      overridesMap.set(String(r.user_id), r as UserLimitOverrideRow)
    }
  }

  const dailyCounterMap = new Map<string, Record<string, unknown>>()
  const monthlyCounterMap = new Map<string, Record<string, unknown>>()
  for (const c of countersRes.data || []) {
    if (c.period_type === 'daily' && c.period_key === dailyKey) {
      dailyCounterMap.set(String(c.user_id), c)
    } else if (c.period_type === 'monthly' && c.period_key === monthlyKey) {
      monthlyCounterMap.set(String(c.user_id), c)
    }
  }

  const lastActivityMap = new Map<string, string>()
  for (const ev of lastEventsRes.data || []) {
    const uid = String(ev.user_id)
    if (!lastActivityMap.has(uid)) {
      lastActivityMap.set(uid, String(ev.created_at))
    }
  }

  const userRollupAgg = new Map<
    string,
    {
      requests: number
      inputTokens: number
      outputTokens: number
      thinkingTokens: number
      cachedTokens: number
      embeddingTokens: number
      totalTokens: number
      costUsd: number
      costInr: number
    }
  >()

  for (const r of rollupsRes.data || []) {
    if (!r.user_id) continue
    if (params.feature && params.feature !== 'all' && r.feature !== params.feature) continue
    const uid = String(r.user_id)
    const cur = userRollupAgg.get(uid) || {
      requests: 0,
      inputTokens: 0,
      outputTokens: 0,
      thinkingTokens: 0,
      cachedTokens: 0,
      embeddingTokens: 0,
      totalTokens: 0,
      costUsd: 0,
      costInr: 0,
    }
    cur.requests += toNumber(r.request_count)
    cur.inputTokens += toNumber(r.input_tokens)
    cur.outputTokens += toNumber(r.output_tokens)
    cur.thinkingTokens += toNumber(r.thinking_tokens)
    cur.cachedTokens += toNumber(r.cached_tokens)
    cur.embeddingTokens += toNumber(r.embedding_tokens)
    cur.totalTokens += toNumber(r.total_tokens)
    cur.costUsd += toNumber(r.estimated_cost_usd)
    cur.costInr += toNumber(r.estimated_cost_inr)
    userRollupAgg.set(uid, cur)
  }

  const searchLower = (params.search || '').trim().toLowerCase()
  let rows: AiUsageUserConsumptionRow[] = []

  for (const user of userDirectory.values()) {
    if (params.plan && params.plan !== 'all' && user.tier !== params.plan) continue
    if (searchLower) {
      const match =
        user.email.toLowerCase().includes(searchLower) ||
        user.fullName.toLowerCase().includes(searchLower) ||
        user.id.toLowerCase().includes(searchLower)
      if (!match) continue
    }

    const planDefault = planDefaultsMap.get(user.tier) || PLAN_DEFAULT_LIMITS_FALLBACK[user.tier]
    const override = overridesMap.get(user.id)
    const effectiveLimits = resolveEffectiveLimits(
      user.tier,
      planDefault,
      override,
      PLAN_CONFIGS[user.tier as PlanTier]?.monthlyAiAllowance
    )

    const dCnt = dailyCounterMap.get(user.id)
    const mCnt = monthlyCounterMap.get(user.id)
    const quotaStatus = computeQuotaStatusSummary(
      effectiveLimits,
      {
        confirmedRequests: toNumber(dCnt?.confirmed_requests),
        reservedRequests: toNumber(dCnt?.reserved_requests),
        confirmedTokens: toNumber(dCnt?.confirmed_tokens),
        reservedTokens: toNumber(dCnt?.reserved_tokens),
        confirmedCostUsd: toNumber(dCnt?.confirmed_cost_usd),
        reservedCostUsd: toNumber(dCnt?.reserved_cost_usd),
      },
      {
        confirmedRequests: toNumber(mCnt?.confirmed_requests),
        reservedRequests: toNumber(mCnt?.reserved_requests),
        confirmedTokens: toNumber(mCnt?.confirmed_tokens),
        reservedTokens: toNumber(mCnt?.reserved_tokens),
        confirmedCostUsd: toNumber(mCnt?.confirmed_cost_usd),
        reservedCostUsd: toNumber(mCnt?.reserved_cost_usd),
      }
    )

    const agg = userRollupAgg.get(user.id)
    if (params.feature && params.feature !== 'all' && !agg) continue

    const accountStatus: AiUsageUserConsumptionRow['accountStatus'] = user.isSuspended
      ? 'suspended'
      : quotaStatus.isBlocked
        ? 'over_limit'
        : 'active'

    rows.push({
      userId: user.id,
      name: user.fullName,
      email: user.email,
      plan: user.tier,
      totalRequests: agg?.requests ?? quotaStatus.monthlyRequests.used,
      dailyRequests: quotaStatus.dailyRequests.used,
      monthlyRequests: quotaStatus.monthlyRequests.used,
      inputTokens: agg?.inputTokens ?? 0,
      outputTokens: agg?.outputTokens ?? 0,
      thinkingTokens: agg?.thinkingTokens ?? 0,
      cachedTokens: agg?.cachedTokens ?? 0,
      embeddingTokens: agg?.embeddingTokens ?? 0,
      totalTokens: agg?.totalTokens ?? quotaStatus.monthlyTokens.used,
      dailyTokensUsed: quotaStatus.dailyTokens.used,
      monthlyTokensUsed: quotaStatus.monthlyTokens.used,
      configuredDailyTokenLimit: effectiveLimits.dailyTokenLimit,
      configuredMonthlyTokenLimit: effectiveLimits.monthlyTokenLimit,
      configuredDailyRequestLimit: effectiveLimits.dailyRequestLimit,
      configuredMonthlyRequestLimit: effectiveLimits.monthlyRequestLimit,
      configuredMonthlySpendLimitUsd: effectiveLimits.monthlySpendLimitUsd,
      remainingAllowanceTokens: quotaStatus.monthlyTokens.remaining,
      usagePct: quotaStatus.highestPct,
      estimatedCostUsd: Number((agg?.costUsd ?? quotaStatus.monthlySpendUsd.used).toFixed(6)),
      estimatedCostInr: Number((agg?.costInr ?? 0).toFixed(4)),
      monthlyCostUsedUsd: Number(quotaStatus.monthlySpendUsd.used.toFixed(6)),
      lastAiActivityAt: lastActivityMap.get(user.id) || null,
      accountStatus,
      hasCustomOverride: effectiveLimits.hasUserOverride,
      hardLimitEnabled: effectiveLimits.hardLimitEnabled,
      warningThresholds: effectiveLimits.warningThresholds,
    })
  }

  const sortBy = params.sort || 'tokens_desc'
  rows.sort((a, b) => {
    if (sortBy === 'cost_desc') return b.estimatedCostUsd - a.estimatedCostUsd
    if (sortBy === 'requests_desc') return b.totalRequests - a.totalRequests
    if (sortBy === 'usage_pct_desc') return b.usagePct - a.usagePct
    if (sortBy === 'last_activity_desc') {
      return (b.lastAiActivityAt || '').localeCompare(a.lastAiActivityAt || '')
    }
    return b.totalTokens - a.totalTokens || b.totalRequests - a.totalRequests
  })

  const total = rows.length
  const totalPages = Math.max(1, Math.ceil(total / limit))
  const offset = (page - 1) * limit
  rows = rows.slice(offset, offset + limit)

  return {
    users: rows,
    total,
    page,
    limit,
    totalPages,
    migrationPending: Boolean(planDefaultsRes.error && isMissingMigrationError(planDefaultsRes.error)),
  }
}

export async function getAdminAiUsageUserDetail(userId: string) {
  const admin = getAdminClient()
  const now = new Date()
  const { dailyKey, monthlyKey } = getPeriodKeys(now)
  const thirtyDaysAgo = new Date(now.getTime() - 30 * 24 * 3600_000).toISOString().slice(0, 10)

  const userDirectory = await fetchUserDirectoryMap()
  const userInfo = userDirectory.get(userId)

  const [
    overrideRes,
    countersRes,
    rollupsRes,
    eventsRes,
    alertsRes,
    planDefaultRes,
  ] = await Promise.all([
    admin.from('ai_user_limits').select('*').eq('user_id', userId).maybeSingle(),
    admin
      .from('ai_usage_period_counters')
      .select('*')
      .eq('user_id', userId)
      .in('period_key', [dailyKey, monthlyKey]),
    admin
      .from('ai_usage_daily_rollups')
      .select('*')
      .eq('user_id', userId)
      .gte('usage_date', thirtyDaysAgo),
    admin
      .from('ai_usage_events')
      .select('*')
      .eq('user_id', userId)
      .order('created_at', { ascending: false })
      .limit(50),
    admin
      .from('ai_alerts')
      .select('*')
      .eq('user_id', userId)
      .order('last_triggered_at', { ascending: false })
      .limit(20),
    admin
      .from('ai_plan_default_limits')
      .select('*')
      .eq('tier', userInfo?.tier || 'free')
      .maybeSingle(),
  ])

  const tier = userInfo?.tier || 'free'
  const effectiveLimits = resolveEffectiveLimits(
    tier,
    (planDefaultRes.data as PlanDefaultLimitRow | null) || PLAN_DEFAULT_LIMITS_FALLBACK[tier],
    (overrideRes.data as UserLimitOverrideRow | null) || null,
    PLAN_CONFIGS[tier as PlanTier]?.monthlyAiAllowance
  )

  const dailyRow = (countersRes.data || []).find((r) => r.period_type === 'daily' && r.period_key === dailyKey)
  const monthlyRow = (countersRes.data || []).find((r) => r.period_type === 'monthly' && r.period_key === monthlyKey)

  const quotaStatus = computeQuotaStatusSummary(
    effectiveLimits,
    {
      confirmedRequests: toNumber(dailyRow?.confirmed_requests),
      reservedRequests: toNumber(dailyRow?.reserved_requests),
      confirmedTokens: toNumber(dailyRow?.confirmed_tokens),
      reservedTokens: toNumber(dailyRow?.reserved_tokens),
      confirmedCostUsd: toNumber(dailyRow?.confirmed_cost_usd),
      reservedCostUsd: toNumber(dailyRow?.reserved_cost_usd),
    },
    {
      confirmedRequests: toNumber(monthlyRow?.confirmed_requests),
      reservedRequests: toNumber(monthlyRow?.reserved_requests),
      confirmedTokens: toNumber(monthlyRow?.confirmed_tokens),
      reservedTokens: toNumber(monthlyRow?.reserved_tokens),
      confirmedCostUsd: toNumber(monthlyRow?.confirmed_cost_usd),
      reservedCostUsd: toNumber(monthlyRow?.reserved_cost_usd),
    }
  )

  const rollups = (rollupsRes.data || []).map(normalizeRollupRow)
  const recentEvents = (eventsRes.data || []).map(normalizeEventRow).map((ev) => ({
    ...ev,
    userEmail: userInfo?.email || 'User',
    userName: userInfo?.fullName || 'User',
  }))

  return {
    user: userInfo || {
      id: userId,
      email: 'Unknown User',
      fullName: 'Unknown User',
      tier,
      isManualGrant: false,
      isSuspended: false,
      lastSignInAt: null,
      createdAt: now.toISOString(),
    },
    effectiveLimits,
    rawOverride: overrideRes.data || null,
    quotaStatus,
    timeSeries30d: buildTimeSeriesFromRollups(rollups),
    byModel: groupRollupsByKey(rollups, (r) => r.actual_model),
    byFeature: groupRollupsByKey(rollups, (r) => r.feature),
    recentEvents,
    alerts: alertsRes.data || [],
  }
}
