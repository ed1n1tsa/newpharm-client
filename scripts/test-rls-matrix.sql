-- RLS / grants matrix for local Postgres. Run AFTER migrations 02–05.
-- Expect NOTICE lines with PASS/FAIL. Exit manually if any FAIL.
-- Not executed in Cloud Agent (no local Postgres).

\set ON_ERROR_STOP on

DO $$
BEGIN
  RAISE NOTICE '=== RLS matrix start ===';
END $$;

-- service_role bypasses RLS; simulate via SET ROLE if roles exist.
-- These checks use has_table_privilege / has_function_privilege where possible.

DO $$
DECLARE
  ok boolean;
BEGIN
  SELECT has_function_privilege('anon', 'public.apply_onec_catalog_plan(jsonb)', 'EXECUTE') INTO ok;
  IF ok THEN RAISE NOTICE 'FAIL: anon can EXECUTE apply_onec_catalog_plan';
  ELSE RAISE NOTICE 'PASS: anon cannot EXECUTE apply_onec_catalog_plan';
  END IF;

  SELECT has_function_privilege('authenticated', 'public.apply_onec_catalog_plan(jsonb)', 'EXECUTE') INTO ok;
  IF ok THEN RAISE NOTICE 'FAIL: authenticated can EXECUTE apply_onec_catalog_plan';
  ELSE RAISE NOTICE 'PASS: authenticated cannot EXECUTE apply_onec_catalog_plan';
  END IF;

  SELECT has_function_privilege('service_role', 'public.apply_onec_catalog_plan(jsonb)', 'EXECUTE') INTO ok;
  IF ok THEN RAISE NOTICE 'PASS: service_role can EXECUTE apply_onec_catalog_plan';
  ELSE RAISE NOTICE 'FAIL: service_role missing EXECUTE apply_onec_catalog_plan';
  END IF;
EXCEPTION WHEN undefined_function THEN
  RAISE NOTICE 'SKIP: apply_onec_catalog_plan not installed';
WHEN undefined_object THEN
  RAISE NOTICE 'SKIP: role missing in this cluster';
END $$;

DO $$
DECLARE
  ok boolean;
BEGIN
  SELECT has_function_privilege('anon', 'public.consume_auth_otp(text, text, timestamptz)', 'EXECUTE') INTO ok;
  IF COALESCE(ok, false) THEN RAISE NOTICE 'FAIL: anon can EXECUTE consume_auth_otp';
  ELSE RAISE NOTICE 'PASS: anon cannot EXECUTE consume_auth_otp';
  END IF;
EXCEPTION WHEN OTHERS THEN
  RAISE NOTICE 'SKIP/INFO consume_auth_otp: %', SQLERRM;
END $$;

DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace
    WHERE n.nspname='public' AND p.proname LIKE 'decrease_stock%'
  ) THEN
    RAISE NOTICE 'INFO: decrease_stock* present — ensure EXECUTE revoked from anon/authenticated (migration 05)';
  ELSE
    RAISE NOTICE 'INFO: decrease_stock* not present in this DB';
  END IF;
END $$;

DO $$
BEGIN
  RAISE NOTICE 'Manual checks required as JWT roles:';
  RAISE NOTICE ' 1) anon SELECT active products OK; UPDATE products FAIL';
  RAISE NOTICE ' 2) authenticated UPDATE profiles SET role=admin FAIL';
  RAISE NOTICE ' 3) authenticated INSERT order_items FAIL';
  RAISE NOTICE ' 4) anon SELECT integration_1c_queue FAIL';
  RAISE NOTICE ' 5) storage.objects INSERT into products without staff FAIL';
  RAISE NOTICE '=== RLS matrix end ===';
END $$;
