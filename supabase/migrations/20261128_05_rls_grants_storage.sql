-- RLS, grants, dangerous RPC lockdown, Storage hardening.
-- Inventory-based (frontend/backend Supabase usage, 2026-11-28).
-- Apply AFTER 02/03/04. Do NOT apply to Production from the agent.
--
-- Hosted Production: postgres is often NOT a superuser and cannot SET ROLE
-- supabase_storage_admin. On that host apply
-- 20261128_05_public_rls_grants.sql instead (after Dashboard removed Storage
-- write policies). Do not run this file's Storage DO there.
--
-- Rollback: restore DB backup or DISABLE ROW LEVEL SECURITY + re-grant prior policies.
-- Role tests: see supabase/migrations/README.md and scripts/test-rls-matrix.sql

CREATE OR REPLACE FUNCTION public.is_staff_admin()
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
  SELECT EXISTS (
    SELECT 1 FROM public.profiles p
    WHERE p.id = auth.uid()
      AND lower(COALESCE(p.role, '')) IN (
        'admin', 'director', 'staff', 'cms', 'developer', 'accountant'
      )
  );
$$;

REVOKE ALL ON FUNCTION public.is_staff_admin() FROM PUBLIC;
REVOKE ALL ON FUNCTION public.is_staff_admin() FROM anon;
GRANT EXECUTE ON FUNCTION public.is_staff_admin() TO authenticated, service_role;

-- Enable RLS (IF EXISTS via DO)
DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY[
    'products','warehouses','product_stocks','categories','carts','cart_items',
    'orders','order_items','profiles','integration_1c_queue','integration_1c_logs',
    'doctors','doctor_schedule','doctor_complaints','appointments','procedures',
    'certificates','nurse_calls','iv_therapy','branches','auth_otp_codes','auth_otp_rate_limits',
    'brands','product_variants','prices','stocks'
  ]
  LOOP
    IF EXISTS (
      SELECT 1 FROM information_schema.tables
      WHERE table_schema = 'public' AND table_name = t
    ) THEN
      EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY', t);
    END IF;
  END LOOP;
END $$;

-- Drop existing policies on inventoried tables (replace with explicit set)
DO $$
DECLARE pol record;
BEGIN
  FOR pol IN
    SELECT tablename, policyname
    FROM pg_policies
    WHERE schemaname = 'public'
      AND tablename IN (
        'products','warehouses','product_stocks','categories','carts','cart_items',
        'orders','order_items','profiles','integration_1c_queue','integration_1c_logs',
        'doctors','doctor_schedule','doctor_complaints','appointments','procedures',
        'certificates','nurse_calls','iv_therapy','branches',
        'brands','product_variants','prices','stocks'
      )
  LOOP
    EXECUTE format('DROP POLICY IF EXISTS %I ON public.%I', pol.policyname, pol.tablename);
  END LOOP;
END $$;

-- products
CREATE POLICY products_anon_read_active ON public.products
  FOR SELECT TO anon
  USING (COALESCE(is_active, true) = true);

CREATE POLICY products_auth_read ON public.products
  FOR SELECT TO authenticated
  USING (COALESCE(is_active, true) = true OR public.is_staff_admin());

CREATE POLICY products_staff_write ON public.products
  FOR ALL TO authenticated
  USING (public.is_staff_admin())
  WITH CHECK (public.is_staff_admin());

-- warehouses / stocks / categories
-- anon has no EXECUTE on is_staff_admin(); keep staff-only branches on authenticated.
CREATE POLICY warehouses_anon_read_active ON public.warehouses
  FOR SELECT TO anon
  USING (COALESCE(is_active, true) = true);

CREATE POLICY warehouses_auth_read ON public.warehouses
  FOR SELECT TO authenticated
  USING (COALESCE(is_active, true) = true OR public.is_staff_admin());

CREATE POLICY warehouses_staff_write ON public.warehouses
  FOR ALL TO authenticated
  USING (public.is_staff_admin())
  WITH CHECK (public.is_staff_admin());

-- No is_staff_admin() here: safe for anon + authenticated together.
CREATE POLICY product_stocks_public_read ON public.product_stocks
  FOR SELECT TO anon, authenticated
  USING (true);

