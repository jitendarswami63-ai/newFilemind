import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import {
  buildFallbackChains,
  computeBudgetSummary,
  computeLatencyPercentiles,
  computeProjectedMonthlySpend,
  deriveProviderHealthStatus,
} from '../lib/admin/ai-command-center-core.ts'

console.log('====================================================')
console.log('🧪 FILEMIND AI COMMAND CENTER VERIFICATION SUITE')
console.log('====================================================\n')

let passed = 0
let total = 0

function test(name, fn) {
  total++
  try {
    fn()
    console.log(`✅ PASS: ${name}`)
    passed++
  } catch (err) {
    console.error(`❌ FAIL: ${name}:`, err.message)
    process.exitCode = 1
  }
}

test('Scenario 1: Token budget accounting computes Remaining = Allocated - Consumed & never fabricates allocations', () => {
  const unconfigured = computeBudgetSummary({
    label: 'Platform Monthly',
    period: 'monthly',
    source: 'unconfigured',
    allocated: null,
    consumed: 250_000,
  })
  assert.equal(unconfigured.status, 'not_configured')
  assert.equal(unconfigured.allocated, null)
  assert.equal(unconfigured.remaining, null)
  assert.equal(unconfigured.consumptionPct, null)

  const healthy = computeBudgetSummary({
    label: 'Platform Monthly',
    period: 'monthly',
    source: 'admin_config',
    allocated: 1_000_000,
    consumed: 400_000,
  })
  assert.equal(healthy.remaining, 600_000)
  assert.equal(healthy.consumptionPct, 40)
  assert.equal(healthy.status, 'healthy')

  const warning = computeBudgetSummary({
    label: 'Platform Monthly',
    period: 'monthly',
    source: 'admin_config',
    allocated: 1_000_000,
    consumed: 800_000,
  })
  assert.equal(warning.status, 'warning')

  const critical = computeBudgetSummary({
    label: 'Platform Monthly',
    period: 'monthly',
    source: 'admin_config',
    allocated: 1_000_000,
    consumed: 920_000,
  })
  assert.equal(critical.status, 'critical')

  const exceeded = computeBudgetSummary({
    label: 'Platform Monthly',
    period: 'monthly',
    source: 'admin_config',
    allocated: 1_000_000,
    consumed: 1_250_000,
  })
  assert.equal(exceeded.remaining, -250_000)
  assert.equal(exceeded.consumptionPct, 125)
  assert.equal(exceeded.status, 'exceeded')
})

test('Scenario 2: Latency percentiles compute accurate Avg/P50/P90/P95/P99/Max and handle empty data', () => {
  const empty = computeLatencyPercentiles([])
  assert.equal(empty.samples, 0)
  assert.equal(empty.p50Ms, null)
  assert.equal(empty.p95Ms, null)

  const samples = Array.from({ length: 100 }, (_, i) => (i + 1) * 10)
  const stats = computeLatencyPercentiles(samples)
  assert.equal(stats.samples, 100)
  assert.equal(stats.avgMs, 505)
  assert.equal(stats.p50Ms, 500)
  assert.equal(stats.p90Ms, 900)
  assert.equal(stats.p95Ms, 950)
  assert.equal(stats.p99Ms, 990)
  assert.equal(stats.maxMs, 1000)
})

test('Scenario 3: Provider health derivation accurately reports healthy, degraded, unavailable, recovering, and unknown', () => {
  assert.equal(
    deriveProviderHealthStatus({
      totalRequests: 0,
      successCount: 0,
      failedCount: 0,
      serverErrors5xx: 0,
      timeoutCount: 0,
      circuitBreakerOpen: false,
    }),
    'unknown'
  )
  assert.equal(
    deriveProviderHealthStatus({
      totalRequests: 10,
      successCount: 10,
      failedCount: 0,
      serverErrors5xx: 0,
      timeoutCount: 0,
      circuitBreakerOpen: true,
    }),
    'unavailable'
  )
  assert.equal(
    deriveProviderHealthStatus({
      totalRequests: 20,
      successCount: 19,
      failedCount: 1,
      serverErrors5xx: 0,
      timeoutCount: 0,
      circuitBreakerOpen: false,
    }),
    'healthy'
  )
  assert.equal(
    deriveProviderHealthStatus({
      totalRequests: 10,
      successCount: 7,
      failedCount: 3,
      serverErrors5xx: 1,
      timeoutCount: 0,
      circuitBreakerOpen: false,
    }),
    'degraded'
  )
  assert.equal(
    deriveProviderHealthStatus({
      totalRequests: 10,
      successCount: 7,
      failedCount: 3,
      serverErrors5xx: 0,
      timeoutCount: 0,
      circuitBreakerOpen: false,
      recentEvents: [
        { requestStatus: 'completed', createdAt: '2026-12-25T12:00:05Z' },
        { requestStatus: 'failed', createdAt: '2026-12-25T12:00:01Z' },
      ],
    }),
    'recovering'
  )
})

