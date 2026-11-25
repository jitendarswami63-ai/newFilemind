-- ============================================================================
-- Migration: 16_secure_website_content_view.sql
-- Description: Prevents public/authenticated disclosure of unpublished CMS
--              drafts (`draft_content`) and admin emails (`updated_by`) by
--              enforcing PostgreSQL column-level privileges and exposing a
--              security_invoker view for published content only.
-- ============================================================================

DO $$
BEGIN
  IF to_regclass('public.website_content') IS NOT NULL THEN
    ALTER TABLE public.website_content ENABLE ROW LEVEL SECURITY;

    DROP POLICY IF EXISTS "website_content_public_read" ON public.website_content;
    CREATE POLICY "website_content_public_read" ON public.website_content
      FOR SELECT
      USING (true);

    REVOKE ALL ON public.website_content FROM PUBLIC, anon, authenticated;
    GRANT SELECT (id, published_content, published_at) ON public.website_content TO anon, authenticated;
    GRANT ALL ON public.website_content TO service_role;

    CREATE OR REPLACE VIEW public.published_website_content
    WITH (security_invoker = true) AS
    SELECT
      id,
      published_content,
      published_at
    FROM public.website_content;

    REVOKE ALL ON public.published_website_content FROM PUBLIC;
    GRANT SELECT ON public.published_website_content TO anon, authenticated, service_role;
  END IF;
END
$$;
