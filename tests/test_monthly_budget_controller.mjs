import assert from 'node:assert/strict'
import {
  HARD_SPENDING_LIMIT_INR,
  MonthlyBudgetExceededError,
  calculateActualCostInr,
  estimateMaxRequestCostInr,
  executeWithMonthlyBudget,
  getLocalBudgetLedgerSnapshot,
  reserveMonthlySpending,
  resetLocalBudgetLedgerForTest,
} from '../lib/ai/telemetry/spending-controller.ts'

let passed = 0
let failed = 0

async function test(name, fn) {
  try {
    await fn()
    console.log(`PASS: ${name}`)
    passed++
  } catch (err) {
    console.error(`FAIL: ${name}`)
    console.error(err)
    failed++
  }
}

console.log('==========================================================')
console.log('FILEMIND ₹200 MONTHLY SPENDING CONTROLLER & CONCURRENCY')
console.log('==========================================================\n')

await test('1. Request approaching ₹180 ceiling allows exact fit and blocks overflow', async () => {
  resetLocalBudgetLedgerForTest({ monthKey: '2027-01', initialConfirmedInr: 175 })
  const ok = await reserveMonthlySpending({
    provider: 'gemini',
    model: 'gemini-embedding-2',
    operation: 'test_ok',
    estimatedInr: 5,
    monthKey: '2027-01',
    limitInr: HARD_SPENDING_LIMIT_INR,
    useLocalOnly: true,
  })
  assert.equal(ok.allowed, true)
  await ok.reconcile(4.5)

  const blocked = await reserveMonthlySpending({
    provider: 'gemini',
    model: 'gemini-embedding-2',
    operation: 'test_over',
    estimatedInr: 1,
    monthKey: '2027-01',
    limitInr: HARD_SPENDING_LIMIT_INR,
    useLocalOnly: true,
  })
  assert.equal(blocked.allowed, false)
  assert.equal(blocked.remainingInr, 0.5)
})

await test('2. Multiple users making simultaneous requests cannot exceed ₹180', async () => {
  resetLocalBudgetLedgerForTest({ monthKey: '2027-01', initialConfirmedInr: 150 })
  // 20 concurrent users each requesting ₹5 (₹100 total demand, only ₹30 left)
  const results = await Promise.all(
    Array.from({ length: 20 }, (_, i) =>
      reserveMonthlySpending({
        provider: 'gemini',
        model: 'gemini-3.5-flash-lite',
        operation: 'ask_ai',
        userId: `user_${i}`,
        estimatedInr: 5,
        monthKey: '2027-01',
        limitInr: HARD_SPENDING_LIMIT_INR,
        useLocalOnly: true,
      })
    )
  )
  const allowedCount = results.filter((r) => r.allowed).length
  const snap = getLocalBudgetLedgerSnapshot()
  assert.equal(allowedCount, 6)
  assert.ok(snap.totalCommittedInr <= HARD_SPENDING_LIMIT_INR)
})

await test('3. Multiple PDF uploads & concurrent embedding waves respect shared ceiling', async () => {
  resetLocalBudgetLedgerForTest({ monthKey: '2027-01', initialConfirmedInr: 160 })
  const handles = await Promise.all(
    Array.from({ length: 10 }, (_, i) =>
      reserveMonthlySpending({
        provider: 'gemini',
        model: 'gemini-embedding-2',
        operation: 'semantic_indexing_embedding',
        documentId: `doc_${i}`,
        estimatedInr: 6,
        monthKey: '2027-01',
        limitInr: HARD_SPENDING_LIMIT_INR,
        useLocalOnly: true,
      })
    )
  )
  const allowed = handles.filter((h) => h.allowed)
  assert.equal(allowed.length, 3)
  await Promise.all(allowed.map((h) => h.reconcile(5.5)))
  const snap = getLocalBudgetLedgerSnapshot()
  assert.equal(snap.reservedInr, 0)
  assert.equal(snap.confirmedInr, 176.5)
})

await test('4. Free NVIDIA calls cost ₹0 and never consume the ₹180 paid budget', async () => {
  resetLocalBudgetLedgerForTest({ monthKey: '2027-01', initialConfirmedInr: 180 })
  const nv = await reserveMonthlySpending({
    provider: 'nvidia',
    model: 'nvidia/nemotron-3.5-lightning-30b-a3b',
    operation: 'ask_ai',
    estimatedInr: 0,
    monthKey: '2027-01',
    limitInr: HARD_SPENDING_LIMIT_INR,
    useLocalOnly: true,
  })
  assert.equal(nv.allowed, true)
  assert.equal(nv.backend, 'free_provider')
})

