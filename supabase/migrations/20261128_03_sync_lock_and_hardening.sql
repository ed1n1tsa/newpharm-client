-- Advisory lock helpers for 1C sync + profile role hardening notes.
-- DO NOT apply to Production from the agent — review and apply manually.

CREATE OR REPLACE FUNCTION public.try_onec_sync_lock()
RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  RETURN pg_try_advisory_lock(872314001);
END;
$$;

CREATE OR REPLACE FUNCTION public.release_onec_sync_lock()
RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  RETURN pg_advisory_unlock(872314001);
END;
$$;

REVOKE ALL ON FUNCTION public.try_onec_sync_lock() FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.release_onec_sync_lock() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.try_onec_sync_lock() TO service_role;
GRANT EXECUTE ON FUNCTION public.release_onec_sync_lock() TO service_role;

-- Harden profiles: clients must not self-elevate via direct UPDATE.
-- Review existing policies before applying; this is a template.
-- Example (adjust policy names to match production):
-- DROP POLICY IF EXISTS profiles_update_own ON public.profiles;
-- CREATE POLICY profiles_update_own ON public.profiles
--   FOR UPDATE TO authenticated
--   USING (auth.uid() = id)
--   WITH CHECK (
--     auth.uid() = id
--     AND role IS NOT DISTINCT FROM (SELECT role FROM public.profiles p WHERE p.id = auth.uid())
--   );

-- Ensure products.external_id_1c uniqueness for upserts
CREATE UNIQUE INDEX IF NOT EXISTS products_external_id_1c_uidx
  ON public.products (external_id_1c)
  WHERE external_id_1c IS NOT NULL;

-- Revoke dangerous RPC from anon/authenticated if present (service_role only)
DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM pg_proc p
    JOIN pg_namespace n ON n.oid = p.pronamespace
    WHERE n.nspname = 'public' AND p.proname = 'update_stocks_from_1c'
  ) THEN
    EXECUTE 'REVOKE ALL ON FUNCTION public.update_stocks_from_1c(jsonb) FROM PUBLIC, anon, authenticated';
    EXECUTE 'GRANT EXECUTE ON FUNCTION public.update_stocks_from_1c(jsonb) TO service_role';
  END IF;
EXCEPTION WHEN OTHERS THEN
  RAISE NOTICE 'update_stocks_from_1c revoke skipped: %', SQLERRM;
END $$;
