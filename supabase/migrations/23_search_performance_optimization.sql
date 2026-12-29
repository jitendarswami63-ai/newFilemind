-- ============================================================
-- Migration 23: Search Performance Optimization & GIN/HNSW Tuning
-- ============================================================
-- Eliminates unindexed sequential ILIKE scans on document_pages
-- and document_chunks, marks RLS helper functions STABLE so Postgres
-- caches auth.mfa_factors checks once per query, precomputes active
-- biometric leases via CTE instead of per-row PL/pgSQL UDF calls,
-- and adds a single-roundtrip document_pages FTS/trigram RPC.
-- ============================================================

BEGIN;

CREATE EXTENSION IF NOT EXISTS pg_trgm;

-- 1. Mark Vault MFA RLS helpers STABLE (from volatile default) so PostgreSQL
-- caches the factor lookup as a per-statement InitPlan instead of re-evaluating per row.
CREATE OR REPLACE FUNCTION public.user_has_verified_mfa(p_user_id uuid)
RETURNS boolean
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
  RETURN EXISTS (
    SELECT 1 FROM auth.mfa_factors
    WHERE user_id = p_user_id
      AND status = 'verified'
  );
END;
$$;

CREATE OR REPLACE FUNCTION public.is_vault_authorized(p_user_id uuid)
RETURNS boolean
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_jwt_claims jsonb;
  v_aal text;
BEGIN
  IF NOT public.user_has_verified_mfa(p_user_id) THEN
    RETURN true;
  END IF;

  BEGIN
    v_jwt_claims := pg_catalog.current_setting('request.jwt.claims', true)::jsonb;
    v_aal := v_jwt_claims ->> 'aal';
    RETURN v_aal = 'aal2';
  EXCEPTION
    WHEN OTHERS THEN
      RETURN false;
  END;
END;
$$;

-- 2. Add full-text tsvector + GIN and trigram indexes on document_pages
ALTER TABLE public.document_pages
  ADD COLUMN IF NOT EXISTS fts_tokens tsvector
  GENERATED ALWAYS AS (to_tsvector('english', extracted_text)) STORED;

CREATE INDEX IF NOT EXISTS document_pages_fts_idx
  ON public.document_pages USING gin (fts_tokens);

CREATE INDEX IF NOT EXISTS document_pages_doc_page_idx
  ON public.document_pages (document_id, page_number);

CREATE INDEX IF NOT EXISTS document_pages_text_trgm_idx
  ON public.document_pages USING gin (extracted_text gin_trgm_ops);

-- 3. Add trigram & covering composite indexes on document_chunks and documents
CREATE INDEX IF NOT EXISTS document_chunks_content_trgm_idx
  ON public.document_chunks USING gin (content gin_trgm_ops);

CREATE INDEX IF NOT EXISTS documents_filename_trgm_idx
  ON public.documents USING gin (filename gin_trgm_ops);

CREATE INDEX IF NOT EXISTS documents_user_status_embed_idx
  ON public.documents (user_id, status, embedding_status)
  INCLUDE (is_locked, doc_category, page_count);

