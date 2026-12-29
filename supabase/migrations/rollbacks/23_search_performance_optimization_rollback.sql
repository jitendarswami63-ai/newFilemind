-- ============================================================
-- Rollback Migration 23: Search Performance Optimization
-- ============================================================

BEGIN;

DROP FUNCTION IF EXISTS public.search_document_pages_lexical(text, integer, uuid, boolean);

DROP INDEX IF EXISTS public.documents_user_status_embed_idx;
DROP INDEX IF EXISTS public.documents_filename_trgm_idx;
DROP INDEX IF EXISTS public.document_chunks_content_trgm_idx;
DROP INDEX IF EXISTS public.document_pages_text_trgm_idx;
DROP INDEX IF EXISTS public.document_pages_doc_page_idx;
DROP INDEX IF EXISTS public.document_pages_fts_idx;

ALTER TABLE public.document_pages DROP COLUMN IF EXISTS fts_tokens;

COMMIT;

NOTIFY pgrst, 'reload schema';
