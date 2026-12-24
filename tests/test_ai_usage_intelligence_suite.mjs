import assert from 'node:assert'
import fs from 'node:fs'
import path from 'node:path'

import {
  extractGeminiUsageMetadata,
  extractNvidiaUsageMetadata,
  extractDeepgramSttUsage,
  extractDeepgramTtsUsage,
  classifyProviderError,
  sanitizeErrorSummary,
} from '../lib/ai/telemetry/usage-extractors.ts'

import {
  REFERENCE_FX_RATE_USD_TO_INR,
  REFERENCE_MODEL_PRICING,
  normalizePricingModelId,
  findMatchingPricing,
  calculateOperationCost,
} from '../lib/ai/telemetry/pricing-core.ts'

import {
  PLAN_DEFAULT_LIMITS_FALLBACK,
  getPeriodKeys,
  resolveEffectiveLimits,
  computeQuotaStatusSummary,
  findNewlyCrossedThresholds,
} from '../lib/ai/telemetry/quota-core.ts'

import { sanitizeTelemetryBroadcastPayload } from '../lib/ai/telemetry/realtime.ts'

import {
  resolveUsageDateWindow,
  buildTimeSeriesFromEvents,
  buildTimeSeriesFromRollups,
  groupRollupsByKey,
} from '../lib/admin/ai-usage-aggregator.ts'

function readRepoFile(relPath) {
  return fs.readFileSync(path.join(process.cwd(), relPath), 'utf8')
}