CREATE POLICY product_stocks_staff_write ON public.product_stocks
  FOR ALL TO authenticated
  USING (public.is_staff_admin())
  WITH CHECK (public.is_staff_admin());

-- Legacy catalog tables (storefront uses products + product_stocks).
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM information_schema.tables WHERE table_schema='public' AND table_name='brands') THEN
    EXECUTE $p$CREATE POLICY brands_public_read ON public.brands
      FOR SELECT TO anon, authenticated USING (true)$p$;
    EXECUTE $p$CREATE POLICY brands_staff_write ON public.brands
      FOR ALL TO authenticated
      USING (public.is_staff_admin()) WITH CHECK (public.is_staff_admin())$p$;
  END IF;
  IF EXISTS (SELECT 1 FROM information_schema.tables WHERE table_schema='public' AND table_name='product_variants') THEN
    EXECUTE $p$CREATE POLICY product_variants_anon_read_active ON public.product_variants
      FOR SELECT TO anon
      USING (COALESCE(is_active, true) = true)$p$;
    EXECUTE $p$CREATE POLICY product_variants_auth_read ON public.product_variants
      FOR SELECT TO authenticated
      USING (COALESCE(is_active, true) = true OR public.is_staff_admin())$p$;
    EXECUTE $p$CREATE POLICY product_variants_staff_write ON public.product_variants
      FOR ALL TO authenticated
      USING (public.is_staff_admin()) WITH CHECK (public.is_staff_admin())$p$;
  END IF;
  IF EXISTS (SELECT 1 FROM information_schema.tables WHERE table_schema='public' AND table_name='prices') THEN
    EXECUTE $p$CREATE POLICY prices_public_read ON public.prices
      FOR SELECT TO anon, authenticated USING (true)$p$;
    EXECUTE $p$CREATE POLICY prices_staff_write ON public.prices
      FOR ALL TO authenticated
      USING (public.is_staff_admin()) WITH CHECK (public.is_staff_admin())$p$;
  END IF;
  IF EXISTS (SELECT 1 FROM information_schema.tables WHERE table_schema='public' AND table_name='stocks') THEN
    EXECUTE $p$CREATE POLICY stocks_public_read ON public.stocks
      FOR SELECT TO anon, authenticated USING (true)$p$;
    EXECUTE $p$CREATE POLICY stocks_staff_write ON public.stocks
      FOR ALL TO authenticated
      USING (public.is_staff_admin()) WITH CHECK (public.is_staff_admin())$p$;
  END IF;
END $$;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM information_schema.tables WHERE table_schema='public' AND table_name='categories') THEN
    EXECUTE $p$CREATE POLICY categories_public_read ON public.categories
      FOR SELECT TO anon, authenticated USING (true)$p$;
    EXECUTE $p$CREATE POLICY categories_staff_write ON public.categories
      FOR ALL TO authenticated
      USING (public.is_staff_admin()) WITH CHECK (public.is_staff_admin())$p$;
  END IF;
END $$;

-- carts
CREATE POLICY carts_owner_all ON public.carts
  FOR ALL TO authenticated
  USING (user_id = auth.uid())
  WITH CHECK (user_id = auth.uid());

CREATE POLICY cart_items_owner_all ON public.cart_items
  FOR ALL TO authenticated
  USING (
    EXISTS (SELECT 1 FROM public.carts c WHERE c.id = cart_items.cart_id AND c.user_id = auth.uid())
  )
  WITH CHECK (
    EXISTS (SELECT 1 FROM public.carts c WHERE c.id = cart_items.cart_id AND c.user_id = auth.uid())
  );

-- orders: clients read own; mutations via service_role (checkout API) or staff
CREATE POLICY orders_owner_select ON public.orders
  FOR SELECT TO authenticated
  USING (user_id = auth.uid() OR public.is_staff_admin());

CREATE POLICY orders_staff_all ON public.orders
  FOR ALL TO authenticated
  USING (public.is_staff_admin())
  WITH CHECK (public.is_staff_admin());

CREATE POLICY order_items_owner_select ON public.order_items
  FOR SELECT TO authenticated
  USING (
    EXISTS (
      SELECT 1 FROM public.orders o
      WHERE o.id = order_items.order_id
        AND (o.user_id = auth.uid() OR public.is_staff_admin())
    )
  );

