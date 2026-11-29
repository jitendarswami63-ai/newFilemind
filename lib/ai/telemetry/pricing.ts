import type { BillingTier, CostStatus, ProviderUsageMetrics, TelemetryProvider } from '../providers/types.ts'
import {
  calculateOperationCost,
  findMatchingPricing,
  REFERENCE_FX_RATE_USD_TO_INR,
  REFERENCE_MODEL_PRICING,
  type CostCalculationResult,
  type FxRateRow,
  type ModelPricingRow,
} from './pricing-core.ts'
import { getTelemetryAdminClient, isMissingMigrationError } from './supabase-admin.ts'

const CACHE_TTL_MS = 30_000

interface PricingCache {
  catalog: ModelPricingRow[]
  fxRate: FxRateRow
  loadedAt: number
  fromDatabase: boolean
}

let pricingCache: PricingCache | null = null

export function invalidatePricingCache(): void {
  pricingCache = null
}

/**
 * Loads active versioned model pricing & active USD->INR exchange rate from Supabase,
 * with a short 30s cache and safe reference fallback if Migration 19 is pending.
 */
export async function getActivePricingCatalogAndFx(): Promise<{
  catalog: ModelPricingRow[]
  fxRate: FxRateRow
  fromDatabase: boolean
}> {
  const now = Date.now()
  if (pricingCache && now - pricingCache.loadedAt < CACHE_TTL_MS) {
    return {
      catalog: pricingCache.catalog,
      fxRate: pricingCache.fxRate,
      fromDatabase: pricingCache.fromDatabase,
    }
  }

  const admin = getTelemetryAdminClient()
  if (!admin) {
    return {
      catalog: REFERENCE_MODEL_PRICING,
      fxRate: REFERENCE_FX_RATE_USD_TO_INR,
      fromDatabase: false,
    }
  }

  try {
    const [pricingRes, fxRes] = await Promise.all([
      admin
        .from('ai_model_pricing')
        .select('*')
        .eq('is_active', true)
        .order('created_at', { ascending: false }),
      admin
        .from('ai_fx_rates')
        .select('*')
        .eq('base_currency', 'USD')
        .eq('quote_currency', 'INR')
        .eq('is_active', true)
        .order('recorded_at', { ascending: false })
        .limit(1)
        .maybeSingle(),
    ])

    if (pricingRes.error) {
      if (!isMissingMigrationError(pricingRes.error)) {
        console.warn('[AI Pricing] Failed loading ai_model_pricing:', pricingRes.error.message)
      }
      return {
        catalog: REFERENCE_MODEL_PRICING,
        fxRate: REFERENCE_FX_RATE_USD_TO_INR,
        fromDatabase: false,
      }
    }

    const dbCatalog: ModelPricingRow[] = Array.isArray(pricingRes.data) && pricingRes.data.length > 0
      ? pricingRes.data.map((r) => ({
          id: r.id,
          provider: r.provider,
          model_id: r.model_id,
          billing_tier: r.billing_tier,
          input_price_per_1m_usd: Number(r.input_price_per_1m_usd ?? 0),
          output_price_per_1m_usd: Number(r.output_price_per_1m_usd ?? 0),
          thinking_price_per_1m_usd: Number(r.thinking_price_per_1m_usd ?? 0),
          cached_input_price_per_1m_usd: Number(r.cached_input_price_per_1m_usd ?? 0),
          embedding_price_per_1m_usd: Number(r.embedding_price_per_1m_usd ?? 0),
          tool_unit_type: r.tool_unit_type ?? null,
          tool_unit_price_usd: Number(r.tool_unit_price_usd ?? 0),
          effective_from: r.effective_from ?? null,
          effective_to: r.effective_to ?? null,
          currency: r.currency ?? 'USD',
          pricing_source: r.pricing_source,
          pricing_version: r.pricing_version,
          is_active: Boolean(r.is_active),
          notes: r.notes ?? null,
        }))
      : REFERENCE_MODEL_PRICING

    const fxData = fxRes.error ? null : fxRes.data
    const fxRate: FxRateRow = fxData
      ? {
          id: fxData.id,
          base_currency: fxData.base_currency || 'USD',
          quote_currency: fxData.quote_currency || 'INR',
          rate: Number(fxData.rate),
          source: fxData.source,
          recorded_at: fxData.recorded_at,
          is_active: Boolean(fxData.is_active),
        }
      : REFERENCE_FX_RATE_USD_TO_INR

    pricingCache = {
      catalog: dbCatalog,
      fxRate,
      loadedAt: now,
      fromDatabase: Boolean(Array.isArray(pricingRes.data) && pricingRes.data.length > 0),
    }

    return {
      catalog: pricingCache.catalog,
      fxRate: pricingCache.fxRate,
      fromDatabase: pricingCache.fromDatabase,
    }
  } catch (err) {
    console.warn('[AI Pricing] Unexpected error loading pricing catalog:', err)
    return {
      catalog: REFERENCE_MODEL_PRICING,
      fxRate: REFERENCE_FX_RATE_USD_TO_INR,
      fromDatabase: false,
    }
  }
}

export async function estimateAttemptCost(params: {
  provider: TelemetryProvider
  modelId: string
  billingTier?: BillingTier
  usage: ProviderUsageMetrics
  isByok?: boolean
}): Promise<CostCalculationResult> {
  const { catalog, fxRate } = await getActivePricingCatalogAndFx()
  const pricing =
    findMatchingPricing(
      catalog,
      params.provider,
      params.modelId,
      params.billingTier ?? 'paid'
    ) ||
    findMatchingPricing(
      REFERENCE_MODEL_PRICING,
      params.provider,
      params.modelId,
      params.billingTier ?? 'paid'
    )

  return calculateOperationCost(params.usage, pricing, fxRate, {
    isByok: params.isByok,
  })
}

export type { CostStatus, FxRateRow, ModelPricingRow, CostCalculationResult }
