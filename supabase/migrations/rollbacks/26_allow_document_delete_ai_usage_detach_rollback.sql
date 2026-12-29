-- Rollback for Migration 26: Restore original strict immutability trigger function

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
