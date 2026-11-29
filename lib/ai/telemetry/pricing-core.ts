import type {
  BillingTier,
  CostStatus,
  ProviderUsageMetrics,
  TelemetryProvider,
} from '../providers/types.ts'

export interface ModelPricingRow {
  id: string | null
  provider: TelemetryProvider
  model_id: string
  billing_tier: 'free' | 'paid' | 'all'
  input_price_per_1m_usd: number
  output_price_per_1m_usd: number
  thinking_price_per_1m_usd: number
  cached_input_price_per_1m_usd: number
  embedding_price_per_1m_usd: number
  tool_unit_type: 'audio_second' | 'tts_char' | 'tool_token' | null
  tool_unit_price_usd: number
  effective_from?: string | null
  effective_to?: string | null
  currency?: string
  pricing_source: string
  pricing_version: string
  is_active: boolean
  notes?: string | null
}

export interface FxRateRow {
  id: string | null
  base_currency: string
  quote_currency: string
  rate: number
  source: string
  recorded_at: string
  is_active?: boolean
}

export interface CostComponentBreakdown {
  uncachedInputTokens: number
  cachedInputTokens: number
  outputTokens: number
  thinkingTokens: number
  embeddingTokens: number
  toolUseTokens: number
  audioSeconds: number
  ttsCharacters: number
  inputCostUsd: number
  cachedCostUsd: number
  outputCostUsd: number
  thinkingCostUsd: number
  embeddingCostUsd: number
  toolCostUsd: number
  totalCostUsd: number
}

export interface CostCalculationResult {
  estimatedCostUsd: number | null
  estimatedCostInr: number | null
  fxRateUsdToInr: number | null
  fxRateRecordedAt: string | null
  pricingVersionId: string | null
  pricingVersion: string | null
  costStatus: CostStatus
  breakdown: CostComponentBreakdown | null
}

export const REFERENCE_FX_RATE_USD_TO_INR: FxRateRow = {
  id: null,
  base_currency: 'USD',
  quote_currency: 'INR',
  rate: 86.5,
  source: 'Reference Fallback Rate (Configure in Admin Financial Intelligence)',
  recorded_at: '2026-01-01T00:00:00.000Z',
  is_active: true,
}

