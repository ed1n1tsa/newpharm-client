-- Distributed catalog-sync lease and run journal.
-- The lease covers the whole run, including the 1C GET. It expires if the
-- process dies. apply_onec_catalog_plan refuses a plan whose owner no longer
-- holds an unexpired lease, so a stale plan cannot be written.

CREATE TABLE IF NOT EXISTS public.onec_sync_lock (
  id text PRIMARY KEY,
  owner text NOT NULL,
  acquired_at timestamptz NOT NULL,
  expires_at timestamptz NOT NULL
);

CREATE TABLE IF NOT EXISTS public.onec_sync_runs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  owner text NOT NULL,
  mode text NOT NULL,
  status text NOT NULL,
  started_at timestamptz NOT NULL DEFAULT now(),
  finished_at timestamptz,
  duration_ms integer,
  product_count integer,
  update_count integer,
  conflict_count integer,
  error text,
  CONSTRAINT onec_sync_runs_mode_chk CHECK (mode IN ('dry_run', 'write')),
  CONSTRAINT onec_sync_runs_status_chk CHECK (
    status IN ('running', 'ok', 'error', 'skipped_locked', 'stale_lock')
  )
);

CREATE INDEX IF NOT EXISTS onec_sync_runs_started_idx
  ON public.onec_sync_runs (started_at DESC);

ALTER TABLE public.onec_sync_lock ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.onec_sync_runs ENABLE ROW LEVEL SECURITY;

CREATE OR REPLACE FUNCTION public.acquire_onec_sync_lock(
  p_owner text,
  p_lease_seconds integer
) RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  lease integer := GREATEST(COALESCE(p_lease_seconds, 180), 30);
  got text;
BEGIN
  IF p_owner IS NULL OR btrim(p_owner) = '' THEN
    RETURN jsonb_build_object('ok', false, 'error', 'owner_required');
  END IF;

  IF NOT pg_try_advisory_xact_lock(728190446) THEN
    RETURN jsonb_build_object('ok', false, 'error', 'lock_busy');
  END IF;

  UPDATE public.onec_sync_runs AS r
  SET status = 'error',
      error = 'lock_expired',
      finished_at = now(),
      duration_ms = GREATEST(
        0,
        floor(extract(epoch FROM (now() - r.started_at)) * 1000)
      )::integer
  WHERE r.status = 'running'
    AND NOT EXISTS (
      SELECT 1
      FROM public.onec_sync_lock AS l
      WHERE l.id = 'catalog'
        AND l.owner = r.owner
        AND l.expires_at > now()
    );

  INSERT INTO public.onec_sync_lock (id, owner, acquired_at, expires_at)
  VALUES ('catalog', p_owner, now(), now() + make_interval(secs => lease))
  ON CONFLICT (id) DO UPDATE
  SET owner = EXCLUDED.owner,
      acquired_at = EXCLUDED.acquired_at,
      expires_at = EXCLUDED.expires_at
  WHERE public.onec_sync_lock.expires_at <= now()
     OR public.onec_sync_lock.owner = EXCLUDED.owner
  RETURNING owner INTO got;

  IF got IS NULL THEN
    RETURN jsonb_build_object('ok', false, 'error', 'lock_busy');
  END IF;

  RETURN jsonb_build_object('ok', true, 'owner', got, 'lease_seconds', lease);
END;
$$;

CREATE OR REPLACE FUNCTION public.renew_onec_sync_lock(
  p_owner text,
  p_lease_seconds integer
) RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  lease integer := GREATEST(COALESCE(p_lease_seconds, 180), 30);
  got text;
BEGIN
  UPDATE public.onec_sync_lock
  SET expires_at = now() + make_interval(secs => lease)
  WHERE id = 'catalog'
    AND owner = p_owner
    AND expires_at > now()
  RETURNING owner INTO got;

  IF got IS NULL THEN
    RETURN jsonb_build_object('ok', false, 'error', 'stale_lock');
  END IF;
  RETURN jsonb_build_object('ok', true, 'owner', got);
END;
$$;

CREATE OR REPLACE FUNCTION public.release_onec_sync_lock(p_owner text)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  got text;
BEGIN
  DELETE FROM public.onec_sync_lock
  WHERE id = 'catalog' AND owner = p_owner
  RETURNING owner INTO got;
  RETURN jsonb_build_object('ok', got IS NOT NULL);
