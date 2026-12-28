-- Rollback for Migration 27: Cross-Instance WebAuthn Challenge Replay Protection
-- Status: PREPARED LOCALLY — DO NOT EXECUTE WITHOUT EXPLICIT APPROVAL

DROP FUNCTION IF EXISTS public.consume_webauthn_challenge(uuid, uuid, uuid);
DROP TABLE IF EXISTS public.webauthn_challenges;

NOTIFY pgrst, 'reload schema';
