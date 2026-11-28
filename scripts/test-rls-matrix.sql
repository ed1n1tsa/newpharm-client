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
  IF ok THEN RAISE EXCEPTION 'FAIL: anon can EXECUTE apply_onec_catalog_plan';
  ELSE RAISE NOTICE 'PASS: anon cannot EXECUTE apply_onec_catalog_plan';
  END IF;

  SELECT has_function_privilege('authenticated', 'public.apply_onec_catalog_plan(jsonb)', 'EXECUTE') INTO ok;
  IF ok THEN RAISE EXCEPTION 'FAIL: authenticated can EXECUTE apply_onec_catalog_plan';
  ELSE RAISE NOTICE 'PASS: authenticated cannot EXECUTE apply_onec_catalog_plan';
  END IF;

  SELECT has_function_privilege('service_role', 'public.apply_onec_catalog_plan(jsonb)', 'EXECUTE') INTO ok;
  IF ok THEN RAISE NOTICE 'PASS: service_role can EXECUTE apply_onec_catalog_plan';
  ELSE RAISE EXCEPTION 'FAIL: service_role missing EXECUTE apply_onec_catalog_plan';
  END IF;

  SELECT has_function_privilege('anon', 'public.decrease_stock(uuid, integer)', 'EXECUTE') INTO ok;
  IF COALESCE(ok, false) THEN RAISE EXCEPTION 'FAIL: anon can EXECUTE decrease_stock'; END IF;
  SELECT has_function_privilege('anon', 'public.update_stocks_from_1c(jsonb)', 'EXECUTE') INTO ok;
  IF COALESCE(ok, false) THEN RAISE EXCEPTION 'FAIL: anon can EXECUTE update_stocks_from_1c'; END IF;
  SELECT has_function_privilege('anon', 'public.sum_orders_total()', 'EXECUTE') INTO ok;
  IF COALESCE(ok, false) THEN RAISE EXCEPTION 'FAIL: anon can EXECUTE sum_orders_total'; END IF;
  RAISE NOTICE 'PASS: anon cannot EXECUTE dangerous RPCs';
END $$;

DO $$
DECLARE
  ok boolean;
BEGIN
  SELECT has_function_privilege('anon', 'public.consume_auth_otp(text, text, timestamptz)', 'EXECUTE') INTO ok;
  IF COALESCE(ok, false) THEN RAISE EXCEPTION 'FAIL: anon can EXECUTE consume_auth_otp';
  ELSE RAISE NOTICE 'PASS: anon cannot EXECUTE consume_auth_otp';
  END IF;
  SELECT has_function_privilege('service_role', 'public.consume_auth_otp(text, text, timestamptz)', 'EXECUTE') INTO ok;
  IF NOT COALESCE(ok, false) THEN RAISE EXCEPTION 'FAIL: service_role cannot EXECUTE consume_auth_otp'; END IF;
  RAISE NOTICE 'PASS: service_role can EXECUTE consume_auth_otp';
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

-- Real anon / authenticated checks. Uses SET LOCAL ROLE inside the DO block.
DO $$
DECLARE
  active_id uuid := gen_random_uuid();
  hidden_id uuid := gen_random_uuid();
  client_id uuid := gen_random_uuid();
  v_order uuid := gen_random_uuid();
  seen integer;
  updated_rows integer;
  ok boolean;