END;
$$;

CREATE OR REPLACE FUNCTION public.begin_onec_sync_run(p_owner text, p_mode text)
RETURNS uuid
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  run_id uuid;
BEGIN
  INSERT INTO public.onec_sync_runs (owner, mode, status)
  VALUES (p_owner, p_mode, 'running')
  RETURNING id INTO run_id;
  RETURN run_id;
END;
$$;

CREATE OR REPLACE FUNCTION public.finish_onec_sync_run(
  p_id uuid,
  p_status text,
  p_product_count integer,
  p_update_count integer,
  p_conflict_count integer,
  p_error text
) RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  UPDATE public.onec_sync_runs
  SET status = p_status,
      finished_at = now(),
      duration_ms = GREATEST(
        0,
        floor(extract(epoch FROM (now() - started_at)) * 1000)
      )::integer,
      product_count = p_product_count,
      update_count = p_update_count,
      conflict_count = p_conflict_count,
      error = NULLIF(btrim(COALESCE(p_error, '')), '')
  WHERE id = p_id;
END;
$$;

CREATE OR REPLACE FUNCTION public.record_skipped_onec_sync_run(
  p_owner text,
  p_mode text
) RETURNS uuid
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  run_id uuid;
BEGIN
  INSERT INTO public.onec_sync_runs (
    owner, mode, status, finished_at, duration_ms, error
  ) VALUES (
    p_owner, p_mode, 'skipped_locked', now(), 0, 'lock_busy'
  )
  RETURNING id INTO run_id;
  RETURN run_id;
END;
$$;

-- Refuse a catalog write when the named owner lost the lease.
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
  lock_owner text;
  lease_owner text;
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
  lock_owner := btrim(COALESCE(p_plan->>'lock_owner', ''));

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

  -- Live lease is mandatory. FOR UPDATE keeps the row until this transaction
  -- ends so another instance cannot steal the lease mid-apply.
  IF lock_owner = '' THEN
    RETURN jsonb_build_object('ok', false, 'error', 'stale_lock');
  END IF;

  SELECT owner INTO lease_owner
  FROM public.onec_sync_lock
  WHERE id = 'catalog'
    AND owner = lock_owner
    AND expires_at > now()
  FOR UPDATE;

  IF lease_owner IS NULL THEN
    RETURN jsonb_build_object('ok', false, 'error', 'stale_lock');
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
DECLARE
  fn text;
BEGIN
  FOREACH fn IN ARRAY ARRAY[
    'acquire_onec_sync_lock(text, integer)',
    'renew_onec_sync_lock(text, integer)',
    'release_onec_sync_lock(text)',
    'begin_onec_sync_run(text, text)',
    'finish_onec_sync_run(uuid, text, integer, integer, integer, text)',
    'record_skipped_onec_sync_run(text, text)',
    'apply_onec_catalog_plan(jsonb)'
  ]
  LOOP
    EXECUTE format('REVOKE ALL ON FUNCTION public.%s FROM PUBLIC', fn);
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
      EXECUTE format('REVOKE ALL ON FUNCTION public.%s FROM anon', fn);
    END IF;
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN
      EXECUTE format('REVOKE ALL ON FUNCTION public.%s FROM authenticated', fn);
    END IF;
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN
      EXECUTE format('GRANT EXECUTE ON FUNCTION public.%s TO service_role', fn);
    END IF;
  END LOOP;

  EXECUTE 'REVOKE ALL ON TABLE public.onec_sync_lock FROM PUBLIC';
  EXECUTE 'REVOKE ALL ON TABLE public.onec_sync_runs FROM PUBLIC';
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
    EXECUTE 'REVOKE ALL ON TABLE public.onec_sync_lock FROM anon';
    EXECUTE 'REVOKE ALL ON TABLE public.onec_sync_runs FROM anon';
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN
    EXECUTE 'REVOKE ALL ON TABLE public.onec_sync_lock FROM authenticated';
    EXECUTE 'REVOKE ALL ON TABLE public.onec_sync_runs FROM authenticated';
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN
    EXECUTE 'GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.onec_sync_lock TO service_role';
    EXECUTE 'GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.onec_sync_runs TO service_role';
  END IF;
END $$;