CREATE POLICY order_items_staff_all ON public.order_items
  FOR ALL TO authenticated
  USING (public.is_staff_admin())
  WITH CHECK (public.is_staff_admin());

-- profiles: no role self-elevation
CREATE POLICY profiles_select_own ON public.profiles
  FOR SELECT TO authenticated
  USING (id = auth.uid() OR public.is_staff_admin());

CREATE POLICY profiles_insert_own ON public.profiles
  FOR INSERT TO authenticated
  WITH CHECK (id = auth.uid() AND COALESCE(role, 'client') = 'client');

CREATE POLICY profiles_update_own_no_role_escalation ON public.profiles
  FOR UPDATE TO authenticated
  USING (id = auth.uid())
  WITH CHECK (
    id = auth.uid()
    AND role IS NOT DISTINCT FROM (SELECT p.role FROM public.profiles p WHERE p.id = auth.uid())
  );

CREATE POLICY profiles_staff_all ON public.profiles
  FOR ALL TO authenticated
  USING (public.is_staff_admin())
  WITH CHECK (public.is_staff_admin());

-- integration: no anon/authenticated access
REVOKE ALL ON TABLE public.integration_1c_queue FROM PUBLIC, anon, authenticated;
GRANT ALL ON TABLE public.integration_1c_queue TO service_role;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM information_schema.tables WHERE table_schema='public' AND table_name='integration_1c_logs') THEN
    EXECUTE 'REVOKE ALL ON TABLE public.integration_1c_logs FROM PUBLIC, anon, authenticated';
    EXECUTE 'GRANT ALL ON TABLE public.integration_1c_logs TO service_role';
  END IF;
END $$;

-- Medical / PII (optional tables)
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM information_schema.tables WHERE table_schema='public' AND table_name='doctors') THEN
    EXECUTE $p$CREATE POLICY doctors_public_read ON public.doctors FOR SELECT TO anon, authenticated USING (true)$p$;
    EXECUTE $p$CREATE POLICY doctors_staff_write ON public.doctors FOR ALL TO authenticated USING (public.is_staff_admin()) WITH CHECK (public.is_staff_admin())$p$;
  END IF;
  IF EXISTS (SELECT 1 FROM information_schema.tables WHERE table_schema='public' AND table_name='doctor_schedule') THEN
    EXECUTE $p$CREATE POLICY doctor_schedule_public_read ON public.doctor_schedule FOR SELECT TO anon, authenticated USING (true)$p$;
    EXECUTE $p$CREATE POLICY doctor_schedule_staff_write ON public.doctor_schedule FOR ALL TO authenticated USING (public.is_staff_admin()) WITH CHECK (public.is_staff_admin())$p$;
  END IF;
  IF EXISTS (SELECT 1 FROM information_schema.tables WHERE table_schema='public' AND table_name='doctor_complaints') THEN
    EXECUTE $p$CREATE POLICY doctor_complaints_insert_auth ON public.doctor_complaints FOR INSERT TO authenticated WITH CHECK (true)$p$;
    EXECUTE $p$CREATE POLICY doctor_complaints_staff_read ON public.doctor_complaints FOR SELECT TO authenticated USING (public.is_staff_admin())$p$;
  END IF;
  IF EXISTS (SELECT 1 FROM information_schema.tables WHERE table_schema='public' AND table_name='appointments') THEN
    EXECUTE $p$CREATE POLICY appointments_insert_auth ON public.appointments FOR INSERT TO authenticated WITH CHECK (true)$p$;
    EXECUTE $p$CREATE POLICY appointments_staff_all ON public.appointments FOR ALL TO authenticated USING (public.is_staff_admin()) WITH CHECK (public.is_staff_admin())$p$;
  END IF;
  IF EXISTS (SELECT 1 FROM information_schema.tables WHERE table_schema='public' AND table_name='procedures') THEN
    EXECUTE $p$CREATE POLICY procedures_public_read ON public.procedures FOR SELECT TO anon, authenticated USING (true)$p$;
    EXECUTE $p$CREATE POLICY procedures_staff_write ON public.procedures FOR ALL TO authenticated USING (public.is_staff_admin()) WITH CHECK (public.is_staff_admin())$p$;
  END IF;
  IF EXISTS (SELECT 1 FROM information_schema.tables WHERE table_schema='public' AND table_name='certificates') THEN
    EXECUTE $p$CREATE POLICY certificates_public_read ON public.certificates FOR SELECT TO anon, authenticated USING (true)$p$;
    EXECUTE $p$CREATE POLICY certificates_staff_write ON public.certificates FOR ALL TO authenticated USING (public.is_staff_admin()) WITH CHECK (public.is_staff_admin())$p$;
  END IF;
  IF EXISTS (SELECT 1 FROM information_schema.tables WHERE table_schema='public' AND table_name='nurse_calls') THEN
    EXECUTE $p$CREATE POLICY nurse_calls_staff_all ON public.nurse_calls FOR ALL TO authenticated USING (public.is_staff_admin()) WITH CHECK (public.is_staff_admin())$p$;
  END IF;
  IF EXISTS (SELECT 1 FROM information_schema.tables WHERE table_schema='public' AND table_name='iv_therapy') THEN
    EXECUTE $p$CREATE POLICY iv_therapy_public_read ON public.iv_therapy FOR SELECT TO anon, authenticated USING (true)$p$;
    EXECUTE $p$CREATE POLICY iv_therapy_staff_write ON public.iv_therapy FOR ALL TO authenticated USING (public.is_staff_admin()) WITH CHECK (public.is_staff_admin())$p$;
  END IF;
  IF EXISTS (SELECT 1 FROM information_schema.tables WHERE table_schema='public' AND table_name='branches') THEN
    EXECUTE $p$CREATE POLICY branches_public_read ON public.branches FOR SELECT TO anon, authenticated USING (true)$p$;
    EXECUTE $p$CREATE POLICY branches_staff_write ON public.branches FOR ALL TO authenticated USING (public.is_staff_admin()) WITH CHECK (public.is_staff_admin())$p$;
  END IF;
