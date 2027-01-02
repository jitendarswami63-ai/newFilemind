-- Migration 33: Lightweight Dashboard AI Usage Summary RPC
-- Replaces downloading up to 500 ai_usage_events rows (88+ KB, 1.1s+) on every /dashboard load
-- with a single user-isolated Postgres aggregate returning < 1 KB.

CREATE OR REPLACE FUNCTION public.get_user_monthly_ai_summary(
  p_user_id UUID,
  p_month_start TIMESTAMPTZ
)
RETURNS JSONB
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
  WITH user_events AS (
    SELECT
      actual_model,
      input_tokens,
      output_tokens,
      total_tokens,
      embedding_tokens,
      created_at
    FROM public.ai_usage_events
    WHERE user_id = p_user_id
      AND created_at >= p_month_start
  ),
  totals AS (
    SELECT
      COALESCE(SUM(COALESCE(total_tokens, 0)), 0)::BIGINT AS total_tokens,
      COALESCE(SUM(COALESCE(input_tokens, 0)), 0)::BIGINT AS input_tokens,
      COALESCE(SUM(COALESCE(output_tokens, 0)), 0)::BIGINT AS output_tokens,
      COALESCE(SUM(COALESCE(embedding_tokens, 0)), 0)::BIGINT AS embedding_tokens,
      MAX(created_at) AS last_activity_at,
      COUNT(*)::BIGINT AS request_count
    FROM user_events
  ),
  by_model AS (
    SELECT
      COALESCE(actual_model, 'unknown') AS model,
      SUM(COALESCE(total_tokens, 0))::BIGINT AS tokens
    FROM user_events
    GROUP BY COALESCE(actual_model, 'unknown')
    ORDER BY tokens DESC
    LIMIT 6
  )
  SELECT jsonb_build_object(
    'total_tokens', t.total_tokens,
    'input_tokens', t.input_tokens,
    'output_tokens', t.output_tokens,
    'embedding_tokens', t.embedding_tokens,
    'last_activity_at', t.last_activity_at,
    'request_count', t.request_count,
    'by_model', COALESCE(
      (SELECT jsonb_agg(jsonb_build_object('model', m.model, 'tokens', m.tokens)) FROM by_model m),
      '[]'::JSONB
    )
  )
  FROM totals t;
$$;

REVOKE ALL ON FUNCTION public.get_user_monthly_ai_summary(UUID, TIMESTAMPTZ) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.get_user_monthly_ai_summary(UUID, TIMESTAMPTZ) TO service_role;
