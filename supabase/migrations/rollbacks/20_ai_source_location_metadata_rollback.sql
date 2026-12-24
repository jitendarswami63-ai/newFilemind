-- ============================================================
-- Rollback 20: AI Source Location Metadata & Highlighting
-- ============================================================
-- Restores Migration 02 / 03 / 08 RPC definitions and drops the
-- added location metadata columns on document_pages / document_chunks.
-- ============================================================

BEGIN;

DROP INDEX IF EXISTS public.document_chunks_doc_page_offset_idx;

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
  similarity real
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
    (1 - (c.embedding OPERATOR(public.<=>) p_query_embedding))::real AS similarity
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
  is_exact_match boolean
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
    (c.content ILIKE ('%' || v_clean_query || '%')) AS is_exact_match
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
    embedding
  )
  SELECT
    p_document_id,
    (item->>'page_start')::integer,
    (item->>'page_end')::integer,
    (item->>'chunk_index')::integer,
    item->>'content',
    item->>'content_hash',
    (item->>'embedding')::public.vector(768)
  FROM pg_catalog.jsonb_array_elements(p_chunks) AS item;

  UPDATE public.documents
  SET embedding_status = 'completed',
      embedding_completed_at = pg_catalog.now(),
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

  INSERT INTO public.document_pages (document_id, page_number, extracted_text)
  SELECT p_document_id, (page->>'page_number')::integer, page->>'text'
  FROM pg_catalog.jsonb_array_elements(p_pages) AS page;

  UPDATE public.documents
  SET status = 'completed',
      doc_category = p_doc_category,
      tags = p_tags,
      extracted_data = p_metadata,
      page_count = p_page_count,
      is_scanned = p_is_scanned,
      processing_token = null,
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

ALTER TABLE public.document_chunks
  DROP COLUMN IF EXISTS original_page_number,
  DROP COLUMN IF EXISTS original_page_index,
  DROP COLUMN IF EXISTS start_char_offset,
  DROP COLUMN IF EXISTS end_char_offset,
  DROP COLUMN IF EXISTS block_id,
  DROP COLUMN IF EXISTS source_locations,
  DROP COLUMN IF EXISTS bounding_boxes,
  DROP COLUMN IF EXISTS extraction_method;

ALTER TABLE public.document_pages
  DROP COLUMN IF EXISTS original_page_index,
  DROP COLUMN IF EXISTS extraction_method,
  DROP COLUMN IF EXISTS text_blocks;

COMMIT;

NOTIFY pgrst, 'reload schema';
