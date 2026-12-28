-- ============================================================
-- Migration 25: Model-Wise Token Allocations & Budget Controls
-- ============================================================
-- Stores administrator-configured internal token budgets per
-- (provider, model_id) independently from upstream provider quotas.
-- Monthly resets are cycle-computed by UTC calendar month without
-- ever deleting historical ai_usage_events or daily rollups.
-- ============================================================

BEGIN;

CREATE TABLE IF NOT EXISTS public.ai_model_allocations (
  id                     uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  provider               text NOT NULL,
  model_id               text NOT NULL,
  monthly_token_limit    bigint CHECK (monthly_token_limit IS NULL OR monthly_token_limit >= 0),
  daily_token_limit      bigint CHECK (daily_token_limit IS NULL OR daily_token_limit >= 0),
  alert_thresholds       integer[] NOT NULL DEFAULT ARRAY[50, 75, 90, 100],
  hard_limit_enabled     boolean NOT NULL DEFAULT false,
  notes                  text,
  updated_by             text,
  updated_at             timestamptz NOT NULL DEFAULT pg_catalog.now(),
  created_at             timestamptz NOT NULL DEFAULT pg_catalog.now(),
  CONSTRAINT uniq_ai_model_allocations_provider_model UNIQUE (provider, model_id)
);

CREATE INDEX IF NOT EXISTS idx_ai_model_allocations_lookup
  ON public.ai_model_allocations (provider, model_id);

ALTER TABLE public.ai_model_allocations ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "ai_model_allocations_service_only" ON public.ai_model_allocations;
CREATE POLICY "ai_model_allocations_service_only" ON public.ai_model_allocations
  FOR ALL
  USING (false);

REVOKE ALL ON public.ai_model_allocations FROM anon, authenticated;
GRANT ALL ON public.ai_model_allocations TO service_role;

COMMIT;

NOTIFY pgrst, 'reload schema';
