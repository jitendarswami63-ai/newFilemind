import 'server-only'
import { isNvidiaEmbeddingsDegraded } from '@/lib/ai/embeddings'
import { getPeriodKeys, normalizeTierName, PLAN_DEFAULT_LIMITS_FALLBACK } from '@/lib/ai/telemetry/quota-core'
import { isMissingMigrationError } from '@/lib/ai/telemetry/supabase-admin'
import { PLAN_CONFIGS } from '@/lib/subscription/plans'
import { getAdminClient } from './data'
import { resolveUsageDateWindow } from './ai-usage-aggregator'
import {
  buildFallbackChains,
  computeBudgetSummary,
  computeLatencyPercentiles,
  computeProjectedMonthlySpend,
  deriveProviderHealthStatus,
  type CommandCenterProviderStatus,
  type FallbackChainRecord,
  type LatencyPercentiles,
  type TokenBudgetSummary,
} from './ai-command-center-core'

export interface EnhancedProviderMetric {
  provider: string
  status: CommandCenterProviderStatus
  availabilityPct: number | null
  totalRequests: number
  successCount: number
  failedCount: number
  successPct: number | null
  failurePct: number | null
  timeoutCount: number
  retryCount: number
  fallbackCount: number
  quotaErrors429: number
  serverErrors5xx: number
  latency: LatencyPercentiles
  lastSuccessAt: string | null
  lastErrorAt: string | null
  inputTokens: number
  outputTokens: number
  thinkingTokens: number
  cachedTokens: number
  embeddingTokens: number
  totalTokens: number
  audioSeconds: number
  ttsCharacters: number
  estimatedCostUsd: number
  estimatedCostInr: number
  circuitBreakerOpen: boolean
  unreportedTokenEvents: number
}

export interface DocumentProcessingIntelligence {
  totalDocuments: number
  completedDocuments: number
  processingDocuments: number
  failedDocuments: number
  pendingDocuments: number
  scannedDocuments: number
  totalPages: number
  totalChunks: number
  indexedCompletedDocuments: number
  indexedFailedDocuments: number
  indexedProcessingDocuments: number
  indexedPendingDocuments: number
  ocrSuccessRatePct: number | null
  indexingSuccessRatePct: number | null
  avgProcessingTimeMs: number | null
  avgCostPerDocumentUsd: number | null
  topExpensiveDocuments: Array<{
    documentId: string
    filename: string
    pageCount: number | null
    status: string
    embeddingStatus: string
    operations: number
    totalTokens: number
    estimatedCostUsd: number
    avgDurationMs: number | null
  }>
}

export interface CostAndBusinessIntelligence {
  spendTodayUsd: number
  spendWeekUsd: number
  spendMonthUsd: number
  spendAllTimeUsd: number
  projectedMonthlySpendUsd: number
  costPerRequestUsd: number | null
  costPerSuccessfulOpUsd: number | null
  costPerPdfProcessedUsd: number | null
  verifiedRevenueMonthUsd: number
  verifiedRevenueAllTimeInr: number
  verifiedPaymentsCount: number
  estimatedGrossMarginUsd: number | null
  estimatedGrossMarginPct: number | null
  fxRateUsdToInr: number
  payingUsersCount: number
  activeUsersCount: number
  costPerActiveUserUsd: number | null
  costPerPayingUserUsd: number | null
  planBreakdown: Array<{
    tier: 'free' | 'pro' | 'elite'
    usersCount: number
    requests: number
    totalTokens: number
    estimatedCostUsd: number
    estimatedRevenueInr: number
    estimatedCostInr: number
    estimatedMarginInr: number
  }>
  unprofitableUsersCount: number
  disclaimer: string
}

export interface TokenBudgetCenterData {
  migration24Pending: boolean
  platformDailyBudget: TokenBudgetSummary
  platformMonthlyBudget: TokenBudgetSummary
  subscriptionPoolMonthly: TokenBudgetSummary
  providerBudgets: Array<TokenBudgetSummary & { provider: string }>
  nativeUnits: {
    deepgramAudioSeconds: number
    deepgramTtsCharacters: number
    note: string
  }
  tokenCategories: {
    inputTokens: number
    outputTokens: number
    thinkingTokens: number
    cachedTokens: number
    embeddingTokens: number
    totalTokens: number
    avgTokensPerRequest: number | null
    peakTokensSingleRequest: number | null
    unreportedTokenEvents: number
    reportedTokenEvents: number
  }
}

