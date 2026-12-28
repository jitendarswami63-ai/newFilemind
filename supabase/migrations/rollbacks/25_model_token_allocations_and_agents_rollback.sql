-- ============================================================
-- Rollback Migration 25: Model-Wise Token Allocations
-- ============================================================

BEGIN;

DROP TABLE IF EXISTS public.ai_model_allocations;

COMMIT;

NOTIFY pgrst, 'reload schema';
