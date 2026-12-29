/**
 * Pure TypeScript model-wise token allocation, billing-cycle reset,
 * modular provider usage adapter, and agent-level attribution engine.
 * Free of 'server-only' and '@/*' aliases so Node test suites import directly.
 */

import {
  extractDeepgramSttUsage,
  extractDeepgramTtsUsage,
  extractGeminiUsageMetadata,
  extractNvidiaUsageMetadata,
  unreportedUsageMetrics,
} from '../ai/telemetry/usage-extractors.ts'
import type { ProviderUsageMetrics } from '../ai/providers/types.ts'

export type AllocationAlertLevel =
  | 'not_configured'
  | 'healthy'
  | 'threshold_50'
  | 'threshold_75'
  | 'threshold_90'
  | 'exceeded_100'

export interface ModelAllocationConfig {
  provider: string
  modelId: string
  monthlyTokenLimit: number | null
  dailyTokenLimit: number | null
  alertThresholds: number[]
  hardLimitEnabled: boolean
  notes?: string | null
  updatedBy?: string | null
  updatedAt?: string | null
}

export interface BillingPeriodInfo {
  currentMonthKey: string
  periodStartIso: string
  nextResetIso: string
  nextResetLabel: string
  daysUntilReset: number
}

export interface ModelUsageRow {
  key: string
  provider: string
  modelId: string
  features: string[]
  totalRequests: number
  successCount: number
  failedCount: number
  inputTokens: number
  outputTokens: number
  cachedTokens: number
  thinkingTokens: number
  embeddingTokens: number
  totalTokens: number
  reportedEvents: number
  unreportedEvents: number
  usageStatus: 'actual' | 'partial' | 'unavailable'
  monthlyAllocatedTokens: number | null
  dailyAllocatedTokens: number | null
  monthlyConsumedTokens: number
  dailyConsumedTokens: number
  remainingMonthlyTokens: number | null
  consumptionPct: number | null
  alertThresholds: number[]
  hardLimitEnabled: boolean
  alertLevel: AllocationAlertLevel
  crossedThresholds: number[]
  estimatedCostUsd: number
  estimatedCostInr: number
  lastSuccessAt: string | null
  lastUsageUpdateAt: string | null
}

export interface AgentUsageRow {
  agentId: string
  agentName: string
  models: string[]
  features: string[]
  totalRequests: number
  successCount: number
  failedCount: number
  inputTokens: number
  outputTokens: number
  embeddingTokens: number
  cachedTokens: number
  totalTokens: number
  unreportedEvents: number
  estimatedCostUsd: number
  estimatedCostInr: number
  uniqueCustomers: number
  uniqueDocuments: number
  lastActivityAt: string | null
}

export interface LedgerEventInput {
  provider: string
  actual_model: string
  feature: string
  trigger_source?: string | null
  user_id?: string | null
  document_id?: string | null
  request_status: string
  input_tokens: number | null
  output_tokens: number | null
  cached_tokens: number | null
  thinking_tokens: number | null
  embedding_tokens: number | null
  total_tokens: number | null
  token_accuracy?: string | null
  estimated_cost_usd: number | null
  estimated_cost_inr: number | null
  created_at: string
  completed_at?: string | null
}

/**
 * Modular provider usage adapter delegating to authoritative provider extractors.
 * Never estimates tokens from character count when metadata is missing.
 */
export function extractUsageByProviderAdapter(
  provider: string,
  response: unknown,
  options?: {
    operationType?: 'generate' | 'embedding' | 'stt' | 'tts'
    fallbackDurationSeconds?: number | null
    ttsText?: string
  }
): ProviderUsageMetrics {
  const norm = (provider || '').trim().toLowerCase()
  if (norm === 'gemini') {
    return extractGeminiUsageMetadata(response, {
      operationType: options?.operationType === 'embedding' ? 'embedding' : 'generate',
    })
  }
  if (norm === 'nvidia') {
    return extractNvidiaUsageMetadata(response, {
      operationType: options?.operationType === 'embedding' ? 'embedding' : 'generate',
    })
  }
  if (norm === 'deepgram') {
    if (options?.operationType === 'tts') {
      return extractDeepgramTtsUsage((options.ttsText || '').length)
    }
    return extractDeepgramSttUsage(response, options?.fallbackDurationSeconds)
  }
  return unreportedUsageMetrics()
}

/**
 * Computes current UTC monthly billing period and next reset date without deleting history.
 */
