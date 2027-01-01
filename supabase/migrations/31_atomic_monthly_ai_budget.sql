-- Migration 31: Atomic Monthly AI Spending Ledger & Reservation RPCs
-- Strictly enforces FileMind's ₹200/month ceiling (₹180 app hard stop, ₹20 billing reserve)
-- using row-level locking (FOR UPDATE) so concurrent users, uploads, retries, fallbacks,
-- and background workers can never collectively over-reserve or exceed the monthly cap.

CREATE TABLE IF NOT EXISTS public.ai_monthly_budget_ledger (
  month_key TEXT PRIMARY KEY, -- UTC 'YYYY-MM'
  limit_inr NUMERIC(12, 4) NOT NULL DEFAULT 180.0000,
  confirmed_inr NUMERIC(12, 4) NOT NULL DEFAULT 0.0000,
  reserved_inr NUMERIC(12, 4) NOT NULL DEFAULT 0.0000,
  request_count INTEGER NOT NULL DEFAULT 0,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS public.ai_budget_reservations (
  reservation_id TEXT PRIMARY KEY,
  month_key TEXT NOT NULL REFERENCES public.ai_monthly_budget_ledger(month_key) ON DELETE CASCADE,
  user_id UUID NULL,
  document_id UUID NULL,
  provider TEXT NOT NULL,
  model TEXT NOT NULL,
  operation TEXT NOT NULL,
  estimated_inr NUMERIC(12, 6) NOT NULL CHECK (estimated_inr >= 0),
  actual_inr NUMERIC(12, 6) NULL CHECK (actual_inr IS NULL OR actual_inr >= 0),
  status TEXT NOT NULL DEFAULT 'reserved' CHECK (status IN ('reserved', 'reconciled', 'released')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  settled_at TIMESTAMPTZ NULL
);

CREATE INDEX IF NOT EXISTS idx_ai_budget_reservations_month_status
  ON public.ai_budget_reservations (month_key, status);

ALTER TABLE public.ai_monthly_budget_ledger ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.ai_budget_reservations ENABLE ROW LEVEL SECURITY;

REVOKE ALL ON public.ai_monthly_budget_ledger FROM anon, authenticated;
REVOKE ALL ON public.ai_budget_reservations FROM anon, authenticated;

-- Atomic reservation: locks the month row FOR UPDATE before checking confirmed + reserved + estimated <= limit.
-- Idempotent by reservation_id.
CREATE OR REPLACE FUNCTION public.reserve_monthly_ai_budget(
  p_reservation_id TEXT,
  p_month_key TEXT,
  p_provider TEXT,
  p_model TEXT,
  p_operation TEXT,
  p_estimated_inr NUMERIC,
  p_limit_inr NUMERIC DEFAULT 180.0000,
  p_user_id UUID DEFAULT NULL,
  p_document_id UUID DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_ledger public.ai_monthly_budget_ledger%ROWTYPE;
  v_existing public.ai_budget_reservations%ROWTYPE;
  v_est NUMERIC(12, 6) := GREATEST(0, COALESCE(p_estimated_inr, 0));
  v_limit NUMERIC(12, 4) := GREATEST(0, COALESCE(p_limit_inr, 180.0000));
  v_projected NUMERIC(12, 6);
BEGIN
  -- Ensure ledger row exists for this UTC month
  INSERT INTO public.ai_monthly_budget_ledger (month_key, limit_inr)
  VALUES (p_month_key, v_limit)
  ON CONFLICT (month_key) DO NOTHING;

  -- Lock the month ledger row exclusively for this transaction
  SELECT * INTO v_ledger
  FROM public.ai_monthly_budget_ledger
  WHERE month_key = p_month_key
  FOR UPDATE;

  -- Idempotency: if reservation_id already exists, return its state without double-reserving
  SELECT * INTO v_existing
  FROM public.ai_budget_reservations
  WHERE reservation_id = p_reservation_id;

  IF FOUND THEN
    RETURN jsonb_build_object(
      'allowed', v_existing.status IN ('reserved', 'reconciled'),
      'duplicate', true,
      'month_key', v_ledger.month_key,
      'limit_inr', v_limit,
      'confirmed_inr', v_ledger.confirmed_inr,
      'reserved_inr', v_ledger.reserved_inr,
      'remaining_inr', GREATEST(0, v_limit - (v_ledger.confirmed_inr + v_ledger.reserved_inr))
    );
  END IF;

  v_projected := v_ledger.confirmed_inr + v_ledger.reserved_inr + v_est;

  IF v_projected > v_limit THEN
    RETURN jsonb_build_object(
      'allowed', false,
      'reason', 'MONTHLY_BUDGET_REACHED',
      'month_key', v_ledger.month_key,
      'limit_inr', v_limit,
      'confirmed_inr', v_ledger.confirmed_inr,
      'reserved_inr', v_ledger.reserved_inr,
      'remaining_inr', GREATEST(0, v_limit - (v_ledger.confirmed_inr + v_ledger.reserved_inr)),
      'estimated_inr', v_est
    );
  END IF;

  INSERT INTO public.ai_budget_reservations (
    reservation_id, month_key, user_id, document_id, provider, model, operation, estimated_inr, status
  ) VALUES (
    p_reservation_id, p_month_key, p_user_id, p_document_id, p_provider, p_model, p_operation, v_est, 'reserved'
  );

  UPDATE public.ai_monthly_budget_ledger
  SET reserved_inr = reserved_inr + v_est,
      limit_inr = v_limit,
      request_count = request_count + 1,
      updated_at = now()
  WHERE month_key = p_month_key;

  RETURN jsonb_build_object(
    'allowed', true,
    'reason', 'OK',
    'month_key', v_ledger.month_key,
    'limit_inr', v_limit,
    'confirmed_inr', v_ledger.confirmed_inr,
    'reserved_inr', v_ledger.reserved_inr + v_est,
    'remaining_inr', GREATEST(0, v_limit - v_projected),
    'estimated_inr', v_est
  );
END;
$$;

-- Atomic & idempotent reconciliation / release
CREATE OR REPLACE FUNCTION public.reconcile_monthly_ai_budget(
  p_reservation_id TEXT,
  p_actual_inr NUMERIC DEFAULT 0,
  p_release_only BOOLEAN DEFAULT FALSE
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_res public.ai_budget_reservations%ROWTYPE;
  v_actual NUMERIC(12, 6) := CASE WHEN p_release_only THEN 0 ELSE GREATEST(0, COALESCE(p_actual_inr, 0)) END;
BEGIN
  SELECT * INTO v_res
  FROM public.ai_budget_reservations
  WHERE reservation_id = p_reservation_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RETURN jsonb_build_object('ok', false, 'reason', 'NOT_FOUND');
  END IF;

  IF v_res.status <> 'reserved' THEN
    RETURN jsonb_build_object('ok', true, 'duplicate', true, 'status', v_res.status);
  END IF;

  -- Lock ledger row
  PERFORM 1 FROM public.ai_monthly_budget_ledger WHERE month_key = v_res.month_key FOR UPDATE;

  UPDATE public.ai_budget_reservations
  SET actual_inr = v_actual,
      status = CASE WHEN p_release_only THEN 'released' ELSE 'reconciled' END,
      settled_at = now()
  WHERE reservation_id = p_reservation_id;

  UPDATE public.ai_monthly_budget_ledger
  SET reserved_inr = GREATEST(0, reserved_inr - v_res.estimated_inr),
      confirmed_inr = confirmed_inr + v_actual,
      updated_at = now()
  WHERE month_key = v_res.month_key;

  RETURN jsonb_build_object(
    'ok', true,
    'status', CASE WHEN p_release_only THEN 'released' ELSE 'reconciled' END,
    'estimated_inr', v_res.estimated_inr,
    'actual_inr', v_actual
  );
END;
$$;

REVOKE EXECUTE ON FUNCTION public.reserve_monthly_ai_budget(TEXT, TEXT, TEXT, TEXT, TEXT, NUMERIC, NUMERIC, UUID, UUID) FROM PUBLIC, anon, authenticated;
REVOKE EXECUTE ON FUNCTION public.reconcile_monthly_ai_budget(TEXT, NUMERIC, BOOLEAN) FROM PUBLIC, anon, authenticated;
