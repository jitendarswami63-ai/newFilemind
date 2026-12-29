ALTER TABLE public.verified_payments
  ADD COLUMN IF NOT EXISTS processing_state text NOT NULL DEFAULT 'completed'
    CHECK (processing_state IN ('processing', 'completed', 'failed')),
  ADD COLUMN IF NOT EXISTS claim_token uuid,
  ADD COLUMN IF NOT EXISTS claimed_at timestamptz,
  ADD COLUMN IF NOT EXISTS completed_at timestamptz,
  ADD COLUMN IF NOT EXISTS last_error text,
  ADD COLUMN IF NOT EXISTS attempts integer NOT NULL DEFAULT 0 CHECK (attempts >= 0);

UPDATE public.verified_payments
   SET completed_at = COALESCE(completed_at, verified_at)
 WHERE processing_state = 'completed' AND completed_at IS NULL;

CREATE INDEX IF NOT EXISTS idx_verified_payments_processing_state
  ON public.verified_payments(processing_state, claimed_at);

CREATE OR REPLACE FUNCTION public.claim_verified_payment(
  p_user_id uuid,
  p_razorpay_order_id text,
  p_razorpay_payment_id text,
  p_item_type text,
  p_plan_tier text,
  p_pack_id text,
  p_amount_paise integer,
  p_currency text,
  p_gateway_status text,
  p_stale_seconds integer DEFAULT 120
)
RETURNS TABLE(
  outcome text,
  claim_token uuid,
  attempts integer
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $BODY$
DECLARE
  v_new_token uuid := pg_catalog.gen_random_uuid();
  v_inserted_id uuid;
  v_existing public.verified_payments%ROWTYPE;
BEGIN
  IF p_user_id IS NULL
     OR p_razorpay_payment_id IS NULL
     OR pg_catalog.btrim(p_razorpay_payment_id) = ''
     OR p_razorpay_order_id IS NULL
     OR pg_catalog.btrim(p_razorpay_order_id) = '' THEN
    RAISE EXCEPTION 'Invalid payment claim parameters';
  END IF;

  INSERT INTO public.verified_payments (
    user_id,
    razorpay_order_id,
    razorpay_payment_id,
    item_type,
    plan_tier,
    pack_id,
    amount_paise,
    currency,
    status,
    processing_state,
    claim_token,
    claimed_at,
    attempts,
    verified_at
  )
  VALUES (
    p_user_id,
    p_razorpay_order_id,
    p_razorpay_payment_id,
    p_item_type,
    p_plan_tier,
    p_pack_id,
    p_amount_paise,
    p_currency,
    p_gateway_status,
    'processing',
    v_new_token,
    pg_catalog.now(),
    1,
    pg_catalog.now()
  )
  ON CONFLICT (razorpay_payment_id) DO NOTHING
  RETURNING id INTO v_inserted_id;

  IF v_inserted_id IS NOT NULL THEN
    RETURN QUERY SELECT 'claimed'::text, v_new_token, 1;
    RETURN;
  END IF;

  SELECT *
    INTO v_existing
    FROM public.verified_payments vp
   WHERE vp.razorpay_payment_id = p_razorpay_payment_id
     FOR UPDATE;

  IF NOT FOUND THEN
    RETURN QUERY SELECT 'in_progress'::text, NULL::uuid, 0;
    RETURN;
  END IF;

  IF v_existing.user_id <> p_user_id THEN
    RETURN QUERY SELECT 'owner_mismatch'::text, NULL::uuid, v_existing.attempts;
    RETURN;
  END IF;

  IF v_existing.processing_state = 'completed' THEN
    RETURN QUERY SELECT 'already_completed'::text, NULL::uuid, v_existing.attempts;
    RETURN;
  END IF;

  IF v_existing.processing_state = 'failed'
     OR (
       v_existing.processing_state = 'processing'
       AND (
         v_existing.claimed_at IS NULL
         OR v_existing.claimed_at < pg_catalog.now() - pg_catalog.make_interval(secs => GREATEST(30, p_stale_seconds))
       )
     ) THEN
    UPDATE public.verified_payments
       SET processing_state = 'processing',
           status = p_gateway_status,
           claim_token = v_new_token,
           claimed_at = pg_catalog.now(),
           last_error = NULL,
           attempts = v_existing.attempts + 1
     WHERE id = v_existing.id;

    RETURN QUERY SELECT 'claimed'::text, v_new_token, v_existing.attempts + 1;
    RETURN;
  END IF;

  RETURN QUERY SELECT 'in_progress'::text, NULL::uuid, v_existing.attempts;
END;
$BODY$;

CREATE OR REPLACE FUNCTION public.complete_verified_payment(
  p_razorpay_payment_id text,
  p_claim_token uuid,
  p_gateway_status text DEFAULT 'captured'
)
RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $BODY$
DECLARE
  v_updated_id uuid;
BEGIN
  UPDATE public.verified_payments
     SET processing_state = 'completed',
         status = p_gateway_status,
         completed_at = pg_catalog.now(),
         last_error = NULL
   WHERE razorpay_payment_id = p_razorpay_payment_id
     AND claim_token = p_claim_token
     AND processing_state = 'processing'
  RETURNING id INTO v_updated_id;

  RETURN v_updated_id IS NOT NULL;
END;
$BODY$;

CREATE OR REPLACE FUNCTION public.release_verified_payment_claim(
  p_razorpay_payment_id text,
  p_claim_token uuid,
  p_error text DEFAULT NULL
)
RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $BODY$
DECLARE
  v_updated_id uuid;
BEGIN
  UPDATE public.verified_payments
     SET processing_state = 'failed',
         claim_token = NULL,
         last_error = pg_catalog.left(COALESCE(p_error, 'Provisioning failed'), 500)
   WHERE razorpay_payment_id = p_razorpay_payment_id
     AND claim_token = p_claim_token
     AND processing_state = 'processing'
  RETURNING id INTO v_updated_id;

  RETURN v_updated_id IS NOT NULL;
END;
$BODY$;

REVOKE EXECUTE ON FUNCTION public.claim_verified_payment(uuid, text, text, text, text, text, integer, text, text, integer) FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION public.claim_verified_payment(uuid, text, text, text, text, text, integer, text, text, integer) FROM anon;
REVOKE EXECUTE ON FUNCTION public.claim_verified_payment(uuid, text, text, text, text, text, integer, text, text, integer) FROM authenticated;
GRANT EXECUTE ON FUNCTION public.claim_verified_payment(uuid, text, text, text, text, text, integer, text, text, integer) TO service_role;

REVOKE EXECUTE ON FUNCTION public.complete_verified_payment(text, uuid, text) FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION public.complete_verified_payment(text, uuid, text) FROM anon;
REVOKE EXECUTE ON FUNCTION public.complete_verified_payment(text, uuid, text) FROM authenticated;
GRANT EXECUTE ON FUNCTION public.complete_verified_payment(text, uuid, text) TO service_role;

REVOKE EXECUTE ON FUNCTION public.release_verified_payment_claim(text, uuid, text) FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION public.release_verified_payment_claim(text, uuid, text) FROM anon;
REVOKE EXECUTE ON FUNCTION public.release_verified_payment_claim(text, uuid, text) FROM authenticated;
GRANT EXECUTE ON FUNCTION public.release_verified_payment_claim(text, uuid, text) TO service_role;