export function getBillingPeriodInfo(now: Date = new Date()): BillingPeriodInfo {
  const y = now.getUTCFullYear()
  const m = now.getUTCMonth()
  const start = new Date(Date.UTC(y, m, 1, 0, 0, 0, 0))
  const nextReset = new Date(Date.UTC(y, m + 1, 1, 0, 0, 0, 0))
  const msRemaining = Math.max(0, nextReset.getTime() - now.getTime())
  const daysUntilReset = Math.ceil(msRemaining / (24 * 3600_000))

  return {
    currentMonthKey: start.toISOString().slice(0, 7),
    periodStartIso: start.toISOString(),
    nextResetIso: nextReset.toISOString(),
    nextResetLabel: nextReset.toISOString().slice(0, 10),
    daysUntilReset,
  }
}

/**
 * Maps internal FileMind feature + trigger_source to a consistent AI Agent identity.
 */
export function deriveAgentIdentity(
  feature: string,
  triggerSource?: string | null
): { agentId: string; agentName: string } {
  const f = (feature || '').toLowerCase()
  const t = (triggerSource || '').toLowerCase()

  if (f.includes('ask_ai_retrieval')) {
    return { agentId: 'agent-ask-retrieval', agentName: 'Ask AI Retrieval Agent' }
  }
  if (f === 'ask_ai' || t.includes('ask')) {
    return { agentId: 'agent-ask-ai', agentName: 'Ask AI Reasoning Agent' }
  }
  if (f.includes('ocr') || f.includes('bisection')) {
    return { agentId: 'agent-pdf-ocr', agentName: 'Document Vision OCR Agent' }
  }
  if (f.includes('metadata')) {
    return { agentId: 'agent-metadata', agentName: 'Metadata Synthesis Agent' }
  }
  if (f.includes('indexing')) {
    return { agentId: 'agent-vector-index', agentName: 'Vector Indexing Agent' }
  }
  if (f.includes('semantic_search')) {
    return { agentId: 'agent-semantic-search', agentName: 'Semantic Search Agent' }
  }
  if (f.includes('image')) {
    return { agentId: 'agent-image-vision', agentName: 'Image Vision Agent' }
  }
  if (f.includes('stt')) {
    return { agentId: 'agent-voice-stt', agentName: 'Voice Transcription Agent' }
  }
  if (f.includes('tts')) {
    return { agentId: 'agent-voice-tts', agentName: 'Voice Synthesis Agent' }
  }
  return { agentId: `agent-${f || 'general'}`, agentName: `AI Agent (${feature || 'general'})` }
}

export function evaluateAllocationLevel(
  allocated: number | null,
  consumed: number,
  thresholds: number[] = [50, 75, 90, 100]
): {
  remaining: number | null
  consumptionPct: number | null
  alertLevel: AllocationAlertLevel
  crossedThresholds: number[]
} {
  if (allocated === null || !Number.isFinite(allocated) || allocated < 0) {
    return {
      remaining: null,
      consumptionPct: null,
      alertLevel: 'not_configured',
      crossedThresholds: [],
    }
  }

  const sortedThresholds = [...thresholds].filter((t) => Number.isFinite(t) && t > 0).sort((a, b) => a - b)
  if (allocated === 0) {
    const pct = consumed > 0 ? 100 : 0
    return {
      remaining: 0 - consumed,
      consumptionPct: pct,
      alertLevel: consumed > 0 ? 'exceeded_100' : 'healthy',
      crossedThresholds: consumed > 0 ? sortedThresholds : [],
    }
  }

  const remaining = allocated - consumed
  const pct = Number(((consumed / allocated) * 100).toFixed(2))
  const crossed = sortedThresholds.filter((t) => pct >= t)

  let level: AllocationAlertLevel = 'healthy'
  if (pct >= 100) level = 'exceeded_100'
  else if (pct >= 90) level = 'threshold_90'
  else if (pct >= 75) level = 'threshold_75'
  else if (pct >= 50) level = 'threshold_50'

  return {
    remaining,
    consumptionPct: pct,
    alertLevel: level,
    crossedThresholds: crossed,
  }
}