END $$;

-- Revoke dangerous RPC execute
DO $$
DECLARE r record;
BEGIN
  FOR r IN
    SELECT n.nspname, p.proname, pg_get_function_identity_arguments(p.oid) AS args
    FROM pg_proc p
    JOIN pg_namespace n ON n.oid = p.pronamespace
    WHERE n.nspname = 'public'
      AND (
        p.proname IN (
          'decrease_stock','decrease_stocks','update_stocks_from_1c',
          'apply_onec_catalog_plan','claim_order_for_1c','finalize_order_1c_export',
          'mark_order_1c_needs_reconciliation','release_order_1c_claim',
          'consume_auth_otp','bump_auth_otp_attempts','cleanup_expired_auth_otp',
          'upsert_auth_otp','check_auth_otp_rate','reserve_auth_otp_send',
          'create_checkout_order',
          'try_onec_sync_lock','release_onec_sync_lock'
        )
        OR p.proname LIKE 'decrease_stock%'
      )
  LOOP
    EXECUTE format('REVOKE ALL ON FUNCTION %I.%I(%s) FROM PUBLIC, anon, authenticated', r.nspname, r.proname, r.args);
    EXECUTE format('GRANT EXECUTE ON FUNCTION %I.%I(%s) TO service_role', r.nspname, r.proname, r.args);
  END LOOP;
END $$;

DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace
    WHERE n.nspname='public' AND p.proname='orders_sales_period'
  ) THEN
    EXECUTE 'REVOKE ALL ON FUNCTION public.orders_sales_period(integer) FROM PUBLIC, anon';
    EXECUTE 'GRANT EXECUTE ON FUNCTION public.orders_sales_period(integer) TO authenticated, service_role';
  END IF;
  IF EXISTS (
    SELECT 1 FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace
    WHERE n.nspname='public' AND p.proname='orders_sales_by_days'
  ) THEN
    EXECUTE 'REVOKE ALL ON FUNCTION public.orders_sales_by_days(integer) FROM PUBLIC, anon';
    EXECUTE 'GRANT EXECUTE ON FUNCTION public.orders_sales_by_days(integer) TO authenticated, service_role';
  END IF;
  IF EXISTS (
    SELECT 1 FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace
    WHERE n.nspname='public' AND p.proname='orders_sales_last_7_days'
  ) THEN
    EXECUTE 'REVOKE ALL ON FUNCTION public.orders_sales_last_7_days() FROM PUBLIC, anon';
    EXECUTE 'GRANT EXECUTE ON FUNCTION public.orders_sales_last_7_days() TO authenticated, service_role';
  END IF;
  IF EXISTS (
    SELECT 1 FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace
    WHERE n.nspname='public' AND p.proname='sum_orders_total'
  ) THEN
    EXECUTE 'REVOKE ALL ON FUNCTION public.sum_orders_total() FROM PUBLIC, anon';
    EXECUTE 'GRANT EXECUTE ON FUNCTION public.sum_orders_total() TO authenticated, service_role';
  END IF;
