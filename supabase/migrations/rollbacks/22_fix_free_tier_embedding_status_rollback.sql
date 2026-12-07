-- Rollback: 22_fix_free_tier_embedding_status_rollback.sql
-- Restores acquire_document_indexing() to the original 03_phase1b_vector_indexing.sql definition

CREATE OR REPLACE FUNCTION public.acquire_document_indexing(
  p_document_id uuid,
  p_user_id uuid
) RETURNS uuid
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_new_token uuid;
BEGIN
  UPDATE public.documents
  SET embedding_status = 'processing',
      embedding_started_at = pg_catalog.now(),
      embedding_locked_at = pg_catalog.now(),
      embedding_attempts = embedding_attempts + 1,
      embedding_token = pg_catalog.gen_random_uuid()
  WHERE id = p_document_id
    AND user_id = p_user_id
    AND status = 'completed'
    AND (
      embedding_status IN ('pending', 'failed')
      OR (embedding_status = 'processing' AND embedding_locked_at < pg_catalog.now() - interval '10 minutes')
    )
    AND embedding_attempts < 3
  RETURNING embedding_token INTO v_new_token;

  RETURN v_new_token;
END;
$$;

REVOKE EXECUTE ON FUNCTION public.acquire_document_indexing(uuid, uuid) FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION public.acquire_document_indexing(uuid, uuid) FROM anon;
REVOKE EXECUTE ON FUNCTION public.acquire_document_indexing(uuid, uuid) FROM authenticated;
GRANT EXECUTE ON FUNCTION public.acquire_document_indexing(uuid, uuid) TO service_role;

NOTIFY pgrst, 'reload schema';
