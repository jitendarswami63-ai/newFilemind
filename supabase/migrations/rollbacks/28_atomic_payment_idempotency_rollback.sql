DROP FUNCTION IF EXISTS public.release_verified_payment_claim(text, uuid, text);
DROP FUNCTION IF EXISTS public.complete_verified_payment(text, uuid, text);
DROP FUNCTION IF EXISTS public.claim_verified_payment(uuid, text, text, text, text, text, integer, text, text, integer);

DROP INDEX IF EXISTS public.idx_verified_payments_processing_state;

ALTER TABLE public.verified_payments
  DROP COLUMN IF EXISTS attempts,
  DROP COLUMN IF EXISTS last_error,
  DROP COLUMN IF EXISTS completed_at,
  DROP COLUMN IF EXISTS claimed_at,
  DROP COLUMN IF EXISTS claim_token,
  DROP COLUMN IF EXISTS processing_state;