EXCEPTION WHEN OTHERS THEN
  RAISE NOTICE 'orders sales grants skipped: %', SQLERRM;
END $$;

-- Storage policies. storage.objects is owned by supabase_storage_admin.
-- Hosted SQL Editor postgres is typically NOT a superuser and cannot SET ROLE
-- to that owner — use Dashboard for Storage, then 05_public_rls_grants.sql.
-- This DO runs only when the session can act as the table owner.
DO $$
DECLARE
  obj_owner name;
  is_super boolean;
  dangerous boolean;
BEGIN
  SELECT pg_get_userbyid(c.relowner) INTO obj_owner
  FROM pg_class c
  JOIN pg_namespace n ON n.oid = c.relnamespace
  WHERE n.nspname = 'storage' AND c.relname = 'objects';

  IF obj_owner IS NULL THEN
    RAISE NOTICE 'storage.objects is absent; storage policies skipped';
    RETURN;
  END IF;

  SELECT rolsuper INTO is_super FROM pg_roles WHERE rolname = current_user;
  dangerous := EXISTS (
    SELECT 1 FROM pg_policies
    WHERE schemaname = 'storage'
      AND tablename = 'objects'
      AND policyname IN (
        'Allow anyone to read 1ffihep_1',
        'Allow anyone to read 1ffihep_2',
        'Allow anyone to read 1ffihep_3',
        'products_policy 1ifhysk_1',
        'products_policy 1ifhysk_2',
        'products_policy 1ifhysk_3'
      )
  );

  IF current_user IS DISTINCT FROM obj_owner
     AND NOT COALESCE(is_super, false)
     AND NOT pg_has_role(current_user, obj_owner, 'MEMBER') THEN
    IF dangerous THEN
      RAISE EXCEPTION
        'storage.objects is owned by %. Apply this migration as that role or as a superuser (hosted SQL editor: postgres can SET ROLE to the owner). Current user: %',
        obj_owner, current_user;
    END IF;
    RAISE NOTICE
      'storage write policies already removed; % is not owner %',
      current_user, obj_owner;
    RETURN;
  END IF;

  IF current_user IS DISTINCT FROM obj_owner THEN
    EXECUTE format('SET LOCAL ROLE %I', obj_owner);
  END IF;

  EXECUTE 'ALTER TABLE storage.objects ENABLE ROW LEVEL SECURITY';
  EXECUTE 'DROP POLICY IF EXISTS "Allow anyone to read 1ffihep_1" ON storage.objects';
  EXECUTE 'DROP POLICY IF EXISTS "Allow anyone to read 1ffihep_2" ON storage.objects';
  EXECUTE 'DROP POLICY IF EXISTS "Allow anyone to read 1ffihep_3" ON storage.objects';
  EXECUTE 'DROP POLICY IF EXISTS "products_policy 1ifhysk_1" ON storage.objects';
  EXECUTE 'DROP POLICY IF EXISTS "products_policy 1ifhysk_2" ON storage.objects';
  EXECUTE 'DROP POLICY IF EXISTS "products_policy 1ifhysk_3" ON storage.objects';
  EXECUTE 'DROP POLICY IF EXISTS products_images_public_read ON storage.objects';
  EXECUTE 'DROP POLICY IF EXISTS products_images_staff_write ON storage.objects';
  EXECUTE $p$
    CREATE POLICY products_images_public_read ON storage.objects
      FOR SELECT TO anon, authenticated
      USING (bucket_id = 'products')
  $p$;
  EXECUTE $p$
    CREATE POLICY products_images_staff_write ON storage.objects
      FOR ALL TO authenticated
      USING (bucket_id = 'products' AND public.is_staff_admin())
      WITH CHECK (bucket_id = 'products' AND public.is_staff_admin())
  $p$;
