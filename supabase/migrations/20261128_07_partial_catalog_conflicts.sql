-- Partial catalog apply.
-- A price or stock conflict is excluded by the planner. This function still
-- refuses a plan that claims unresolved conflicts or tries to insert one.
-- Mass deactivation and stock zeroing are refused before any write, even when
-- the feed is complete. Advisory lock and single-transaction rollback stay.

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
  product_uuid uuid;
  warehouse_uuid uuid;
  inserted_count integer := 0;
  updated_price_count integer := 0;
  updated_stock_count integer := 0;
  upserted_stock_count integer := 0;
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

  -- Refusals happen before any mutation, so a returned error leaves no writes.
  IF conflict_count > 0 THEN
    RETURN jsonb_build_object(
      'ok', false,
      'error', 'unresolved_conflicts',
      'conflict_count', conflict_count
    );
  END IF;

  IF COALESCE(jsonb_array_length(p_plan->'deactivates'), 0) > 0 THEN
    RETURN jsonb_build_object('ok', false, 'error', 'mass_deactivate_forbidden');
  END IF;

  IF COALESCE(jsonb_array_length(p_plan->'stock_zeros'), 0) > 0 THEN
    RETURN jsonb_build_object('ok', false, 'error', 'mass_stock_zero_forbidden');
  END IF;

  IF EXISTS (
    SELECT 1
    FROM jsonb_array_elements(COALESCE(p_plan->'inserts', '[]'::jsonb)) AS insert_row(value)
    WHERE COALESCE((value->>'price_conflict')::boolean, false)
  ) THEN
    RETURN jsonb_build_object('ok', false, 'error', 'conflicted_insert');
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
      INSERT INTO public.products (
        id, name, category, price, stock, image_url, external_id_1c, is_active, updated_at
      ) VALUES (
        gen_random_uuid(),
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
        'stock_zeros', 0,
        'deactivated', 0,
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
    'stock_zeros', 0,
    'deactivated', 0
  );
END;
$$;

DO $$
BEGIN
  EXECUTE 'REVOKE ALL ON FUNCTION public.apply_onec_catalog_plan(jsonb) FROM PUBLIC';
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
    EXECUTE 'REVOKE ALL ON FUNCTION public.apply_onec_catalog_plan(jsonb) FROM anon';
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN
    EXECUTE 'REVOKE ALL ON FUNCTION public.apply_onec_catalog_plan(jsonb) FROM authenticated';
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN
    EXECUTE 'GRANT EXECUTE ON FUNCTION public.apply_onec_catalog_plan(jsonb) TO service_role';
  END IF;
END $$;