export const REFERENCE_MODEL_PRICING: ModelPricingRow[] = [
  {
    id: null,
    provider: 'gemini',
    model_id: 'gemini-flash-lite-latest',
    billing_tier: 'paid',
    input_price_per_1m_usd: 0.10,
    output_price_per_1m_usd: 0.40,
    thinking_price_per_1m_usd: 0.40,
    cached_input_price_per_1m_usd: 0.025,
    embedding_price_per_1m_usd: 0,
    tool_unit_type: null,
    tool_unit_price_usd: 0,
    pricing_source: 'Reference Estimate (Gemini Flash-Lite)',
    pricing_version: 'v1-ref-2026',
    is_active: true,
  },
  {
    id: null,
    provider: 'gemini',
    model_id: 'gemini-3.5-flash-lite',
    billing_tier: 'paid',
    input_price_per_1m_usd: 0.10,
    output_price_per_1m_usd: 0.40,
    thinking_price_per_1m_usd: 0.40,
    cached_input_price_per_1m_usd: 0.025,
    embedding_price_per_1m_usd: 0,
    tool_unit_type: null,
    tool_unit_price_usd: 0,
    pricing_source: 'Reference Estimate (Gemini 3.5 Flash-Lite)',
    pricing_version: 'v1-ref-2026',
    is_active: true,
  },
  {
    id: null,
    provider: 'gemini',
    model_id: 'gemini-3.1-flash-lite',
    billing_tier: 'paid',
    input_price_per_1m_usd: 0.10,
    output_price_per_1m_usd: 0.40,
    thinking_price_per_1m_usd: 0.40,
    cached_input_price_per_1m_usd: 0.025,
    embedding_price_per_1m_usd: 0,
    tool_unit_type: null,
    tool_unit_price_usd: 0,
    pricing_source: 'Reference Estimate (Gemini 3.1 Flash-Lite)',
    pricing_version: 'v1-ref-2026',
    is_active: true,
  },
  {
    id: null,
    provider: 'gemini',
    model_id: 'gemini-flash-latest',
    billing_tier: 'paid',
    input_price_per_1m_usd: 0.30,
    output_price_per_1m_usd: 2.50,
    thinking_price_per_1m_usd: 2.50,
    cached_input_price_per_1m_usd: 0.075,
    embedding_price_per_1m_usd: 0,
    tool_unit_type: null,
    tool_unit_price_usd: 0,
    pricing_source: 'Reference Estimate (Gemini Flash)',
    pricing_version: 'v1-ref-2026',
    is_active: true,
  },
  {
    id: null,
    provider: 'gemini',
    model_id: 'gemini-3.8-flash',
    billing_tier: 'paid',
    input_price_per_1m_usd: 0.30,
    output_price_per_1m_usd: 2.50,
    thinking_price_per_1m_usd: 2.50,
    cached_input_price_per_1m_usd: 0.075,
    embedding_price_per_1m_usd: 0,
    tool_unit_type: null,
    tool_unit_price_usd: 0,
    pricing_source: 'Reference Estimate (Gemini 3.8 Flash)',
    pricing_version: 'v1-ref-2026',
    is_active: true,
  },
  {
    id: null,
    provider: 'gemini',
    model_id: 'gemini-embedding-2',
    billing_tier: 'paid',
    input_price_per_1m_usd: 0,
    output_price_per_1m_usd: 0,
    thinking_price_per_1m_usd: 0,
    cached_input_price_per_1m_usd: 0,
    embedding_price_per_1m_usd: 0.15,
    tool_unit_type: null,
    tool_unit_price_usd: 0,
    pricing_source: 'Reference Estimate (Gemini Embedding)',
    pricing_version: 'v1-ref-2026',
    is_active: true,
  },
  {
    id: null,
    provider: 'gemini',
    model_id: 'gemini-embedding-2-preview',
    billing_tier: 'paid',
    input_price_per_1m_usd: 0,
    output_price_per_1m_usd: 0,
    thinking_price_per_1m_usd: 0,
    cached_input_price_per_1m_usd: 0,
    embedding_price_per_1m_usd: 0.15,
    tool_unit_type: null,
    tool_unit_price_usd: 0,
    pricing_source: 'Reference Estimate (Gemini Embedding Preview)',
    pricing_version: 'v1-ref-2026',
    is_active: true,
  },
  {
    id: null,
    provider: 'nvidia',
    model_id: 'nvidia/nemotron-3.5-lightning-30b-a3b',
    billing_tier: 'paid',
    input_price_per_1m_usd: 0.15,
    output_price_per_1m_usd: 0.60,
    thinking_price_per_1m_usd: 0.60,
    cached_input_price_per_1m_usd: 0.04,
    embedding_price_per_1m_usd: 0,
    tool_unit_type: null,
    tool_unit_price_usd: 0,
    pricing_source: 'Reference Estimate (NVIDIA NIM Self-Check)',
    pricing_version: 'v1-ref-2026',
    is_active: true,
  },
  {
    id: null,
    provider: 'nvidia',
    model_id: 'nvidia/nemotron-3.5-super-vl-120b-a12b',
    billing_tier: 'paid',
    input_price_per_1m_usd: 0.40,
    output_price_per_1m_usd: 1.60,
    thinking_price_per_1m_usd: 1.60,
    cached_input_price_per_1m_usd: 0.10,
    embedding_price_per_1m_usd: 0,
    tool_unit_type: null,
    tool_unit_price_usd: 0,
    pricing_source: 'Reference Estimate (NVIDIA NIM Self-Check)',
    pricing_version: 'v1-ref-2026',
    is_active: true,
  },
  {
    id: null,
    provider: 'nvidia',
    model_id: 'nvidia/nemotron-3-ultra-550b-a55b',
    billing_tier: 'paid',
    input_price_per_1m_usd: 0.90,
    output_price_per_1m_usd: 3.60,
    thinking_price_per_1m_usd: 3.60,
    cached_input_price_per_1m_usd: 0.22,
    embedding_price_per_1m_usd: 0,
    tool_unit_type: null,
    tool_unit_price_usd: 0,
    pricing_source: 'Reference Estimate (NVIDIA NIM Self-Check)',
    pricing_version: 'v1-ref-2026',
    is_active: true,
  },
  {
    id: null,
    provider: 'nvidia',
    model_id: 'nvidia/nemotron-3.5-bolt-e4b',
    billing_tier: 'paid',
    input_price_per_1m_usd: 0.08,
    output_price_per_1m_usd: 0.30,
    thinking_price_per_1m_usd: 0.30,
    cached_input_price_per_1m_usd: 0.02,
    embedding_price_per_1m_usd: 0,
    tool_unit_type: null,
    tool_unit_price_usd: 0,
    pricing_source: 'Reference Estimate (NVIDIA NIM Self-Check)',
    pricing_version: 'v1-ref-2026',
    is_active: true,
  },
  {
    id: null,
    provider: 'nvidia',
    model_id: 'nvidia/nemotron-3.5-embed-1b',
    billing_tier: 'paid',
    input_price_per_1m_usd: 0,
    output_price_per_1m_usd: 0,
    thinking_price_per_1m_usd: 0,
    cached_input_price_per_1m_usd: 0,
    embedding_price_per_1m_usd: 0.05,
    tool_unit_type: null,
    tool_unit_price_usd: 0,
    pricing_source: 'Reference Estimate (NVIDIA NIM Embed 1B)',
    pricing_version: 'v1-ref-2026',
    is_active: true,
  },
  {
    id: null,
    provider: 'deepgram',
    model_id: 'nova-3',
    billing_tier: 'paid',
    input_price_per_1m_usd: 0,
    output_price_per_1m_usd: 0,
    thinking_price_per_1m_usd: 0,
    cached_input_price_per_1m_usd: 0,
    embedding_price_per_1m_usd: 0,
    tool_unit_type: 'audio_second',
    tool_unit_price_usd: 0.000072,
    pricing_source: 'Reference Estimate (Deepgram Nova STT / sec)',
    pricing_version: 'v1-ref-2026',
    is_active: true,
  },
  {
    id: null,
    provider: 'deepgram',
    model_id: 'aura-asteria-en',
    billing_tier: 'paid',
    input_price_per_1m_usd: 0,
    output_price_per_1m_usd: 0,
    thinking_price_per_1m_usd: 0,
    cached_input_price_per_1m_usd: 0,
    embedding_price_per_1m_usd: 0,
    tool_unit_type: 'tts_char',
    tool_unit_price_usd: 0.000015,
    pricing_source: 'Reference Estimate (Deepgram Aura TTS / char)',
    pricing_version: 'v1-ref-2026',
    is_active: true,
  },
]

