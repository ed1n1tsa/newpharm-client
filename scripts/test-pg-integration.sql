-- Integration scenarios for isolated local Postgres (NO Production credentials).
-- Requires migrations 02–05 and base schema (products, warehouses, product_stocks, orders, ...).
-- Cloud Agent: NOT EXECUTED (docker/psql unavailable).

\set ON_ERROR_STOP on

-- Parallel sync lock: second call in same xact cannot take lock — use two sessions manually:
-- Session A: BEGIN; SELECT apply_onec_catalog_plan(...); -- hold
-- Session B: SELECT apply_onec_catalog_plan(...); -- expect lock_busy

DO $$
DECLARE
  r jsonb;
  plan jsonb;
BEGIN
  DELETE FROM public.onec_sync_lock WHERE id = 'catalog';
  IF (public.acquire_onec_sync_lock('pg-int-empty', 60)->>'ok') IS DISTINCT FROM 'true' THEN
    RAISE EXCEPTION 'FAIL: could not acquire lease for empty plan';
  END IF;

  plan := jsonb_build_object(
    'plan_id', gen_random_uuid()::text,
    'feed_fingerprint', 'test-fp',
    'expected_unique', -1,
    'strict_freshness', false,
    'conflict_count', 0,
    'lock_owner', 'pg-int-empty',
    'inserts', '[]'::jsonb,
    'price_updates', '[]'::jsonb,
    'stock_header_updates', '[]'::jsonb,
    'stock_upserts', '[]'::jsonb,
    'stock_zeros', '[]'::jsonb,
    'deactivates', '[]'::jsonb
  );
  r := public.apply_onec_catalog_plan(plan);
  IF (r->>'ok')::boolean THEN
    RAISE NOTICE 'PASS: apply_onec_catalog_plan empty plan ok';
  ELSE
    RAISE EXCEPTION 'FAIL: apply empty plan: %', r;
  END IF;

  plan := plan || jsonb_build_object(
    'conflict_count', 2,
    'inserts', jsonb_build_array(jsonb_build_object(
      'external_id_1c', 'LOCAL-CONFLICT-SHOULD-NOT-INSERT',
      'name', 'conflict insert',
      'price', 1,
      'stock', 1
    ))
  );
  r := public.apply_onec_catalog_plan(plan);
  IF (r->>'error') IS DISTINCT FROM 'unresolved_conflicts' THEN
    RAISE EXCEPTION 'FAIL: expected unresolved_conflicts got %', r;
  END IF;
  IF EXISTS (
    SELECT 1 FROM public.products
    WHERE external_id_1c = 'LOCAL-CONFLICT-SHOULD-NOT-INSERT'
  ) THEN
    RAISE EXCEPTION 'FAIL: conflict plan wrote a product';
  END IF;
  PERFORM public.release_onec_sync_lock('pg-int-empty');
  RAISE NOTICE 'PASS: conflicts fail closed without writes';
END $$;

-- Mass deactivate, stock zero, and a conflicted insert are refused before any write.
DO $$
DECLARE
  r jsonb;
  pid uuid;
  wh uuid;
  wh_ext text;
  qty numeric;
