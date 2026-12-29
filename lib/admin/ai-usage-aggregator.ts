export type AiUsageTimeRange =
  | '1h'
  | 'today'
  | '24h'
  | '7d'
  | '30d'
  | 'this_month'
  | 'all_time'
  | 'custom'

export interface ResolvedDateWindow {
  range: AiUsageTimeRange
  startIso: string
  endIso: string
  startDate: string
  endDate: string
  useHourlyBuckets: boolean
}

export interface TelemetryEventRow {
  id: string
  request_id: string
  attempt_number: number
  user_id: string | null
  document_id: string | null
  billing_tier: string | null
  provider: string
  requested_model: string
  actual_model: string
  feature: string
  operation_type: string
  trigger_source: string | null
  is_fallback: boolean
  is_byok: boolean
  request_status: string
  input_tokens: number | null
  output_tokens: number | null
  thinking_tokens: number | null
  cached_tokens: number | null
  tool_use_tokens: number | null
  embedding_tokens: number | null
  total_tokens: number | null
  audio_seconds: number | null
  tts_characters: number | null
  token_accuracy: string
  pricing_version: string | null
  estimated_cost_usd: number | null
  fx_rate_usd_to_inr: number | null
  fx_rate_recorded_at: string | null
  estimated_cost_inr: number | null
  cost_status: string
  duration_ms: number | null
  http_status: number | null
  error_code: string | null
  error_summary: string | null
  created_at: string
  completed_at: string | null
}

export interface DailyRollupRow {
  usage_date: string
  user_id: string | null
  user_bucket_key: string
  billing_tier: string
  provider: string
  actual_model: string
  feature: string
  request_count: number
  success_count: number
  failed_count: number
  quota_error_count: number
  server_error_count: number
  retry_count: number
  fallback_count: number
  input_tokens: number
  output_tokens: number
  thinking_tokens: number
  cached_tokens: number
  tool_use_tokens: number
  embedding_tokens: number
  total_tokens: number
  audio_seconds: number
  tts_characters: number
  estimated_cost_usd: number
  estimated_cost_inr: number
  total_duration_ms: number
  latency_samples: number
}

export interface TimeBucketPoint {
  bucketKey: string
  label: string
  inputTokens: number
  outputTokens: number
  thinkingTokens: number
  cachedTokens: number
  embeddingTokens: number
  totalTokens: number
  estimatedCostUsd: number
  estimatedCostInr: number
  requests: number
  errors: number
}

export interface GroupedUsageMetric {
  key: string
  provider?: string
  requests: number
  successCount: number
  failedCount: number
  retryCount: number
  fallbackCount: number
  quotaErrors429: number
  serverErrors5xx: number
  inputTokens: number
  outputTokens: number
  thinkingTokens: number
  cachedTokens: number
  embeddingTokens: number
  totalTokens: number
  estimatedCostUsd: number
  estimatedCostInr: number
  avgLatencyMs: number | null
}

/**
 * Resolves standard dashboard date range filters into canonical UTC bounds and bucketing granularity.
 */
export function resolveUsageDateWindow(
  rangeInput: string | null | undefined,
  fromInput?: string | null,
  toInput?: string | null,
  now: Date = new Date()
): ResolvedDateWindow {
  const validRanges: AiUsageTimeRange[] = [
    '1h',
    'today',
    '24h',
    '7d',
    '30d',
    'this_month',
    'all_time',
    'custom',
  ]
  const range: AiUsageTimeRange = validRanges.includes(rangeInput as AiUsageTimeRange)
    ? (rangeInput as AiUsageTimeRange)
    : '24h'

  const endMs = now.getTime()
  let startMs = endMs - 24 * 3600_000

  if (range === '1h') {
    startMs = endMs - 3600_000
  } else if (range === 'today') {
    startMs = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate(), 0, 0, 0, 0)
  } else if (range === '24h') {
    startMs = endMs - 24 * 3600_000
  } else if (range === '7d') {
    startMs = endMs - 7 * 24 * 3600_000
  } else if (range === '30d') {
    startMs = endMs - 30 * 24 * 3600_000
  } else if (range === 'this_month') {
    const startOfMonth = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1, 0, 0, 0, 0))
    startMs = startOfMonth.getTime()
  } else if (range === 'all_time') {
    startMs = Date.UTC(2024, 0, 1, 0, 0, 0, 0)
  } else if (range === 'custom') {
    const parsedFrom = fromInput ? Date.parse(fromInput) : NaN
    const parsedTo = toInput ? Date.parse(toInput.length === 10 ? `${toInput}T23:59:59.999Z` : toInput) : NaN
    if (Number.isFinite(parsedFrom) && Number.isFinite(parsedTo) && parsedFrom <= parsedTo) {
      const startIso = new Date(parsedFrom).toISOString()
      const endIso = new Date(parsedTo).toISOString()
      const spanHours = (parsedTo - parsedFrom) / 3600_000
      return {
        range,
        startIso,
        endIso,
        startDate: startIso.slice(0, 10),
        endDate: endIso.slice(0, 10),
        useHourlyBuckets: spanHours <= 48,
      }
    }
    startMs = endMs - 7 * 24 * 3600_000
  }

  const startIso = new Date(startMs).toISOString()
  const endIso = new Date(endMs).toISOString()

  return {
    range,
    startIso,
    endIso,
    startDate: startIso.slice(0, 10),
    endDate: endIso.slice(0, 10),
    useHourlyBuckets: range === '1h' || range === 'today' || range === '24h',
  }
}