test('Scenario 4: Fallback chains preserve failed NVIDIA attempt + Gemini failover without double-counting tokens', () => {
  const chains = buildFallbackChains([
    {
      id: 'ev-1',
      request_id: 'req-abc',
      attempt_number: 1,
      user_id: 'usr-1',
      document_id: 'doc-1',
      feature: 'semantic_search_embedding',
      provider: 'nvidia',
      requested_model: 'nvidia/nemotron-3.5-embed-1b',
      actual_model: 'nvidia/nemotron-3.5-embed-1b',
      request_status: 'failed',
      is_fallback: false,
      is_byok: false,
      duration_ms: 2500,
      http_status: 400,
      error_code: 'HTTP_400',
      error_summary: 'DEGRADED function cannot be invoked',
      input_tokens: 0,
      output_tokens: 0,
      thinking_tokens: 0,
      cached_tokens: 0,
      embedding_tokens: 0,
      total_tokens: 0,
      estimated_cost_usd: 0,
      estimated_cost_inr: 0,
      created_at: '2026-12-25T12:00:00Z',
      completed_at: '2026-12-25T12:00:02Z',
    },
    {
      id: 'ev-2',
      request_id: 'req-abc',
      attempt_number: 2,
      user_id: 'usr-1',
      document_id: 'doc-1',
      feature: 'semantic_search_embedding',
      provider: 'gemini',
      requested_model: 'gemini-embedding-2',
      actual_model: 'gemini-embedding-2',
      request_status: 'completed',
      is_fallback: true,
      is_byok: false,
      duration_ms: 720,
      http_status: 200,
      error_code: null,
      error_summary: null,
      input_tokens: 0,
      output_tokens: 0,
      thinking_tokens: 0,
      cached_tokens: 0,
      embedding_tokens: 128,
      total_tokens: 128,
      estimated_cost_usd: 0.00012,
      estimated_cost_inr: 0.01038,
      created_at: '2026-12-25T12:00:02Z',
      completed_at: '2026-12-25T12:00:03Z',
    },
  ])

  assert.equal(chains.length, 1)
  assert.equal(chains[0].hadFallback, true)
  assert.equal(chains[0].originalProvider, 'nvidia')
  assert.equal(chains[0].finalProvider, 'gemini')
  assert.equal(chains[0].failureLatencyMs, 2500)
  assert.equal(chains[0].totalDurationMs, 3220)
  assert.equal(chains[0].totalTokens, 128)
  assert.equal(chains[0].additionalFallbackCostUsd, 0.00012)
  assert.equal(chains[0].attempts.length, 2)
})

test('Scenario 5: Projected monthly spend extrapolates accurately from month-to-date spend', () => {
  const projected = computeProjectedMonthlySpend(10, new Date('2026-12-16T00:00:00Z'))
  assert.ok(projected > 19 && projected < 22, `Expected ~20.67 USD, got ${projected}`)
})

test('Scenario 6: New Command Center API routes enforce admin auth, origin checks, and audit logging + Migration 24 exists', () => {
  for (const rel of [
    'app/api/admin/ai-usage/command-center/route.ts',
    'app/api/admin/ai-usage/operations/route.ts',
    'app/api/admin/ai-usage/budgets/route.ts',
  ]) {
    const src = fs.readFileSync(path.join(process.cwd(), rel), 'utf8')
    assert.ok(src.includes('verifyAdminApi()'), `${rel} must call verifyAdminApi()`)
  }
  const budgetSrc = fs.readFileSync(path.join(process.cwd(), 'app/api/admin/ai-usage/budgets/route.ts'), 'utf8')
  assert.ok(budgetSrc.includes('isSameOrigin('))
  assert.ok(budgetSrc.includes('logAdminAction('))

  assert.ok(fs.existsSync(path.join(process.cwd(), 'supabase/migrations/24_ai_command_center_budgets.sql')))
  assert.ok(fs.existsSync(path.join(process.cwd(), 'supabase/migrations/rollbacks/24_ai_command_center_budgets_rollback.sql')))
})

console.log(`\nTest Summary: ${passed} / ${total} passed`)
if (passed !== total) {
  process.exit(1)
}
