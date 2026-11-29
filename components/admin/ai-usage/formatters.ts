export function formatCompactTokens(val: number | null | undefined): string {
  if (val === null || val === undefined || !Number.isFinite(val)) return 'N/A'
  if (val >= 1_000_000_000) return `${(val / 1_000_000_000).toFixed(2)}B`
  if (val >= 1_000_000) return `${(val / 1_000_000).toFixed(2)}M`
  if (val >= 1_000) return `${(val / 1_000).toFixed(1)}K`
  return Math.round(val).toLocaleString()
}

export function formatExactTokens(val: number | null | undefined): string {
  if (val === null || val === undefined || !Number.isFinite(val)) return 'Unreported'
  return Math.round(val).toLocaleString()
}

export function formatUsd(val: number | null | undefined): string {
  if (val === null || val === undefined || !Number.isFinite(val)) return 'Unknown'
  if (val === 0) return '$0.00'
  if (val < 0.01) return `$${val.toFixed(6)}`
  if (val < 1) return `$${val.toFixed(4)}`
  return `$${val.toFixed(2)}`
}

export function formatInr(val: number | null | undefined): string {
  if (val === null || val === undefined || !Number.isFinite(val)) return 'Unknown'
  if (val === 0) return '₹0.00'
  if (val < 1) return `₹${val.toFixed(4)}`
  return `₹${val.toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`
}

export function formatFeatureLabel(feature: string): string {
  const map: Record<string, string> = {
    ask_ai: 'Ask AI Generation',
    ask_ai_retrieval_embedding: 'Ask AI Query Embedding',
    semantic_search_embedding: 'Semantic Search Embedding',
    semantic_indexing_embedding: 'Document Vector Indexing',
    embedding_generation: 'Chunk Embedding',
    document_metadata_synthesis: 'Universal Metadata Synthesis',
    pdf_metadata_synthesis: 'PDF Metadata Synthesis',
    pdf_ocr_extraction: 'PDF Vision OCR Extraction',
    pdf_ocr_bisection: 'PDF Adaptive Bisection OCR',
    image_ocr_analysis: 'Image Multimodal Vision OCR',
    audio_stt: 'Voice Speech-to-Text (STT)',
    audio_tts: 'Voice Text-to-Speech (TTS)',
    document_upload: 'Document Upload Event',
    document_extraction: 'Document Extraction Pipeline',
    pdf_extraction: 'PDF Processing Worker',
    semantic_indexing: 'Semantic Indexing Worker',
  }
  return map[feature] || feature.replace(/_/g, ' ')
}

export function formatShortTime(iso: string | null | undefined): string {
  if (!iso) return 'Never'
  const dt = new Date(iso)
  if (Number.isNaN(dt.getTime())) return String(iso)
  return dt.toLocaleString(undefined, {
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  })
}
