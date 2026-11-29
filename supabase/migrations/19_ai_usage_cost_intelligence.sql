-- ============================================================================
-- Migration: 19_ai_usage_cost_intelligence.sql
-- Description: Live AI Usage, Token Analytics, Versioned Model Pricing,
--              Atomic Per-User Limits (Reservation/Reconciliation), Alerts,
--              Daily Rollups, and Private Admin Realtime Authorization.
-- Security:    Strict RLS on every table; no user prompts, document text, or
--              generated answers are stored in analytics or telemetry tables.
-- ============================================================================

-- 1. VERSIONED MODEL PRICING CATALOG
CREATE TABLE IF NOT EXISTS public.ai_model_pricing (
  id                         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  provider                   text NOT NULL CHECK (provider IN ('gemini', 'nvidia', 'deepgram')),
  model_id                   text NOT NULL,
  billing_tier               text NOT NULL DEFAULT 'paid' CHECK (billing_tier IN ('free', 'paid', 'all')),
  input_price_per_1m_usd     numeric(14,6) NOT NULL DEFAULT 0 CHECK (input_price_per_1m_usd >= 0),
  output_price_per_1m_usd    numeric(14,6) NOT NULL DEFAULT 0 CHECK (output_price_per_1m_usd >= 0),
  thinking_price_per_1m_usd  numeric(14,6) NOT NULL DEFAULT 0 CHECK (thinking_price_per_1m_usd >= 0),
  cached_input_price_per_1m_usd numeric(14,6) NOT NULL DEFAULT 0 CHECK (cached_input_price_per_1m_usd >= 0),
  embedding_price_per_1m_usd numeric(14,6) NOT NULL DEFAULT 0 CHECK (embedding_price_per_1m_usd >= 0),
  tool_unit_type             text CHECK (tool_unit_type IN ('audio_second', 'tts_char', 'tool_token')),
  tool_unit_price_usd        numeric(16,8) NOT NULL DEFAULT 0 CHECK (tool_unit_price_usd >= 0),
  effective_from             timestamptz NOT NULL DEFAULT pg_catalog.now(),
  effective_to               timestamptz,
  currency                   text NOT NULL DEFAULT 'USD',
  pricing_source             text NOT NULL,
  pricing_version            text NOT NULL,
  is_active                  boolean NOT NULL DEFAULT true,
  notes                      text,
  created_by                 text,
  created_at                 timestamptz NOT NULL DEFAULT pg_catalog.now()
);

CREATE INDEX IF NOT EXISTS idx_ai_model_pricing_lookup
  ON public.ai_model_pricing (provider, model_id, billing_tier, is_active);

CREATE UNIQUE INDEX IF NOT EXISTS uniq_ai_model_pricing_active
  ON public.ai_model_pricing (provider, model_id, billing_tier)
  WHERE is_active = true;

ALTER TABLE public.ai_model_pricing ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "ai_model_pricing_service_only" ON public.ai_model_pricing;
CREATE POLICY "ai_model_pricing_service_only" ON public.ai_model_pricing
  FOR ALL
  USING (false);

REVOKE ALL ON public.ai_model_pricing FROM anon, authenticated;
GRANT ALL ON public.ai_model_pricing TO service_role;

-- 2. VERSIONED USD -> INR EXCHANGE RATES
CREATE TABLE IF NOT EXISTS public.ai_fx_rates (
  id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  base_currency  text NOT NULL DEFAULT 'USD',
  quote_currency text NOT NULL DEFAULT 'INR',
  rate           numeric(14,6) NOT NULL CHECK (rate > 0),
  source         text NOT NULL,
  is_active      boolean NOT NULL DEFAULT true,
  recorded_at    timestamptz NOT NULL DEFAULT pg_catalog.now(),
  updated_by     text
);

CREATE UNIQUE INDEX IF NOT EXISTS uniq_ai_fx_rates_active
  ON public.ai_fx_rates (base_currency, quote_currency)
  WHERE is_active = true;

ALTER TABLE public.ai_fx_rates ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "ai_fx_rates_service_only" ON public.ai_fx_rates;
CREATE POLICY "ai_fx_rates_service_only" ON public.ai_fx_rates
  FOR ALL
  USING (false);

REVOKE ALL ON public.ai_fx_rates FROM anon, authenticated;
GRANT ALL ON public.ai_fx_rates TO service_role;

-- 3. PLAN DEFAULT AI LIMITS & INDIVIDUAL USER OVERRIDES
CREATE TABLE IF NOT EXISTS public.ai_plan_default_limits (
  tier                    text PRIMARY KEY CHECK (tier IN ('free', 'pro', 'elite')),
  daily_token_limit       bigint CHECK (daily_token_limit IS NULL OR daily_token_limit >= 0),
  monthly_token_limit     bigint CHECK (monthly_token_limit IS NULL OR monthly_token_limit >= 0),
  daily_request_limit     integer CHECK (daily_request_limit IS NULL OR daily_request_limit >= 0),
  monthly_request_limit   integer CHECK (monthly_request_limit IS NULL OR monthly_request_limit >= 0),
  monthly_spend_limit_usd numeric(12,4) CHECK (monthly_spend_limit_usd IS NULL OR monthly_spend_limit_usd >= 0),
  warning_thresholds      integer[] NOT NULL DEFAULT ARRAY[75, 90, 100],
  hard_limit_enabled      boolean NOT NULL DEFAULT true,
  updated_by              text,
  updated_at              timestamptz NOT NULL DEFAULT pg_catalog.now()
);

ALTER TABLE public.ai_plan_default_limits ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "ai_plan_default_limits_read" ON public.ai_plan_default_limits;
CREATE POLICY "ai_plan_default_limits_read" ON public.ai_plan_default_limits
  FOR SELECT
  TO authenticated
  USING (true);

REVOKE INSERT, UPDATE, DELETE ON public.ai_plan_default_limits FROM anon, authenticated;
REVOKE SELECT ON public.ai_plan_default_limits FROM anon;
GRANT SELECT ON public.ai_plan_default_limits TO authenticated;
GRANT ALL ON public.ai_plan_default_limits TO service_role;

CREATE TABLE IF NOT EXISTS public.ai_user_limits (
  user_id                 uuid PRIMARY KEY REFERENCES auth.users(id) ON DELETE CASCADE,
  daily_token_limit       bigint CHECK (daily_token_limit IS NULL OR daily_token_limit >= 0),
  monthly_token_limit     bigint CHECK (monthly_token_limit IS NULL OR monthly_token_limit >= 0),
  daily_request_limit     integer CHECK (daily_request_limit IS NULL OR daily_request_limit >= 0),
  monthly_request_limit   integer CHECK (monthly_request_limit IS NULL OR monthly_request_limit >= 0),
  monthly_spend_limit_usd numeric(12,4) CHECK (monthly_spend_limit_usd IS NULL OR monthly_spend_limit_usd >= 0),
  warning_thresholds      integer[] DEFAULT ARRAY[75, 90, 100],
  hard_limit_enabled      boolean,
  notes                   text,
  updated_by              text,
  updated_at              timestamptz NOT NULL DEFAULT pg_catalog.now()
);

