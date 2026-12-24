-- ============================================================
-- Migration 20: AI Source Location Metadata & Highlighting
-- ============================================================
-- Extends document_pages and document_chunks with original page
-- indices, character offsets, block identifiers, multi-page source
-- spans, normalized bounding boxes, and extraction method so Search
-- and Ask AI citations resolve to exact highlight coordinates even
-- on large split PDFs, tables, and OCR-processed documents.
-- ============================================================

BEGIN;

-- 1. Extend document_pages with original index, method, and structured blocks
ALTER TABLE public.document_pages
  ADD COLUMN IF NOT EXISTS original_page_index integer,
  ADD COLUMN IF NOT EXISTS extraction_method text,
  ADD COLUMN IF NOT EXISTS text_blocks jsonb NOT NULL DEFAULT '[]'::jsonb;

UPDATE public.document_pages
SET original_page_index = GREATEST(0, page_number - 1)
WHERE original_page_index IS NULL;

-- 2. Extend document_chunks with precise location & multi-page span metadata
ALTER TABLE public.document_chunks
  ADD COLUMN IF NOT EXISTS original_page_number integer,
  ADD COLUMN IF NOT EXISTS original_page_index integer,
  ADD COLUMN IF NOT EXISTS start_char_offset integer,
  ADD COLUMN IF NOT EXISTS end_char_offset integer,
  ADD COLUMN IF NOT EXISTS block_id text,
  ADD COLUMN IF NOT EXISTS source_locations jsonb NOT NULL DEFAULT '[]'::jsonb,
  ADD COLUMN IF NOT EXISTS bounding_boxes jsonb NOT NULL DEFAULT '[]'::jsonb,
  ADD COLUMN IF NOT EXISTS extraction_method text;

UPDATE public.document_chunks
SET
  original_page_number = COALESCE(original_page_number, page_start),
  original_page_index = COALESCE(original_page_index, GREATEST(0, page_start - 1))
WHERE original_page_number IS NULL OR original_page_index IS NULL;

CREATE INDEX IF NOT EXISTS document_chunks_doc_page_offset_idx
  ON public.document_chunks (document_id, original_page_number, start_char_offset);

-- 3. Upgrade finalize_document_processing to persist page location metadata
CREATE OR REPLACE FUNCTION public.finalize_document_processing(
  p_document_id uuid,
  p_user_id uuid,
  p_processing_token uuid,
  p_doc_category text,
  p_tags text[],
  p_metadata jsonb,
  p_pages jsonb,
  p_page_count integer,
  p_is_scanned boolean
) RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM public.documents
    WHERE id = p_document_id AND user_id = p_user_id AND processing_token = p_processing_token
  ) THEN
    RETURN false;
  END IF;

  DELETE FROM public.document_pages WHERE document_id = p_document_id;

  INSERT INTO public.document_pages (
    document_id,
    page_number,
    original_page_index,
    extracted_text,
    extraction_method,
    text_blocks
  )
  SELECT
    p_document_id,
    (page->>'page_number')::integer,
    COALESCE((page->>'original_page_index')::integer, GREATEST(0, (page->>'page_number')::integer - 1)),
    page->>'text',
    NULLIF(page->>'extraction_method', ''),
    COALESCE(page->'text_blocks', '[]'::jsonb)
  FROM pg_catalog.jsonb_array_elements(p_pages) AS page;

  UPDATE public.documents
  SET status = 'completed',
      doc_category = p_doc_category,
      tags = p_tags,
      extracted_data = p_metadata,
      page_count = p_page_count,
      is_scanned = p_is_scanned,
      processing_stage = 'finalized',
      processing_locked_at = null,
      processing_token = null,
      error_message = null,
      updated_at = pg_catalog.now()
  WHERE id = p_document_id AND user_id = p_user_id;

  RETURN true;
END;
$$;

REVOKE EXECUTE ON FUNCTION public.finalize_document_processing(
  uuid, uuid, uuid, text, text[], jsonb, jsonb, integer, boolean
) FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION public.finalize_document_processing(
  uuid, uuid, uuid, text, text[], jsonb, jsonb, integer, boolean
) FROM anon;
REVOKE EXECUTE ON FUNCTION public.finalize_document_processing(
  uuid, uuid, uuid, text, text[], jsonb, jsonb, integer, boolean
) FROM authenticated;
GRANT EXECUTE ON FUNCTION public.finalize_document_processing(
  uuid, uuid, uuid, text, text[], jsonb, jsonb, integer, boolean
) TO service_role;