BEGIN
  INSERT INTO public.products (name, external_id_1c, price, stock, is_active)
  VALUES ('mass guard', 'LOCAL-MASS-GUARD', 10, 4, true)
  RETURNING id INTO pid;

  SELECT id, external_id INTO wh, wh_ext
  FROM public.warehouses
  WHERE external_id IS NOT NULL
  LIMIT 1;

  IF wh IS NULL THEN
    RAISE EXCEPTION 'FAIL: no warehouse for mass-guard test';
  END IF;

  INSERT INTO public.product_stocks (product_id, warehouse_id, quantity)
  VALUES (pid, wh, 4);

  r := public.apply_onec_catalog_plan(jsonb_build_object(
    'plan_id', 'mass-deact',
    'feed_fingerprint', 'mass-deact',
    'expected_unique', -1,
    'strict_freshness', false,
    'conflict_count', 0,
    'inserts', jsonb_build_array(jsonb_build_object(
      'external_id_1c', 'LOCAL-MASS-SHOULD-NOT',
      'name', 'should not',
      'price', 1,
      'stock', 1
    )),
    'price_updates', '[]'::jsonb,
    'stock_header_updates', '[]'::jsonb,
    'stock_upserts', '[]'::jsonb,
    'stock_zeros', '[]'::jsonb,
    'deactivates', jsonb_build_array(jsonb_build_object('id', pid))
  ));
  IF (r->>'error') IS DISTINCT FROM 'mass_deactivate_forbidden' THEN
    RAISE EXCEPTION 'FAIL: mass deactivate got %', r;
  END IF;
  IF EXISTS (SELECT 1 FROM public.products WHERE external_id_1c = 'LOCAL-MASS-SHOULD-NOT') THEN
    RAISE EXCEPTION 'FAIL: deactivate plan inserted a product';
  END IF;
  IF (SELECT is_active FROM public.products WHERE id = pid) IS DISTINCT FROM true THEN
    RAISE EXCEPTION 'FAIL: product was deactivated';
  END IF;

  r := public.apply_onec_catalog_plan(jsonb_build_object(
    'plan_id', 'mass-zero',
    'feed_fingerprint', 'mass-zero',
    'expected_unique', -1,
    'strict_freshness', false,
    'conflict_count', 0,
    'inserts', '[]'::jsonb,
    'price_updates', '[]'::jsonb,
    'stock_header_updates', '[]'::jsonb,
    'stock_upserts', '[]'::jsonb,
    'stock_zeros', jsonb_build_array(jsonb_build_object(
      'product_external_id', 'LOCAL-MASS-GUARD',
      'warehouse_external_id', wh_ext
    )),
    'deactivates', '[]'::jsonb
  ));
  IF (r->>'error') IS DISTINCT FROM 'mass_stock_zero_forbidden' THEN
    RAISE EXCEPTION 'FAIL: stock zero got %', r;
  END IF;
  SELECT quantity INTO qty FROM public.product_stocks
  WHERE product_id = pid AND warehouse_id = wh;
  IF qty IS DISTINCT FROM 4 THEN
    RAISE EXCEPTION 'FAIL: stock was zeroed %', qty;
  END IF;

  r := public.apply_onec_catalog_plan(jsonb_build_object(
    'plan_id', 'conflict-insert',
    'feed_fingerprint', 'conflict-insert',
    'expected_unique', -1,
    'strict_freshness', false,
    'conflict_count', 0,
    'inserts', jsonb_build_array(jsonb_build_object(
      'external_id_1c', 'LOCAL-CONFLICT-INSERT',
      'name', 'conflict',
      'price', 1,
      'stock', 1,
      'price_conflict', true
    )),
    'price_updates', '[]'::jsonb,
    'stock_header_updates', '[]'::jsonb,
    'stock_upserts', '[]'::jsonb,
    'stock_zeros', '[]'::jsonb,
    'deactivates', '[]'::jsonb
  ));
  IF (r->>'error') IS DISTINCT FROM 'conflicted_insert' THEN
    RAISE EXCEPTION 'FAIL: conflicted insert got %', r;
  END IF;
  IF EXISTS (SELECT 1 FROM public.products WHERE external_id_1c = 'LOCAL-CONFLICT-INSERT') THEN
    RAISE EXCEPTION 'FAIL: conflicted insert wrote a product';
  END IF;

  DELETE FROM public.product_stocks WHERE product_id = pid;
  DELETE FROM public.products WHERE id = pid OR external_id_1c IN (
    'LOCAL-MASS-GUARD', 'LOCAL-MASS-SHOULD-NOT', 'LOCAL-CONFLICT-INSERT'
  );
  RAISE NOTICE 'PASS: mass deactivate, stock zero, and conflicted insert refused';
END $$;

-- A plan without lock_owner, or whose owner does not hold a live lease, writes nothing.
DO $$
DECLARE
  r jsonb;
