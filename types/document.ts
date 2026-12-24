export type DocumentStatus = 'pending' | 'processing' | 'completed' | 'failed'

export type FilterStatus = 'all' | 'ready' | 'processing' | 'failed' | 'locked'

export interface DocumentRecord {
  id: string
  user_id: string
  filename: string
  mime_type: string
  file_size: number | null
  original_file_size?: number | null
  storage_path: string
  status: DocumentStatus
  doc_category?: string | null
  tags?: string[] | null
  page_count?: number | null
  is_scanned?: boolean | null
  is_locked?: boolean | null
  locked_at?: string | null
  error_message?: string | null
  processing_locked_at?: string | null
  processing_token?: string | null
  processing_attempts?: number
  created_at: string
  updated_at: string
}

export interface DocumentItem {
  id: string
  filename: string
  status: DocumentStatus
  processing_stage?: string | null
  processing_locked_at?: string | null
  processing_attempts?: number | null
  error_message?: string | null
  embedding_status?: 'pending' | 'processing' | 'completed' | 'failed' | null
  embedding_locked_at?: string | null
  embedding_error?: string | null
  updated_at?: string | null
  extracted_data?: Record<string, unknown> | null
  created_at: string
  file_size: number | null
  original_file_size?: number | null
  storage_path?: string | null
  doc_category?: string | null
  tags?: string[] | null
  is_locked?: boolean | null
  locked_at?: string | null
}

export interface PaginationMeta {
  page: number
  limit: number
  totalCount: number
  totalPages: number
  hasMore: boolean
}

import type { ChunkPageSpan, HighlightMode, NormalizedBBox } from '@/lib/ai/source-location'

export type { ChunkPageSpan, HighlightMode, NormalizedBBox }

export interface SearchResultItem {
  document_id: string
  filename: string
  doc_category?: string
  chunk_id: string
  page_start: number
  page_end: number
  matching_pages?: number[]
  snippet: string
  score: number
  content?: string
  original_page_number?: number
  original_page_index?: number
  start_char_offset?: number | null
  end_char_offset?: number | null
  block_id?: string | null
  source_locations?: ChunkPageSpan[]
  bounding_boxes?: NormalizedBBox[]
  extraction_method?: string | null
  match_mode?: HighlightMode
  excerpt?: string
}

export interface VerifiedCitation {
  citationId?: string
  raw: string
  filename: string
  pageStart: number
  pageEnd: number
  verified: boolean
  matchedDocumentId?: string
  matchedChunkId?: string
  originalPageNumber?: number
  originalPageIndex?: number
  excerpt?: string
  startCharOffset?: number | null
  endCharOffset?: number | null
  blockId?: string | null
  sourceLocations?: ChunkPageSpan[]
  bboxes?: NormalizedBBox[]
  extractionMethod?: string | null
  unverifiedReason?: string
}

export interface AskAISource {
  document_id: string
  filename: string
  doc_category?: string
  chunk_id: string
  page_start: number
  page_end: number
  matching_pages: number[]
  snippet: string
  score: number
  isCited?: boolean
  verified?: boolean
  verifiedCitationCount?: number
  original_page_number?: number
  original_page_index?: number
  start_char_offset?: number | null
  end_char_offset?: number | null
  block_id?: string | null
  source_locations?: ChunkPageSpan[]
  bounding_boxes?: NormalizedBBox[]
  extraction_method?: string | null
  excerpt?: string
}

export interface AskAIMessage {
  id: string
  role: 'user' | 'assistant'
  content: string
  sources?: AskAISource[]
  hasSufficientEvidence?: boolean
  verifiedCitations?: VerifiedCitation[]
  timestamp: string
  provider?: 'gemini' | 'nvidia'
  model?: string
  latencyMs?: number
}

export interface AskAIQuestionOptions {
  question: string
  documentId?: string
  conversationId?: string
  history?: Array<{
    role: 'user' | 'assistant'
    content: string
  }>
  provider?: 'gemini' | 'nvidia'
  model?: string
  apiKey?: string
  strictByok?: boolean
  telemetry?: {
    requestId?: string
    userId?: string | null
    documentId?: string | null
    feature?: string
    triggerSource?: string
    billingTier?: 'free' | 'pro' | 'elite'
    isByok?: boolean
  }
}

export interface AskAIResult {
  answer: string
  sources: AskAISource[]
  hasSufficientEvidence: boolean
  verifiedCitations?: VerifiedCitation[]
  provider?: 'gemini' | 'nvidia'
  model?: string
  latencyMs?: number
  telemetrySummary?: {
    requestId?: string
    totalTokens?: number
    inputTokens?: number | null
    outputTokens?: number | null
    thinkingTokens?: number | null
    cachedTokens?: number | null
    embeddingTokens?: number
    estimatedCostUsd?: number | null
  }
}

export interface AskAIRequest {
  question: string
  documentId?: string
  history?: Array<{
    role: 'user' | 'assistant'
    content: string
  }>
  provider?: 'gemini' | 'nvidia'
  model?: string
  apiKey?: string
  strictByok?: boolean
}

export interface AskAIResponse {
  success: boolean
  conversationId?: string
  answer: string
  sources: AskAISource[]
  hasSufficientEvidence: boolean
  question: string
  verifiedCitations?: VerifiedCitation[]
  provider?: 'gemini' | 'nvidia'
  model?: string
  latencyMs?: number
}

export interface Conversation {
  id: string
  user_id: string
  title: string
  document_id: string | null
  created_at: string
  updated_at: string
  document?: {
    id: string
    filename: string
  } | null
  message_count?: number
}

export interface ConversationMessage {
  id: string
  conversation_id: string
  user_id: string
  role: 'user' | 'assistant'
  content: string
  sources?: AskAISource[]
  verified_citations?: VerifiedCitation[]
  has_sufficient_evidence?: boolean
  created_at: string
}

export interface ConversationWithMessages extends Conversation {
  messages: AskAIMessage[]
}

export interface CreateConversationRequest {
  title?: string
  documentId?: string
}

export interface BiometricCredential {
  id: string
  credential_id: string
  device_name: string
  authenticator_type: string
  aaguid?: string | null
  created_at: string
  last_used_at?: string | null
}

export interface BiometricStatusResponse {
  isSupported: boolean
  hasEnrolledAuthenticator: boolean
  credentials: BiometricCredential[]
  activeLeasesCount: number
}