END $$;

-- anon: read-only catalog. authenticated mutations are gated by is_staff_admin RLS.
REVOKE ALL ON TABLE public.products FROM PUBLIC, anon, authenticated;
GRANT SELECT ON TABLE public.products TO anon, authenticated;
GRANT INSERT, UPDATE, DELETE ON TABLE public.products TO authenticated;
REVOKE ALL ON TABLE public.warehouses FROM PUBLIC, anon, authenticated;
GRANT SELECT ON TABLE public.warehouses TO anon, authenticated;
GRANT INSERT, UPDATE, DELETE ON TABLE public.warehouses TO authenticated;
REVOKE ALL ON TABLE public.product_stocks FROM PUBLIC, anon, authenticated;
GRANT SELECT ON TABLE public.product_stocks TO anon, authenticated;
GRANT INSERT, UPDATE, DELETE ON TABLE public.product_stocks TO authenticated;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM information_schema.tables WHERE table_schema='public' AND table_name='brands') THEN
    EXECUTE 'REVOKE ALL ON TABLE public.brands FROM PUBLIC, anon, authenticated';
    EXECUTE 'GRANT SELECT ON TABLE public.brands TO anon, authenticated';
    EXECUTE 'GRANT INSERT, UPDATE, DELETE ON TABLE public.brands TO authenticated';
  END IF;
  IF EXISTS (SELECT 1 FROM information_schema.tables WHERE table_schema='public' AND table_name='product_variants') THEN
    EXECUTE 'REVOKE ALL ON TABLE public.product_variants FROM PUBLIC, anon, authenticated';
    EXECUTE 'GRANT SELECT ON TABLE public.product_variants TO anon, authenticated';
    EXECUTE 'GRANT INSERT, UPDATE, DELETE ON TABLE public.product_variants TO authenticated';
  END IF;
  IF EXISTS (SELECT 1 FROM information_schema.tables WHERE table_schema='public' AND table_name='prices') THEN
    EXECUTE 'REVOKE ALL ON TABLE public.prices FROM PUBLIC, anon, authenticated';
    EXECUTE 'GRANT SELECT ON TABLE public.prices TO anon, authenticated';
    EXECUTE 'GRANT INSERT, UPDATE, DELETE ON TABLE public.prices TO authenticated';
  END IF;
  IF EXISTS (SELECT 1 FROM information_schema.tables WHERE table_schema='public' AND table_name='stocks') THEN
    EXECUTE 'REVOKE ALL ON TABLE public.stocks FROM PUBLIC, anon, authenticated';
    EXECUTE 'GRANT SELECT ON TABLE public.stocks TO anon, authenticated';
    EXECUTE 'GRANT INSERT, UPDATE, DELETE ON TABLE public.stocks TO authenticated';
  END IF;
  IF EXISTS (SELECT 1 FROM information_schema.tables WHERE table_schema='public' AND table_name='categories') THEN
    EXECUTE 'REVOKE ALL ON TABLE public.categories FROM PUBLIC, anon, authenticated';
    EXECUTE 'GRANT SELECT ON TABLE public.categories TO anon, authenticated';
    EXECUTE 'GRANT INSERT, UPDATE, DELETE ON TABLE public.categories TO authenticated';
  END IF;
END $$;

REVOKE ALL ON TABLE public.carts FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.carts TO authenticated;
REVOKE ALL ON TABLE public.cart_items FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.cart_items TO authenticated;
REVOKE ALL ON TABLE public.orders FROM PUBLIC, anon, authenticated;
GRANT SELECT ON TABLE public.orders TO authenticated;
REVOKE ALL ON TABLE public.order_items FROM PUBLIC, anon, authenticated;
GRANT SELECT ON TABLE public.order_items TO authenticated;
REVOKE ALL ON TABLE public.profiles FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT, UPDATE ON TABLE public.profiles TO authenticated;