await test('5. NVIDIA failure -> Gemini fallback is strictly blocked when budget exhausted', async () => {
  resetLocalBudgetLedgerForTest({ monthKey: '2027-01', initialConfirmedInr: 179.9 })
  await assert.rejects(
    () =>
      executeWithMonthlyBudget(
        {
          provider: 'gemini',
          model: 'gemini-3.5-flash-lite',
          operation: 'ask_ai_fallback',
          estimatedInr: 0.5,
          monthKey: '2027-01',
          limitInr: HARD_SPENDING_LIMIT_INR,
          useLocalOnly: true,
        },
        async () => 'should not execute',
        () => 0.5
      ),
    (err) => err instanceof MonthlyBudgetExceededError && err.code === 'MONTHLY_BUDGET_REACHED'
  )
})

await test('6. Repeated API failures release reservations idempotently (no leak, no double-charge)', async () => {
  resetLocalBudgetLedgerForTest({ monthKey: '2027-01', initialConfirmedInr: 100 })
  const h = await reserveMonthlySpending({
    provider: 'gemini',
    model: 'gemini-embedding-2',
    operation: 'retry_test',
    estimatedInr: 10,
    monthKey: '2027-01',
    limitInr: HARD_SPENDING_LIMIT_INR,
    useLocalOnly: true,
  })
  assert.equal(getLocalBudgetLedgerSnapshot().reservedInr, 10)
  await h.release()
  await h.release() // idempotent second release
  const snap = getLocalBudgetLedgerSnapshot()
  assert.equal(snap.reservedInr, 0)
  assert.equal(snap.confirmedInr, 100)
})

await test('7. Duplicate reservation ID is idempotent and never double-reserves', async () => {
  resetLocalBudgetLedgerForTest({ monthKey: '2027-01', initialConfirmedInr: 50 })
  const a = await reserveMonthlySpending({
    reservationId: 'same_req_1',
    provider: 'gemini',
    model: 'gemini-embedding-2',
    operation: 'dedupe_test',
    estimatedInr: 12,
    monthKey: '2027-01',
    limitInr: HARD_SPENDING_LIMIT_INR,
    useLocalOnly: true,
  })
  const b = await reserveMonthlySpending({
    reservationId: 'same_req_1',
    provider: 'gemini',
    model: 'gemini-embedding-2',
    operation: 'dedupe_test',
    estimatedInr: 12,
    monthKey: '2027-01',
    limitInr: HARD_SPENDING_LIMIT_INR,
    useLocalOnly: true,
  })
  assert.equal(a.allowed, true)
  assert.equal(b.allowed, true)
  assert.equal(getLocalBudgetLedgerSnapshot().reservedInr, 12)
})

await test('8. Pricing estimates match pricing-core reference rates with 1.2x safety buffer', () => {
  const est = estimateMaxRequestCostInr({
    provider: 'gemini',
    model: 'gemini-embedding-2',
    embeddingTokens: 1_000_000,
    fxRate: 86.5,
  })
  const actual = calculateActualCostInr({
    provider: 'gemini',
    model: 'gemini-embedding-2',
    embeddingTokens: 1_000_000,
    fxRate: 86.5,
  })
  assert.ok(Math.abs(actual - 12.975) < 0.01) // $0.15 * 86.5
  assert.ok(Math.abs(est - 15.57) < 0.01) // 1.2x buffer
})

await test('9. Month rollover resets accounting cleanly (2027-01 -> 2027-02)', async () => {
  resetLocalBudgetLedgerForTest({ monthKey: '2027-01', initialConfirmedInr: 180 })
  const janBlocked = await reserveMonthlySpending({
    provider: 'gemini',
    model: 'gemini-embedding-2',
    operation: 'rollover_check',
    estimatedInr: 5,
    monthKey: '2027-01',
    limitInr: HARD_SPENDING_LIMIT_INR,
    useLocalOnly: true,
  })
  assert.equal(janBlocked.allowed, false)

  const febAllowed = await reserveMonthlySpending({
    provider: 'gemini',
    model: 'gemini-embedding-2',
    operation: 'rollover_check',
    estimatedInr: 5,
    monthKey: '2027-02',
    limitInr: HARD_SPENDING_LIMIT_INR,
    useLocalOnly: true,
  })
  assert.equal(febAllowed.allowed, true)
  assert.equal(getLocalBudgetLedgerSnapshot().monthKey, '2027-02')
  assert.equal(getLocalBudgetLedgerSnapshot().confirmedInr, 0)
})

console.log(`\nResults: ${passed} passed, ${failed} failed`)
if (failed > 0) process.exit(1)
