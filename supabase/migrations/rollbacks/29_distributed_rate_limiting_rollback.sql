DROP FUNCTION IF EXISTS public.consume_rate_limit(text, text, integer, integer);
DROP INDEX IF EXISTS public.idx_rate_limit_buckets_expires_at;
DROP TABLE IF EXISTS public.rate_limit_buckets;