BEGIN
  DELETE FROM public.onec_sync_lock WHERE id = 'catalog';
  r := public.apply_onec_catalog_plan(jsonb_build_object(
    'plan_id', 'missing-lock',
    'feed_fingerprint', 'missing-lock',
    'expected_unique', -1,
    'strict_freshness', false,
    'conflict_count', 0,
    'inserts', jsonb_build_array(jsonb_build_object(
      'external_id_1c', 'LOCAL-MISSING-LOCK',
      'name', 'missing',
      'price', 1,
      'stock', 1
    )),
    'price_updates', '[]'::jsonb,
    'stock_header_updates', '[]'::jsonb,
    'stock_upserts', '[]'::jsonb,
    'stock_zeros', '[]'::jsonb,
    'deactivates', '[]'::jsonb
  ));
  IF (r->>'error') IS DISTINCT FROM 'stale_lock' THEN
    RAISE EXCEPTION 'FAIL: empty lock_owner got %', r;
  END IF;
  IF EXISTS (
    SELECT 1 FROM public.products WHERE external_id_1c = 'LOCAL-MISSING-LOCK'
  ) THEN
    RAISE EXCEPTION 'FAIL: empty lock_owner inserted a product';
  END IF;

  r := public.apply_onec_catalog_plan(jsonb_build_object(
    'plan_id', 'stale-lock',
    'feed_fingerprint', 'stale-lock',
    'expected_unique', -1,
    'strict_freshness', false,
    'conflict_count', 0,
    'lock_owner', 'expired-owner',
    'inserts', jsonb_build_array(jsonb_build_object(
      'external_id_1c', 'LOCAL-STALE-LOCK',
      'name', 'stale',
      'price', 1,
      'stock', 1
    )),
    'price_updates', '[]'::jsonb,
    'stock_header_updates', '[]'::jsonb,
    'stock_upserts', '[]'::jsonb,
    'stock_zeros', '[]'::jsonb,
    'deactivates', '[]'::jsonb
  ));
  IF (r->>'error') IS DISTINCT FROM 'stale_lock' THEN
    RAISE EXCEPTION 'FAIL: stale lock got %', r;
  END IF;
  IF EXISTS (
    SELECT 1 FROM public.products WHERE external_id_1c = 'LOCAL-STALE-LOCK'
  ) THEN
    RAISE EXCEPTION 'FAIL: stale plan inserted a product';
  END IF;
  RAISE NOTICE 'PASS: stale lock does not apply the plan';
END $$;

-- Rollback: invalid uuid after a valid insert aborts the whole function transaction.
DO $$
DECLARE
  plan jsonb;
BEGIN
  DELETE FROM public.onec_sync_lock WHERE id = 'catalog';
  IF (public.acquire_onec_sync_lock('pg-int-rollback', 60)->>'ok') IS DISTINCT FROM 'true' THEN
    RAISE EXCEPTION 'FAIL: could not acquire lease for rollback plan';
  END IF;
  plan := jsonb_build_object(
    'plan_id', 'rollback-plan',
    'feed_fingerprint', 'rollback-fp',
    'expected_unique', -1,
    'strict_freshness', false,
    'conflict_count', 0,
    'lock_owner', 'pg-int-rollback',
    'inserts', jsonb_build_array(jsonb_build_object(
      'external_id_1c', 'LOCAL-ROLLBACK-SKU',
      'name', 'rollback sku',
      'price', 10,
      'stock', 1
    )),
    'price_updates', jsonb_build_array(jsonb_build_object(
      'id', 'not-a-uuid',
      'price', 1
    )),
    'stock_header_updates', '[]'::jsonb,
    'stock_upserts', '[]'::jsonb,
    'stock_zeros', '[]'::jsonb,
    'deactivates', '[]'::jsonb
  );
  BEGIN
    PERFORM public.apply_onec_catalog_plan(plan);
    RAISE EXCEPTION 'FAIL: invalid price update did not abort apply';
  EXCEPTION
    WHEN invalid_text_representation THEN
      NULL;
    WHEN OTHERS THEN
      IF SQLSTATE = '22P02' THEN
        NULL;
      ELSE
        RAISE EXCEPTION 'FAIL: unexpected apply error % %', SQLSTATE, SQLERRM;
      END IF;
  END;
  IF EXISTS (
    SELECT 1 FROM public.products WHERE external_id_1c = 'LOCAL-ROLLBACK-SKU'
  ) THEN
    RAISE EXCEPTION 'FAIL: rollback left LOCAL-ROLLBACK-SKU';
  END IF;
  PERFORM public.release_onec_sync_lock('pg-int-rollback');
  RAISE NOTICE 'PASS: apply rolls back partial insert';
