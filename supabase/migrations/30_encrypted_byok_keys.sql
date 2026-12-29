CREATE TABLE IF NOT EXISTS public.user_byok_keys (
  user_id      uuid PRIMARY KEY REFERENCES auth.users(id) ON DELETE CASCADE,
  provider     text NOT NULL DEFAULT 'gemini' CHECK (provider IN ('gemini')),
  ciphertext   text NOT NULL,
  iv           text NOT NULL,
  auth_tag     text NOT NULL,
  key_version  integer NOT NULL DEFAULT 1 CHECK (key_version >= 1),
  key_hint     text NOT NULL,
  created_at   timestamptz NOT NULL DEFAULT now(),
  updated_at   timestamptz NOT NULL DEFAULT now()
);

ALTER TABLE public.user_byok_keys ENABLE ROW LEVEL SECURITY;

REVOKE ALL ON public.user_byok_keys FROM PUBLIC;
REVOKE ALL ON public.user_byok_keys FROM anon;
REVOKE ALL ON public.user_byok_keys FROM authenticated;
GRANT ALL ON public.user_byok_keys TO service_role;
