-- ============================================================================
-- Rollback: 19_ai_usage_cost_intelligence_rollback.sql
-- Non-destructive to core documents, users, subscriptions, and payments tables.
-- ============================================================================

DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM information_schema.tables
    WHERE table_schema = 'realtime' AND table_name = 'messages'
  ) THEN
    EXECUTE 'DROP POLICY IF EXISTS "admin_ai_telemetry_broadcast_select" ON realtime.messages';
  END IF;
EXCEPTION
  WHEN insufficient_privilege OR undefined_table THEN
    NULL;
END $$;

DROP FUNCTION IF EXISTS public.record_ai_usage_event_and_rollup(
  uuid, integer, uuid, uuid, text, text, text, text, text, text, text,
  boolean, boolean, text, bigint, bigint, bigint, bigint, bigint, bigint,
  bigint, numeric, integer, text, uuid, text, numeric, numeric, timestamptz,
  numeric, text, integer, integer, text, text, date
);
DROP FUNCTION IF EXISTS public.reconcile_ai_usage(uuid, uuid, text, text, bigint, numeric, boolean, boolean, text);
DROP FUNCTION IF EXISTS public.reserve_ai_quota(uuid, uuid, text, text, text, text, bigint, numeric, integer, boolean);

DROP TRIGGER IF EXISTS trg_ai_usage_events_immutable ON public.ai_usage_events;
DROP FUNCTION IF EXISTS public.enforce_ai_usage_event_immutability();

DROP TABLE IF EXISTS public.admin_realtime_sessions CASCADE;
DROP TABLE IF EXISTS public.ai_alerts CASCADE;
DROP TABLE IF EXISTS public.ai_alert_configs CASCADE;
DROP TABLE IF EXISTS public.ai_usage_daily_rollups CASCADE;
DROP TABLE IF EXISTS public.ai_usage_events CASCADE;
DROP TABLE IF EXISTS public.ai_limit_reservations CASCADE;
DROP TABLE IF EXISTS public.ai_usage_period_counters CASCADE;
DROP TABLE IF EXISTS public.ai_user_limits CASCADE;
DROP TABLE IF EXISTS public.ai_plan_default_limits CASCADE;
DROP TABLE IF EXISTS public.ai_fx_rates CASCADE;
DROP TABLE IF EXISTS public.ai_model_pricing CASCADE;
