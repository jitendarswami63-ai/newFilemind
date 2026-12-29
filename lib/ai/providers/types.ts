export type LLMProvider = 'gemini' | 'nvidia'
export type TelemetryProvider = 'gemini' | 'nvidia' | 'deepgram'
export type BillingTier = 'free' | 'pro' | 'elite'
export type TokenAccuracy =
  | 'provider_reported'
  | 'approximate_streaming'
  | 'unreported_by_provider'
export type CostStatus =
  | 'estimated'
  | 'actual_billed'
  | 'unknown_pricing'
  | 'unreported_usage'
  | 'byok_external'

export interface TelemetryContext {
  requestId?: string
  userId?: string | null
  documentId?: string | null
  feature?: string
  triggerSource?: string
  billingTier?: BillingTier
  isByok?: boolean
  attemptOffset?: number
  isCrossProviderFallback?: boolean
  _attemptCounter?: { current: number }
  _totals?: { tokens: number; costUsd: number }
  _deferTelemetry?: boolean
  _pendingTelemetry?: Array<Promise<unknown>>
}

export interface ProviderUsageMetrics {
  inputTokens: number | null
  outputTokens: number | null
  thinkingTokens: number | null
  cachedTokens: number | null
  toolUseTokens: number | null
  embeddingTokens: number | null
  totalTokens: number | null
  audioSeconds?: number | null
  ttsCharacters?: number | null
  tokenAccuracy: TokenAccuracy
}

export interface ProviderChatMessage {
  role: 'system' | 'user' | 'assistant'
  content: string
}

export interface ProviderGenerateOptions {
  prompt: string
  systemInstruction?: string
  history?: Array<{ role: 'user' | 'assistant'; content: string }>
  temperature?: number
  maxTokens?: number
  model?: string
  timeoutMs?: number
  apiKey?: string
  strictByok?: boolean
  telemetry?: TelemetryContext
}

export interface ProviderGenerateResult {
  text: string
  model: string
  provider: LLMProvider
  latencyMs: number
  usage?: ProviderUsageMetrics
  attemptCount?: number
  isFallback?: boolean
}