export function aggregateModelWiseRows(params: {
  events: LedgerEventInput[]
  allocations: ModelAllocationConfig[]
  knownModels: Array<{ provider: string; modelId: string }>
  now?: Date
}): ModelUsageRow[] {
  const now = params.now ?? new Date()
  const dayPrefix = now.toISOString().slice(0, 10)
  const monthPrefix = now.toISOString().slice(0, 7)

  const allocMap = new Map<string, ModelAllocationConfig>()
  for (const a of params.allocations) {
    allocMap.set(`${a.provider}|${a.modelId}`, a)
  }

  interface Acc {
    provider: string
    modelId: string
    features: Set<string>
    totalRequests: number
    successCount: number
    failedCount: number
    inputTokens: number
    outputTokens: number
    cachedTokens: number
    thinkingTokens: number
    embeddingTokens: number
    totalTokens: number
    monthlyTokens: number
    dailyTokens: number
    reportedEvents: number
    unreportedEvents: number
    costUsd: number
    costInr: number
    lastSuccessAt: string | null
    lastUsageUpdateAt: string | null
  }

  const map = new Map<string, Acc>()
  const ensure = (provider: string, modelId: string): Acc => {
    const k = `${provider}|${modelId}`
    let cur = map.get(k)
    if (!cur) {
      cur = {
        provider,
        modelId,
        features: new Set(),
        totalRequests: 0,
        successCount: 0,
        failedCount: 0,
        inputTokens: 0,
        outputTokens: 0,
        cachedTokens: 0,
        thinkingTokens: 0,
        embeddingTokens: 0,
        totalTokens: 0,
        monthlyTokens: 0,
        dailyTokens: 0,
        reportedEvents: 0,
        unreportedEvents: 0,
        costUsd: 0,
        costInr: 0,
        lastSuccessAt: null,
        lastUsageUpdateAt: null,
      }
      map.set(k, cur)
    }
    return cur
  }

  for (const km of params.knownModels) {
    ensure(km.provider, km.modelId)
  }

  for (const ev of params.events) {
    if (ev.request_status === 'active') continue
    const cur = ensure(ev.provider, ev.actual_model)
    cur.features.add(ev.feature)
    cur.totalRequests += 1
    if (ev.request_status === 'completed') {
      cur.successCount += 1
      if (!cur.lastSuccessAt || ev.created_at > cur.lastSuccessAt) {
        cur.lastSuccessAt = ev.created_at
      }
    } else if (ev.request_status === 'failed') {
      cur.failedCount += 1
    }

    const updatedAt = ev.completed_at || ev.created_at
    if (!cur.lastUsageUpdateAt || updatedAt > cur.lastUsageUpdateAt) {
      cur.lastUsageUpdateAt = updatedAt
    }

    const isUnreported =
      ev.token_accuracy === 'unreported_by_provider' ||
      (ev.total_tokens === null && ev.input_tokens === null && ev.output_tokens === null && ev.embedding_tokens === null)

    if (isUnreported) {
      cur.unreportedEvents += 1
    } else {
      cur.reportedEvents += 1
      const inT = ev.input_tokens ?? 0
      const outT = ev.output_tokens ?? 0
      const cacheT = ev.cached_tokens ?? 0
      const thinkT = ev.thinking_tokens ?? 0
      const embT = ev.embedding_tokens ?? 0
      const totT = ev.total_tokens ?? (inT + outT + thinkT + embT)

      cur.inputTokens += inT
      cur.outputTokens += outT
      cur.cachedTokens += cacheT
      cur.thinkingTokens += thinkT
      cur.embeddingTokens += embT
      cur.totalTokens += totT

      if (ev.created_at.slice(0, 7) === monthPrefix) {
        cur.monthlyTokens += totT
      }
      if (ev.created_at.slice(0, 10) === dayPrefix) {
        cur.dailyTokens += totT
      }
    }

    cur.costUsd += ev.estimated_cost_usd ?? 0
    cur.costInr += ev.estimated_cost_inr ?? 0
  }

  return Array.from(map.entries())
    .map(([key, cur]) => {
      const alloc = allocMap.get(key)
      const thresholds = alloc?.alertThresholds?.length ? alloc.alertThresholds : [50, 75, 90, 100]
      const evalRes = evaluateAllocationLevel(
        alloc?.monthlyTokenLimit ?? null,
        cur.monthlyTokens,
        thresholds
      )

      const usageStatus: ModelUsageRow['usageStatus'] =
        cur.reportedEvents === 0 && cur.unreportedEvents > 0
          ? 'unavailable'
          : cur.reportedEvents > 0 && cur.unreportedEvents > 0
            ? 'partial'
            : 'actual'

      return {
        key,
        provider: cur.provider,
        modelId: cur.modelId,
        features: Array.from(cur.features),
        totalRequests: cur.totalRequests,
        successCount: cur.successCount,
        failedCount: cur.failedCount,
        inputTokens: cur.inputTokens,
        outputTokens: cur.outputTokens,
        cachedTokens: cur.cachedTokens,
        thinkingTokens: cur.thinkingTokens,
        embeddingTokens: cur.embeddingTokens,
        totalTokens: cur.totalTokens,
        reportedEvents: cur.reportedEvents,
        unreportedEvents: cur.unreportedEvents,
        usageStatus,
        monthlyAllocatedTokens: alloc?.monthlyTokenLimit ?? null,
        dailyAllocatedTokens: alloc?.dailyTokenLimit ?? null,
        monthlyConsumedTokens: cur.monthlyTokens,
        dailyConsumedTokens: cur.dailyTokens,
        remainingMonthlyTokens: evalRes.remaining,
        consumptionPct: evalRes.consumptionPct,
        alertThresholds: thresholds,
        hardLimitEnabled: Boolean(alloc?.hardLimitEnabled),
        alertLevel: evalRes.alertLevel,
        crossedThresholds: evalRes.crossedThresholds,
        estimatedCostUsd: Number(cur.costUsd.toFixed(6)),
        estimatedCostInr: Number(cur.costInr.toFixed(4)),
        lastSuccessAt: cur.lastSuccessAt,
        lastUsageUpdateAt: cur.lastUsageUpdateAt,
      }
    })
    .sort((a, b) => b.totalTokens - a.totalTokens || b.totalRequests - a.totalRequests)
}

