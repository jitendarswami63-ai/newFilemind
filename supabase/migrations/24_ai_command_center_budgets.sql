-- ============================================================
-- Migration 24: AI Command Center Platform & Provider Budgets
-- ============================================================
-- Extends ai_alert_configs with optional administrator-configured
-- platform-wide and provider-specific token budgets.
-- Non-destructive & fully reversible. Nullable columns default to
-- NULL so the dashboard honestly displays "Budget Not Configured"
-- until an administrator explicitly sets a budget.
-- ============================================================

BEGIN;

ALTER TABLE public.ai_alert_configs
  ADD COLUMN IF NOT EXISTS platform_daily_token_budget bigint
    CHECK (platform_daily_token_budget IS NULL OR platform_daily_token_budget >= 0),
  ADD COLUMN IF NOT EXISTS platform_monthly_token_budget bigint
    CHECK (platform_monthly_token_budget IS NULL OR platform_monthly_token_budget >= 0),
  ADD COLUMN IF NOT EXISTS provider_monthly_token_budgets jsonb
    NOT NULL DEFAULT '{}'::jsonb;

COMMIT;

NOTIFY pgrst, 'reload schema';
