# Supabase migrations (NewPharm) — stage 2

Versioned SQL for local review. **Do not apply to Production from the Cloud Agent.**

## Order of apply

1. `20261128_02_auth_otp_codes.sql` — OTP tables + consume/upsert/rate/cleanup RPCs (service_role only).
2. `20261128_03_apply_onec_catalog_plan.sql` — atomic catalog apply with `pg_try_advisory_xact_lock`; uses `warehouses.external_id` (existing Production column). Drops obsolete session lock RPCs. Unique indexes use `IF NOT EXISTS`.
3. `20261128_04_claim_order_1c.sql` — claim/finalize/reconcile/release using `orders.one_c_status` + `sent_to_1c_at` (does not overwrite `orders.status`).
4. `20261128_05_rls_grants_storage.sql` — RLS/grants/Storage + revoke dangerous RPCs.

**Removed:** `20261128_01_warehouses_external_id.sql` (duplicate `external_id_1c` column — incompatible with Production).

## Rollback

- Restore DB snapshot taken before apply, **or**
- `DISABLE ROW LEVEL SECURITY` on affected tables + drop new functions/policies listed in each file.
- OTP: `DROP TABLE auth_otp_codes, auth_otp_rate_limits CASCADE;`
- Sync: `DROP FUNCTION apply_onec_catalog_plan(jsonb);`
- Orders: drop claim/finalize/reconcile/release functions; drop `one_c_idempotency_key` only if newly added.

## Local verification

```bash
# Start local Postgres/Supabase (example)
supabase start   # or docker compose with postgres
psql "$DATABASE_URL" -f supabase/migrations/20261128_02_auth_otp_codes.sql
psql "$DATABASE_URL" -f supabase/migrations/20261128_03_apply_onec_catalog_plan.sql
psql "$DATABASE_URL" -f supabase/migrations/20261128_04_claim_order_1c.sql
psql "$DATABASE_URL" -f supabase/migrations/20261128_05_rls_grants_storage.sql
psql "$DATABASE_URL" -f scripts/test-rls-matrix.sql
psql "$DATABASE_URL" -f scripts/test-pg-integration.sql
```

## Role test matrix

| Role | Expect |
|------|--------|
| anon | SELECT active products/warehouses/stocks OK; WRITE fail; integration_* fail; dangerous RPC EXECUTE fail |
| authenticated client | own carts/orders/profiles OK; `profiles.role` escalate FAIL; order_items INSERT FAIL; payment_status UPDATE FAIL |
| authenticated staff | products write OK; orders staff OK |
| service_role | apply_onec_catalog_plan / claim_order_for_1c / consume_auth_otp OK |

## Compatibility notes

- Warehouses match 1C via existing `warehouses.external_id`.
- Checkout prefers `orders.cart_id` so `copy_cart_to_order_items` owns line copy (no double insert).
- `ONEC_SYNC_ENABLED≠1` blocks all write sync/push routes; dry-run stays read-only.
- OTP memory fallback is **forbidden** when `VERCEL_ENV=production` or `NODE_ENV=production`.