END $$;

-- Successful atomic insert of two synthetic SKUs, then remove them.
DO $$
DECLARE
  r jsonb;
  plan jsonb;
  n integer;
BEGIN
  DELETE FROM public.onec_sync_lock WHERE id = 'catalog';
  IF (public.acquire_onec_sync_lock('pg-int-atomic', 60)->>'ok') IS DISTINCT FROM 'true' THEN
    RAISE EXCEPTION 'FAIL: could not acquire lease for atomic plan';
  END IF;
  plan := jsonb_build_object(
    'plan_id', 'atomic-plan',
    'feed_fingerprint', 'atomic-fp',
    'expected_unique', -1,
    'strict_freshness', false,
    'conflict_count', 0,
    'lock_owner', 'pg-int-atomic',
    'inserts', jsonb_build_array(
      jsonb_build_object('external_id_1c', 'LOCAL-ATOMIC-1', 'name', 'atomic 1', 'price', 11, 'stock', 2),
      jsonb_build_object('external_id_1c', 'LOCAL-ATOMIC-2', 'name', 'atomic 2', 'price', 12, 'stock', 3)
    ),
    'price_updates', '[]'::jsonb,
    'stock_header_updates', '[]'::jsonb,
    'stock_upserts', '[]'::jsonb,
    'stock_zeros', '[]'::jsonb,
    'deactivates', '[]'::jsonb
  );
  r := public.apply_onec_catalog_plan(plan);
  IF (r->>'ok') IS DISTINCT FROM 'true' THEN
    RAISE EXCEPTION 'FAIL: atomic apply %', r;
  END IF;
  SELECT count(*) INTO n FROM public.products
  WHERE external_id_1c IN ('LOCAL-ATOMIC-1', 'LOCAL-ATOMIC-2')
    AND is_active IS FALSE;
  IF n <> 2 THEN
    RAISE EXCEPTION 'FAIL: expected 2 inactive inserts, got %', n;
  END IF;
  DELETE FROM public.products WHERE external_id_1c IN ('LOCAL-ATOMIC-1', 'LOCAL-ATOMIC-2');
  PERFORM public.release_onec_sync_lock('pg-int-atomic');
  RAISE NOTICE 'PASS: atomic insert of inactive products';
END $$;

-- OTP TTL + one-time + parallel consume
DO $$
DECLARE
  r1 jsonb;
  r2 jsonb;
  v_phone text := '+77001110000';
  hash text := repeat('ab', 32);
BEGIN
  PERFORM public.upsert_auth_otp(v_phone, hash, now() + interval '5 minutes', 5);
  r1 := public.consume_auth_otp(v_phone, hash, now());
  r2 := public.consume_auth_otp(v_phone, hash, now());
  IF (r1->>'ok')::boolean AND COALESCE((r2->>'ok')::boolean, false) = false THEN
    RAISE NOTICE 'PASS: OTP one-time consume';
  ELSE
    RAISE EXCEPTION 'FAIL: OTP consume r1=% r2=%', r1, r2;
  END IF;

  PERFORM public.upsert_auth_otp(v_phone, hash, now() - interval '1 minute', 5);
  r1 := public.consume_auth_otp(v_phone, hash, now());
  IF (r1->>'ok') IS DISTINCT FROM 'true' THEN
    RAISE NOTICE 'PASS: expired OTP rejected';
  ELSE
    RAISE EXCEPTION 'FAIL: expired OTP accepted';
  END IF;

  -- Resend while the code is still valid keeps the attempt counter.
  PERFORM public.upsert_auth_otp(v_phone, hash, now() + interval '5 minutes', 5);
  PERFORM public.consume_auth_otp(v_phone, repeat('cd', 32), now());
  PERFORM public.consume_auth_otp(v_phone, repeat('cd', 32), now());
  PERFORM public.upsert_auth_otp(v_phone, hash, now() + interval '5 minutes', 5);
  IF (SELECT attempts FROM public.auth_otp_codes WHERE phone = v_phone) <> 2 THEN
    RAISE EXCEPTION 'FAIL: resend reset attempts while code still valid';
  END IF;
  RAISE NOTICE 'PASS: resend keeps attempts';

  -- After expiry, the next send resets attempts and the new code works.
  UPDATE public.auth_otp_codes
  SET attempts = 5, expires_at = now() - interval '1 minute'
  WHERE phone = v_phone;
  PERFORM public.upsert_auth_otp(v_phone, hash, now() + interval '5 minutes', 5);
  IF (SELECT attempts FROM public.auth_otp_codes WHERE phone = v_phone) <> 0 THEN
    RAISE EXCEPTION 'FAIL: attempts not reset after lockout expiry';
  END IF;
  r1 := public.consume_auth_otp(v_phone, hash, now());
  IF (r1->>'ok') IS DISTINCT FROM 'true' THEN
    RAISE EXCEPTION 'FAIL: new code after expiry rejected %', r1;
  END IF;
  RAISE NOTICE 'PASS: attempts reset after expiry';
  DELETE FROM public.auth_otp_codes WHERE phone = v_phone;
