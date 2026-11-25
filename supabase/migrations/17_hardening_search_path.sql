-- ============================================================================
-- Migration: 17_hardening_search_path.sql
-- Description: Ensures trigger helper public.set_updated_at() enforces
--              SET search_path = '' to satisfy Supabase Security Advisor checks.
-- ============================================================================

CREATE OR REPLACE FUNCTION public.set_updated_at()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = ''
AS $$
BEGIN
  NEW.updated_at = pg_catalog.now();
  RETURN NEW;
END;
$$;
