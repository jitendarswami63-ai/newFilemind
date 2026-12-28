-- =============================================================================
-- Migration 27: Cross-Instance WebAuthn Challenge Replay Protection
-- Status: PREPARED LOCALLY — DO NOT EXECUTE WITHOUT EXPLICIT APPROVAL
-- =============================================================================

CREATE TABLE IF NOT EXISTS public.webauthn_challenges (
  jti          uuid PRIMARY KEY,
  user_id      uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  document_id  uuid REFERENCES public.documents(id) ON DELETE CASCADE,
  purpose      text NOT NULL CHECK (purpose IN ('register', 'authenticate')),
  expires_at   timestamptz NOT NULL,
  consumed_at  timestamptz,
  created_at   timestamptz NOT NULL DEFAULT pg_catalog.now()
);

-- Supports periodic expiry cleanup jobs
CREATE INDEX IF NOT EXISTS idx_webauthn_challenges_expires_at
  ON public.webauthn_challenges(expires_at);

-- Supports user-scoped lookups of active (unconsumed) challenges
CREATE INDEX IF NOT EXISTS idx_webauthn_challenges_user_active
  ON public.webauthn_challenges(user_id, expires_at)
  WHERE consumed_at IS NULL;

ALTER TABLE public.webauthn_challenges ENABLE ROW LEVEL SECURITY;

-- Deny all direct access to PUBLIC, anon, and authenticated roles.
-- Only trusted server-side service_role calls may insert/consume challenges.
REVOKE ALL ON public.webauthn_challenges FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.webauthn_challenges TO service_role;

-- Atomic, one-time challenge consumption.
-- Uses a single conditional UPDATE ... RETURNING so concurrent requests across
-- multiple serverless instances can never consume the same JTI more than once.
CREATE OR REPLACE FUNCTION public.consume_webauthn_challenge(
  p_jti         uuid,
  p_user_id     uuid,
  p_document_id uuid DEFAULT NULL
)
RETURNS TABLE (
  jti         uuid,
  user_id     uuid,
  document_id uuid,
  purpose     text,
  expires_at  timestamptz,
  consumed_at timestamptz
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
  IF p_jti IS NULL OR p_user_id IS NULL THEN
    RETURN;
  END IF;

  RETURN QUERY
  UPDATE public.webauthn_challenges AS wc
     SET consumed_at = pg_catalog.now()
   WHERE wc.jti = p_jti
     AND wc.user_id = p_user_id
     AND wc.document_id IS NOT DISTINCT FROM p_document_id
     AND wc.consumed_at IS NULL
     AND wc.expires_at > pg_catalog.now()
  RETURNING
    wc.jti,
    wc.user_id,
    wc.document_id,
    wc.purpose,
    wc.expires_at,
    wc.consumed_at;
END;
$$;

REVOKE EXECUTE ON FUNCTION public.consume_webauthn_challenge(uuid, uuid, uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.consume_webauthn_challenge(uuid, uuid, uuid) TO service_role;

NOTIFY pgrst, 'reload schema';