ALTER TABLE public.ai_user_limits ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "ai_user_limits_select_own" ON public.ai_user_limits;
CREATE POLICY "ai_user_limits_select_own" ON public.ai_user_limits
  FOR SELECT
  TO authenticated
  USING (auth.uid() = user_id);

REVOKE ALL ON public.ai_user_limits FROM anon;
REVOKE INSERT, UPDATE, DELETE ON public.ai_user_limits FROM authenticated;
GRANT SELECT ON public.ai_user_limits TO authenticated;
GRANT ALL ON public.ai_user_limits TO service_role;

-- 4. ATOMIC QUOTA PERIOD COUNTERS & IN-FLIGHT RESERVATIONS
CREATE TABLE IF NOT EXISTS public.ai_usage_period_counters (
  user_id            uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  period_type        text NOT NULL CHECK (period_type IN ('daily', 'monthly')),
  period_key         text NOT NULL,
  confirmed_requests integer NOT NULL DEFAULT 0 CHECK (confirmed_requests >= 0),
  reserved_requests  integer NOT NULL DEFAULT 0 CHECK (reserved_requests >= 0),
  confirmed_tokens   bigint NOT NULL DEFAULT 0 CHECK (confirmed_tokens >= 0),
  reserved_tokens    bigint NOT NULL DEFAULT 0 CHECK (reserved_tokens >= 0),
  confirmed_cost_usd numeric(16,8) NOT NULL DEFAULT 0 CHECK (confirmed_cost_usd >= 0),
  reserved_cost_usd  numeric(16,8) NOT NULL DEFAULT 0 CHECK (reserved_cost_usd >= 0),
  updated_at         timestamptz NOT NULL DEFAULT pg_catalog.now(),
  PRIMARY KEY (user_id, period_type, period_key)
);

ALTER TABLE public.ai_usage_period_counters ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "ai_usage_period_counters_select_own" ON public.ai_usage_period_counters;
CREATE POLICY "ai_usage_period_counters_select_own" ON public.ai_usage_period_counters
  FOR SELECT
  TO authenticated
  USING (auth.uid() = user_id);

REVOKE ALL ON public.ai_usage_period_counters FROM anon;
REVOKE INSERT, UPDATE, DELETE ON public.ai_usage_period_counters FROM authenticated;
GRANT SELECT ON public.ai_usage_period_counters TO authenticated;
GRANT ALL ON public.ai_usage_period_counters TO service_role;

CREATE TABLE IF NOT EXISTS public.ai_limit_reservations (
  reservation_id    uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  request_id        uuid NOT NULL UNIQUE,
  user_id           uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  feature           text NOT NULL,
  daily_key         text NOT NULL,
  monthly_key       text NOT NULL,
  reserved_requests integer NOT NULL DEFAULT 1 CHECK (reserved_requests >= 0),
  reserved_tokens   bigint NOT NULL DEFAULT 0 CHECK (reserved_tokens >= 0),
  reserved_cost_usd numeric(16,8) NOT NULL DEFAULT 0 CHECK (reserved_cost_usd >= 0),
  status            text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'reconciled', 'released', 'expired')),
  expires_at        timestamptz NOT NULL DEFAULT (pg_catalog.now() + interval '3 minutes'),
  created_at        timestamptz NOT NULL DEFAULT pg_catalog.now(),
  reconciled_at     timestamptz
);

CREATE INDEX IF NOT EXISTS idx_ai_limit_reservations_user_active
  ON public.ai_limit_reservations (user_id, status, expires_at);

ALTER TABLE public.ai_limit_reservations ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "ai_limit_reservations_service_only" ON public.ai_limit_reservations;
CREATE POLICY "ai_limit_reservations_service_only" ON public.ai_limit_reservations
  FOR ALL
  USING (false);

REVOKE ALL ON public.ai_limit_reservations FROM anon, authenticated;
GRANT ALL ON public.ai_limit_reservations TO service_role;

-- 5. APPEND-ONLY AI USAGE EVENTS LEDGER (ONE ROW PER PROVIDER API ATTEMPT)
CREATE TABLE IF NOT EXISTS public.ai_usage_events (
  id                  uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  request_id          uuid NOT NULL,
  attempt_number      integer NOT NULL DEFAULT 1 CHECK (attempt_number >= 1),
  user_id             uuid REFERENCES auth.users(id) ON DELETE SET NULL,
  document_id         uuid REFERENCES public.documents(id) ON DELETE SET NULL,
  billing_tier        text CHECK (billing_tier IN ('free', 'pro', 'elite')),
  provider            text NOT NULL CHECK (provider IN ('gemini', 'nvidia', 'deepgram')),
  requested_model     text NOT NULL,
  actual_model        text NOT NULL,
  feature             text NOT NULL,
  operation_type      text NOT NULL,
  trigger_source      text,
  is_fallback         boolean NOT NULL DEFAULT false,
  is_byok             boolean NOT NULL DEFAULT false,
  request_status      text NOT NULL CHECK (request_status IN ('active', 'completed', 'failed', 'cancelled')),
  input_tokens        bigint CHECK (input_tokens IS NULL OR input_tokens >= 0),
  output_tokens       bigint CHECK (output_tokens IS NULL OR output_tokens >= 0),
  thinking_tokens     bigint CHECK (thinking_tokens IS NULL OR thinking_tokens >= 0),
  cached_tokens       bigint CHECK (cached_tokens IS NULL OR cached_tokens >= 0),
  tool_use_tokens     bigint CHECK (tool_use_tokens IS NULL OR tool_use_tokens >= 0),
  embedding_tokens    bigint CHECK (embedding_tokens IS NULL OR embedding_tokens >= 0),
  total_tokens        bigint CHECK (total_tokens IS NULL OR total_tokens >= 0),
  audio_seconds       numeric(12,3) CHECK (audio_seconds IS NULL OR audio_seconds >= 0),
  tts_characters      integer CHECK (tts_characters IS NULL OR tts_characters >= 0),
  token_accuracy      text NOT NULL DEFAULT 'provider_reported'
                        CHECK (token_accuracy IN ('provider_reported', 'approximate_streaming', 'unreported_by_provider')),
  pricing_version_id  uuid REFERENCES public.ai_model_pricing(id) ON DELETE SET NULL,
  pricing_version     text,
  estimated_cost_usd  numeric(16,8) CHECK (estimated_cost_usd IS NULL OR estimated_cost_usd >= 0),
  fx_rate_usd_to_inr  numeric(14,6) CHECK (fx_rate_usd_to_inr IS NULL OR fx_rate_usd_to_inr > 0),
  fx_rate_recorded_at timestamptz,
  estimated_cost_inr  numeric(16,6) CHECK (estimated_cost_inr IS NULL OR estimated_cost_inr >= 0),
  cost_status         text NOT NULL DEFAULT 'estimated'
                        CHECK (cost_status IN ('estimated', 'actual_billed', 'unknown_pricing', 'unreported_usage', 'byok_external')),
  duration_ms         integer CHECK (duration_ms IS NULL OR duration_ms >= 0),
  http_status         integer,
  error_code          text,
  error_summary       text,
  created_at          timestamptz NOT NULL DEFAULT pg_catalog.now(),
  completed_at        timestamptz,
  CONSTRAINT uniq_ai_usage_request_attempt UNIQUE (request_id, attempt_number)
);

