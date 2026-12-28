CREATE TABLE IF NOT EXISTS public.rate_limit_buckets (
  bucket_key        text PRIMARY KEY,
  policy            text NOT NULL,
  request_count     integer NOT NULL DEFAULT 0 CHECK (request_count >= 0),
  window_started_at timestamptz NOT NULL DEFAULT now(),
  expires_at        timestamptz NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_rate_limit_buckets_expires_at
  ON public.rate_limit_buckets(expires_at);

ALTER TABLE public.rate_limit_buckets ENABLE ROW LEVEL SECURITY;

REVOKE ALL ON public.rate_limit_buckets FROM PUBLIC;
REVOKE ALL ON public.rate_limit_buckets FROM anon;
REVOKE ALL ON public.rate_limit_buckets FROM authenticated;
GRANT ALL ON public.rate_limit_buckets TO service_role;

CREATE OR REPLACE FUNCTION public.consume_rate_limit(
  p_bucket_key text,
  p_policy text,
  p_limit integer,
  p_window_seconds integer
)
RETURNS TABLE(
  allowed boolean,
  current_count integer,
  remaining integer,
  retry_after_seconds integer,
  reset_at timestamptz
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $BODY$
DECLARE
  v_now timestamptz := pg_catalog.now();
  v_window interval := pg_catalog.make_interval(secs => GREATEST(1, p_window_seconds));
  v_new_expiry timestamptz := v_now + v_window;
  v_count integer;
  v_expires timestamptz;
BEGIN
  IF p_bucket_key IS NULL OR pg_catalog.btrim(p_bucket_key) = '' OR p_limit < 1 OR p_window_seconds < 1 THEN
    RAISE EXCEPTION 'Invalid rate limit parameters';
  END IF;

  INSERT INTO public.rate_limit_buckets AS rlb (
    bucket_key,
    policy,
    request_count,
    window_started_at,
    expires_at
  )
  VALUES (
    p_bucket_key,
    p_policy,
    1,
    v_now,
    v_new_expiry
  )
  ON CONFLICT (bucket_key) DO UPDATE
    SET policy = EXCLUDED.policy,
        request_count = CASE
          WHEN rlb.expires_at <= v_now THEN 1
          ELSE rlb.request_count + 1
        END,
        window_started_at = CASE
          WHEN rlb.expires_at <= v_now THEN v_now
          ELSE rlb.window_started_at
        END,
        expires_at = CASE
          WHEN rlb.expires_at <= v_now THEN v_new_expiry
          ELSE rlb.expires_at
        END
  RETURNING rlb.request_count, rlb.expires_at
    INTO v_count, v_expires;

  allowed := v_count <= p_limit;
  current_count := v_count;
  remaining := GREATEST(0, p_limit - v_count);
  retry_after_seconds := CASE
    WHEN allowed THEN 0
    ELSE GREATEST(1, CEIL(EXTRACT(EPOCH FROM (v_expires - v_now)))::integer)
  END;
  reset_at := v_expires;
  RETURN NEXT;
END;
$BODY$;

REVOKE EXECUTE ON FUNCTION public.consume_rate_limit(text, text, integer, integer) FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION public.consume_rate_limit(text, text, integer, integer) FROM anon;
REVOKE EXECUTE ON FUNCTION public.consume_rate_limit(text, text, integer, integer) FROM authenticated;
GRANT EXECUTE ON FUNCTION public.consume_rate_limit(text, text, integer, integer) TO service_role;