-- 4. Upgrade finalize_document_indexing to persist chunk location metadata
CREATE OR REPLACE FUNCTION public.finalize_document_indexing(
  p_document_id uuid,
  p_user_id uuid,
  p_embedding_token uuid,
  p_chunks jsonb
) RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM public.documents
    WHERE id = p_document_id AND user_id = p_user_id AND embedding_token = p_embedding_token
  ) THEN
    RETURN false;
  END IF;

  DELETE FROM public.document_chunks WHERE document_id = p_document_id;

  INSERT INTO public.document_chunks (
    document_id,
    page_start,
    page_end,
    chunk_index,
    content,
    content_hash,
    embedding,
    original_page_number,
    original_page_index,
    start_char_offset,
    end_char_offset,
    block_id,
    source_locations,
    bounding_boxes,
    extraction_method
  )
  SELECT
    p_document_id,
    (item->>'page_start')::integer,
    (item->>'page_end')::integer,
    (item->>'chunk_index')::integer,
    item->>'content',
    item->>'content_hash',
    (item->>'embedding')::public.vector(768),
    COALESCE((item->>'original_page_number')::integer, (item->>'page_start')::integer),
    COALESCE((item->>'original_page_index')::integer, GREATEST(0, (item->>'page_start')::integer - 1)),
    CASE WHEN item ? 'start_char_offset' AND item->>'start_char_offset' IS NOT NULL
      THEN (item->>'start_char_offset')::integer ELSE NULL END,
    CASE WHEN item ? 'end_char_offset' AND item->>'end_char_offset' IS NOT NULL
      THEN (item->>'end_char_offset')::integer ELSE NULL END,
    NULLIF(item->>'block_id', ''),
    COALESCE(item->'source_locations', '[]'::jsonb),
    COALESCE(item->'bounding_boxes', '[]'::jsonb),
    NULLIF(item->>'extraction_method', '')
  FROM pg_catalog.jsonb_array_elements(p_chunks) AS item;

  UPDATE public.documents
  SET embedding_status = 'completed',
      embedding_completed_at = pg_catalog.now(),
      embedding_locked_at = null,
      embedding_token = null,
      embedding_error = null,
      updated_at = pg_catalog.now()
  WHERE id = p_document_id AND user_id = p_user_id;

  RETURN true;
END;
$$;

REVOKE EXECUTE ON FUNCTION public.finalize_document_indexing(uuid, uuid, uuid, jsonb) FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION public.finalize_document_indexing(uuid, uuid, uuid, jsonb) FROM anon;
REVOKE EXECUTE ON FUNCTION public.finalize_document_indexing(uuid, uuid, uuid, jsonb) FROM authenticated;
GRANT EXECUTE ON FUNCTION public.finalize_document_indexing(uuid, uuid, uuid, jsonb) TO service_role;

-- 5. Recreate match_document_chunks preserving biometric vault checks and returning location metadata
DROP FUNCTION IF EXISTS public.match_document_chunks(public.vector(768), integer, real, uuid);

