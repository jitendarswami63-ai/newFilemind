-- ============================================================
-- Rollback Migration 24: AI Command Center Budgets
-- ============================================================

BEGIN;

ALTER TABLE public.ai_alert_configs
  DROP COLUMN IF EXISTS provider_monthly_token_budgets,
  DROP COLUMN IF EXISTS platform_monthly_token_budget,
  DROP COLUMN IF EXISTS platform_daily_token_budget;

COMMIT;

NOTIFY pgrst, 'reload schema';
