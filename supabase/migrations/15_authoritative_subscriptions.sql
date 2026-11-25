-- ============================================================================
-- Migration: 15_authoritative_subscriptions.sql
-- Description: Authoritative server-controlled subscription and verified
--              payment ledgers with strict Row Level Security.
--              Clients can only read their own rows; all writes require service_role.
-- ============================================================================

CREATE TABLE IF NOT EXISTS public.user_subscriptions (
  user_id                  uuid PRIMARY KEY REFERENCES auth.users(id) ON DELETE CASCADE,
  tier                     text NOT NULL DEFAULT 'free' CHECK (tier IN ('free', 'pro', 'elite')),
  source                   text NOT NULL DEFAULT 'free' CHECK (source IN ('free', 'razorpay', 'admin_grant', 'migration')),
  additional_storage_bytes bigint NOT NULL DEFAULT 0 CHECK (additional_storage_bytes >= 0),
  activated_at             timestamptz,
  expires_at               timestamptz,
  ai_usage_month           text,
  ai_usage_count           integer NOT NULL DEFAULT 0 CHECK (ai_usage_count >= 0),
  updated_at               timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_user_subscriptions_tier ON public.user_subscriptions(tier);
CREATE INDEX IF NOT EXISTS idx_user_subscriptions_expires_at ON public.user_subscriptions(expires_at);

ALTER TABLE public.user_subscriptions ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "user_subscriptions_select_own" ON public.user_subscriptions;
CREATE POLICY "user_subscriptions_select_own"
  ON public.user_subscriptions FOR SELECT
  USING (auth.uid() = user_id);

-- No INSERT / UPDATE / DELETE policies for anon or authenticated: service_role only.
REVOKE ALL ON public.user_subscriptions FROM anon;
GRANT SELECT ON public.user_subscriptions TO authenticated;
GRANT ALL ON public.user_subscriptions TO service_role;

CREATE TABLE IF NOT EXISTS public.verified_payments (
  id                  uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id             uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  razorpay_order_id   text NOT NULL,
  razorpay_payment_id text NOT NULL UNIQUE,
  item_type           text NOT NULL CHECK (item_type IN ('subscription', 'storage_pack')),
  plan_tier           text CHECK (plan_tier IN ('pro', 'elite')),
  pack_id             text,
  amount_paise        integer NOT NULL CHECK (amount_paise > 0),
  currency            text NOT NULL DEFAULT 'INR',
  status              text NOT NULL,
  verified_at         timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_verified_payments_user_id ON public.verified_payments(user_id);
CREATE INDEX IF NOT EXISTS idx_verified_payments_order_id ON public.verified_payments(razorpay_order_id);

ALTER TABLE public.verified_payments ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "verified_payments_select_own" ON public.verified_payments;
CREATE POLICY "verified_payments_select_own"
  ON public.verified_payments FOR SELECT
  USING (auth.uid() = user_id);

REVOKE ALL ON public.verified_payments FROM anon;
GRANT SELECT ON public.verified_payments TO authenticated;
GRANT ALL ON public.verified_payments TO service_role;