BEGIN
  INSERT INTO public.products (id, name, price, is_active)
  VALUES (active_id, 'RLS active local', 100, true);
  INSERT INTO public.products (id, name, price, is_active)
  VALUES (hidden_id, 'RLS hidden local', 100, false);

  PERFORM set_config('role', 'anon', true);
  SELECT count(*) INTO seen FROM public.products WHERE id = active_id;
  IF seen <> 1 THEN
    RAISE EXCEPTION 'FAIL: anon cannot read active product';
  END IF;
  SELECT count(*) INTO seen FROM public.products WHERE id = hidden_id;
  IF seen <> 0 THEN
    RAISE EXCEPTION 'FAIL: anon can read inactive product';
  END IF;
  BEGIN
    UPDATE public.products SET price = 999 WHERE id = active_id;
    GET DIAGNOSTICS updated_rows = ROW_COUNT;
    IF updated_rows <> 0 THEN
      RAISE EXCEPTION 'FAIL: anon updated products (% rows)', updated_rows;
    END IF;
  EXCEPTION WHEN insufficient_privilege THEN
    NULL; -- GRANT SELECT-only for anon is also correct
  END;
  BEGIN
    INSERT INTO public.products (name, price, is_active)
    VALUES ('RLS anon insert', 1, true);
    RAISE EXCEPTION 'FAIL: anon inserted products';
  EXCEPTION WHEN insufficient_privilege THEN
    NULL;
  END;
  BEGIN
    SELECT count(*) INTO seen FROM public.integration_1c_queue;
    RAISE EXCEPTION 'FAIL: anon read integration_1c_queue (% rows)', seen;
  EXCEPTION WHEN insufficient_privilege THEN
    NULL;
  END;

  SELECT has_function_privilege('anon', 'public.is_staff_admin()', 'EXECUTE') INTO ok;
  IF COALESCE(ok, false) THEN
    RAISE EXCEPTION 'FAIL: anon can EXECUTE is_staff_admin';
  END IF;

  IF EXISTS (
    SELECT 1 FROM pg_policies
    WHERE schemaname = 'public' AND tablename = 'warehouses'
      AND policyname = 'warehouses_public_read'
  ) THEN
    RAISE EXCEPTION 'FAIL: warehouses_public_read still present';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_policies
    WHERE schemaname = 'public' AND tablename = 'warehouses'
      AND policyname = 'warehouses_anon_read_active'
      AND roles::text LIKE '%anon%'
      AND qual NOT LIKE '%is_staff_admin%'
  ) THEN
    RAISE EXCEPTION 'FAIL: warehouses_anon_read_active missing or still calls is_staff_admin';
  END IF;

  BEGIN
    SELECT count(*) INTO seen FROM public.warehouses WHERE COALESCE(is_active, true) = true;
  EXCEPTION WHEN insufficient_privilege OR OTHERS THEN
    RAISE EXCEPTION 'FAIL: anon cannot read active warehouses: %', SQLERRM;
  END;

  IF has_table_privilege('anon', 'public.brands', 'INSERT')
     OR has_table_privilege('anon', 'public.prices', 'INSERT')
     OR has_table_privilege('anon', 'public.stocks', 'INSERT')
     OR has_table_privilege('anon', 'public.product_variants', 'INSERT')
     OR has_table_privilege('anon', 'public.product_stocks', 'INSERT') THEN
    RAISE EXCEPTION 'FAIL: anon still has INSERT on legacy catalog tables';
  END IF;
  BEGIN
    INSERT INTO public.brands (name) VALUES ('rls-anon-brand-should-fail');
    RAISE EXCEPTION 'FAIL: anon inserted brands';
  EXCEPTION WHEN insufficient_privilege THEN
    NULL;
  END;

  PERFORM set_config('role', 'postgres', true);
  RAISE NOTICE 'PASS: anon read-active / no write / no integration queue';

  INSERT INTO auth.users (
    instance_id, id, aud, role, email, encrypted_password,
    email_confirmed_at, raw_app_meta_data, raw_user_meta_data,
    created_at, updated_at, confirmation_token, recovery_token,
    email_change_token_new, email_change
  ) VALUES (
    '00000000-0000-0000-0000-000000000000',
    client_id,
    'authenticated',
    'authenticated',
    'rls-client-' || left(client_id::text, 8) || '@local.test',
    '',
    now(),
    '{"provider":"email","providers":["email"]}'::jsonb,
    '{"full_name":"RLS Client"}'::jsonb,
    now(), now(), '', '', '', ''
  );

  UPDATE public.profiles SET role = 'client' WHERE id = client_id;

  PERFORM set_config('request.jwt.claim.sub', client_id::text, true);
  PERFORM set_config('request.jwt.claim.role', 'authenticated', true);
  PERFORM set_config('role', 'authenticated', true);

  BEGIN
    UPDATE public.profiles SET role = 'director' WHERE id = client_id;
    RAISE EXCEPTION 'FAIL: client escalated role';
  EXCEPTION WHEN insufficient_privilege OR check_violation THEN
    NULL;
  END;

  PERFORM set_config('role', 'postgres', true);
  IF (SELECT role FROM public.profiles WHERE id = client_id) IS DISTINCT FROM 'client' THEN
    RAISE EXCEPTION 'FAIL: profile role changed';
  END IF;

  INSERT INTO public.orders (id, user_id, status, payment_status, one_c_status)
  VALUES (v_order, client_id, 'new', 'unpaid', 'pending');

  PERFORM set_config('role', 'authenticated', true);
  BEGIN
    UPDATE public.orders SET payment_status = 'paid' WHERE id = v_order;
    GET DIAGNOSTICS updated_rows = ROW_COUNT;
    IF updated_rows <> 0 THEN
      RAISE EXCEPTION 'FAIL: client updated payment_status';
    END IF;
  EXCEPTION WHEN insufficient_privilege THEN
    NULL; -- clients only have SELECT on orders
  END;

  BEGIN
    INSERT INTO public.order_items (order_id, product_id, quantity, price)
    VALUES (v_order, active_id, 1, 10);
    RAISE EXCEPTION 'FAIL: client inserted order_items';
  EXCEPTION WHEN insufficient_privilege THEN
    NULL;
  END;

  PERFORM set_config('role', 'postgres', true);
  IF (SELECT payment_status FROM public.orders WHERE id = v_order) IS DISTINCT FROM 'unpaid' THEN
    RAISE EXCEPTION 'FAIL: payment_status changed';
  END IF;
  IF EXISTS (SELECT 1 FROM public.order_items oi WHERE oi.order_id = v_order) THEN
    RAISE EXCEPTION 'FAIL: order_items row exists';
  END IF;
  DELETE FROM public.orders WHERE id = v_order;
  DELETE FROM auth.users WHERE id = client_id;
  DELETE FROM public.products WHERE id IN (active_id, hidden_id);
  RAISE NOTICE 'PASS: client cannot escalate role, pay, or insert order_items';

  -- Storage write as anon must fail.
  PERFORM set_config('role', 'anon', true);
  BEGIN
    INSERT INTO storage.objects (bucket_id, name)
    VALUES ('products', 'rls-anon-should-fail.txt');
    RAISE EXCEPTION 'FAIL: anon inserted storage object';
  EXCEPTION WHEN insufficient_privilege THEN
    NULL;
  END;
  PERFORM set_config('role', 'postgres', true);
  IF EXISTS (
    SELECT 1 FROM storage.objects
    WHERE bucket_id = 'products' AND name = 'rls-anon-should-fail.txt'
  ) THEN
    RAISE EXCEPTION 'FAIL: anon storage object persisted';
  END IF;
  RAISE NOTICE 'PASS: anon cannot write products bucket';
  RAISE NOTICE '=== RLS matrix end ===';
EXCEPTION WHEN OTHERS THEN
  PERFORM set_config('role', 'postgres', true);
  RAISE;
END $$;
