-- Atomic 1C catalog/stock apply in ONE PostgreSQL transaction.
-- pg_try_advisory_xact_lock (transaction-scoped). Fail closed on lock miss.
-- Uses warehouses.external_id (Production column). No warehouses.external_id_1c.
-- EXECUTE: service_role only.

CREATE UNIQUE INDEX IF NOT EXISTS products_external_id_1c_uidx
  ON public.products (external_id_1c)
  WHERE external_id_1c IS NOT NULL;

CREATE UNIQUE INDEX IF NOT EXISTS warehouses_external_id_uidx
  ON public.warehouses (external_id)
  WHERE external_id IS NOT NULL;

CREATE OR REPLACE FUNCTION public.apply_onec_catalog_plan(p_plan jsonb)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  lock_key bigint := 728190445;
  plan_id text;
  feed_fp text;
  expected_unique integer;
  actual_unique integer;
  ins jsonb;
  upd jsonb;
  stock_row jsonb;
  zero_row jsonb;
  deact jsonb;
  product_uuid uuid;
  warehouse_uuid uuid;
  inserted_count integer := 0;
  updated_price_count integer := 0;
  updated_stock_count integer := 0;
  upserted_stock_count integer := 0;
  zeroed_stock_count integer := 0;
  deactivated_count integer := 0;
  conflict_count integer := 0;
  ext_id text;
