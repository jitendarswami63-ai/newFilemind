import type { LLMProvider } from './types.ts'

export const DEFAULT_NVIDIA_MODEL = 'nvidia/nemotron-3.5-lightning-30b-a3b'
export const NVIDIA_NIM_BASE_URL = 'https://integrate.api.nvidia.com/v1'
export const DEFAULT_NVIDIA_EMBEDDING_MODEL = 'nvidia/nemotron-3.5-embed-1b'
export const NVIDIA_EMBEDDING_BATCH_SIZE = 25
export const GEMINI_EMBEDDING_MODEL_DEFAULT = 'gemini-embedding-2'

export const CANDIDATE_NVIDIA_MODELS = [
  DEFAULT_NVIDIA_MODEL,
  'nvidia/nemotron-3.5-super-vl-120b-a12b',
  'nvidia/nemotron-3-ultra-550b-a55b',
  'nvidia/nemotron-3.5-bolt-e4b',
]

/**
 * Normalizes an NVIDIA NIM model identifier. If the namespace is omitted
 * (e.g. 'nemotron-3.5-lightning-30b-a3b'), prepends the appropriate vendor prefix.
 */
export function normalizeNvidiaModel(model?: string): string {
  if (!model || !model.trim()) return DEFAULT_NVIDIA_MODEL
  const trimmed = model.trim()
  if (trimmed === 'nemotron-3.5--30b-a3blightning') {
    return 'nvidia/nemotron-3.5-lightning-30b-a3b'
  }
  if (trimmed.includes('/')) return trimmed
  if (trimmed.toLowerCase().startsWith('nemotron')) return `nvidia/${trimmed}`
  if (trimmed.toLowerCase().startsWith('llama-3.1-nemotron')) return `nvidia/${trimmed}`
  if (trimmed.toLowerCase().startsWith('llama')) return `meta/${trimmed}`
  return `nvidia/${trimmed}`
}

/**
 * Checks whether an NVIDIA API key is configured.
 */
export function isNvidiaConfigured(key?: string): boolean {
  const apiKey =
    key !== undefined
      ? key
      : process.env.NVIDIA_API_KEY || process.env.NVIDIA_NIM_API_KEY
  return Boolean(apiKey && apiKey.trim().length > 0)
}

/**
 * Returns the currently active AI provider from environment settings.
 * Implements NVIDIA-first routing whenever NVIDIA_API_KEY is configured,
 * unless AI_PROVIDER is explicitly pinned to 'gemini'.
 */
export function getActiveProvider(): LLMProvider {
  const configured = (process.env.AI_PROVIDER || '').trim().toLowerCase()
  if (configured === 'gemini') {
    return 'gemini'
  }
  if (configured === 'nvidia' || configured === 'nvidia-nim' || configured === 'nim') {
    return 'nvidia'
  }
  return isNvidiaConfigured() ? 'nvidia' : 'gemini'
}

export type EmbeddingProvider = 'nvidia' | 'gemini'

export function getNvidiaEmbeddingModelName(): string {
  return (process.env.NVIDIA_EMBEDDING_MODEL || DEFAULT_NVIDIA_EMBEDDING_MODEL).trim() || DEFAULT_NVIDIA_EMBEDDING_MODEL
}

/**
 * Selects the vault-wide embedding provider. Defaults to NVIDIA NIM (`nemotron-3.5-embed-1b`, 768-d)
 * whenever NVIDIA_API_KEY is configured unless EMBEDDING_PROVIDER is explicitly set to 'gemini'.
 */
export function getActiveEmbeddingProvider(): EmbeddingProvider {
  const configured = (process.env.EMBEDDING_PROVIDER || '').trim().toLowerCase()
  if (configured === 'gemini') {
    return 'gemini'
  }
  if (configured === 'nvidia' || configured === 'nvidia-nim' || configured === 'nim') {
    return 'nvidia'
  }
  return isNvidiaConfigured() ? 'nvidia' : 'gemini'
}

export function getActiveEmbeddingModelName(geminiModel: string = GEMINI_EMBEDDING_MODEL_DEFAULT): string {
  return getActiveEmbeddingProvider() === 'nvidia' ? getNvidiaEmbeddingModelName() : geminiModel
}

/**
 * Sanitizes errors originating from NVIDIA NIM calls to protect API credentials and internal details.
 */
export function sanitizeNvidiaError(err: unknown): string {
  if (!err) return 'NVIDIA NIM service encountered an unexpected error.'

  const rawMsg = err instanceof Error ? err.message : String(err)
  const lower = rawMsg.toLowerCase()

  if (lower.includes('nvidia_api_key is not configured')) {
    return 'NVIDIA NIM is not configured. Please add NVIDIA_API_KEY to your .env.local file to enable NVIDIA models.'
  }

  if (
    lower.includes('unauthorized') ||
    lower.includes('401') ||
    lower.includes('forbidden') ||
    lower.includes('403') ||
    lower.includes('invalid api key')
  ) {
    return 'NVIDIA NIM authentication failed. Please check that your NVIDIA_API_KEY is active and valid.'
  }

  if (
    lower.includes('quota exceeded') ||
    lower.includes('rate limit') ||
    lower.includes('429') ||
    lower.includes('too many requests')
  ) {
    return 'NVIDIA NIM request limit reached. Please wait a moment before trying again.'
  }

  if (lower.includes('timeout') || lower.includes('aborted')) {
    return 'NVIDIA NIM generation timed out. Please try asking a more focused question.'
  }

  if (lower.includes('503') || lower.includes('502') || lower.includes('service unavailable')) {
    return 'NVIDIA NIM service is temporarily unavailable. Please retry in a few moments.'
  }

  if (lower.includes('degraded function') || lower.includes('end of life')) {
    return 'NVIDIA embedding model endpoint is temporarily degraded or unavailable.'
  }

  return 'NVIDIA NIM service encountered an error while analyzing documents. Please try again.'
}

export function isNvidiaContentFilterError(err: unknown): boolean {
  if (!err) return false
  const lower = String(err instanceof Error ? err.message : err).toLowerCase()
  return (
    lower.includes('input rejected by content') ||
    (lower.includes('(422)') && (lower.includes('content') || lower.includes('rejected')))
  )
}

export function isNvidiaEmbeddingUnavailableError(err: unknown): boolean {
  if (!err) return false
  if (isNvidiaContentFilterError(err)) return false
  const lower = String(err instanceof Error ? err.message : err).toLowerCase()
  const errName = err instanceof Error ? err.name.toLowerCase() : ''
  return (
    errName === 'timeouterror' ||
    errName === 'aborterror' ||
    lower.includes('degraded function cannot be invoked') ||
    lower.includes('degraded function') ||
    lower.includes('reached its end of life') ||
    lower.includes('not found for account') ||
    lower.includes('operation was aborted due to timeout') ||
    lower.includes('timeout') ||
    lower.includes('etimedout') ||
    lower.includes('econnreset') ||
    lower.includes('econnrefused') ||
    lower.includes('enotfound') ||
    lower.includes('fetch failed') ||
    lower.includes('(400)') ||
    lower.includes('(401)') ||
    lower.includes('(403)') ||
    lower.includes('(404)') ||
    lower.includes('(410)') ||
    lower.includes('(500)') ||
    lower.includes('(502)') ||
    lower.includes('(503)') ||
    lower.includes('(504)') ||
    lower.includes('failed to generate nvidia embeddings') ||
    lower.includes('nvidia_api_key is not configured')
  )
}