CREATE FUNCTION public.match_document_chunks(
  p_query_embedding public.vector(768),
  p_match_count integer,
  p_similarity_threshold real DEFAULT 0.0,
  p_filter_document_id uuid DEFAULT NULL
)
RETURNS TABLE (
  chunk_id uuid,
  document_id uuid,
  filename text,
  doc_category text,
  page_start integer,
  page_end integer,
  chunk_index integer,
  content text,
  similarity real,
  original_page_number integer,
  original_page_index integer,
  start_char_offset integer,
  end_char_offset integer,
  block_id text,
  source_locations jsonb,
  bounding_boxes jsonb,
  extraction_method text
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_limit integer;
BEGIN
  v_limit := LEAST(GREATEST(COALESCE(p_match_count, 20), 1), 100);

  RETURN QUERY
  SELECT
    c.id AS chunk_id,
    c.document_id,
    d.filename,
    d.doc_category,
    c.page_start,
    c.page_end,
    c.chunk_index,
    c.content,
    (1 - (c.embedding OPERATOR(public.<=>) p_query_embedding))::real AS similarity,
    COALESCE(c.original_page_number, c.page_start) AS original_page_number,
    COALESCE(c.original_page_index, GREATEST(0, c.page_start - 1)) AS original_page_index,
    c.start_char_offset,
    c.end_char_offset,
    c.block_id,
    COALESCE(c.source_locations, '[]'::jsonb) AS source_locations,
    COALESCE(c.bounding_boxes, '[]'::jsonb) AS bounding_boxes,
    c.extraction_method
  FROM public.document_chunks c
  JOIN public.documents d ON d.id = c.document_id
  WHERE d.user_id = auth.uid()
    AND d.embedding_status = 'completed'
    AND (p_filter_document_id IS NULL OR c.document_id = p_filter_document_id)
    AND (d.is_locked = false OR public.has_active_biometric_lease(d.id, auth.uid()))
    AND (1 - (c.embedding OPERATOR(public.<=>) p_query_embedding)) >= p_similarity_threshold
  ORDER BY c.embedding OPERATOR(public.<=>) p_query_embedding ASC
  LIMIT v_limit;
END;
$$;

REVOKE EXECUTE ON FUNCTION public.match_document_chunks(public.vector(768), integer, real, uuid) FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION public.match_document_chunks(public.vector(768), integer, real, uuid) FROM anon;
GRANT EXECUTE ON FUNCTION public.match_document_chunks(public.vector(768), integer, real, uuid) TO authenticated;
GRANT EXECUTE ON FUNCTION public.match_document_chunks(public.vector(768), integer, real, uuid) TO service_role;

-- 6. Recreate search_document_chunks_lexical returning location metadata
DROP FUNCTION IF EXISTS public.search_document_chunks_lexical(text, integer, uuid);

CREATE FUNCTION public.search_document_chunks_lexical(
  p_query_text text,
  p_match_count integer,
  p_filter_document_id uuid DEFAULT NULL
)
RETURNS TABLE (
  chunk_id uuid,
  document_id uuid,
  filename text,
  doc_category text,
  page_start integer,
  page_end integer,
  chunk_index integer,
  content text,
  rank_score real,
  is_exact_match boolean,
  original_page_number integer,
  original_page_index integer,
  start_char_offset integer,
  end_char_offset integer,
  block_id text,
  source_locations jsonb,
  bounding_boxes jsonb,
  extraction_method text
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_clean_query text;
  v_tsquery pg_catalog.tsquery;
  v_limit integer;
BEGIN
  v_clean_query := pg_catalog.btrim(p_query_text);
  v_limit := LEAST(GREATEST(COALESCE(p_match_count, 20), 1), 100);

  IF v_clean_query = '' OR v_clean_query IS NULL THEN
    RETURN;
  END IF;

  BEGIN
    v_tsquery := pg_catalog.websearch_to_tsquery('pg_catalog.english'::pg_catalog.regconfig, v_clean_query);
  EXCEPTION WHEN OTHERS THEN
    v_tsquery := NULL;
  END;

  RETURN QUERY
  SELECT
    c.id AS chunk_id,
    c.document_id,
    d.filename,
    d.doc_category,
    c.page_start,
    c.page_end,
    c.chunk_index,
    c.content,
    (CASE
      WHEN v_tsquery IS NOT NULL AND c.fts_tokens OPERATOR(pg_catalog.@@) v_tsquery THEN
        pg_catalog.ts_rank_cd(c.fts_tokens, v_tsquery)::real
      ELSE 0.1::real
    END) AS rank_score,
    (c.content ILIKE ('%' || v_clean_query || '%')) AS is_exact_match,
    COALESCE(c.original_page_number, c.page_start) AS original_page_number,
    COALESCE(c.original_page_index, GREATEST(0, c.page_start - 1)) AS original_page_index,
    c.start_char_offset,
    c.end_char_offset,
    c.block_id,
    COALESCE(c.source_locations, '[]'::jsonb) AS source_locations,
    COALESCE(c.bounding_boxes, '[]'::jsonb) AS bounding_boxes,
    c.extraction_method
  FROM public.document_chunks c
  JOIN public.documents d ON d.id = c.document_id
  WHERE d.user_id = auth.uid()
    AND d.embedding_status = 'completed'
    AND (p_filter_document_id IS NULL OR c.document_id = p_filter_document_id)
    AND (d.is_locked = false OR public.has_active_biometric_lease(d.id, auth.uid()))
    AND (
      (v_tsquery IS NOT NULL AND c.fts_tokens OPERATOR(pg_catalog.@@) v_tsquery)
      OR c.content ILIKE ('%' || v_clean_query || '%')
    )
  ORDER BY
    (c.content ILIKE ('%' || v_clean_query || '%')) DESC,
    rank_score DESC
  LIMIT v_limit;
END;
$$;

REVOKE EXECUTE ON FUNCTION public.search_document_chunks_lexical(text, integer, uuid) FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION public.search_document_chunks_lexical(text, integer, uuid) FROM anon;
GRANT EXECUTE ON FUNCTION public.search_document_chunks_lexical(text, integer, uuid) TO authenticated;
GRANT EXECUTE ON FUNCTION public.search_document_chunks_lexical(text, integer, uuid) TO service_role;

COMMIT;

NOTIFY pgrst, 'reload schema';