-- 4. Optimize match_document_chunks with higher ef_search and single-CTE lease resolution
CREATE OR REPLACE FUNCTION public.match_document_chunks(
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
  v_user_id uuid;
BEGIN
  v_limit := LEAST(GREATEST(COALESCE(p_match_count, 20), 1), 100);
  v_user_id := auth.uid();

  IF v_user_id IS NULL THEN
    RETURN;
  END IF;

  -- Improve filtered HNSW multi-tenant recall without scanning unrelated partitions unnecessarily
  PERFORM pg_catalog.set_config('hnsw.ef_search', '64', true);

  RETURN QUERY
  WITH active_leases AS MATERIALIZED (
    SELECT l.document_id
    FROM public.biometric_leases l
    WHERE l.user_id = v_user_id
      AND l.expires_at > pg_catalog.now()
      AND l.revoked_at IS NULL
  )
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
  WHERE d.user_id = v_user_id
    AND d.embedding_status = 'completed'
    AND (p_filter_document_id IS NULL OR c.document_id = p_filter_document_id)
    AND (
      d.is_locked = false
      OR EXISTS (SELECT 1 FROM active_leases al WHERE al.document_id = d.id)
    )
    AND (1 - (c.embedding OPERATOR(public.<=>) p_query_embedding)) >= p_similarity_threshold
  ORDER BY c.embedding OPERATOR(public.<=>) p_query_embedding ASC
  LIMIT v_limit;
END;
$$;

-- 5. Optimize search_document_chunks_lexical with FTS GIN fast-path & pg_trgm fallback
CREATE OR REPLACE FUNCTION public.search_document_chunks_lexical(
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
  v_user_id uuid;
BEGIN
  v_clean_query := pg_catalog.btrim(p_query_text);
  v_limit := LEAST(GREATEST(COALESCE(p_match_count, 20), 1), 100);
  v_user_id := auth.uid();

  IF v_clean_query = '' OR v_clean_query IS NULL OR v_user_id IS NULL THEN
    RETURN;
  END IF;

  BEGIN
    v_tsquery := pg_catalog.websearch_to_tsquery('pg_catalog.english'::pg_catalog.regconfig, v_clean_query);
  EXCEPTION WHEN OTHERS THEN
    v_tsquery := NULL;
  END;

  RETURN QUERY
  WITH active_leases AS MATERIALIZED (
    SELECT l.document_id
    FROM public.biometric_leases l
    WHERE l.user_id = v_user_id
      AND l.expires_at > pg_catalog.now()
      AND l.revoked_at IS NULL
  ),
  allowed_docs AS MATERIALIZED (
    SELECT d.id, d.filename, d.doc_category
    FROM public.documents d
    WHERE d.user_id = v_user_id
      AND d.embedding_status = 'completed'
      AND (p_filter_document_id IS NULL OR d.id = p_filter_document_id)
      AND (
        d.is_locked = false
        OR EXISTS (SELECT 1 FROM active_leases al WHERE al.document_id = d.id)
      )
  ),
  fts_hits AS (
    SELECT
      c.id AS chunk_id,
      c.document_id,
      ad.filename,
      ad.doc_category,
      c.page_start,
      c.page_end,
      c.chunk_index,
      c.content,
      pg_catalog.ts_rank_cd(c.fts_tokens, v_tsquery)::real AS rank_score,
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
    JOIN allowed_docs ad ON ad.id = c.document_id
    WHERE v_tsquery IS NOT NULL
      AND c.fts_tokens OPERATOR(pg_catalog.@@) v_tsquery
    ORDER BY rank_score DESC
    LIMIT v_limit * 2
  ),
  trgm_hits AS (
    SELECT
      c.id AS chunk_id,
      c.document_id,
      ad.filename,
      ad.doc_category,
      c.page_start,
      c.page_end,
      c.chunk_index,
      c.content,
      0.1::real AS rank_score,
      true AS is_exact_match,
      COALESCE(c.original_page_number, c.page_start) AS original_page_number,
      COALESCE(c.original_page_index, GREATEST(0, c.page_start - 1)) AS original_page_index,
      c.start_char_offset,
      c.end_char_offset,
      c.block_id,
      COALESCE(c.source_locations, '[]'::jsonb) AS source_locations,
      COALESCE(c.bounding_boxes, '[]'::jsonb) AS bounding_boxes,
      c.extraction_method
    FROM public.document_chunks c
    JOIN allowed_docs ad ON ad.id = c.document_id
    WHERE pg_catalog.length(v_clean_query) >= 3
      AND c.content ILIKE ('%' || v_clean_query || '%')
    LIMIT v_limit
  ),
  combined AS (
    SELECT DISTINCT ON (h.chunk_id) *
    FROM (
      SELECT * FROM fts_hits
      UNION ALL
      SELECT * FROM trgm_hits
    ) h
    ORDER BY h.chunk_id, h.is_exact_match DESC, h.rank_score DESC
  )
  SELECT *
  FROM combined
  ORDER BY combined.is_exact_match DESC, combined.rank_score DESC
  LIMIT v_limit;
END;
$$;

-- 6. Fast indexed search RPC across document_pages (eliminates sequential ILIKE scans)
CREATE OR REPLACE FUNCTION public.search_document_pages_lexical(
  p_query_text text,
  p_match_count integer DEFAULT 20,
  p_filter_document_id uuid DEFAULT NULL,
  p_only_unindexed boolean DEFAULT true
)
RETURNS TABLE (
  document_id uuid,
  filename text,
  doc_category text,
  page_number integer,
  extracted_text text,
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
  v_user_id uuid;
BEGIN
  v_clean_query := pg_catalog.btrim(p_query_text);
  v_limit := LEAST(GREATEST(COALESCE(p_match_count, 20), 1), 60);
  v_user_id := auth.uid();

  IF v_clean_query = '' OR v_clean_query IS NULL OR v_user_id IS NULL THEN
    RETURN;
  END IF;

  BEGIN
    v_tsquery := pg_catalog.websearch_to_tsquery('pg_catalog.english'::pg_catalog.regconfig, v_clean_query);
  EXCEPTION WHEN OTHERS THEN
    v_tsquery := NULL;
  END;

  RETURN QUERY
  WITH active_leases AS MATERIALIZED (
    SELECT l.document_id
    FROM public.biometric_leases l
    WHERE l.user_id = v_user_id
      AND l.expires_at > pg_catalog.now()
      AND l.revoked_at IS NULL
  ),
  allowed_docs AS MATERIALIZED (
    SELECT d.id, d.filename, d.doc_category
    FROM public.documents d
    WHERE d.user_id = v_user_id
      AND d.status = 'completed'
      AND COALESCE(d.doc_category, '') <> 'Video'
      AND (
        NOT p_only_unindexed
        OR d.embedding_status <> 'completed'
      )
      AND NOT ('Free Tier' = ANY(COALESCE(d.tags, '{}'::text[])))
      AND (p_filter_document_id IS NULL OR d.id = p_filter_document_id)
      AND (
        d.is_locked = false
        OR EXISTS (SELECT 1 FROM active_leases al WHERE al.document_id = d.id)
      )
  )
  SELECT
    p.document_id,
    ad.filename,
    ad.doc_category,
    p.page_number,
    p.extracted_text,
    (CASE
      WHEN v_tsquery IS NOT NULL AND p.fts_tokens OPERATOR(pg_catalog.@@) v_tsquery THEN
        pg_catalog.ts_rank_cd(p.fts_tokens, v_tsquery)::real
      ELSE 0.15::real
    END) AS rank_score,
    (p.extracted_text ILIKE ('%' || v_clean_query || '%')) AS is_exact_match
  FROM public.document_pages p
  JOIN allowed_docs ad ON ad.id = p.document_id
  WHERE (v_tsquery IS NOT NULL AND p.fts_tokens OPERATOR(pg_catalog.@@) v_tsquery)
     OR (pg_catalog.length(v_clean_query) >= 4 AND p.extracted_text ILIKE ('%' || v_clean_query || '%'))
  ORDER BY is_exact_match DESC, rank_score DESC, p.page_number ASC
  LIMIT v_limit;
END;
$$;

REVOKE EXECUTE ON FUNCTION public.search_document_pages_lexical(text, integer, uuid, boolean) FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION public.search_document_pages_lexical(text, integer, uuid, boolean) FROM anon;
GRANT EXECUTE ON FUNCTION public.search_document_pages_lexical(text, integer, uuid, boolean) TO authenticated;
GRANT EXECUTE ON FUNCTION public.search_document_pages_lexical(text, integer, uuid, boolean) TO service_role;

COMMIT;

NOTIFY pgrst, 'reload schema';
