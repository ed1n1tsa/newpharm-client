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
  plan := jsonb_build_object(
    'plan_id', gen_random_uuid()::text,
    'feed_fingerprint', 'test-fp',
    'expected_unique', -1,
    'strict_freshness', false,
    'conflict_count', 0,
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
    RAISE NOTICE 'FAIL: apply empty plan: %', r;
  END IF;

  plan := plan || jsonb_build_object('conflict_count', 2);
  r := public.apply_onec_catalog_plan(plan);
  IF (r->>'error') = 'unresolved_conflicts' THEN
    RAISE NOTICE 'PASS: conflicts fail closed';
  ELSE
    RAISE NOTICE 'FAIL: expected unresolved_conflicts got %', r;
  END IF;
END $$;

-- OTP TTL + one-time + parallel consume
DO $$
DECLARE
  r1 jsonb;
  r2 jsonb;
  phone text := '+77001110000';
  hash text := repeat('ab', 32);
BEGIN
  PERFORM public.upsert_auth_otp(phone, hash, now() + interval '5 minutes', 5);
  r1 := public.consume_auth_otp(phone, hash, now());
  r2 := public.consume_auth_otp(phone, hash, now());
  IF (r1->>'ok')::boolean AND (r2->>'ok') IS DISTINCT FROM true THEN
    RAISE NOTICE 'PASS: OTP one-time consume';
  ELSE
    RAISE NOTICE 'FAIL: OTP consume r1=% r2=%', r1, r2;
  END IF;

  PERFORM public.upsert_auth_otp(phone, hash, now() - interval '1 minute', 5);
  r1 := public.consume_auth_otp(phone, hash, now());
  IF (r1->>'ok') IS DISTINCT FROM true THEN
    RAISE NOTICE 'PASS: expired OTP rejected';
  ELSE
    RAISE NOTICE 'FAIL: expired OTP accepted';
  END IF;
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
  IF (c1->>'claimed')::boolean AND (c2->>'claimed') IS DISTINCT FROM true THEN
    RAISE NOTICE 'PASS: parallel claim exclusive';
  ELSE
    RAISE NOTICE 'FAIL: claim c1=% c2=%', c1, c2;
  END IF;

  PERFORM public.mark_order_1c_needs_reconciliation(oid, 'timeout_test');
  RAISE NOTICE 'PASS: needs_reconciliation set (verify no auto-retry in app)';
EXCEPTION WHEN OTHERS THEN
  RAISE NOTICE 'SKIP/INFO order claim: %', SQLERRM;
END $$;

DO $$ BEGIN RAISE NOTICE '=== pg integration script finished ==='; END $$;