export function buildTimeSeriesFromEvents(
  events: TelemetryEventRow[],
  range: AiUsageTimeRange
): TimeBucketPoint[] {
  const bucketMap = new Map<string, TimeBucketPoint>()
  const isFiveMin = range === '1h'

  for (const ev of events) {
    if (ev.request_status === 'active') continue
    const dt = new Date(ev.created_at)
    if (Number.isNaN(dt.getTime())) continue

    let bucketKey: string
    let label: string
    if (isFiveMin) {
      const flooredMin = Math.floor(dt.getUTCMinutes() / 5) * 5
      const hh = String(dt.getUTCHours()).padStart(2, '0')
      const mm = String(flooredMin).padStart(2, '0')
      bucketKey = `${ev.created_at.slice(0, 13)}:${mm}`
      label = `${hh}:${mm}`
    } else {
      const hh = String(dt.getUTCHours()).padStart(2, '0')
      bucketKey = `${ev.created_at.slice(0, 13)}:00`
      label = `${ev.created_at.slice(5, 10)} ${hh}:00`
    }

    const existing = bucketMap.get(bucketKey) || {
      bucketKey,
      label,
      inputTokens: 0,
      outputTokens: 0,
      thinkingTokens: 0,
      cachedTokens: 0,
      embeddingTokens: 0,
      totalTokens: 0,
      estimatedCostUsd: 0,
      estimatedCostInr: 0,
      requests: 0,
      errors: 0,
    }

    existing.inputTokens += Number(ev.input_tokens || 0)
    existing.outputTokens += Number(ev.output_tokens || 0)
    existing.thinkingTokens += Number(ev.thinking_tokens || 0)
    existing.cachedTokens += Number(ev.cached_tokens || 0)
    existing.embeddingTokens += Number(ev.embedding_tokens || 0)
    existing.totalTokens += Number(ev.total_tokens || 0)
    existing.estimatedCostUsd += Number(ev.estimated_cost_usd || 0)
    existing.estimatedCostInr += Number(ev.estimated_cost_inr || 0)
    existing.requests += 1
    if (ev.request_status === 'failed') existing.errors += 1
    bucketMap.set(bucketKey, existing)
  }

  return Array.from(bucketMap.values()).sort((a, b) => a.bucketKey.localeCompare(b.bucketKey))
}

export function buildTimeSeriesFromRollups(rollups: DailyRollupRow[]): TimeBucketPoint[] {
  const bucketMap = new Map<string, TimeBucketPoint>()

  for (const r of rollups) {
    const key = r.usage_date
    const existing = bucketMap.get(key) || {
      bucketKey: key,
      label: key.slice(5),
      inputTokens: 0,
      outputTokens: 0,
      thinkingTokens: 0,
      cachedTokens: 0,
      embeddingTokens: 0,
      totalTokens: 0,
      estimatedCostUsd: 0,
      estimatedCostInr: 0,
      requests: 0,
      errors: 0,
    }

    existing.inputTokens += Number(r.input_tokens || 0)
    existing.outputTokens += Number(r.output_tokens || 0)
    existing.thinkingTokens += Number(r.thinking_tokens || 0)
    existing.cachedTokens += Number(r.cached_tokens || 0)
    existing.embeddingTokens += Number(r.embedding_tokens || 0)
    existing.totalTokens += Number(r.total_tokens || 0)
    existing.estimatedCostUsd += Number(r.estimated_cost_usd || 0)
    existing.estimatedCostInr += Number(r.estimated_cost_inr || 0)
    existing.requests += Number(r.request_count || 0)
    existing.errors += Number(r.failed_count || 0)
    bucketMap.set(key, existing)
  }

  return Array.from(bucketMap.values()).sort((a, b) => a.bucketKey.localeCompare(b.bucketKey))
}

