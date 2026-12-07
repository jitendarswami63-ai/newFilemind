-- Migration: 22_fix_free_tier_embedding_status.sql
-- Description:
--   1. Backfills existing Free Tier storage-only documents (which skipped AI extraction & indexing)
--      from embedding_status = 'pending' to 'completed' so Vault & search no longer treat them
--      as endlessly indexing.
--   2. Updates acquire_document_indexing() so paused cooldown waves (embedding_locked_at IS NULL)
--      and 75s stale locks reclaim reliably without waiting 10 minutes or silently getting dropped.

UPDATE public.documents
SET embedding_status = 'completed',
    embedding_error = NULL,
    updated_at = pg_catalog.now()
WHERE status = 'completed'
  AND embedding_status = 'pending'
  AND (
    'Free Tier' = ANY(COALESCE(tags, '{}'::text[]))
    OR COALESCE(extracted_data->>'notice', '') ILIKE '%Free Tier storage%'
  );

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
      embedding_started_at = COALESCE(embedding_started_at, pg_catalog.now()),
      embedding_locked_at = pg_catalog.now(),
      embedding_attempts = CASE
        WHEN embedding_status = 'failed' THEN 1
        ELSE embedding_attempts + 1
      END,
      embedding_token = pg_catalog.gen_random_uuid(),
      embedding_error = NULL,
      updated_at = pg_catalog.now()
  WHERE id = p_document_id
    AND user_id = p_user_id
    AND status = 'completed'
    AND NOT ('Free Tier' = ANY(COALESCE(tags, '{}'::text[])))
    AND COALESCE(extracted_data->>'notice', '') NOT ILIKE '%Free Tier storage%'
    AND (
      (embedding_status IN ('pending', 'failed') AND embedding_attempts < 3)
      OR embedding_status = 'failed'
      OR (
        embedding_status = 'processing'
        AND (embedding_locked_at IS NULL OR embedding_locked_at < pg_catalog.now() - interval '75 seconds')
      )
    )
  RETURNING embedding_token INTO v_new_token;

  RETURN v_new_token;
END;
$$;

REVOKE EXECUTE ON FUNCTION public.acquire_document_indexing(uuid, uuid) FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION public.acquire_document_indexing(uuid, uuid) FROM anon;
REVOKE EXECUTE ON FUNCTION public.acquire_document_indexing(uuid, uuid) FROM authenticated;
GRANT EXECUTE ON FUNCTION public.acquire_document_indexing(uuid, uuid) TO service_role;

NOTIFY pgrst, 'reload schema';
