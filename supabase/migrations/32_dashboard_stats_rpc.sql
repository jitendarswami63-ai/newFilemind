-- Migration 32: Lightweight Dashboard Stats Aggregation RPC
-- Replaces downloading up to 5,000 document_chunks rows on every /dashboard load
-- with a single user-isolated server-side aggregate returning < 1 KB.

CREATE OR REPLACE FUNCTION public.get_user_dashboard_stats(p_user_id UUID)
RETURNS JSONB
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
  WITH user_docs AS (
    SELECT id
    FROM public.documents
    WHERE user_id = p_user_id
  ),
  page_stats AS (
    SELECT COUNT(*)::BIGINT AS page_count
    FROM public.document_pages dp
    INNER JOIN user_docs ud ON ud.id = dp.document_id
  ),
  chunk_stats AS (
    SELECT
      COUNT(*)::BIGINT AS total_chunks,
      COUNT(*) FILTER (WHERE dc.embedding IS NOT NULL)::BIGINT AS embedded_chunks,
      COALESCE(
        ARRAY_AGG(DISTINCT dc.document_id) FILTER (WHERE dc.embedding IS NOT NULL),
        ARRAY[]::UUID[]
      ) AS searchable_doc_ids
    FROM public.document_chunks dc
    INNER JOIN user_docs ud ON ud.id = dc.document_id
  )
  SELECT jsonb_build_object(
    'page_count', ps.page_count,
    'total_chunks', cs.total_chunks,
    'embedded_chunks', cs.embedded_chunks,
    'searchable_doc_ids', cs.searchable_doc_ids
  )
  FROM page_stats ps
  CROSS JOIN chunk_stats cs;
$$;

REVOKE ALL ON FUNCTION public.get_user_dashboard_stats(UUID) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.get_user_dashboard_stats(UUID) TO service_role;