export function aggregateAgentUsageRows(events: LedgerEventInput[]): AgentUsageRow[] {
  interface Acc {
    agentId: string
    agentName: string
    models: Set<string>
    features: Set<string>
    customers: Set<string>
    documents: Set<string>
    totalRequests: number
    successCount: number
    failedCount: number
    inputTokens: number
    outputTokens: number
    embeddingTokens: number
    cachedTokens: number
    totalTokens: number
    unreportedEvents: number
    costUsd: number
    costInr: number
    lastActivityAt: string | null
  }

  const map = new Map<string, Acc>()

  for (const ev of events) {
    if (ev.request_status === 'active') continue
    const { agentId, agentName } = deriveAgentIdentity(ev.feature, ev.trigger_source)
    let cur = map.get(agentId)
    if (!cur) {
      cur = {
        agentId,
        agentName,
        models: new Set(),
        features: new Set(),
        customers: new Set(),
        documents: new Set(),
        totalRequests: 0,
        successCount: 0,
        failedCount: 0,
        inputTokens: 0,
        outputTokens: 0,
        embeddingTokens: 0,
        cachedTokens: 0,
        totalTokens: 0,
        unreportedEvents: 0,
        costUsd: 0,
        costInr: 0,
        lastActivityAt: null,
      }
      map.set(agentId, cur)
    }

    cur.models.add(ev.actual_model)
    cur.features.add(ev.feature)
    if (ev.user_id) cur.customers.add(ev.user_id)
    if (ev.document_id) cur.documents.add(ev.document_id)
    cur.totalRequests += 1
    if (ev.request_status === 'completed') cur.successCount += 1
    else if (ev.request_status === 'failed') cur.failedCount += 1

    const isUnreported =
      ev.token_accuracy === 'unreported_by_provider' ||
      (ev.total_tokens === null && ev.input_tokens === null && ev.output_tokens === null && ev.embedding_tokens === null)

    if (isUnreported) {
      cur.unreportedEvents += 1
    } else {
      cur.inputTokens += ev.input_tokens ?? 0
      cur.outputTokens += ev.output_tokens ?? 0
      cur.embeddingTokens += ev.embedding_tokens ?? 0
      cur.cachedTokens += ev.cached_tokens ?? 0
      cur.totalTokens += ev.total_tokens ?? ((ev.input_tokens ?? 0) + (ev.output_tokens ?? 0) + (ev.embedding_tokens ?? 0))
    }

    cur.costUsd += ev.estimated_cost_usd ?? 0
    cur.costInr += ev.estimated_cost_inr ?? 0
    if (!cur.lastActivityAt || ev.created_at > cur.lastActivityAt) {
      cur.lastActivityAt = ev.created_at
    }
  }

  return Array.from(map.values())
    .map((cur) => ({
      agentId: cur.agentId,
      agentName: cur.agentName,
      models: Array.from(cur.models),
      features: Array.from(cur.features),
      totalRequests: cur.totalRequests,
      successCount: cur.successCount,
      failedCount: cur.failedCount,
      inputTokens: cur.inputTokens,
      outputTokens: cur.outputTokens,
      embeddingTokens: cur.embeddingTokens,
      cachedTokens: cur.cachedTokens,
      totalTokens: cur.totalTokens,
      unreportedEvents: cur.unreportedEvents,
      estimatedCostUsd: Number(cur.costUsd.toFixed(6)),
      estimatedCostInr: Number(cur.costInr.toFixed(4)),
      uniqueCustomers: cur.customers.size,
      uniqueDocuments: cur.documents.size,
      lastActivityAt: cur.lastActivityAt,
    }))
    .sort((a, b) => b.totalTokens - a.totalTokens || b.totalRequests - a.totalRequests)
}