async function runTests() {
  console.log('Testing FileMind Live AI Usage & Cost Intelligence Suite...')

  // 1. Gemini usageMetadata extraction (including thinking, cached, tool-use, & unreported)
  const geminiUsage = extractGeminiUsageMetadata({
    usageMetadata: {
      promptTokenCount: 1000,
      cachedContentTokenCount: 400,
      candidatesTokenCount: 250,
      thoughtsTokenCount: 120,
      toolUsePromptTokenCount: 30,
      totalTokenCount: 1400,
    },
  })
  assert.strictEqual(geminiUsage.inputTokens, 1000)
  assert.strictEqual(geminiUsage.cachedTokens, 400)
  assert.strictEqual(geminiUsage.outputTokens, 250)
  assert.strictEqual(geminiUsage.thinkingTokens, 120)
  assert.strictEqual(geminiUsage.toolUseTokens, 30)
  assert.strictEqual(geminiUsage.totalTokens, 1400)
  assert.strictEqual(geminiUsage.tokenAccuracy, 'provider_reported')

  const geminiEmbedUnreported = extractGeminiUsageMetadata({}, { operationType: 'embedding' })
  assert.strictEqual(geminiEmbedUnreported.tokenAccuracy, 'unreported_by_provider')
  assert.strictEqual(geminiEmbedUnreported.embeddingTokens, null)
  assert.strictEqual(geminiEmbedUnreported.totalTokens, null)

  const geminiEmbedReported = extractGeminiUsageMetadata(
    { metadata: { billableTokenCount: 412 } },
    { operationType: 'embedding' }
  )
  assert.strictEqual(geminiEmbedReported.tokenAccuracy, 'provider_reported')
  assert.strictEqual(geminiEmbedReported.embeddingTokens, 412)
  console.log('PASS: 1. Gemini generation & embedding usage metadata extraction verified')

  // 2. NVIDIA NIM usage extraction (LLM + reasoning + embedding + missing usage)
  const nvidiaChat = extractNvidiaUsageMetadata({
    usage: {
      prompt_tokens: 600,
      completion_tokens: 300,
      total_tokens: 900,
      prompt_tokens_details: { cached_tokens: 100 },
      completion_tokens_details: { reasoning_tokens: 80 },
    },
  })
  assert.strictEqual(nvidiaChat.inputTokens, 600)
  assert.strictEqual(nvidiaChat.outputTokens, 220) // completion minus reasoning
  assert.strictEqual(nvidiaChat.thinkingTokens, 80)
  assert.strictEqual(nvidiaChat.cachedTokens, 100)
  assert.strictEqual(nvidiaChat.totalTokens, 900)
  assert.strictEqual(nvidiaChat.tokenAccuracy, 'provider_reported')

  const nvidiaEmbed = extractNvidiaUsageMetadata(
    { usage: { prompt_tokens: 512, total_tokens: 512 } },
    { operationType: 'embedding' }
  )
  assert.strictEqual(nvidiaEmbed.embeddingTokens, 512)
  assert.strictEqual(nvidiaEmbed.totalTokens, 512)

  const nvidiaUnreported = extractNvidiaUsageMetadata({})
  assert.strictEqual(nvidiaUnreported.tokenAccuracy, 'unreported_by_provider')
  assert.strictEqual(nvidiaUnreported.totalTokens, null)
  console.log('PASS: 2. NVIDIA NIM chat & embedding usage extraction verified')

  // 3. Deepgram STT & TTS usage extraction (never inventing fake tokens)
  const dgStt = extractDeepgramSttUsage({ metadata: { duration: 14.756 } })
  assert.strictEqual(dgStt.audioSeconds, 14.756)
  assert.strictEqual(dgStt.totalTokens, 0)
  assert.strictEqual(dgStt.tokenAccuracy, 'provider_reported')

  const dgTts = extractDeepgramTtsUsage(420)
  assert.strictEqual(dgTts.ttsCharacters, 420)
  assert.strictEqual(dgTts.totalTokens, 0)
  console.log('PASS: 3. Deepgram STT duration & TTS char extraction verified')

  // 4. Versioned pricing lookup & effective window validation
  assert.strictEqual(
    normalizePricingModelId('gemini', 'models/gemini-flash-lite-latest'),
    'gemini-flash-lite-latest'
  )
  assert.strictEqual(
    normalizePricingModelId('nvidia', 'nemotron-3.5-lightning-30b-a3b'),
    'nvidia/nemotron-3.5-lightning-30b-a3b'
  )
  const matchedFlash = findMatchingPricing(
    REFERENCE_MODEL_PRICING,
    'gemini',
    'models/gemini-flash-lite-latest',
    'pro'
  )
  assert.ok(matchedFlash && matchedFlash.input_price_per_1m_usd === 0.1)

  const expiredCatalog = [
    {
      ...matchedFlash,
      effective_from: '2025-01-01T00:00:00Z',
      effective_to: '2025-12-31T23:59:59Z',
    },
  ]
  assert.strictEqual(
    findMatchingPricing(expiredCatalog, 'gemini', 'gemini-flash-lite-latest', 'pro', '2026-06-01T00:00:00Z'),
    null
  )
  console.log('PASS: 4. Pricing model normalization, tier match & effective window checks verified')

  // 5. Financial cost accuracy (no double charge on cached tokens, FX INR timestamp, BYOK & unreported)
  const fx = { ...REFERENCE_FX_RATE_USD_TO_INR, rate: 87.25, recorded_at: '2026-11-30T00:00:00.000Z' }
  const costRes = calculateOperationCost(geminiUsage, matchedFlash, fx)
  // Uncached input = 1000 - 400 = 600 @ $0.10/1M = $0.000060
  // Cached input   = 400        @ $0.025/1M = $0.000010
  // Output         = 250        @ $0.40/1M  = $0.000100
  // Thinking       = 120        @ $0.40/1M  = $0.000048
  // Tool use       = 30         @ $0.10/1M  = $0.000003
  // Total = $0.000221 USD
  assert.strictEqual(costRes.costStatus, 'estimated')
  assert.strictEqual(costRes.estimatedCostUsd, 0.000221)
  assert.strictEqual(costRes.estimatedCostInr, Number((0.000221 * 87.25).toFixed(6)))
  assert.strictEqual(costRes.fxRateUsdToInr, 87.25)
  assert.strictEqual(costRes.fxRateRecordedAt, '2026-11-30T00:00:00.000Z')

  const byokRes = calculateOperationCost(geminiUsage, matchedFlash, fx, { isByok: true })
  assert.strictEqual(byokRes.costStatus, 'byok_external')
  assert.strictEqual(byokRes.estimatedCostUsd, 0)

  const unknownPricingRes = calculateOperationCost(geminiUsage, null, fx)
  assert.strictEqual(unknownPricingRes.costStatus, 'unknown_pricing')
  assert.strictEqual(unknownPricingRes.estimatedCostUsd, null)

  const unreportedCostRes = calculateOperationCost(geminiEmbedUnreported, matchedFlash, fx)
  assert.strictEqual(unreportedCostRes.costStatus, 'unreported_usage')
  assert.strictEqual(unreportedCostRes.estimatedCostUsd, null)
  console.log('PASS: 5. Financial USD/INR calculation, cached token split & statuses verified')

  // 6. Per-user limit override resolution, remaining calculation & threshold crossing
  const effective = resolveEffectiveLimits(
    'pro',
    PLAN_DEFAULT_LIMITS_FALLBACK.pro,
    { user_id: 'u1', daily_token_limit: 2000, monthly_request_limit: 999 },
    500
  )
  assert.strictEqual(effective.dailyTokenLimit, 2000)
  assert.strictEqual(effective.monthlyRequestLimit, 999)
  assert.strictEqual(effective.monthlyTokenLimit, 15_000_000) // Inherited from Pro defaults
  assert.strictEqual(effective.hasUserOverride, true)

  const summary = computeQuotaStatusSummary(
    effective,
    { confirmedTokens: 1850, reservedTokens: 100, confirmedRequests: 5 },
    { confirmedTokens: 120_000, confirmedRequests: 50, confirmedCostUsd: 0.45 }
  )
  assert.strictEqual(summary.dailyTokens.remaining, 50)
  assert.strictEqual(summary.dailyTokens.pct, 97.5)
  assert.deepStrictEqual(summary.crossedThresholds, [75, 90])
  assert.deepStrictEqual(findNewlyCrossedThresholds(74.2, 75.5), [75])
  assert.deepStrictEqual(findNewlyCrossedThresholds(88, 100), [90, 100])
  assert.deepStrictEqual(findNewlyCrossedThresholds(91, 95), [])

  const period = getPeriodKeys(new Date('2026-11-30T14:22:00.000Z'))
  assert.strictEqual(period.dailyKey, '2026-11-30')
  assert.strictEqual(period.monthlyKey, '2026-11')
  console.log('PASS: 6. Quota override merging, remaining allowances & threshold alerts verified')

  // 7. Error classification & secret scrubbing
  const quotaErr = classifyProviderError(new Error('RESOURCE_EXHAUSTED 429 Quota exceeded AIzaSyDummySecret1234567890'))
  assert.strictEqual(quotaErr.httpStatus, 429)
  assert.strictEqual(quotaErr.isQuotaError, true)
  assert.strictEqual(quotaErr.errorCode, 'PROVIDER_QUOTA_429')
  assert.ok(!quotaErr.errorSummary.includes('AIzaSyDummySecret'))

  const serverErr = classifyProviderError({ status: 503, message: 'Service overloaded nvapi-secretKeyAbc1234567' })
  assert.strictEqual(serverErr.httpStatus, 503)
  assert.strictEqual(serverErr.isServerError, true)
  assert.ok(!serverErr.errorSummary.includes('[object Object]'))
  assert.ok(serverErr.errorSummary.includes('Service overloaded'))
  assert.ok(serverErr.errorSummary.includes('nvapi-[REDACTED]'))
  assert.ok(!serverErr.errorSummary.includes('secretKeyAbc'))

  const nvidiaObjErr = classifyProviderError({
    status: 400,
    message: '{"status":400,"title":"Bad Request","detail":"DEGRADED function cannot be invoked"}',
  })
  assert.strictEqual(nvidiaObjErr.httpStatus, 400)
  assert.ok(!nvidiaObjErr.errorSummary.includes('[object Object]'))
  assert.ok(nvidiaObjErr.errorSummary.includes('DEGRADED function cannot be invoked'))

  assert.ok(sanitizeErrorSummary('Bearer supersecretjwt1234567').includes('[REDACTED]'))
  console.log('PASS: 7. Provider error classifier & credential sanitization verified')

  // 8. Privacy-safe Realtime broadcast sanitizer
  const safeBroadcast = sanitizeTelemetryBroadcastPayload({
    request_id: 'req-1',
    actual_model: 'gemini-flash-lite-latest',
    total_tokens: 450,
    prompt: 'SECRET USER DOCUMENT QUESTION',
    extracted_text: 'CONFIDENTIAL SALARY PDF',
    answer: 'PRIVATE ANSWER',
    apiKey: 'AIzaSecretKey',
    nested: {
      transcript: 'VOICE TRANSCRIPT',
      duration_ms: 412,
    },
  })
  assert.strictEqual(safeBroadcast.prompt, undefined)
  assert.strictEqual(safeBroadcast.extracted_text, undefined)
  assert.strictEqual(safeBroadcast.answer, undefined)
  assert.strictEqual(safeBroadcast.apiKey, undefined)
  assert.strictEqual((safeBroadcast.nested).transcript, undefined)
  assert.strictEqual((safeBroadcast.nested).duration_ms, 412)
  console.log('PASS: 8. Privacy-safe Realtime Broadcast payload scrubber verified')

  // 9. Date windows, time-series bucketing & rollup grouping
  const win1h = resolveUsageDateWindow('1h', null, null, new Date('2026-11-30T12:00:00Z'))
  assert.strictEqual(win1h.useHourlyBuckets, true)
  const win30d = resolveUsageDateWindow('30d', null, null, new Date('2026-11-30T12:00:00Z'))
  assert.strictEqual(win30d.useHourlyBuckets, false)
  const winCustomShort = resolveUsageDateWindow('custom', '2026-11-29T00:00:00Z', '2026-11-29T18:00:00Z')
  assert.strictEqual(winCustomShort.useHourlyBuckets, true)

  const rollups = [
    {
      usage_date: '2026-11-29',
      user_id: 'u1',
      user_bucket_key: 'u1',
      billing_tier: 'pro',
      provider: 'gemini',
      actual_model: 'gemini-flash-lite-latest',
      feature: 'ask_ai',
      request_count: 10,
      success_count: 9,
      failed_count: 1,
      quota_error_count: 1,
      server_error_count: 0,
      retry_count: 2,
      fallback_count: 1,
      input_tokens: 5000,
      output_tokens: 1200,
      thinking_tokens: 200,
      cached_tokens: 500,
      tool_use_tokens: 0,
      embedding_tokens: 0,
      total_tokens: 6400,
      audio_seconds: 0,
      tts_characters: 0,
      estimated_cost_usd: 0.0025,
      estimated_cost_inr: 0.21625,
      total_duration_ms: 4500,
      latency_samples: 10,
    },
  ]
  const tsRollup = buildTimeSeriesFromRollups(rollups)
  assert.strictEqual(tsRollup.length, 1)
  assert.strictEqual(tsRollup[0].totalTokens, 6400)
  const byMod = groupRollupsByKey(rollups, (r) => r.actual_model)
  assert.strictEqual(byMod[0].avgLatencyMs, 450)

  const eventsSeries = buildTimeSeriesFromEvents(
    [
      {
        id: 'e1',
        request_id: 'r1',
        attempt_number: 1,
        user_id: 'u1',
        document_id: null,
        billing_tier: 'pro',
        provider: 'nvidia',
        requested_model: 'nvidia/nemotron-3.5-lightning-30b-a3b',
        actual_model: 'nvidia/nemotron-3.5-lightning-30b-a3b',
        feature: 'ask_ai',
        operation_type: 'chat_completion',
        trigger_source: 'ask_ai_route',
        is_fallback: false,
        is_byok: false,
        request_status: 'completed',
        input_tokens: 100,
        output_tokens: 50,
        thinking_tokens: 0,
        cached_tokens: 0,
        tool_use_tokens: 0,
        embedding_tokens: null,
        total_tokens: 150,
        audio_seconds: null,
        tts_characters: null,
        token_accuracy: 'provider_reported',
        pricing_version: 'v1',
        estimated_cost_usd: 0.000045,
        fx_rate_usd_to_inr: 86.5,
        fx_rate_recorded_at: '2026-11-30T00:00:00Z',
        estimated_cost_inr: 0.003893,
        cost_status: 'estimated',
        duration_ms: 320,
        http_status: 200,
        error_code: null,
        error_summary: null,
        created_at: '2026-11-30T10:12:00Z',
        completed_at: '2026-11-30T10:12:01Z',
      },
    ],
    '1h'
  )
  assert.strictEqual(eventsSeries[0].bucketKey, '2026-11-30T10:10')
  console.log('PASS: 9. Time window resolver & analytics bucketing verified')

  // 10. Migration 19 & Rollback 19 SQL invariants + model seed completeness
  const migrationSql = readRepoFile('supabase/migrations/19_ai_usage_cost_intelligence.sql')
  const rollbackSql = readRepoFile('supabase/migrations/rollbacks/19_ai_usage_cost_intelligence_rollback.sql')

  const requiredTables = [
    'ai_model_pricing',
    'ai_fx_rates',
    'ai_plan_default_limits',
    'ai_user_limits',
    'ai_usage_period_counters',
    'ai_limit_reservations',
    'ai_usage_events',
    'ai_usage_daily_rollups',
    'ai_alert_configs',
    'ai_alerts',
    'admin_realtime_sessions',
  ]
  for (const tbl of requiredTables) {
    assert.ok(migrationSql.includes(`public.${tbl}`), `Migration 19 must define ${tbl}`)
    assert.ok(rollbackSql.includes(`public.${tbl}`), `Rollback 19 must clean up ${tbl}`)
  }
  assert.ok(migrationSql.includes('ENABLE ROW LEVEL SECURITY'))
  assert.ok(migrationSql.includes('enforce_ai_usage_event_immutability'))
  assert.ok(migrationSql.includes('uniq_ai_usage_request_attempt UNIQUE (request_id, attempt_number)'))
  assert.ok(migrationSql.includes('admin_ai_telemetry_broadcast_select'))
  assert.ok(migrationSql.includes("realtime.topic() = 'admin:ai-telemetry'"))
  assert.ok(migrationSql.includes('FOR UPDATE')) // Row-level lock inside reserve_ai_quota
  for (const m of [
    'gemini-flash-lite-latest',
    'gemini-3.5-flash-lite',
    'gemini-3.8-flash',
    'gemini-embedding-2',
    'nvidia/nemotron-3.5-lightning-30b-a3b',
    'nvidia/nemotron-3.5-embed-1b',
    'nova-3',
    'aura-asteria-en',
  ]) {
    assert.ok(migrationSql.includes(m), `Migration 19 seed pricing missing active model ${m}`)
  }
  console.log('PASS: 10. Migration 19 & Rollback 19 DDL, RLS, immutability, and seed coverage verified')

  // 11. Security, instrumentation, and honesty contract verification across codebase
  const adminRoutes = [
    'app/api/admin/ai-usage/route.ts',
    'app/api/admin/ai-usage/users/route.ts',
    'app/api/admin/ai-usage/users/[id]/route.ts',
    'app/api/admin/ai-usage/limits/route.ts',
    'app/api/admin/ai-usage/pricing/route.ts',
    'app/api/admin/ai-usage/alerts/route.ts',
    'app/api/admin/ai-usage/realtime-session/route.ts',
  ]
  for (const route of adminRoutes) {
    const src = readRepoFile(route)
    assert.ok(src.includes('verifyAdminApi()'), `${route} must enforce verifyAdminApi()`)
  }
  for (const route of [
    'app/api/admin/ai-usage/limits/route.ts',
    'app/api/admin/ai-usage/pricing/route.ts',
    'app/api/admin/ai-usage/alerts/route.ts',
  ]) {
    const src = readRepoFile(route)
    assert.ok(src.includes('isSameOrigin('), `${route} must enforce isSameOrigin()`)
    assert.ok(src.includes('logAdminAction('), `${route} must audit admin mutations via logAdminAction()`)
  }

  for (const instrumentedPath of [
    'lib/ai/providers/gemini.ts',
    'lib/ai/providers/nvidia-nim.ts',
    'lib/ai/metadata-synthesizer.ts',
    'lib/ai/processor.ts',
    'lib/ai/embeddings.ts',
    'lib/audio/deepgram.ts',
  ]) {
    const src = readRepoFile(instrumentedPath)
    assert.ok(src.includes('recordAiAttempt'), `${instrumentedPath} must invoke recordAiAttempt`)
  }

  for (const quotaRoute of [
    'app/api/ask/route.ts',
    'app/api/search/route.ts',
    'app/api/audio/transcribe/route.ts',
    'app/api/audio/synthesize/route.ts',
    'app/api/documents/[id]/reindex/route.ts',
    'app/api/documents/[id]/retry/route.ts',
    'app/api/documents/confirm-upload/route.ts',
  ]) {
    const src = readRepoFile(quotaRoute)
    assert.ok(src.includes('reserveUserAiQuota'), `${quotaRoute} must enforce server-side reserveUserAiQuota`)
  }

  const aiUsageDataSrc = readRepoFile('lib/admin/ai-usage-data.ts')
  assert.ok(
    aiUsageDataSrc.includes("status: 'unavailable'") &&
      aiUsageDataSrc.includes('not actual provider billing invoices'),
    'Must disclose unavailable provider quota & estimate vs invoice distinction'
  )

  const dashboardSrc = readRepoFile('components/admin/ai-usage/AiUsageDashboard.tsx')
  assert.ok(dashboardSrc.includes('useAdminAiRealtime'), 'Dashboard must subscribe to live private realtime channel')
  assert.ok(dashboardSrc.includes('Migration 19 Pending'), 'Dashboard must handle pending migration gracefully')
  console.log('PASS: 11. Admin API guards, AI pipeline instrumentation & honesty contracts verified')

  console.log('\nALL LIVE AI USAGE & COST INTELLIGENCE TESTS PASSED (11/11).')
}

runTests().catch((err) => {
  console.error('Test suite failed:', err)
  process.exit(1)
})