END $$;

-- Rate window uses now(), frozen inside one transaction, so the wait is between statements.
DELETE FROM public.auth_otp_rate_limits WHERE bucket = '+77001110000:win';
DO $$
DECLARE
  r jsonb;
BEGIN
  PERFORM public.check_auth_otp_rate('+77001110000:win', 1, 1);
  r := public.check_auth_otp_rate('+77001110000:win', 1, 1);
  IF (r->>'ok') IS DISTINCT FROM 'false' THEN
    RAISE EXCEPTION 'FAIL: rate limit did not trip %', r;
  END IF;
  RAISE NOTICE 'PASS: OTP rate limit trips';
END $$;
\! sleep 2
DO $$
DECLARE
  r jsonb;
BEGIN
  r := public.check_auth_otp_rate('+77001110000:win', 1, 1);
  IF (r->>'ok') IS DISTINCT FROM 'true' THEN
    RAISE EXCEPTION 'FAIL: rate window did not reset %', r;
  END IF;
  DELETE FROM public.auth_otp_rate_limits WHERE bucket = '+77001110000:win';
  RAISE NOTICE 'PASS: OTP rate window reset';
END $$;

-- Order claim exclusivity
DO $$
DECLARE
  oid uuid;
  c1 jsonb;
  c2 jsonb;
BEGIN
  IF NOT EXISTS (SELECT 1 FROM information_schema.tables WHERE table_name='orders') THEN
    RAISE NOTICE 'SKIP: orders table missing';
    RETURN;
  END IF;

  INSERT INTO public.orders (id, status, payment_status, one_c_status)
  VALUES (gen_random_uuid(), 'new', 'unpaid', 'pending')
  RETURNING id INTO oid;

  c1 := public.claim_order_for_1c(oid, 'key-' || oid::text);
  c2 := public.claim_order_for_1c(oid, 'key-' || oid::text);
  IF (c1->>'claimed') = 'true' AND COALESCE(c2->>'claimed', 'false') <> 'true' THEN
    RAISE NOTICE 'PASS: second claim does not double-export';
  ELSE
    RAISE EXCEPTION 'FAIL: claim c1=% c2=%', c1, c2;
  END IF;

  IF (SELECT status FROM public.orders WHERE id = oid) IS DISTINCT FROM 'new' THEN
    RAISE EXCEPTION 'FAIL: claim overwrote orders.status';
  END IF;

  PERFORM public.mark_order_1c_needs_reconciliation(oid, 'timeout_test');
  IF (SELECT one_c_status FROM public.orders WHERE id = oid) IS DISTINCT FROM 'needs_reconciliation' THEN
    RAISE EXCEPTION 'FAIL: needs_reconciliation not set';
  END IF;
  c2 := public.claim_order_for_1c(oid, 'key-' || oid::text);
  IF (c2->>'claimed') = 'true' THEN
    RAISE EXCEPTION 'FAIL: claim allowed after reconciliation %', c2;
  END IF;
  DELETE FROM public.orders WHERE id = oid;
  RAISE NOTICE 'PASS: timeout moves to needs_reconciliation and blocks retry';