export interface AiCommandCenterSnapshot {
  generatedAt: string
  window: { range: string; startIso: string; endIso: string }
  tokenBudgets: TokenBudgetCenterData
  providers: EnhancedProviderMetric[]
  fallbackChains: FallbackChainRecord[]
  totalFallbackChains: number
  performance: {
    overallLatency: LatencyPercentiles
    byFeatureLatency: Array<{ feature: string; latency: LatencyPercentiles }>
    failedAvgDurationMs: number | null
    timeoutAvgDurationMs: number | null
    cacheHitRateNote: string
  }
  documentIntelligence: DocumentProcessingIntelligence
  costIntelligence: CostAndBusinessIntelligence
}

function toNum(v: unknown, fallback = 0): number {
  const n = Number(v)
  return Number.isFinite(n) ? n : fallback
}

export async function getAiCommandCenterSnapshot(params: {
  range?: string
  from?: string
  to?: string
} = {}): Promise<AiCommandCenterSnapshot> {
  const admin = getAdminClient()
  const now = new Date()
  const { dailyKey, monthlyKey } = getPeriodKeys(now)
  const window = resolveUsageDateWindow(params.range || '30d', params.from, params.to, now)
  const weekStartDate = new Date(now.getTime() - 7 * 24 * 3600_000).toISOString().slice(0, 10)
  const monthStartDate = `${monthlyKey}-01`

  const [
    eventsRes,
    allRollupsRes,
    planLimitsRes,
    userLimitsRes,
    alertConfigRes,
    fxRes,
    docsRes,
    pagesCountRes,
    chunksCountRes,
    subsRes,
    paymentsRes,
    countersRes,
  ] = await Promise.all([
    admin
      .from('ai_usage_events')
      .select('*')
      .gte('created_at', window.startIso)
      .lte('created_at', window.endIso)
      .order('created_at', { ascending: false })
      .limit(3000),
    admin.from('ai_usage_daily_rollups').select('*'),
    admin.from('ai_plan_default_limits').select('*'),
    admin.from('ai_user_limits').select('*'),
    admin.from('ai_alert_configs').select('*').eq('id', 'global').maybeSingle(),
    admin
      .from('ai_fx_rates')
      .select('rate')
      .eq('base_currency', 'USD')
      .eq('quote_currency', 'INR')
      .eq('is_active', true)
      .order('recorded_at', { ascending: false })
      .limit(1)
      .maybeSingle(),
    admin
      .from('documents')
      .select('id, filename, status, embedding_status, page_count, is_scanned, user_id')
      .limit(5000),
    admin.from('document_pages').select('id', { count: 'exact', head: true }),
    admin.from('document_chunks').select('id', { count: 'exact', head: true }),
    admin.from('user_subscriptions').select('user_id, tier, expires_at'),
    admin.from('verified_payments').select('user_id, item_type, plan_tier, amount_paise, status, created_at'),
    admin
      .from('ai_usage_period_counters')
      .select('user_id, period_type, period_key, confirmed_tokens, confirmed_cost_usd')
      .in('period_key', [dailyKey, monthlyKey]),
  ])

  const events = (eventsRes.data || []) as Array<Record<string, unknown>>
  const allRollups = (allRollupsRes.data || []) as Array<Record<string, unknown>>
  const docs = (docsRes.data || []) as Array<Record<string, unknown>>
  const fxRate = fxRes.data?.rate ? toNum(fxRes.data.rate, 86.5) : 86.5

  const alertCfg = (alertConfigRes.data || {}) as Record<string, unknown>
  const migration24Pending = !('platform_monthly_token_budget' in alertCfg) && !alertConfigRes.error
    ? false
    : Boolean(alertConfigRes.error && isMissingMigrationError(alertConfigRes.error))
  const hasBudgetColumns =
    Object.prototype.hasOwnProperty.call(alertCfg, 'platform_monthly_token_budget') ||
    Object.prototype.hasOwnProperty.call(alertCfg, 'platform_daily_token_budget')

  const warningThresholds = Array.isArray(alertCfg.user_warning_thresholds)
    ? (alertCfg.user_warning_thresholds as number[]).map(Number)
    : [75, 90, 100]

  const platformDailyAllocated =
    hasBudgetColumns && alertCfg.platform_daily_token_budget != null
      ? toNum(alertCfg.platform_daily_token_budget)
      : null
  const platformMonthlyAllocated =
    hasBudgetColumns && alertCfg.platform_monthly_token_budget != null
      ? toNum(alertCfg.platform_monthly_token_budget)
      : null
  const providerBudgetsMap =
    hasBudgetColumns && alertCfg.provider_monthly_token_budgets && typeof alertCfg.provider_monthly_token_budgets === 'object'
      ? (alertCfg.provider_monthly_token_budgets as Record<string, number | null>)
      : {}

  // Rollup totals across time windows
  let spendTodayUsd = 0
  let spendWeekUsd = 0
  let spendMonthUsd = 0
  let spendAllTimeUsd = 0
  let tokensToday = 0
  let tokensMonth = 0
  let inputTokens = 0
  let outputTokens = 0
  let thinkingTokens = 0
  let cachedTokens = 0
  let embeddingTokens = 0
  let totalTokens = 0
  let deepgramAudioSeconds = 0
  let deepgramTtsCharacters = 0
  const providerMonthTokens = new Map<string, number>()

  for (const r of allRollups) {
    const date = String(r.usage_date || '')
    const cost = toNum(r.estimated_cost_usd)
    const tok = toNum(r.total_tokens)
    const prov = String(r.provider || 'unknown')

    spendAllTimeUsd += cost
    if (date >= monthStartDate) {
      spendMonthUsd += cost
      tokensMonth += tok
      providerMonthTokens.set(prov, (providerMonthTokens.get(prov) || 0) + tok)
    }
    if (date >= weekStartDate) spendWeekUsd += cost
    if (date === dailyKey) {
      spendTodayUsd += cost
      tokensToday += tok
    }

    if (date >= window.startDate && date <= window.endDate) {
      inputTokens += toNum(r.input_tokens)
      outputTokens += toNum(r.output_tokens)
      thinkingTokens += toNum(r.thinking_tokens)
      cachedTokens += toNum(r.cached_tokens)
      embeddingTokens += toNum(r.embedding_tokens)
      totalTokens += tok
      deepgramAudioSeconds += toNum(r.audio_seconds)
      deepgramTtsCharacters += toNum(r.tts_characters)
    }
  }

  // Subscription-level allocated token pool across active users
  const planDefaults = new Map<string, number>()
  for (const p of Object.values(PLAN_DEFAULT_LIMITS_FALLBACK)) {
    planDefaults.set(p.tier, p.monthly_token_limit ?? 0)
  }
  for (const r of (planLimitsRes.data || []) as Array<Record<string, unknown>>) {
    if (r.tier && r.monthly_token_limit != null) {
      planDefaults.set(String(r.tier), toNum(r.monthly_token_limit))
    }
  }
  const overrides = new Map<string, number>()
  for (const r of (userLimitsRes.data || []) as Array<Record<string, unknown>>) {
    if (r.user_id && r.monthly_token_limit != null) {
      overrides.set(String(r.user_id), toNum(r.monthly_token_limit))
    }
  }

  const activeSubs = (subsRes.data || []) as Array<{ user_id: string; tier: string; expires_at?: string | null }>
  let poolAllocatedTokens = 0
  const userTierMap = new Map<string, 'free' | 'pro' | 'elite'>()
  for (const s of activeSubs) {
    const expired = s.expires_at && Date.parse(s.expires_at) <= now.getTime()
    const t = expired ? 'free' : normalizeTierName(s.tier)
    userTierMap.set(s.user_id, t)
    const userAlloc = overrides.has(s.user_id)
      ? overrides.get(s.user_id)!
      : (planDefaults.get(t) ?? 0)
    poolAllocatedTokens += userAlloc
  }

  // Event-level metrics (percentiles, unreported token counts, fallback chains, peak)
  let unreportedTokenEvents = 0
  let reportedTokenEvents = 0
  let peakTokensSingleRequest: number | null = null
  const settledEvents = events.filter((e) => e.request_status !== 'active')
  const overallDurations: number[] = []
  const failedDurations: number[] = []
  const timeoutDurations: number[] = []
  const featureDurations = new Map<string, number[]>()

  const discoveredProviders = new Set<string>(['gemini', 'nvidia', 'deepgram'])
  for (const e of settledEvents) {
    if (e.provider) discoveredProviders.add(String(e.provider))
    if (e.total_tokens == null && e.token_accuracy === 'unreported_by_provider') {
      unreportedTokenEvents += 1
    } else if (e.total_tokens != null) {
      reportedTokenEvents += 1
      const tk = toNum(e.total_tokens)
      if (peakTokensSingleRequest === null || tk > peakTokensSingleRequest) {
        peakTokensSingleRequest = tk
      }
    }

    if (e.duration_ms != null) {
      const dur = toNum(e.duration_ms)
      overallDurations.push(dur)
      if (e.request_status === 'failed') failedDurations.push(dur)
      if ((String(e.error_code || '')).toUpperCase().includes('TIMEOUT')) {
        timeoutDurations.push(dur)
      }
      const f = String(e.feature || 'unknown')
      const arr = featureDurations.get(f) || []
      arr.push(dur)
      featureDurations.set(f, arr)
    }
  }

  const providers: EnhancedProviderMetric[] = Array.from(discoveredProviders).map((prov) => {
    const pEvents = settledEvents.filter((e) => String(e.provider) === prov)
    const successes = pEvents.filter((e) => e.request_status === 'completed')
    const failures = pEvents.filter((e) => e.request_status === 'failed')
    const timeouts = failures.filter((e) =>
      String(e.error_code || '').toUpperCase().includes('TIMEOUT')
    )
    const retries = pEvents.filter((e) => toNum(e.attempt_number, 1) > 1)
    const fallbacks = pEvents.filter((e) => Boolean(e.is_fallback))
    const q429 = failures.filter(
      (e) => toNum(e.http_status) === 429 || String(e.error_code || '').toUpperCase().includes('QUOTA')
    )
    const s5xx = failures.filter((e) => toNum(e.http_status) >= 500)
    const unreported = pEvents.filter((e) => e.token_accuracy === 'unreported_by_provider').length

    const lastSuccess = successes[0]?.created_at ? String(successes[0].created_at) : null
    const lastError = failures[0]?.created_at ? String(failures[0].created_at) : null
    const cbOpen = prov === 'nvidia' ? isNvidiaEmbeddingsDegraded() : false

    const total = pEvents.length
    const successPct = total > 0 ? Number(((successes.length / total) * 100).toFixed(1)) : null
    const failurePct = total > 0 ? Number(((failures.length / total) * 100).toFixed(1)) : null

    const sumField = (field: string) => pEvents.reduce((acc, e) => acc + toNum(e[field]), 0)

    return {
      provider: prov,
      status: deriveProviderHealthStatus({
        totalRequests: total,
        successCount: successes.length,
        failedCount: failures.length,
        serverErrors5xx: s5xx.length,
        timeoutCount: timeouts.length,
        circuitBreakerOpen: cbOpen,
        recentEvents: pEvents.slice(0, 6).map((e) => ({
          requestStatus: String(e.request_status),
          createdAt: String(e.created_at),
        })),
      }),
      availabilityPct: successPct,
      totalRequests: total,
      successCount: successes.length,
      failedCount: failures.length,
      successPct,
      failurePct,
      timeoutCount: timeouts.length,
      retryCount: retries.length,
      fallbackCount: fallbacks.length,
      quotaErrors429: q429.length,
      serverErrors5xx: s5xx.length,
      latency: computeLatencyPercentiles(pEvents.map((e) => (e.duration_ms != null ? toNum(e.duration_ms) : null))),
      lastSuccessAt: lastSuccess,
      lastErrorAt: lastError,
      inputTokens: sumField('input_tokens'),
      outputTokens: sumField('output_tokens'),
      thinkingTokens: sumField('thinking_tokens'),
      cachedTokens: sumField('cached_tokens'),
      embeddingTokens: sumField('embedding_tokens'),
      totalTokens: sumField('total_tokens'),
      audioSeconds: Number(sumField('audio_seconds').toFixed(2)),
      ttsCharacters: sumField('tts_characters'),
      estimatedCostUsd: Number(sumField('estimated_cost_usd').toFixed(6)),
      estimatedCostInr: Number(sumField('estimated_cost_inr').toFixed(4)),
      circuitBreakerOpen: cbOpen,
      unreportedTokenEvents: unreported,
    }
  })

  // Fallback chains across the selected window
  const normalizedForChains = settledEvents.map((e) => ({
    id: String(e.id),
    request_id: String(e.request_id),
    attempt_number: toNum(e.attempt_number, 1),
    user_id: e.user_id ? String(e.user_id) : null,
    document_id: e.document_id ? String(e.document_id) : null,
    feature: String(e.feature),
    provider: String(e.provider),
    requested_model: String(e.requested_model),
    actual_model: String(e.actual_model),
    request_status: String(e.request_status),
    is_fallback: Boolean(e.is_fallback),
    is_byok: Boolean(e.is_byok),
    duration_ms: e.duration_ms != null ? toNum(e.duration_ms) : null,
    http_status: e.http_status != null ? toNum(e.http_status) : null,
    error_code: e.error_code ? String(e.error_code) : null,
    error_summary: e.error_summary ? String(e.error_summary) : null,
    input_tokens: e.input_tokens != null ? toNum(e.input_tokens) : null,
    output_tokens: e.output_tokens != null ? toNum(e.output_tokens) : null,
    thinking_tokens: e.thinking_tokens != null ? toNum(e.thinking_tokens) : null,
    cached_tokens: e.cached_tokens != null ? toNum(e.cached_tokens) : null,
    embedding_tokens: e.embedding_tokens != null ? toNum(e.embedding_tokens) : null,
    total_tokens: e.total_tokens != null ? toNum(e.total_tokens) : null,
    estimated_cost_usd: e.estimated_cost_usd != null ? toNum(e.estimated_cost_usd) : null,
    estimated_cost_inr: e.estimated_cost_inr != null ? toNum(e.estimated_cost_inr) : null,
    created_at: String(e.created_at),
    completed_at: e.completed_at ? String(e.completed_at) : null,
  }))
  const allChains = buildFallbackChains(normalizedForChains)
  const fallbackChains = allChains.filter((c) => c.hadFallback || c.retryCount > 0)

  // Document processing intelligence
  const docCostMap = new Map<string, { ops: number; tokens: number; costUsd: number; durSum: number; durN: number }>()
  for (const e of settledEvents) {
    if (!e.document_id) continue
    const dId = String(e.document_id)
    const cur = docCostMap.get(dId) || { ops: 0, tokens: 0, costUsd: 0, durSum: 0, durN: 0 }
    cur.ops += 1
    cur.tokens += toNum(e.total_tokens)
    cur.costUsd += toNum(e.estimated_cost_usd)
    if (e.duration_ms != null) {
      cur.durSum += toNum(e.duration_ms)
      cur.durN += 1
    }
    docCostMap.set(dId, cur)
  }

  let completedDocs = 0
  let processingDocs = 0
  let failedDocs = 0
  let pendingDocs = 0
  let scannedDocs = 0
  let idxCompleted = 0
  let idxFailed = 0
  let idxProcessing = 0
  let idxPending = 0

  const topExpensiveDocuments = docs
    .map((d) => {
      const st = String(d.status || '')
      const est = String(d.embedding_status || '')
      if (st === 'completed') completedDocs += 1
      else if (st === 'processing') processingDocs += 1
      else if (st === 'failed') failedDocs += 1
      else pendingDocs += 1
      if (d.is_scanned) scannedDocs += 1

      if (est === 'completed') idxCompleted += 1
      else if (est === 'failed') idxFailed += 1
      else if (est === 'processing') idxProcessing += 1
      else idxPending += 1

      const dId = String(d.id)
      const agg = docCostMap.get(dId)
      return {
        documentId: dId,
        filename: String(d.filename || 'Document'),
        pageCount: d.page_count != null ? toNum(d.page_count) : null,
        status: st,
        embeddingStatus: est,
        operations: agg?.ops ?? 0,
        totalTokens: agg?.tokens ?? 0,
        estimatedCostUsd: Number((agg?.costUsd ?? 0).toFixed(6)),
        avgDurationMs: agg && agg.durN > 0 ? Math.round(agg.durSum / agg.durN) : null,
      }
    })
    .filter((d) => d.operations > 0 || d.estimatedCostUsd > 0)
    .sort((a, b) => b.estimatedCostUsd - a.estimatedCostUsd || b.totalTokens - a.totalTokens)
    .slice(0, 12)

  const ocrTerminal = completedDocs + failedDocs
  const idxTerminal = idxCompleted + idxFailed
  const docTotalDurs = Array.from(docCostMap.values()).reduce((acc, v) => acc + v.durSum, 0)
  const docTotalDurN = Array.from(docCostMap.values()).reduce((acc, v) => acc + v.durN, 0)
  const totalDocCost = Array.from(docCostMap.values()).reduce((acc, v) => acc + v.costUsd, 0)

  // Cost & business intelligence (honest revenue attribution from verified_payments)
  const payments = (paymentsRes.data || []) as Array<Record<string, unknown>>
  let verifiedRevenueAllTimeInr = 0
  let verifiedRevenueMonthInr = 0
  let verifiedPaymentsCount = 0
  const planRevInr = new Map<string, number>([['free', 0], ['pro', 0], ['elite', 0]])
  const userPaidInr = new Map<string, number>()

  for (const p of payments) {
    if (String(p.status || '').toLowerCase() !== 'paid') continue
    const inr = toNum(p.amount_paise) / 100
    verifiedRevenueAllTimeInr += inr
    verifiedPaymentsCount += 1
    const tier = normalizeTierName(String(p.plan_tier || 'pro'))
    planRevInr.set(tier, (planRevInr.get(tier) || 0) + inr)
    if (p.user_id) {
      userPaidInr.set(String(p.user_id), (userPaidInr.get(String(p.user_id)) || 0) + inr)
    }
    if (String(p.created_at || '').slice(0, 7) === monthlyKey) {
      verifiedRevenueMonthInr += inr
    }
  }

  const verifiedRevenueMonthUsd = Number((verifiedRevenueMonthInr / fxRate).toFixed(4))
  const totalRequestsWindow = settledEvents.length
  const totalSuccessWindow = settledEvents.filter((e) => e.request_status === 'completed').length
  const costWindowUsd = settledEvents.reduce((acc, e) => acc + toNum(e.estimated_cost_usd), 0)

  const planRollupMap = new Map<'free' | 'pro' | 'elite', { reqs: number; tokens: number; costUsd: number }>()
  for (const t of ['free', 'pro', 'elite'] as const) {
    planRollupMap.set(t, { reqs: 0, tokens: 0, costUsd: 0 })
  }
  const activeUsersSet = new Set<string>()
  const userMonthCostUsd = new Map<string, number>()

  for (const r of allRollups) {
    const date = String(r.usage_date || '')
    if (date < monthStartDate) continue
    const t = normalizeTierName(String(r.billing_tier || 'free'))
    const cur = planRollupMap.get(t)!
    cur.reqs += toNum(r.request_count)
    cur.tokens += toNum(r.total_tokens)
    cur.costUsd += toNum(r.estimated_cost_usd)
    if (r.user_id) {
      const uid = String(r.user_id)
      activeUsersSet.add(uid)
      userMonthCostUsd.set(uid, (userMonthCostUsd.get(uid) || 0) + toNum(r.estimated_cost_usd))
    }
  }

  for (const c of (countersRes.data || []) as Array<Record<string, unknown>>) {
    if (c.period_type === 'monthly' && c.period_key === monthlyKey && c.user_id) {
      activeUsersSet.add(String(c.user_id))
    }
  }

  let unprofitableUsersCount = 0
  for (const [uid, costUsd] of userMonthCostUsd.entries()) {
    const tier = userTierMap.get(uid) || 'free'
    const monthlyContribInr =
      userPaidInr.get(uid) ?? (tier === 'free' ? 0 : PLAN_CONFIGS[tier].priceINR)
    if (costUsd * fxRate > monthlyContribInr && costUsd > 0) {
      unprofitableUsersCount += 1
    }
  }

  const payingUsersCount = activeSubs.filter((s) => {
    const expired = s.expires_at && Date.parse(s.expires_at) <= now.getTime()
    return !expired && normalizeTierName(s.tier) !== 'free'
  }).length

  const projectedMonthlySpendUsd = computeProjectedMonthlySpend(spendMonthUsd, now)
  const hasRevenue = verifiedRevenueMonthUsd > 0
  const estimatedGrossMarginUsd = hasRevenue
    ? Number((verifiedRevenueMonthUsd - spendMonthUsd).toFixed(4))
    : null
  const estimatedGrossMarginPct =
    hasRevenue && verifiedRevenueMonthUsd > 0
      ? Number((((verifiedRevenueMonthUsd - spendMonthUsd) / verifiedRevenueMonthUsd) * 100).toFixed(1))
      : null

  return {
    generatedAt: now.toISOString(),
    window: {
      range: window.range,
      startIso: window.startIso,
      endIso: window.endIso,
    },
    tokenBudgets: {
      migration24Pending: !hasBudgetColumns && migration24Pending,
      platformDailyBudget: computeBudgetSummary({
        label: 'Platform Daily Token Budget',
        period: 'daily',
        source: platformDailyAllocated !== null ? 'admin_config' : 'unconfigured',
        allocated: platformDailyAllocated,
        consumed: tokensToday,
        warningThresholds,
      }),
      platformMonthlyBudget: computeBudgetSummary({
        label: 'Platform Monthly Token Budget',
        period: 'monthly',
        source: platformMonthlyAllocated !== null ? 'admin_config' : 'unconfigured',
        allocated: platformMonthlyAllocated,
        consumed: tokensMonth,
        warningThresholds,
      }),
      subscriptionPoolMonthly: computeBudgetSummary({
        label: 'Subscription-Allocated Pool (Active Users)',
        period: 'monthly',
        source: 'subscription_pool',
        allocated: activeSubs.length > 0 ? poolAllocatedTokens : null,
        consumed: tokensMonth,
        warningThresholds,
      }),
      providerBudgets: Array.from(discoveredProviders).map((prov) => ({
        provider: prov,
        ...computeBudgetSummary({
          label: `${prov.toUpperCase()} Monthly Token Budget`,
          period: 'monthly',
          source: providerBudgetsMap[prov] != null ? 'admin_config' : 'unconfigured',
          allocated: providerBudgetsMap[prov] != null ? toNum(providerBudgetsMap[prov]) : null,
          consumed: providerMonthTokens.get(prov) || 0,
          warningThresholds,
        }),
      })),
      nativeUnits: {
        deepgramAudioSeconds: Number(deepgramAudioSeconds.toFixed(2)),
        deepgramTtsCharacters,
        note: 'Audio duration (seconds) and TTS characters are tracked in native billing units and never converted into artificial tokens.',
      },
      tokenCategories: {
        inputTokens,
        outputTokens,
        thinkingTokens,
        cachedTokens,
        embeddingTokens,
        totalTokens,
        avgTokensPerRequest:
          reportedTokenEvents > 0
            ? Math.round(totalTokens / reportedTokenEvents)
            : null,
        peakTokensSingleRequest,
        unreportedTokenEvents,
        reportedTokenEvents,
      },
    },
    providers,
    fallbackChains: fallbackChains.slice(0, 40),
    totalFallbackChains: fallbackChains.length,
    performance: {
      overallLatency: computeLatencyPercentiles(overallDurations),
      byFeatureLatency: Array.from(featureDurations.entries())
        .map(([feature, durs]) => ({
          feature,
          latency: computeLatencyPercentiles(durs),
        }))
        .sort((a, b) => (b.latency.p95Ms ?? 0) - (a.latency.p95Ms ?? 0)),
      failedAvgDurationMs:
        failedDurations.length > 0
          ? Math.round(failedDurations.reduce((a, b) => a + b, 0) / failedDurations.length)
          : null,
      timeoutAvgDurationMs:
        timeoutDurations.length > 0
          ? Math.round(timeoutDurations.reduce((a, b) => a + b, 0) / timeoutDurations.length)
          : null,
      cacheHitRateNote:
        'Query embedding & search response caches run in-memory per server instance; persistent cross-instance cache telemetry is not yet recorded in Postgres.',
    },
    documentIntelligence: {
      totalDocuments: docs.length,
      completedDocuments: completedDocs,
      processingDocuments: processingDocs,
      failedDocuments: failedDocs,
      pendingDocuments: pendingDocs,
      scannedDocuments: scannedDocs,
      totalPages: pagesCountRes.count ?? 0,
      totalChunks: chunksCountRes.count ?? 0,
      indexedCompletedDocuments: idxCompleted,
      indexedFailedDocuments: idxFailed,
      indexedProcessingDocuments: idxProcessing,
      indexedPendingDocuments: idxPending,
      ocrSuccessRatePct:
        ocrTerminal > 0 ? Number(((completedDocs / ocrTerminal) * 100).toFixed(1)) : null,
      indexingSuccessRatePct:
        idxTerminal > 0 ? Number(((idxCompleted / idxTerminal) * 100).toFixed(1)) : null,
      avgProcessingTimeMs: docTotalDurN > 0 ? Math.round(docTotalDurs / docTotalDurN) : null,
      avgCostPerDocumentUsd:
        docCostMap.size > 0 ? Number((totalDocCost / docCostMap.size).toFixed(6)) : null,
      topExpensiveDocuments,
    },
    costIntelligence: {
      spendTodayUsd: Number(spendTodayUsd.toFixed(6)),
      spendWeekUsd: Number(spendWeekUsd.toFixed(6)),
      spendMonthUsd: Number(spendMonthUsd.toFixed(6)),
      spendAllTimeUsd: Number(spendAllTimeUsd.toFixed(6)),
      projectedMonthlySpendUsd,
      costPerRequestUsd:
        totalRequestsWindow > 0 ? Number((costWindowUsd / totalRequestsWindow).toFixed(6)) : null,
      costPerSuccessfulOpUsd:
        totalSuccessWindow > 0 ? Number((costWindowUsd / totalSuccessWindow).toFixed(6)) : null,
      costPerPdfProcessedUsd:
        completedDocs > 0 ? Number((totalDocCost / completedDocs).toFixed(6)) : null,
      verifiedRevenueMonthUsd,
      verifiedRevenueAllTimeInr: Number(verifiedRevenueAllTimeInr.toFixed(2)),
      verifiedPaymentsCount,
      estimatedGrossMarginUsd,
      estimatedGrossMarginPct,
      fxRateUsdToInr: fxRate,
      payingUsersCount,
      activeUsersCount: activeUsersSet.size,
      costPerActiveUserUsd:
        activeUsersSet.size > 0
          ? Number((spendMonthUsd / activeUsersSet.size).toFixed(6))
          : null,
      costPerPayingUserUsd:
        payingUsersCount > 0 ? Number((spendMonthUsd / payingUsersCount).toFixed(6)) : null,
      planBreakdown: (['free', 'pro', 'elite'] as const).map((tier) => {
        const agg = planRollupMap.get(tier)!
        const revInr = Number((planRevInr.get(tier) || 0).toFixed(2))
        const costInr = Number((agg.costUsd * fxRate).toFixed(4))
        return {
          tier,
          usersCount: activeSubs.filter((s) => {
            const expired = s.expires_at && Date.parse(s.expires_at) <= now.getTime()
            return (expired ? 'free' : normalizeTierName(s.tier)) === tier
          }).length,
          requests: agg.reqs,
          totalTokens: agg.tokens,
          estimatedCostUsd: Number(agg.costUsd.toFixed(6)),
          estimatedRevenueInr: revInr,
          estimatedCostInr: costInr,
          estimatedMarginInr: Number((revInr - costInr).toFixed(2)),
        }
      }),
      unprofitableUsersCount,
      disclaimer:
        'Revenue figures come from paid rows in verified_payments. AI spend and gross margin are internal estimates from FileMind versioned model rates, not verified provider invoices or audited financial statements.',
    },
  }
}
