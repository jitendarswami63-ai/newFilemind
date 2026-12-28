-- Migration 26: Allow ON DELETE SET NULL for document_id / user_id on settled ai_usage_events
-- Preserves full immutability of all accounting, token, cost, model, and status fields while
-- allowing users to delete documents (and accounts) without tripping trg_ai_usage_events_immutable.

CREATE OR REPLACE FUNCTION public.enforce_ai_usage_event_immutability()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
  IF OLD.request_status IN ('completed', 'failed', 'cancelled') THEN
    -- Allow FK ON DELETE SET NULL to clear document_id and/or user_id when no other column changes.
    IF (
      (NEW.document_id IS NULL OR NEW.document_id IS NOT DISTINCT FROM OLD.document_id)
      AND (NEW.user_id IS NULL OR NEW.user_id IS NOT DISTINCT FROM OLD.user_id)
      AND (to_jsonb(NEW) - 'document_id' - 'user_id') = (to_jsonb(OLD) - 'document_id' - 'user_id')
    ) THEN
      RETURN NEW;
    END IF;

    RAISE EXCEPTION 'Settled ai_usage_events records are immutable (id=%)', OLD.id;
  END IF;
  RETURN NEW;
END;
$$;