export function groupRollupsByKey(
  rollups: DailyRollupRow[],
  selector: (row: DailyRollupRow) => string
): GroupedUsageMetric[] {
  const map = new Map<string, GroupedUsageMetric & { _dur: number; _latSamples: number }>()

  for (const r of rollups) {
    const key = selector(r) || 'unknown'
    const existing = map.get(key) || {
      key,
      provider: r.provider,
      requests: 0,
      successCount: 0,
      failedCount: 0,
      retryCount: 0,
      fallbackCount: 0,
      quotaErrors429: 0,
      serverErrors5xx: 0,
      inputTokens: 0,
      outputTokens: 0,
      thinkingTokens: 0,
      cachedTokens: 0,
      embeddingTokens: 0,
      totalTokens: 0,
      estimatedCostUsd: 0,
      estimatedCostInr: 0,
      avgLatencyMs: null,
      _dur: 0,
      _latSamples: 0,
    }

    existing.requests += Number(r.request_count || 0)
    existing.successCount += Number(r.success_count || 0)
    existing.failedCount += Number(r.failed_count || 0)
    existing.retryCount += Number(r.retry_count || 0)
    existing.fallbackCount += Number(r.fallback_count || 0)
    existing.quotaErrors429 += Number(r.quota_error_count || 0)
    existing.serverErrors5xx += Number(r.server_error_count || 0)
    existing.inputTokens += Number(r.input_tokens || 0)
    existing.outputTokens += Number(r.output_tokens || 0)
    existing.thinkingTokens += Number(r.thinking_tokens || 0)
    existing.cachedTokens += Number(r.cached_tokens || 0)
    existing.embeddingTokens += Number(r.embedding_tokens || 0)
    existing.totalTokens += Number(r.total_tokens || 0)
    existing.estimatedCostUsd += Number(r.estimated_cost_usd || 0)
    existing.estimatedCostInr += Number(r.estimated_cost_inr || 0)
    existing._dur += Number(r.total_duration_ms || 0)
    existing._latSamples += Number(r.latency_samples || 0)
    map.set(key, existing)
  }

  return Array.from(map.values())
    .map(({ _dur, _latSamples, ...rest }) => ({
      ...rest,
      estimatedCostUsd: Number(rest.estimatedCostUsd.toFixed(6)),
      estimatedCostInr: Number(rest.estimatedCostInr.toFixed(4)),
      avgLatencyMs: _latSamples > 0 ? Math.round(_dur / _latSamples) : null,
    }))
    .sort((a, b) => b.totalTokens - a.totalTokens || b.requests - a.requests)
}

export function groupEventsByKey(
  events: TelemetryEventRow[],
  selector: (row: TelemetryEventRow) => string
): GroupedUsageMetric[] {
  const synthRollups: DailyRollupRow[] = events
    .filter((ev) => ev.request_status !== 'active')
    .map((ev) => ({
      usage_date: ev.created_at.slice(0, 10),
      user_id: ev.user_id,
      user_bucket_key: ev.user_id || '00000000-0000-0000-0000-000000000000',
      billing_tier: ev.billing_tier || 'free',
      provider: ev.provider,
      actual_model: ev.actual_model,
      feature: ev.feature,
      request_count: 1,
      success_count: ev.request_status === 'completed' ? 1 : 0,
      failed_count: ev.request_status === 'failed' ? 1 : 0,
      quota_error_count:
        ev.http_status === 429 || (ev.error_code || '').toUpperCase().includes('QUOTA') ? 1 : 0,
      server_error_count: (ev.http_status ?? 0) >= 500 ? 1 : 0,
      retry_count: ev.attempt_number > 1 ? 1 : 0,
      fallback_count: ev.is_fallback ? 1 : 0,
      input_tokens: Number(ev.input_tokens || 0),
      output_tokens: Number(ev.output_tokens || 0),
      thinking_tokens: Number(ev.thinking_tokens || 0),
      cached_tokens: Number(ev.cached_tokens || 0),
      tool_use_tokens: Number(ev.tool_use_tokens || 0),
      embedding_tokens: Number(ev.embedding_tokens || 0),
      total_tokens: Number(ev.total_tokens || 0),
      audio_seconds: Number(ev.audio_seconds || 0),
      tts_characters: Number(ev.tts_characters || 0),
      estimated_cost_usd: Number(ev.estimated_cost_usd || 0),
      estimated_cost_inr: Number(ev.estimated_cost_inr || 0),
      total_duration_ms: Number(ev.duration_ms || 0),
      latency_samples: ev.duration_ms != null ? 1 : 0,
    }))

  return groupRollupsByKey(synthRollups, (r) => {
    const fakeEvent = {
      billing_tier: r.billing_tier,
      provider: r.provider,
      actual_model: r.actual_model,
      feature: r.feature,
      user_id: r.user_id,
    } as TelemetryEventRow
    return selector(fakeEvent)
  })
}