BEGIN
  IF p_plan IS NULL OR jsonb_typeof(p_plan) <> 'object' THEN
    RETURN jsonb_build_object('ok', false, 'error', 'invalid_plan');
  END IF;

  IF NOT pg_try_advisory_xact_lock(lock_key) THEN
    RETURN jsonb_build_object(
      'ok', false,
      'error', 'lock_busy',
      'message', 'another sync is in progress'
    );
  END IF;

  plan_id := COALESCE(p_plan->>'plan_id', '');
  feed_fp := COALESCE(p_plan->>'feed_fingerprint', '');
  expected_unique := COALESCE((p_plan->>'expected_unique')::integer, -1);
  conflict_count := COALESCE((p_plan->>'conflict_count')::integer, 0);

  IF plan_id = '' OR feed_fp = '' THEN
    RETURN jsonb_build_object('ok', false, 'error', 'plan_missing_identity');
  END IF;

  IF expected_unique >= 0
     AND COALESCE((p_plan->>'strict_freshness')::boolean, true) THEN
    SELECT COUNT(DISTINCT external_id_1c)::integer INTO actual_unique
    FROM public.products
    WHERE external_id_1c IS NOT NULL AND btrim(external_id_1c) <> '';

    IF actual_unique IS DISTINCT FROM expected_unique THEN
      RETURN jsonb_build_object(
        'ok', false,
        'error', 'stale_plan',
        'expected_unique', expected_unique,
        'actual_unique', actual_unique
      );
    END IF;
  END IF;

  IF conflict_count > 0 THEN
    RETURN jsonb_build_object(
      'ok', false,
      'error', 'unresolved_conflicts',
      'conflict_count', conflict_count
    );
  END IF;

  FOR ins IN SELECT * FROM jsonb_array_elements(COALESCE(p_plan->'inserts', '[]'::jsonb))
  LOOP
    ext_id := ins->>'external_id_1c';
    IF ext_id IS NULL OR btrim(ext_id) = '' THEN
      CONTINUE;
    END IF;

    SELECT id INTO product_uuid
    FROM public.products
    WHERE external_id_1c = ext_id
    LIMIT 1;

    IF product_uuid IS NULL THEN
      -- Production products has updated_at but no created_at.
      INSERT INTO public.products (
        name, category, price, stock, image_url, external_id_1c, is_active, updated_at
      ) VALUES (
        COALESCE(ins->>'name', 'Без названия'),
        NULLIF(ins->>'category', ''),
        COALESCE((ins->>'price')::numeric, 0),
        COALESCE((ins->>'stock')::numeric, 0),
        NULLIF(ins->>'image_url', ''),
        ext_id,
        false,
        now()
      );
      inserted_count := inserted_count + 1;
    END IF;
  END LOOP;

  FOR upd IN SELECT * FROM jsonb_array_elements(COALESCE(p_plan->'price_updates', '[]'::jsonb))
  LOOP
    UPDATE public.products
    SET price = (upd->>'price')::numeric, updated_at = now()
    WHERE id = (upd->>'id')::uuid;
    IF FOUND THEN
      updated_price_count := updated_price_count + 1;
    END IF;
  END LOOP;

  FOR upd IN SELECT * FROM jsonb_array_elements(COALESCE(p_plan->'stock_header_updates', '[]'::jsonb))
  LOOP
    UPDATE public.products
    SET stock = (upd->>'stock')::numeric, updated_at = now()
    WHERE id = (upd->>'id')::uuid;
    IF FOUND THEN
      updated_stock_count := updated_stock_count + 1;
    END IF;
  END LOOP;

  FOR stock_row IN SELECT * FROM jsonb_array_elements(COALESCE(p_plan->'stock_upserts', '[]'::jsonb))
  LOOP
    SELECT id INTO product_uuid
    FROM public.products
    WHERE external_id_1c = stock_row->>'product_external_id'
    LIMIT 1;

    SELECT id INTO warehouse_uuid
    FROM public.warehouses
    WHERE external_id = stock_row->>'warehouse_external_id'
    LIMIT 1;

    IF product_uuid IS NULL OR warehouse_uuid IS NULL THEN
      CONTINUE;
    END IF;

    INSERT INTO public.product_stocks (product_id, warehouse_id, quantity, updated_at)
    VALUES (
      product_uuid,
      warehouse_uuid,
      COALESCE((stock_row->>'quantity')::numeric, 0),
      now()
    )
    ON CONFLICT (product_id, warehouse_id)
    DO UPDATE SET quantity = EXCLUDED.quantity, updated_at = now();

    upserted_stock_count := upserted_stock_count + 1;
  END LOOP;

  FOR zero_row IN SELECT * FROM jsonb_array_elements(COALESCE(p_plan->'stock_zeros', '[]'::jsonb))
  LOOP
    SELECT id INTO product_uuid
    FROM public.products
    WHERE external_id_1c = zero_row->>'product_external_id'
    LIMIT 1;

    SELECT id INTO warehouse_uuid
    FROM public.warehouses
    WHERE external_id = zero_row->>'warehouse_external_id'
    LIMIT 1;

    IF product_uuid IS NULL OR warehouse_uuid IS NULL THEN
      CONTINUE;
    END IF;

    UPDATE public.product_stocks
    SET quantity = 0, updated_at = now()
    WHERE product_id = product_uuid AND warehouse_id = warehouse_uuid;

    IF FOUND THEN
      zeroed_stock_count := zeroed_stock_count + 1;
    END IF;
  END LOOP;

  FOR deact IN SELECT * FROM jsonb_array_elements(COALESCE(p_plan->'deactivates', '[]'::jsonb))
  LOOP
    UPDATE public.products
    SET is_active = false, updated_at = now()
    WHERE id = (deact->>'id')::uuid;
    IF FOUND THEN
      deactivated_count := deactivated_count + 1;
    END IF;
  END LOOP;

  BEGIN
    INSERT INTO public.integration_1c_queue (
      direction, kind, status, payload_json, created_at
    ) VALUES (
      'in',
      'catalog',
      'imported',
      jsonb_build_object(
        'plan_id', plan_id,
        'feed_fingerprint', feed_fp,
        'inserted', inserted_count,
        'price_updates', updated_price_count,
        'stock_header_updates', updated_stock_count,
        'stock_upserts', upserted_stock_count,
        'stock_zeros', zeroed_stock_count,
        'deactivated', deactivated_count,
        'atomic_rpc', true
      ),
      now()
    );
  EXCEPTION
    WHEN undefined_table THEN NULL;
    WHEN undefined_column THEN NULL;
  END;

  RETURN jsonb_build_object(
    'ok', true,
    'plan_id', plan_id,
    'feed_fingerprint', feed_fp,
    'inserted', inserted_count,
    'price_updates', updated_price_count,
    'stock_header_updates', updated_stock_count,
    'stock_upserts', upserted_stock_count,
    'stock_zeros', zeroed_stock_count,
    'deactivated', deactivated_count
  );
END;
$$;

REVOKE ALL ON FUNCTION public.apply_onec_catalog_plan(jsonb) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.apply_onec_catalog_plan(jsonb) TO service_role;

DROP FUNCTION IF EXISTS public.try_onec_sync_lock();
DROP FUNCTION IF EXISTS public.release_onec_sync_lock();
