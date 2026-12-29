import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import {
  aggregateAgentUsageRows,
  aggregateModelWiseRows,
  deriveAgentIdentity,
  evaluateAllocationLevel,
  extractUsageByProviderAdapter,
  getBillingPeriodInfo,
} from '../lib/admin/model-allocation-core.ts'

console.log('====================================================')
console.log('🧪 FILEMIND MODEL TOKEN ALLOCATION & AGENT SUITE')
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

test('Scenario 1: Allocation thresholds accurately evaluate 50%, 75%, 90%, 100%, and unconfigured states', () => {
  assert.equal(evaluateAllocationLevel(null, 500).alertLevel, 'not_configured')
  assert.equal(evaluateAllocationLevel(null, 500).remaining, null)

  const h = evaluateAllocationLevel(1000, 400)
  assert.equal(h.alertLevel, 'healthy')
  assert.equal(h.remaining, 600)
  assert.equal(h.consumptionPct, 40)

  assert.equal(evaluateAllocationLevel(1000, 500).alertLevel, 'threshold_50')
  assert.equal(evaluateAllocationLevel(1000, 750).alertLevel, 'threshold_75')
  assert.equal(evaluateAllocationLevel(1000, 910).alertLevel, 'threshold_90')

  const ex = evaluateAllocationLevel(1000, 1200)
  assert.equal(ex.alertLevel, 'exceeded_100')
  assert.equal(ex.remaining, -200)
  assert.deepEqual(ex.crossedThresholds, [50, 75, 90, 100])
})

test('Scenario 2: Billing period reset calculates next UTC month start without deleting history', () => {
  const info = getBillingPeriodInfo(new Date('2026-12-25T15:00:00Z'))
  assert.equal(info.currentMonthKey, '2026-12')
  assert.equal(info.nextResetLabel, '2027-01-01')
  assert.ok(info.daysUntilReset >= 6 && info.daysUntilReset <= 7)
})

test('Scenario 3: Modular provider usage adapter never fabricates tokens when usage metadata is missing', () => {
  const missingGemini = extractUsageByProviderAdapter('gemini', {}, { operationType: 'embedding' })
  assert.equal(missingGemini.tokenAccuracy, 'unreported_by_provider')
  assert.equal(missingGemini.totalTokens, null)

  const realGemini = extractUsageByProviderAdapter(
    'gemini',
    { usageMetadata: { promptTokenCount: 120, candidatesTokenCount: 80, totalTokenCount: 200 } },
    { operationType: 'generate' }
  )
  assert.equal(realGemini.tokenAccuracy, 'provider_reported')
  assert.equal(realGemini.inputTokens, 120)
  assert.equal(realGemini.outputTokens, 80)
  assert.equal(realGemini.totalTokens, 200)

  const realNvidia = extractUsageByProviderAdapter(
    'nvidia',
    { usage: { prompt_tokens: 50, completion_tokens: 30, total_tokens: 80 } },
    { operationType: 'generate' }
  )
  assert.equal(realNvidia.tokenAccuracy, 'provider_reported')
  assert.equal(realNvidia.totalTokens, 80)

  const unknownProvider = extractUsageByProviderAdapter('future-llm', {})
  assert.equal(unknownProvider.tokenAccuracy, 'unreported_by_provider')
})