export function normalizePricingModelId(
  provider: TelemetryProvider,
  modelId: string
): string {
  const clean = (modelId || '').trim().replace(/^models\//i, '')
  if (provider === 'nvidia' && clean && !clean.includes('/')) {
    if (clean.toLowerCase().startsWith('nemotron')) return `nvidia/${clean}`
  }
  return clean
}

function isEffectiveAt(row: ModelPricingRow, timestampMs: number): boolean {
  if (!row.is_active) return false
  if (row.effective_from) {
    const start = Date.parse(row.effective_from)
    if (Number.isFinite(start) && timestampMs < start) return false
  }
  if (row.effective_to) {
    const end = Date.parse(row.effective_to)
    if (Number.isFinite(end) && timestampMs > end) return false
  }
  return true
}

/**
 * Matches a model pricing entry by provider, normalized model ID, billing category, and active effective window.
 */
export function findMatchingPricing(
  catalog: ModelPricingRow[],
  provider: TelemetryProvider,
  modelId: string,
  billingTier: BillingTier | 'paid' | 'free' = 'paid',
  atIso?: string
): ModelPricingRow | null {
  const targetModel = normalizePricingModelId(provider, modelId).toLowerCase()
  const nowMs = atIso ? Date.parse(atIso) : Date.now()
  const effectiveCategory = billingTier === 'free' ? 'free' : 'paid'

  const activeForModel = catalog.filter(
    (row) =>
      row.provider === provider &&
      normalizePricingModelId(row.provider, row.model_id).toLowerCase() === targetModel &&
      isEffectiveAt(row, nowMs)
  )

  if (activeForModel.length === 0) return null

  return (
    activeForModel.find((r) => r.billing_tier === effectiveCategory) ||
    activeForModel.find((r) => r.billing_tier === 'all') ||
    activeForModel.find((r) => r.billing_tier === 'paid') ||
    activeForModel[0]
  )
}

export function roundUsd(value: number): number {
  if (!Number.isFinite(value) || value < 0) return 0
  return Number(value.toFixed(8))
}

export function roundInr(value: number): number {
  if (!Number.isFinite(value) || value < 0) return 0
  return Number(value.toFixed(6))
}

/**
 * Calculates per-component USD & FX-converted INR cost strictly from reported metrics & DB pricing rates.
 * Note: For Gemini usageMetadata, promptTokenCount includes cachedContentTokenCount,
 * so uncached input tokens are `max(0, inputTokens - cachedTokens)` to prevent double charging.
 */
export function calculateOperationCost(
  metrics: ProviderUsageMetrics,
  pricing: ModelPricingRow | null,
  fx: FxRateRow | null,
  options?: {
    isByok?: boolean
    isActualBilled?: boolean
  }
): CostCalculationResult {
  const effectiveFx = fx && Number.isFinite(Number(fx.rate)) && Number(fx.rate) > 0
    ? fx
    : REFERENCE_FX_RATE_USD_TO_INR

  const cachedInputTokens = Math.max(0, metrics.cachedTokens ?? 0)
  const rawInputTokens = Math.max(0, metrics.inputTokens ?? 0)
  const uncachedInputTokens = Math.max(0, rawInputTokens - cachedInputTokens)
  const outputTokens = Math.max(0, metrics.outputTokens ?? 0)
  const thinkingTokens = Math.max(0, metrics.thinkingTokens ?? 0)
  const embeddingTokens = Math.max(0, metrics.embeddingTokens ?? 0)
  const toolUseTokens = Math.max(0, metrics.toolUseTokens ?? 0)
  const audioSeconds = Math.max(0, metrics.audioSeconds ?? 0)
  const ttsCharacters = Math.max(0, metrics.ttsCharacters ?? 0)

  if (options?.isByok) {
    return {
      estimatedCostUsd: 0,
      estimatedCostInr: 0,
      fxRateUsdToInr: Number(effectiveFx.rate),
      fxRateRecordedAt: effectiveFx.recorded_at,
      pricingVersionId: pricing?.id ?? null,
      pricingVersion: pricing?.pricing_version ?? null,
      costStatus: 'byok_external',
      breakdown: {
        uncachedInputTokens,
        cachedInputTokens,
        outputTokens,
        thinkingTokens,
        embeddingTokens,
        toolUseTokens,
        audioSeconds,
        ttsCharacters,
        inputCostUsd: 0,
        cachedCostUsd: 0,
        outputCostUsd: 0,
        thinkingCostUsd: 0,
        embeddingCostUsd: 0,
        toolCostUsd: 0,
        totalCostUsd: 0,
      },
    }
  }

  if (!pricing) {
    return {
      estimatedCostUsd: null,
      estimatedCostInr: null,
      fxRateUsdToInr: Number(effectiveFx.rate),
      fxRateRecordedAt: effectiveFx.recorded_at,
      pricingVersionId: null,
      pricingVersion: null,
      costStatus: 'unknown_pricing',
      breakdown: null,
    }
  }

  const hasAnyMeasurableQuantity =
    rawInputTokens > 0 ||
    outputTokens > 0 ||
    thinkingTokens > 0 ||
    cachedInputTokens > 0 ||
    embeddingTokens > 0 ||
    toolUseTokens > 0 ||
    audioSeconds > 0 ||
    ttsCharacters > 0

  if (metrics.tokenAccuracy === 'unreported_by_provider' && !hasAnyMeasurableQuantity) {
    return {
      estimatedCostUsd: null,
      estimatedCostInr: null,
      fxRateUsdToInr: Number(effectiveFx.rate),
      fxRateRecordedAt: effectiveFx.recorded_at,
      pricingVersionId: pricing.id ?? null,
      pricingVersion: pricing.pricing_version,
      costStatus: 'unreported_usage',
      breakdown: null,
    }
  }

  const inputCostUsd = (uncachedInputTokens / 1_000_000) * Number(pricing.input_price_per_1m_usd || 0)
  const cachedCostUsd = (cachedInputTokens / 1_000_000) * Number(pricing.cached_input_price_per_1m_usd || 0)
  const outputCostUsd = (outputTokens / 1_000_000) * Number(pricing.output_price_per_1m_usd || 0)
  const thinkingCostUsd = (thinkingTokens / 1_000_000) * Number(pricing.thinking_price_per_1m_usd || 0)
  const embeddingCostUsd = (embeddingTokens / 1_000_000) * Number(pricing.embedding_price_per_1m_usd || 0)

  let toolCostUsd = 0
  const toolUnitRate = Number(pricing.tool_unit_price_usd || 0)
  if (pricing.tool_unit_type === 'audio_second') {
    toolCostUsd = audioSeconds * toolUnitRate
  } else if (pricing.tool_unit_type === 'tts_char') {
    toolCostUsd = ttsCharacters * toolUnitRate
  } else if (pricing.tool_unit_type === 'tool_token') {
    toolCostUsd = (toolUseTokens / 1_000_000) * toolUnitRate
  } else if (toolUseTokens > 0) {
    toolCostUsd = (toolUseTokens / 1_000_000) * Number(pricing.input_price_per_1m_usd || 0)
  }

  const totalCostUsd = roundUsd(
    inputCostUsd +
      cachedCostUsd +
      outputCostUsd +
      thinkingCostUsd +
      embeddingCostUsd +
      toolCostUsd
  )
  const totalCostInr = roundInr(totalCostUsd * Number(effectiveFx.rate))

  return {
    estimatedCostUsd: totalCostUsd,
    estimatedCostInr: totalCostInr,
    fxRateUsdToInr: Number(effectiveFx.rate),
    fxRateRecordedAt: effectiveFx.recorded_at,
    pricingVersionId: pricing.id ?? null,
    pricingVersion: pricing.pricing_version,
    costStatus: options?.isActualBilled ? 'actual_billed' : 'estimated',
    breakdown: {
      uncachedInputTokens,
      cachedInputTokens,
      outputTokens,
      thinkingTokens,
      embeddingTokens,
      toolUseTokens,
      audioSeconds,
      ttsCharacters,
      inputCostUsd: roundUsd(inputCostUsd),
      cachedCostUsd: roundUsd(cachedCostUsd),
      outputCostUsd: roundUsd(outputCostUsd),
      thinkingCostUsd: roundUsd(thinkingCostUsd),
      embeddingCostUsd: roundUsd(embeddingCostUsd),
      toolCostUsd: roundUsd(toolCostUsd),
      totalCostUsd,
    },
  }
}
