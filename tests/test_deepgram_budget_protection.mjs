import assert from 'node:assert/strict'
import fs from 'node:fs'
import {
  HARD_SPENDING_LIMIT_INR,
  calculateDeepgramActualCostInr,
  estimateMaxRequestCostInr,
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

console.log('====================================================')
console.log('FILEMIND DEEPGRAM BUDGET PROTECTION REGRESSION TESTS')
console.log('====================================================\n')

const deepgramSrc = fs.readFileSync('lib/audio/deepgram.ts', 'utf8')

await test('1. Primary SDK STT reserves, reconciles, and releases via spending controller', () => {
  assert.match(deepgramSrc, /dg_stt:sdk/)
  assert.match(deepgramSrc, /sdkBudget\.reconcile\(/)
  assert.match(deepgramSrc, /sdkBudget\.release\(\)/)
})

await test('2. REST STT fallback reserves, reconciles, and releases on HTTP & network failure', () => {
  assert.match(deepgramSrc, /dg_stt:rest/)
  assert.match(deepgramSrc, /sttBudget\.reconcile\(/)
  assert.ok((deepgramSrc.match(/sttBudget\.release\(\)/g) || []).length >= 2)
})

await test('3. REST TTS reserves, reconciles actual chars, and releases on HTTP & network failure', () => {
  assert.match(deepgramSrc, /dg_tts:rest/)
  assert.match(deepgramSrc, /ttsBudget\.reconcile\(/)
  assert.ok((deepgramSrc.match(/ttsBudget\.release\(\)/g) || []).length >= 2)
})

await test('4. Deepgram STT cost estimation uses nova-3 pricing with 1.2x buffer', () => {
  const actual = calculateDeepgramActualCostInr({ audioSeconds: 60, fxRate: 86.5 })
  const est = estimateMaxRequestCostInr({ provider: 'deepgram', model: 'nova-3', audioSeconds: 60, fxRate: 86.5 })
  assert.ok(Math.abs(actual - 0.37195) < 0.001)
  assert.ok(Math.abs(est - 0.44634) < 0.001)
})

await test('5. Deepgram TTS cost estimation uses billable character count', () => {
  const actual = calculateDeepgramActualCostInr({ ttsCharacters: 1000, fxRate: 86.5 })
  const est = estimateMaxRequestCostInr({ provider: 'deepgram', model: 'aura-asteria-en', ttsCharacters: 1000, fxRate: 86.5 })
  assert.ok(Math.abs(actual - 1.2975) < 0.001)
  assert.ok(Math.abs(est - 1.557) < 0.001)
})

await test('6. SDK STT failure releases reservation so REST fallback does not double-charge', async () => {
  resetLocalBudgetLedgerForTest({ monthKey: '2027-01', initialConfirmedInr: 100 })
  const sdk = await reserveMonthlySpending({
    reservationId: 'req1:dg_stt:sdk',
    provider: 'deepgram',
    model: 'nova-3',
    operation: 'audio_stt',
    estimatedInr: 0.5,
    monthKey: '2027-01',
    limitInr: HARD_SPENDING_LIMIT_INR,
    useLocalOnly: true,
  })
  await sdk.release()
  const rest = await reserveMonthlySpending({
    reservationId: 'req1:dg_stt:rest',
    provider: 'deepgram',
    model: 'nova-3',
    operation: 'audio_stt',
    estimatedInr: 0.5,
    monthKey: '2027-01',
    limitInr: HARD_SPENDING_LIMIT_INR,
    useLocalOnly: true,
  })
  await rest.reconcile(0.37)
  const snap = getLocalBudgetLedgerSnapshot()
  assert.equal(snap.reservedInr, 0)
  assert.ok(Math.abs(snap.confirmedInr - 100.37) < 0.0001)
})

await test('7. REST TTS network failure releases reservation cleanly', async () => {
  resetLocalBudgetLedgerForTest({ monthKey: '2027-01', initialConfirmedInr: 120 })
  const tts = await reserveMonthlySpending({
    reservationId: 'req2:dg_tts:rest',
    provider: 'deepgram',
    model: 'aura-asteria-en',
    operation: 'audio_tts',
    estimatedInr: 1.5,
    monthKey: '2027-01',
    limitInr: HARD_SPENDING_LIMIT_INR,
    useLocalOnly: true,
  })
  await tts.release()
  const snap = getLocalBudgetLedgerSnapshot()
  assert.equal(snap.reservedInr, 0)
  assert.equal(snap.confirmedInr, 120)
})

await test('8. Concurrent Deepgram requests respect ₹180 hard stop', async () => {
  resetLocalBudgetLedgerForTest({ monthKey: '2027-01', initialConfirmedInr: 177 })
  const results = await Promise.all(
    Array.from({ length: 10 }, (_, i) =>
      reserveMonthlySpending({
        reservationId: `dg_conc_${i}`,
        provider: 'deepgram',
        model: 'aura-asteria-en',
        operation: 'audio_tts',
        estimatedInr: 1,
        monthKey: '2027-01',
        limitInr: HARD_SPENDING_LIMIT_INR,
        useLocalOnly: true,
      })
    )
  )
  assert.equal(results.filter((r) => r.allowed).length, 3)
  assert.equal(getLocalBudgetLedgerSnapshot().totalCommittedInr, 180)
})

await test('9. Double reconcile or double release settles exactly once', async () => {
  resetLocalBudgetLedgerForTest({ monthKey: '2027-01', initialConfirmedInr: 50 })
  const h = await reserveMonthlySpending({
    reservationId: 'dg_once',
    provider: 'deepgram',
    model: 'nova-3',
    operation: 'audio_stt',
    estimatedInr: 2,
    monthKey: '2027-01',
    limitInr: HARD_SPENDING_LIMIT_INR,
    useLocalOnly: true,
  })
  await h.reconcile(1.2)
  await h.reconcile(1.2)
  await h.release()
  const snap = getLocalBudgetLedgerSnapshot()
  assert.equal(snap.reservedInr, 0)
  assert.ok(Math.abs(snap.confirmedInr - 51.2) < 0.0001)
})

await test('10. Missing usage metadata falls back to conservative 1-min floor estimate', () => {
  const est = estimateMaxRequestCostInr({ provider: 'deepgram', model: 'nova-3', fxRate: 86.5 })
  assert.ok(est > 0.4)
})

console.log(`\nResults: ${passed} passed, ${failed} failed`)
if (failed > 0) process.exit(1)