test('Scenario 4: Model-wise aggregation tracks actual vs partial vs unavailable usage and computes remaining balance', () => {
  const now = new Date('2026-12-25T15:00:00Z')
  const rows = aggregateModelWiseRows({
    now,
    knownModels: [
      { provider: 'gemini', modelId: 'gemini-flash-lite-latest' },
      { provider: 'gemini', modelId: 'gemini-embedding-2' },
    ],
    allocations: [
      {
        provider: 'gemini',
        modelId: 'gemini-flash-lite-latest',
        monthlyTokenLimit: 1000,
        dailyTokenLimit: 500,
        alertThresholds: [50, 75, 90, 100],
        hardLimitEnabled: true,
      },
    ],
    events: [
      {
        provider: 'gemini',
        actual_model: 'gemini-flash-lite-latest',
        feature: 'pdf_ocr_extraction',
        request_status: 'completed',
        input_tokens: 600,
        output_tokens: 200,
        cached_tokens: 50,
        thinking_tokens: 0,
        embedding_tokens: 0,
        total_tokens: 800,
        token_accuracy: 'provider_reported',
        estimated_cost_usd: 0.00014,
        estimated_cost_inr: 0.01211,
        created_at: '2026-12-25T12:00:00Z',
      },
      {
        provider: 'gemini',
        actual_model: 'gemini-embedding-2',
        feature: 'semantic_search_embedding',
        request_status: 'completed',
        input_tokens: null,
        output_tokens: null,
        cached_tokens: null,
        thinking_tokens: null,
        embedding_tokens: null,
        total_tokens: null,
        token_accuracy: 'unreported_by_provider',
        estimated_cost_usd: null,
        estimated_cost_inr: null,
        created_at: '2026-12-25T12:01:00Z',
      },
    ],
  })

  const ocrModel = rows.find((r) => r.modelId === 'gemini-flash-lite-latest')
  assert.ok(ocrModel)
  assert.equal(ocrModel.usageStatus, 'actual')
  assert.equal(ocrModel.monthlyConsumedTokens, 800)
  assert.equal(ocrModel.remainingMonthlyTokens, 200)
  assert.equal(ocrModel.consumptionPct, 80)
  assert.equal(ocrModel.alertLevel, 'threshold_75')

  const embModel = rows.find((r) => r.modelId === 'gemini-embedding-2')
  assert.ok(embModel)
  assert.equal(embModel.usageStatus, 'unavailable')
  assert.equal(embModel.unreportedEvents, 1)
  assert.equal(embModel.alertLevel, 'not_configured')
})

test('Scenario 5: Agent-level aggregation separates distinct agents sharing the same model', () => {
  assert.equal(deriveAgentIdentity('pdf_ocr_extraction').agentId, 'agent-pdf-ocr')
  assert.equal(deriveAgentIdentity('pdf_metadata_synthesis').agentId, 'agent-metadata')

  const agents = aggregateAgentUsageRows([
    {
      provider: 'gemini',
      actual_model: 'gemini-flash-lite-latest',
      feature: 'pdf_ocr_extraction',
      user_id: 'u1',
      document_id: 'd1',
      request_status: 'completed',
      input_tokens: 500,
      output_tokens: 300,
      cached_tokens: 0,
      thinking_tokens: 0,
      embedding_tokens: 0,
      total_tokens: 800,
      token_accuracy: 'provider_reported',
      estimated_cost_usd: 0.00017,
      estimated_cost_inr: 0.0147,
      created_at: '2026-12-25T12:00:00Z',
    },
    {
      provider: 'gemini',
      actual_model: 'gemini-flash-lite-latest',
      feature: 'pdf_metadata_synthesis',
      user_id: 'u1',
      document_id: 'd1',
      request_status: 'completed',
      input_tokens: 200,
      output_tokens: 100,
      cached_tokens: 0,
      thinking_tokens: 0,
      embedding_tokens: 0,
      total_tokens: 300,
      token_accuracy: 'provider_reported',
      estimated_cost_usd: 0.00006,
      estimated_cost_inr: 0.0052,
      created_at: '2026-12-25T12:01:00Z',
    },
  ])

  assert.equal(agents.length, 2)
  assert.equal(agents[0].agentId, 'agent-pdf-ocr')
  assert.equal(agents[0].totalTokens, 800)
  assert.equal(agents[1].agentId, 'agent-metadata')
  assert.equal(agents[1].totalTokens, 300)
})

test('Scenario 6: API guards & Migration 25 rollback files exist', () => {
  const apiSrc = fs.readFileSync(
    path.join(process.cwd(), 'app/api/admin/ai-usage/model-allocations/route.ts'),
    'utf8'
  )
  assert.ok(apiSrc.includes('verifyAdminApi()'))
  assert.ok(apiSrc.includes('isSameOrigin('))
  assert.ok(apiSrc.includes('logAdminAction('))
  assert.ok(fs.existsSync(path.join(process.cwd(), 'supabase/migrations/25_model_token_allocations_and_agents.sql')))
  assert.ok(fs.existsSync(path.join(process.cwd(), 'supabase/migrations/rollbacks/25_model_token_allocations_and_agents_rollback.sql')))
})

console.log(`\nTest Summary: ${passed} / ${total} passed`)
if (passed !== total) {
  process.exit(1)
}