CREATE INDEX IF NOT EXISTS idx_ai_usage_events_created_at
  ON public.ai_usage_events (created_at DESC);
CREATE INDEX IF NOT EXISTS idx_ai_usage_events_user_created
  ON public.ai_usage_events (user_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_ai_usage_events_model_created
  ON public.ai_usage_events (actual_model, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_ai_usage_events_feature_created
  ON public.ai_usage_events (feature, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_ai_usage_events_request_id
  ON public.ai_usage_events (request_id);
CREATE INDEX IF NOT EXISTS idx_ai_usage_events_status_active
  ON public.ai_usage_events (request_status, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_ai_usage_events_errors
  ON public.ai_usage_events (http_status, created_at DESC)
  WHERE request_status = 'failed';

-- Immutability guard: once an attempt reaches a terminal state, settled token/cost fields are append-only immutable.
CREATE OR REPLACE FUNCTION public.enforce_ai_usage_event_immutability()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
  IF OLD.request_status IN ('completed', 'failed', 'cancelled') THEN
    RAISE EXCEPTION 'Settled ai_usage_events records are immutable (id=%)', OLD.id;
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_ai_usage_events_immutable ON public.ai_usage_events;
CREATE TRIGGER trg_ai_usage_events_immutable
  BEFORE UPDATE ON public.ai_usage_events
  FOR EACH ROW
  EXECUTE FUNCTION public.enforce_ai_usage_event_immutability();

ALTER TABLE public.ai_usage_events ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "ai_usage_events_service_only" ON public.ai_usage_events;
CREATE POLICY "ai_usage_events_service_only" ON public.ai_usage_events
  FOR ALL
  USING (false);

REVOKE ALL ON public.ai_usage_events FROM anon, authenticated;
GRANT ALL ON public.ai_usage_events TO service_role;

-- 6. AGGREGATED DAILY ROLLUPS FOR CONSTANT-TIME DASHBOARD CHARTS
CREATE TABLE IF NOT EXISTS public.ai_usage_daily_rollups (
  id                 uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  usage_date         date NOT NULL,
  user_id            uuid REFERENCES auth.users(id) ON DELETE SET NULL,
  user_bucket_key    uuid NOT NULL DEFAULT '00000000-0000-0000-0000-000000000000'::uuid,
  billing_tier       text NOT NULL DEFAULT 'free',
  provider           text NOT NULL,
  actual_model       text NOT NULL,
  feature            text NOT NULL,
  request_count      integer NOT NULL DEFAULT 0,
  success_count      integer NOT NULL DEFAULT 0,
  failed_count       integer NOT NULL DEFAULT 0,
  quota_error_count  integer NOT NULL DEFAULT 0,
  server_error_count integer NOT NULL DEFAULT 0,
  retry_count        integer NOT NULL DEFAULT 0,
  fallback_count     integer NOT NULL DEFAULT 0,
  input_tokens       bigint NOT NULL DEFAULT 0,
  output_tokens      bigint NOT NULL DEFAULT 0,
  thinking_tokens    bigint NOT NULL DEFAULT 0,
  cached_tokens      bigint NOT NULL DEFAULT 0,
  tool_use_tokens    bigint NOT NULL DEFAULT 0,
  embedding_tokens   bigint NOT NULL DEFAULT 0,
  total_tokens       bigint NOT NULL DEFAULT 0,
  audio_seconds      numeric(14,3) NOT NULL DEFAULT 0,
  tts_characters     bigint NOT NULL DEFAULT 0,
  estimated_cost_usd numeric(18,8) NOT NULL DEFAULT 0,
  estimated_cost_inr numeric(18,6) NOT NULL DEFAULT 0,
  total_duration_ms  bigint NOT NULL DEFAULT 0,
  latency_samples    integer NOT NULL DEFAULT 0,
  updated_at         timestamptz NOT NULL DEFAULT pg_catalog.now(),
  CONSTRAINT uniq_ai_daily_rollup_bucket
    UNIQUE (usage_date, user_bucket_key, billing_tier, provider, actual_model, feature)
);

CREATE INDEX IF NOT EXISTS idx_ai_daily_rollups_date
  ON public.ai_usage_daily_rollups (usage_date DESC);
CREATE INDEX IF NOT EXISTS idx_ai_daily_rollups_user_date
  ON public.ai_usage_daily_rollups (user_id, usage_date DESC);

ALTER TABLE public.ai_usage_daily_rollups ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "ai_usage_daily_rollups_service_only" ON public.ai_usage_daily_rollups;
CREATE POLICY "ai_usage_daily_rollups_service_only" ON public.ai_usage_daily_rollups
  FOR ALL
  USING (false);

REVOKE ALL ON public.ai_usage_daily_rollups FROM anon, authenticated;
GRANT ALL ON public.ai_usage_daily_rollups TO service_role;

-- 7. ALERT CONFIGURATION & DEDUPLICATED ALERTS LEDGER
CREATE TABLE IF NOT EXISTS public.ai_alert_configs (
  id                              text PRIMARY KEY DEFAULT 'global',
  daily_spend_budget_usd          numeric(12,4) NOT NULL DEFAULT 5.0000 CHECK (daily_spend_budget_usd >= 0),
  monthly_spend_budget_usd        numeric(12,4) NOT NULL DEFAULT 50.0000 CHECK (monthly_spend_budget_usd >= 0),
  user_warning_thresholds         integer[] NOT NULL DEFAULT ARRAY[75, 90, 100],
  high_token_request_threshold    bigint NOT NULL DEFAULT 150000 CHECK (high_token_request_threshold > 0),
  spend_spike_hourly_usd          numeric(12,4) NOT NULL DEFAULT 2.0000 CHECK (spend_spike_hourly_usd >= 0),
  excessive_retry_threshold       integer NOT NULL DEFAULT 5 CHECK (excessive_retry_threshold >= 1),
  repeated_quota_error_threshold  integer NOT NULL DEFAULT 5 CHECK (repeated_quota_error_threshold >= 1),
  repeated_indexing_fail_threshold integer NOT NULL DEFAULT 3 CHECK (repeated_indexing_fail_threshold >= 1),
  provider_outage_5xx_threshold   integer NOT NULL DEFAULT 5 CHECK (provider_outage_5xx_threshold >= 1),
  window_minutes                  integer NOT NULL DEFAULT 15 CHECK (window_minutes >= 1),
  updated_by                      text,
  updated_at                      timestamptz NOT NULL DEFAULT pg_catalog.now()
);

ALTER TABLE public.ai_alert_configs ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "ai_alert_configs_service_only" ON public.ai_alert_configs;
CREATE POLICY "ai_alert_configs_service_only" ON public.ai_alert_configs
  FOR ALL
  USING (false);

REVOKE ALL ON public.ai_alert_configs FROM anon, authenticated;
GRANT ALL ON public.ai_alert_configs TO service_role;

CREATE TABLE IF NOT EXISTS public.ai_alerts (
  id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  alert_key         text NOT NULL,
  alert_type        text NOT NULL,
  severity          text NOT NULL CHECK (severity IN ('info', 'warning', 'critical')),
  user_id           uuid REFERENCES auth.users(id) ON DELETE SET NULL,
  provider          text,
  model             text,
  title             text NOT NULL,
  message           text NOT NULL,
  metadata          jsonb NOT NULL DEFAULT '{}'::jsonb,
  status            text NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'acknowledged', 'resolved')),
  occurrence_count  integer NOT NULL DEFAULT 1,
  last_triggered_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  acknowledged_at   timestamptz,
  acknowledged_by   text,
  created_at        timestamptz NOT NULL DEFAULT pg_catalog.now()
);

CREATE INDEX IF NOT EXISTS idx_ai_alerts_open
  ON public.ai_alerts (status, last_triggered_at DESC);
CREATE INDEX IF NOT EXISTS idx_ai_alerts_key_recent
  ON public.ai_alerts (alert_key, status, last_triggered_at DESC);

ALTER TABLE public.ai_alerts ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "ai_alerts_service_only" ON public.ai_alerts;
CREATE POLICY "ai_alerts_service_only" ON public.ai_alerts
  FOR ALL
  USING (false);

REVOKE ALL ON public.ai_alerts FROM anon, authenticated;
GRANT ALL ON public.ai_alerts TO service_role;

-- 8. PRIVATE ADMIN REALTIME SESSION AUTHORIZATION
CREATE TABLE IF NOT EXISTS public.admin_realtime_sessions (
  user_id     uuid PRIMARY KEY REFERENCES auth.users(id) ON DELETE CASCADE,
  admin_email text NOT NULL,
  expires_at  timestamptz NOT NULL,
  revoked_at  timestamptz,
  updated_at  timestamptz NOT NULL DEFAULT pg_catalog.now()
);

ALTER TABLE public.admin_realtime_sessions ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "admin_realtime_sessions_service_only" ON public.admin_realtime_sessions;
CREATE POLICY "admin_realtime_sessions_service_only" ON public.admin_realtime_sessions
  FOR ALL
  USING (false);

REVOKE ALL ON public.admin_realtime_sessions FROM anon, authenticated;
GRANT ALL ON public.admin_realtime_sessions TO service_role;

-- Authorize Supabase Private Broadcast Channel ('admin:ai-telemetry') exclusively for active verified admins
DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM information_schema.tables
    WHERE table_schema = 'realtime' AND table_name = 'messages'
  ) THEN
    EXECUTE 'DROP POLICY IF EXISTS "admin_ai_telemetry_broadcast_select" ON realtime.messages';
    EXECUTE $policy$
      CREATE POLICY "admin_ai_telemetry_broadcast_select"
      ON realtime.messages
      FOR SELECT
      TO authenticated
      USING (
        realtime.topic() = 'admin:ai-telemetry'
        AND EXISTS (
          SELECT 1
          FROM public.admin_realtime_sessions s
          WHERE s.user_id = auth.uid()
            AND s.revoked_at IS NULL
            AND s.expires_at > pg_catalog.now()
        )
      )
    $policy$;
  END IF;
EXCEPTION
  WHEN insufficient_privilege OR undefined_table OR undefined_function THEN
    RAISE NOTICE 'Skipped realtime.messages policy creation in restricted environment';
END $$;

-- 9. ATOMIC QUOTA RESERVATION, RECONCILIATION & EVENT LEDGER RPCs
CREATE OR REPLACE FUNCTION public.reserve_ai_quota(
  p_user_id             uuid,
  p_request_id          uuid,
  p_feature             text,
  p_tier                text,
  p_daily_key           text,
  p_monthly_key         text,
  p_estimated_tokens    bigint DEFAULT 0,
  p_estimated_cost_usd  numeric DEFAULT 0,
  p_default_monthly_req integer DEFAULT NULL,
  p_skip_hard_limits    boolean DEFAULT false
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_plan_def      record;
  v_user_ovr      record;
  v_daily_lim_tok bigint;
  v_mon_lim_tok   bigint;
  v_daily_lim_req integer;
  v_mon_lim_req   integer;
  v_mon_lim_usd   numeric;
  v_hard_enabled  boolean := true;
  v_daily_cnt     record;
  v_mon_cnt       record;
  v_stale         record;
  v_existing      record;
  v_proj_d_req    integer;
  v_proj_m_req    integer;
  v_proj_d_tok    bigint;
  v_proj_m_tok    bigint;
  v_proj_m_usd    numeric;
  v_res_id        uuid;
BEGIN
  IF p_user_id IS NULL THEN
    RETURN jsonb_build_object('allowed', false, 'reason_code', 'USER_REQUIRED');
  END IF;

  -- Idempotency check if reservation already exists for this request_id
  SELECT reservation_id, status INTO v_existing
  FROM public.ai_limit_reservations
  WHERE request_id = p_request_id;
  IF FOUND THEN
    RETURN jsonb_build_object('allowed', true, 'reservation_id', v_existing.reservation_id, 'idempotent', true);
  END IF;

  -- Serialize concurrent quota checks per user across daily & monthly rows
  INSERT INTO public.ai_usage_period_counters (user_id, period_type, period_key)
  VALUES (p_user_id, 'daily', p_daily_key),
         (p_user_id, 'monthly', p_monthly_key)
  ON CONFLICT (user_id, period_type, period_key) DO NOTHING;

  SELECT * INTO v_daily_cnt
  FROM public.ai_usage_period_counters
  WHERE user_id = p_user_id AND period_type = 'daily' AND period_key = p_daily_key
  FOR UPDATE;

  SELECT * INTO v_mon_cnt
  FROM public.ai_usage_period_counters
  WHERE user_id = p_user_id AND period_type = 'monthly' AND period_key = p_monthly_key
  FOR UPDATE;

  -- Release expired in-flight reservations atomically
  FOR v_stale IN
    SELECT * FROM public.ai_limit_reservations
    WHERE user_id = p_user_id AND status = 'active' AND expires_at <= pg_catalog.now()
    FOR UPDATE
  LOOP
    UPDATE public.ai_limit_reservations
    SET status = 'expired', reconciled_at = pg_catalog.now()
    WHERE reservation_id = v_stale.reservation_id;

    UPDATE public.ai_usage_period_counters
    SET reserved_requests = GREATEST(0, reserved_requests - v_stale.reserved_requests),
        reserved_tokens   = GREATEST(0, reserved_tokens - v_stale.reserved_tokens),
        reserved_cost_usd = GREATEST(0, reserved_cost_usd - v_stale.reserved_cost_usd),
        updated_at        = pg_catalog.now()
    WHERE user_id = p_user_id
      AND ((period_type = 'daily' AND period_key = v_stale.daily_key)
        OR (period_type = 'monthly' AND period_key = v_stale.monthly_key));
  END LOOP;

  -- Re-read counters after stale expiry cleanup
  SELECT * INTO v_daily_cnt
  FROM public.ai_usage_period_counters
  WHERE user_id = p_user_id AND period_type = 'daily' AND period_key = p_daily_key;

  SELECT * INTO v_mon_cnt
  FROM public.ai_usage_period_counters
  WHERE user_id = p_user_id AND period_type = 'monthly' AND period_key = p_monthly_key;

  SELECT * INTO v_plan_def FROM public.ai_plan_default_limits WHERE tier = p_tier;
  SELECT * INTO v_user_ovr FROM public.ai_user_limits WHERE user_id = p_user_id;

  v_daily_lim_tok := COALESCE(v_user_ovr.daily_token_limit, v_plan_def.daily_token_limit);
  v_mon_lim_tok   := COALESCE(v_user_ovr.monthly_token_limit, v_plan_def.monthly_token_limit);
  v_daily_lim_req := COALESCE(v_user_ovr.daily_request_limit, v_plan_def.daily_request_limit);
  v_mon_lim_req   := COALESCE(v_user_ovr.monthly_request_limit, p_default_monthly_req, v_plan_def.monthly_request_limit);
  v_mon_lim_usd   := COALESCE(v_user_ovr.monthly_spend_limit_usd, v_plan_def.monthly_spend_limit_usd);
  v_hard_enabled  := COALESCE(v_user_ovr.hard_limit_enabled, v_plan_def.hard_limit_enabled, true);

  v_proj_d_req := v_daily_cnt.confirmed_requests + v_daily_cnt.reserved_requests + 1;
  v_proj_m_req := v_mon_cnt.confirmed_requests + v_mon_cnt.reserved_requests + 1;
  v_proj_d_tok := v_daily_cnt.confirmed_tokens + v_daily_cnt.reserved_tokens + GREATEST(0, COALESCE(p_estimated_tokens, 0));
  v_proj_m_tok := v_mon_cnt.confirmed_tokens + v_mon_cnt.reserved_tokens + GREATEST(0, COALESCE(p_estimated_tokens, 0));
  v_proj_m_usd := v_mon_cnt.confirmed_cost_usd + v_mon_cnt.reserved_cost_usd + GREATEST(0, COALESCE(p_estimated_cost_usd, 0));

  IF v_hard_enabled AND NOT p_skip_hard_limits THEN
    IF v_mon_lim_req IS NOT NULL AND v_proj_m_req > v_mon_lim_req THEN
      RETURN jsonb_build_object(
        'allowed', false,
        'reason_code', 'MONTHLY_REQUEST_LIMIT_EXCEEDED',
        'limit', v_mon_lim_req,
        'used', v_mon_cnt.confirmed_requests + v_mon_cnt.reserved_requests
      );
    END IF;
    IF v_daily_lim_req IS NOT NULL AND v_proj_d_req > v_daily_lim_req THEN
      RETURN jsonb_build_object(
        'allowed', false,
        'reason_code', 'DAILY_REQUEST_LIMIT_EXCEEDED',
        'limit', v_daily_lim_req,
        'used', v_daily_cnt.confirmed_requests + v_daily_cnt.reserved_requests
      );
    END IF;
    IF v_mon_lim_tok IS NOT NULL AND v_proj_m_tok > v_mon_lim_tok THEN
      RETURN jsonb_build_object(
        'allowed', false,
        'reason_code', 'MONTHLY_TOKEN_LIMIT_EXCEEDED',
        'limit', v_mon_lim_tok,
        'used', v_mon_cnt.confirmed_tokens + v_mon_cnt.reserved_tokens
      );
    END IF;
    IF v_daily_lim_tok IS NOT NULL AND v_proj_d_tok > v_daily_lim_tok THEN
      RETURN jsonb_build_object(
        'allowed', false,
        'reason_code', 'DAILY_TOKEN_LIMIT_EXCEEDED',
        'limit', v_daily_lim_tok,
        'used', v_daily_cnt.confirmed_tokens + v_daily_cnt.reserved_tokens
      );
    END IF;
    IF v_mon_lim_usd IS NOT NULL AND v_proj_m_usd > v_mon_lim_usd THEN
      RETURN jsonb_build_object(
        'allowed', false,
        'reason_code', 'MONTHLY_SPEND_LIMIT_EXCEEDED',
        'limit', v_mon_lim_usd,
        'used', v_mon_cnt.confirmed_cost_usd + v_mon_cnt.reserved_cost_usd
      );
    END IF;
  END IF;

  INSERT INTO public.ai_limit_reservations (
    request_id, user_id, feature, daily_key, monthly_key,
    reserved_requests, reserved_tokens, reserved_cost_usd
  ) VALUES (
    p_request_id, p_user_id, p_feature, p_daily_key, p_monthly_key,
    1, GREATEST(0, COALESCE(p_estimated_tokens, 0)), GREATEST(0, COALESCE(p_estimated_cost_usd, 0))
  ) RETURNING reservation_id INTO v_res_id;

  UPDATE public.ai_usage_period_counters
  SET reserved_requests = reserved_requests + 1,
      reserved_tokens   = reserved_tokens + GREATEST(0, COALESCE(p_estimated_tokens, 0)),
      reserved_cost_usd = reserved_cost_usd + GREATEST(0, COALESCE(p_estimated_cost_usd, 0)),
      updated_at        = pg_catalog.now()
  WHERE user_id = p_user_id
    AND ((period_type = 'daily' AND period_key = p_daily_key)
      OR (period_type = 'monthly' AND period_key = p_monthly_key));

  RETURN jsonb_build_object(
    'allowed', true,
    'reservation_id', v_res_id,
    'daily_used_requests', v_daily_cnt.confirmed_requests,
    'monthly_used_requests', v_mon_cnt.confirmed_requests,
    'daily_limit_tokens', v_daily_lim_tok,
    'monthly_limit_tokens', v_mon_lim_tok,
    'daily_limit_requests', v_daily_lim_req,
    'monthly_limit_requests', v_mon_lim_req,
    'monthly_limit_usd', v_mon_lim_usd
  );
END;
$$;

CREATE OR REPLACE FUNCTION public.reconcile_ai_usage(
  p_reservation_id    uuid,
  p_user_id           uuid,
  p_daily_key         text,
  p_monthly_key       text,
  p_actual_tokens     bigint DEFAULT 0,
  p_actual_cost_usd   numeric DEFAULT 0,
  p_count_request     boolean DEFAULT true,
  p_sync_ask_counter  boolean DEFAULT false,
  p_tier              text DEFAULT 'free'
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_res        record;
  v_mon_cnt    record;
  v_daily_cnt  record;
  v_req_inc    integer := CASE WHEN p_count_request THEN 1 ELSE 0 END;
BEGIN
  IF p_reservation_id IS NOT NULL THEN
    SELECT * INTO v_res
    FROM public.ai_limit_reservations
    WHERE reservation_id = p_reservation_id
    FOR UPDATE;

    IF FOUND AND v_res.status = 'active' THEN
      UPDATE public.ai_limit_reservations
      SET status = CASE WHEN p_count_request THEN 'reconciled' ELSE 'released' END,
          reconciled_at = pg_catalog.now()
      WHERE reservation_id = p_reservation_id;

      UPDATE public.ai_usage_period_counters
      SET reserved_requests  = GREATEST(0, reserved_requests - v_res.reserved_requests),
          reserved_tokens    = GREATEST(0, reserved_tokens - v_res.reserved_tokens),
          reserved_cost_usd  = GREATEST(0, reserved_cost_usd - v_res.reserved_cost_usd),
          confirmed_requests = confirmed_requests + v_req_inc,
          confirmed_tokens   = confirmed_tokens + GREATEST(0, COALESCE(p_actual_tokens, 0)),
          confirmed_cost_usd = confirmed_cost_usd + GREATEST(0, COALESCE(p_actual_cost_usd, 0)),
          updated_at         = pg_catalog.now()
      WHERE user_id = v_res.user_id
        AND ((period_type = 'daily' AND period_key = v_res.daily_key)
          OR (period_type = 'monthly' AND period_key = v_res.monthly_key));
    END IF;
  ELSIF p_user_id IS NOT NULL THEN
    -- Background tasks without pre-flight reservation commit directly
    INSERT INTO public.ai_usage_period_counters (user_id, period_type, period_key)
    VALUES (p_user_id, 'daily', p_daily_key),
           (p_user_id, 'monthly', p_monthly_key)
    ON CONFLICT (user_id, period_type, period_key) DO NOTHING;

    UPDATE public.ai_usage_period_counters
    SET confirmed_requests = confirmed_requests + v_req_inc,
        confirmed_tokens   = confirmed_tokens + GREATEST(0, COALESCE(p_actual_tokens, 0)),
        confirmed_cost_usd = confirmed_cost_usd + GREATEST(0, COALESCE(p_actual_cost_usd, 0)),
        updated_at         = pg_catalog.now()
    WHERE user_id = p_user_id
      AND ((period_type = 'daily' AND period_key = p_daily_key)
        OR (period_type = 'monthly' AND period_key = p_monthly_key));
  END IF;

  IF p_user_id IS NOT NULL THEN
    SELECT * INTO v_mon_cnt
    FROM public.ai_usage_period_counters
    WHERE user_id = p_user_id AND period_type = 'monthly' AND period_key = p_monthly_key;

    SELECT * INTO v_daily_cnt
    FROM public.ai_usage_period_counters
    WHERE user_id = p_user_id AND period_type = 'daily' AND period_key = p_daily_key;

    IF p_sync_ask_counter THEN
      INSERT INTO public.user_subscriptions (user_id, tier, ai_usage_month, ai_usage_count, updated_at)
      VALUES (p_user_id, COALESCE(NULLIF(p_tier, ''), 'free'), p_monthly_key, 1, pg_catalog.now())
      ON CONFLICT (user_id) DO UPDATE SET
        ai_usage_count = CASE
          WHEN public.user_subscriptions.ai_usage_month = p_monthly_key
            THEN public.user_subscriptions.ai_usage_count + 1
          ELSE 1
        END,
        ai_usage_month = p_monthly_key,
        updated_at = pg_catalog.now();
    END IF;
  END IF;

  RETURN jsonb_build_object(
    'monthly_confirmed_requests', COALESCE(v_mon_cnt.confirmed_requests, 0),
    'monthly_confirmed_tokens', COALESCE(v_mon_cnt.confirmed_tokens, 0),
    'monthly_confirmed_cost_usd', COALESCE(v_mon_cnt.confirmed_cost_usd, 0),
    'daily_confirmed_requests', COALESCE(v_daily_cnt.confirmed_requests, 0),
    'daily_confirmed_tokens', COALESCE(v_daily_cnt.confirmed_tokens, 0),
    'daily_confirmed_cost_usd', COALESCE(v_daily_cnt.confirmed_cost_usd, 0)
  );
END;
$$;

CREATE OR REPLACE FUNCTION public.record_ai_usage_event_and_rollup(
  p_request_id          uuid,
  p_attempt_number      integer,
  p_user_id             uuid,
  p_document_id         uuid,
  p_billing_tier        text,
  p_provider            text,
  p_requested_model     text,
  p_actual_model        text,
  p_feature             text,
  p_operation_type      text,
  p_trigger_source      text,
  p_is_fallback         boolean,
  p_is_byok             boolean,
  p_request_status      text,
  p_input_tokens        bigint,
  p_output_tokens       bigint,
  p_thinking_tokens     bigint,
  p_cached_tokens       bigint,
  p_tool_use_tokens     bigint,
  p_embedding_tokens    bigint,
  p_total_tokens        bigint,
  p_audio_seconds       numeric,
  p_tts_characters      integer,
  p_token_accuracy      text,
  p_pricing_version_id  uuid,
  p_pricing_version     text,
  p_estimated_cost_usd  numeric,
  p_fx_rate_usd_to_inr  numeric,
  p_fx_rate_recorded_at timestamptz,
  p_estimated_cost_inr  numeric,
  p_cost_status         text,
  p_duration_ms         integer,
  p_http_status         integer,
  p_error_code          text,
  p_error_summary       text,
  p_usage_date          date
)
RETURNS uuid
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_event_id   uuid;
  v_prev       record;
  v_bucket_uid uuid := COALESCE(p_user_id, '00000000-0000-0000-0000-000000000000'::uuid);
  v_tier_safe  text := COALESCE(NULLIF(p_billing_tier, ''), 'free');
  v_is_settled boolean := p_request_status IN ('completed', 'failed', 'cancelled');
BEGIN
  SELECT id, request_status INTO v_prev
  FROM public.ai_usage_events
  WHERE request_id = p_request_id AND attempt_number = p_attempt_number;

  IF NOT FOUND THEN
    INSERT INTO public.ai_usage_events (
      request_id, attempt_number, user_id, document_id, billing_tier, provider,
      requested_model, actual_model, feature, operation_type, trigger_source,
      is_fallback, is_byok, request_status, input_tokens, output_tokens,
      thinking_tokens, cached_tokens, tool_use_tokens, embedding_tokens,
      total_tokens, audio_seconds, tts_characters, token_accuracy,
      pricing_version_id, pricing_version, estimated_cost_usd,
      fx_rate_usd_to_inr, fx_rate_recorded_at, estimated_cost_inr,
      cost_status, duration_ms, http_status, error_code, error_summary, completed_at
    ) VALUES (
      p_request_id, p_attempt_number, p_user_id, p_document_id, v_tier_safe, p_provider,
      p_requested_model, p_actual_model, p_feature, p_operation_type, p_trigger_source,
      COALESCE(p_is_fallback, false), COALESCE(p_is_byok, false), p_request_status,
      p_input_tokens, p_output_tokens, p_thinking_tokens, p_cached_tokens,
      p_tool_use_tokens, p_embedding_tokens, p_total_tokens, p_audio_seconds,
      p_tts_characters, COALESCE(p_token_accuracy, 'provider_reported'),
      p_pricing_version_id, p_pricing_version, p_estimated_cost_usd,
      p_fx_rate_usd_to_inr, p_fx_rate_recorded_at, p_estimated_cost_inr,
      COALESCE(p_cost_status, 'estimated'), p_duration_ms, p_http_status,
      p_error_code, p_error_summary,
      CASE WHEN v_is_settled THEN pg_catalog.now() ELSE NULL END
    )
    RETURNING id INTO v_event_id;
  ELSIF v_prev.request_status = 'active' THEN
    UPDATE public.ai_usage_events SET
      actual_model        = p_actual_model,
      is_fallback         = COALESCE(p_is_fallback, is_fallback),
      request_status      = p_request_status,
      input_tokens        = p_input_tokens,
      output_tokens       = p_output_tokens,
      thinking_tokens     = p_thinking_tokens,
      cached_tokens       = p_cached_tokens,
      tool_use_tokens     = p_tool_use_tokens,
      embedding_tokens    = p_embedding_tokens,
      total_tokens        = p_total_tokens,
      audio_seconds       = p_audio_seconds,
      tts_characters      = p_tts_characters,
      token_accuracy      = COALESCE(p_token_accuracy, token_accuracy),
      pricing_version_id  = p_pricing_version_id,
      pricing_version     = p_pricing_version,
      estimated_cost_usd  = p_estimated_cost_usd,
      fx_rate_usd_to_inr  = p_fx_rate_usd_to_inr,
      fx_rate_recorded_at = p_fx_rate_recorded_at,
      estimated_cost_inr  = p_estimated_cost_inr,
      cost_status         = COALESCE(p_cost_status, cost_status),
      duration_ms         = p_duration_ms,
      http_status         = p_http_status,
      error_code          = p_error_code,
      error_summary       = p_error_summary,
      completed_at        = CASE WHEN v_is_settled THEN pg_catalog.now() ELSE NULL END
    WHERE id = v_prev.id
    RETURNING id INTO v_event_id;
  ELSE
    -- Duplicate attempt delivery after already settled: return existing id without double-counting
    RETURN v_prev.id;
  END IF;

  -- Accumulate rollup ONLY when settling into terminal state for the first time
  IF v_is_settled THEN
    INSERT INTO public.ai_usage_daily_rollups (
      usage_date, user_id, user_bucket_key, billing_tier, provider, actual_model, feature,
      request_count, success_count, failed_count, quota_error_count, server_error_count,
      retry_count, fallback_count, input_tokens, output_tokens, thinking_tokens,
      cached_tokens, tool_use_tokens, embedding_tokens, total_tokens,
      audio_seconds, tts_characters, estimated_cost_usd, estimated_cost_inr,
      total_duration_ms, latency_samples, updated_at
    ) VALUES (
      COALESCE(p_usage_date, (pg_catalog.now() AT TIME ZONE 'UTC')::date),
      p_user_id, v_bucket_uid, v_tier_safe, p_provider, p_actual_model, p_feature,
      1,
      CASE WHEN p_request_status = 'completed' THEN 1 ELSE 0 END,
      CASE WHEN p_request_status = 'failed' THEN 1 ELSE 0 END,
      CASE WHEN p_http_status = 429 OR p_error_code ILIKE '%QUOTA%' THEN 1 ELSE 0 END,
      CASE WHEN p_http_status >= 500 THEN 1 ELSE 0 END,
      CASE WHEN p_attempt_number > 1 THEN 1 ELSE 0 END,
      CASE WHEN COALESCE(p_is_fallback, false) THEN 1 ELSE 0 END,
      COALESCE(p_input_tokens, 0),
      COALESCE(p_output_tokens, 0),
      COALESCE(p_thinking_tokens, 0),
      COALESCE(p_cached_tokens, 0),
      COALESCE(p_tool_use_tokens, 0),
      COALESCE(p_embedding_tokens, 0),
      COALESCE(p_total_tokens, 0),
      COALESCE(p_audio_seconds, 0),
      COALESCE(p_tts_characters, 0),
      COALESCE(p_estimated_cost_usd, 0),
      COALESCE(p_estimated_cost_inr, 0),
      COALESCE(p_duration_ms, 0),
      CASE WHEN p_duration_ms IS NOT NULL THEN 1 ELSE 0 END,
      pg_catalog.now()
    )
    ON CONFLICT (usage_date, user_bucket_key, billing_tier, provider, actual_model, feature)
    DO UPDATE SET
      request_count      = public.ai_usage_daily_rollups.request_count + 1,
      success_count      = public.ai_usage_daily_rollups.success_count + CASE WHEN p_request_status = 'completed' THEN 1 ELSE 0 END,
      failed_count       = public.ai_usage_daily_rollups.failed_count + CASE WHEN p_request_status = 'failed' THEN 1 ELSE 0 END,
      quota_error_count  = public.ai_usage_daily_rollups.quota_error_count + CASE WHEN p_http_status = 429 OR p_error_code ILIKE '%QUOTA%' THEN 1 ELSE 0 END,
      server_error_count = public.ai_usage_daily_rollups.server_error_count + CASE WHEN p_http_status >= 500 THEN 1 ELSE 0 END,
      retry_count        = public.ai_usage_daily_rollups.retry_count + CASE WHEN p_attempt_number > 1 THEN 1 ELSE 0 END,
      fallback_count     = public.ai_usage_daily_rollups.fallback_count + CASE WHEN COALESCE(p_is_fallback, false) THEN 1 ELSE 0 END,
      input_tokens       = public.ai_usage_daily_rollups.input_tokens + COALESCE(p_input_tokens, 0),
      output_tokens      = public.ai_usage_daily_rollups.output_tokens + COALESCE(p_output_tokens, 0),
      thinking_tokens    = public.ai_usage_daily_rollups.thinking_tokens + COALESCE(p_thinking_tokens, 0),
      cached_tokens      = public.ai_usage_daily_rollups.cached_tokens + COALESCE(p_cached_tokens, 0),
      tool_use_tokens    = public.ai_usage_daily_rollups.tool_use_tokens + COALESCE(p_tool_use_tokens, 0),
      embedding_tokens   = public.ai_usage_daily_rollups.embedding_tokens + COALESCE(p_embedding_tokens, 0),
      total_tokens       = public.ai_usage_daily_rollups.total_tokens + COALESCE(p_total_tokens, 0),
      audio_seconds      = public.ai_usage_daily_rollups.audio_seconds + COALESCE(p_audio_seconds, 0),
      tts_characters     = public.ai_usage_daily_rollups.tts_characters + COALESCE(p_tts_characters, 0),
      estimated_cost_usd = public.ai_usage_daily_rollups.estimated_cost_usd + COALESCE(p_estimated_cost_usd, 0),
      estimated_cost_inr = public.ai_usage_daily_rollups.estimated_cost_inr + COALESCE(p_estimated_cost_inr, 0),
      total_duration_ms  = public.ai_usage_daily_rollups.total_duration_ms + COALESCE(p_duration_ms, 0),
      latency_samples    = public.ai_usage_daily_rollups.latency_samples + CASE WHEN p_duration_ms IS NOT NULL THEN 1 ELSE 0 END,
      updated_at         = pg_catalog.now();
  END IF;

  RETURN v_event_id;
END;
$$;

REVOKE EXECUTE ON FUNCTION public.reserve_ai_quota FROM PUBLIC, anon, authenticated;
REVOKE EXECUTE ON FUNCTION public.reconcile_ai_usage FROM PUBLIC, anon, authenticated;
REVOKE EXECUTE ON FUNCTION public.record_ai_usage_event_and_rollup FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.reserve_ai_quota TO service_role;
GRANT EXECUTE ON FUNCTION public.reconcile_ai_usage TO service_role;
GRANT EXECUTE ON FUNCTION public.record_ai_usage_event_and_rollup TO service_role;

-- 10. INITIAL SEED DATA (Versioned Reference Pricing, FX Rate, Plan Defaults, Global Alert Rules)
INSERT INTO public.ai_fx_rates (base_currency, quote_currency, rate, source, is_active, updated_by)
SELECT 'USD', 'INR', 86.500000, 'Initial Reference Rate (Update from Admin Financial Config)', true, 'migration_19'
WHERE NOT EXISTS (
  SELECT 1 FROM public.ai_fx_rates WHERE base_currency = 'USD' AND quote_currency = 'INR' AND is_active = true
);

INSERT INTO public.ai_plan_default_limits (
  tier, daily_token_limit, monthly_token_limit, daily_request_limit, monthly_request_limit,
  monthly_spend_limit_usd, warning_thresholds, hard_limit_enabled, updated_by
) VALUES
  ('free',  0,         0,           0,   0,    0.0000, ARRAY[75, 90, 100], true, 'migration_19'),
  ('pro',   1500000,   15000000,    100, 500,  5.0000, ARRAY[75, 90, 100], true, 'migration_19'),
  ('elite', 10000000,  100000000,   500, 2500, 20.0000, ARRAY[75, 90, 100], true, 'migration_19')
ON CONFLICT (tier) DO NOTHING;

INSERT INTO public.ai_alert_configs (id, updated_by)
VALUES ('global', 'migration_19')
ON CONFLICT (id) DO NOTHING;

-- Editable initial pricing versions (historical events snapshot exact pricing_version_id)
INSERT INTO public.ai_model_pricing (
  provider, model_id, billing_tier,
  input_price_per_1m_usd, output_price_per_1m_usd, thinking_price_per_1m_usd,
  cached_input_price_per_1m_usd, embedding_price_per_1m_usd, tool_unit_type, tool_unit_price_usd,
  pricing_source, pricing_version, is_active, notes, created_by
) VALUES
  ('gemini', 'gemini-flash-lite-latest', 'paid', 0.10, 0.40, 0.40, 0.025, 0, NULL, 0, 'Reference Estimate (Gemini Flash-Lite)', 'v1-ref-2026', true, 'Editable baseline rate in USD / 1M tokens', 'migration_19'),
  ('gemini', 'gemini-3.5-flash-lite',    'paid', 0.10, 0.40, 0.40, 0.025, 0, NULL, 0, 'Reference Estimate (Gemini 3.5 Flash-Lite)', 'v1-ref-2026', true, 'Editable baseline rate in USD / 1M tokens', 'migration_19'),
  ('gemini', 'gemini-3.1-flash-lite',    'paid', 0.10, 0.40, 0.40, 0.025, 0, NULL, 0, 'Reference Estimate (Gemini 3.1 Flash-Lite)', 'v1-ref-2026', true, 'Editable baseline rate in USD / 1M tokens', 'migration_19'),
  ('gemini', 'gemini-flash-latest',      'paid', 0.30, 2.50, 2.50, 0.075, 0, NULL, 0, 'Reference Estimate (Gemini Flash)', 'v1-ref-2026', true, 'Editable baseline rate in USD / 1M tokens', 'migration_19'),
  ('gemini', 'gemini-3.8-flash',         'paid', 0.30, 2.50, 2.50, 0.075, 0, NULL, 0, 'Reference Estimate (Gemini 3.8 Flash)', 'v1-ref-2026', true, 'Editable baseline rate in USD / 1M tokens', 'migration_19'),
  ('gemini', 'gemini-embedding-2',       'paid', 0,    0,    0,    0,     0.15, NULL, 0, 'Reference Estimate (Gemini Embedding)', 'v1-ref-2026', true, 'Editable baseline rate when token usage is reported', 'migration_19'),
  ('gemini', 'gemini-embedding-2-preview','paid',0,    0,    0,    0,     0.15, NULL, 0, 'Reference Estimate (Gemini Embedding Preview)', 'v1-ref-2026', true, 'Editable baseline rate when token usage is reported', 'migration_19'),
  ('nvidia', 'nvidia/nemotron-3.5-lightning-30b-a3b', 'paid', 0.15, 0.60, 0.60, 0.04, 0, NULL, 0, 'Reference Estimate (NVIDIA NIM Self-Check)', 'v1-ref-2026', true, 'Update to match NVIDIA NIM billing/credits rate', 'migration_19'),
  ('nvidia', 'nvidia/nemotron-3.5-super-vl-120b-a12b','paid', 0.40, 1.60, 1.60, 0.10, 0, NULL, 0, 'Reference Estimate (NVIDIA NIM Self-Check)', 'v1-ref-2026', true, 'Update to match NVIDIA NIM billing/credits rate', 'migration_19'),
  ('nvidia', 'nvidia/nemotron-3-ultra-550b-a55b',     'paid', 0.90, 3.60, 3.60, 0.22, 0, NULL, 0, 'Reference Estimate (NVIDIA NIM Self-Check)', 'v1-ref-2026', true, 'Update to match NVIDIA NIM billing/credits rate', 'migration_19'),
  ('nvidia', 'nvidia/nemotron-3.5-bolt-e4b',          'paid', 0.08, 0.30, 0.30, 0.02, 0, NULL, 0, 'Reference Estimate (NVIDIA NIM Self-Check)', 'v1-ref-2026', true, 'Update to match NVIDIA NIM billing/credits rate', 'migration_19'),
  ('nvidia', 'nvidia/nemotron-3.5-embed-1b',          'paid', 0,    0,    0,    0,    0.05, NULL, 0, 'Reference Estimate (NVIDIA NIM Embed 1B)', 'v1-ref-2026', true, 'Update to match NVIDIA NIM billing/credits rate', 'migration_19'),
  ('deepgram', 'nova-3',           'paid', 0, 0, 0, 0, 0, 'audio_second', 0.000072, 'Reference Estimate (Deepgram Nova STT / sec)', 'v1-ref-2026', true, 'Update per Deepgram plan (~$0.0043/min)', 'migration_19'),
  ('deepgram', 'aura-asteria-en',  'paid', 0, 0, 0, 0, 0, 'tts_char',     0.000015, 'Reference Estimate (Deepgram Aura TTS / char)', 'v1-ref-2026', true, 'Update per Deepgram TTS plan (~$0.015 / 1K chars)', 'migration_19')
ON CONFLICT DO NOTHING;