END $$;

-- Checkout edge cases: NULL delivery, case-dup UUID, qty overflow, NULL stock qty.
DO $$
DECLARE
  r jsonb;
  uid uuid;
  wid uuid;
  pid uuid;
  upper_id text;
  lower_id text;
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_proc p
    JOIN pg_namespace n ON n.oid = p.pronamespace
    WHERE n.nspname = 'public' AND p.proname = 'create_checkout_order'
  ) THEN
    RAISE NOTICE 'SKIP: create_checkout_order absent';
    RETURN;
  END IF;

  SELECT id INTO uid FROM auth.users LIMIT 1;
  IF uid IS NULL THEN
    RAISE EXCEPTION 'FAIL: no auth.users row for checkout edge tests';
  END IF;
  SELECT id INTO wid FROM public.warehouses WHERE COALESCE(is_active, true) LIMIT 1;
  IF wid IS NULL THEN
    RAISE EXCEPTION 'FAIL: no warehouse for checkout edge tests';
  END IF;

  INSERT INTO public.products (name, price, stock, is_active)
  VALUES ('checkout-edge', 10, 5, true)
  RETURNING id INTO pid;
  INSERT INTO public.product_stocks (product_id, warehouse_id, quantity)
  VALUES (pid, wid, NULL);

  r := public.create_checkout_order(
    uid,
    jsonb_build_array(jsonb_build_object('product_id', pid::text, 'qty', '1')),
    wid, NULL, NULL, 'Edge', '+77001112233', NULL, 'edge-null-deliv01'
  );
  IF (r->>'error') IS DISTINCT FROM 'Некорректный тип доставки' THEN
    RAISE EXCEPTION 'FAIL: NULL delivery_type got %', r;
  END IF;

  r := public.create_checkout_order(
    uid,
    jsonb_build_array(jsonb_build_object('product_id', pid::text, 'qty', '1')),
    wid, 'pickup', NULL, 'Edge', '+77001112233', NULL, 'edge-null-stock01'
  );
  IF (r->>'http_status')::int IS DISTINCT FROM 409 THEN
    RAISE EXCEPTION 'FAIL: NULL stock qty should 409, got %', r;
  END IF;

  upper_id := upper(pid::text);
  lower_id := lower(pid::text);
  r := public.create_checkout_order(
    uid,
    jsonb_build_array(
      jsonb_build_object('product_id', upper_id, 'qty', '1'),
      jsonb_build_object('product_id', lower_id, 'qty', '1')
    ),
    wid, 'pickup', NULL, 'Edge', '+77001112233', NULL, 'edge-dup-case0001'
  );
  IF (r->>'error') IS DISTINCT FROM 'Повторяющийся товар в заказе' THEN
    RAISE EXCEPTION 'FAIL: case-dup UUID got %', r;
  END IF;

  r := public.create_checkout_order(
    uid,
    jsonb_build_array(jsonb_build_object('product_id', pid::text, 'qty', '2147483648')),
    wid, 'pickup', NULL, 'Edge', '+77001112233', NULL, 'edge-qty-overflow1'
  );
  IF (r->>'error') IS DISTINCT FROM 'Некорректное количество' THEN
    RAISE EXCEPTION 'FAIL: qty overflow got %', r;
  END IF;
  IF EXISTS (
    SELECT 1 FROM public.orders
    WHERE checkout_idempotency_key IN (
      'edge-null-deliv01', 'edge-null-stock01', 'edge-dup-case0001', 'edge-qty-overflow1'
    )
  ) THEN
    RAISE EXCEPTION 'FAIL: rejected checkout left an order';
  END IF;

  DELETE FROM public.product_stocks WHERE product_id = pid;
  DELETE FROM public.products WHERE id = pid;
  RAISE NOTICE 'PASS: checkout rejects NULL delivery, NULL stock, case-dup UUID, qty overflow';
END $$;

DO $$ BEGIN RAISE NOTICE '=== pg integration script finished ==='; END $$;
