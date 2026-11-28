# Supabase migrations (NewPharm) — stage 2

Versioned SQL for local review. **Do not apply to Production from the Cloud Agent.**

## Order of apply

1. `20261128_02_auth_otp_codes.sql` — OTP tables + consume/upsert/rate/cleanup RPCs (service_role only).
2. `20261128_03_apply_onec_catalog_plan.sql` — atomic catalog apply with `pg_try_advisory_xact_lock`; uses `warehouses.external_id` (existing Production column). Drops obsolete session lock RPCs. Unique indexes use `IF NOT EXISTS`.
3. `20261128_04_claim_order_1c.sql` — claim/finalize/reconcile/release using `orders.one_c_status` + `sent_to_1c_at` (does not overwrite `orders.status`).
4. `20261128_05_rls_grants_storage.sql` — RLS/grants/Storage + revoke dangerous RPCs. Storage DO only when the session can act as `supabase_storage_admin`. Hosted postgres often cannot.
4b. `20261128_05_public_rls_grants.sql` — **Production path:** public RLS/grants only. Requires the six dangerous Storage write policies already removed via Dashboard. Hardens `brands` / `product_variants` / `prices` / `stocks`.
5. `20261128_06_checkout_order.sql` — atomic order + items, server price, checkout idempotency key. Rejects NULL `delivery_type`, NULL stock qty, case-duplicate product UUIDs, and qty outside 1–999 without int overflow.
6. `20261128_07_partial_catalog_conflicts.sql` — catalog plan applies the non-conflicting rows. A price conflict does not abort the plan. Mass deactivation and stock zeroing are refused before any write. `conflict_count > 0` and a conflicted insert are still refused.
7. `20261128_08_sync_lease_and_journal.sql` — lease lock for the whole sync, including the 1C GET, and the run journal. A live `lock_owner` lease is mandatory; the lease row is locked `FOR UPDATE` for the apply transaction.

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
# Local (owner/superuser): 05 with Storage. Production hosted: 05_public instead.
psql "$DATABASE_URL" -f supabase/migrations/20261128_05_rls_grants_storage.sql
# psql "$DATABASE_URL" -f supabase/migrations/20261128_05_public_rls_grants.sql
psql "$DATABASE_URL" -f supabase/migrations/20261128_06_checkout_order.sql
psql "$DATABASE_URL" -f supabase/migrations/20261128_07_partial_catalog_conflicts.sql
psql "$DATABASE_URL" -f supabase/migrations/20261128_08_sync_lease_and_journal.sql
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
- Checkout calls `create_checkout_order` (cart_id stays null). Prices come from `products`, not from the client or `cart_items`. A repeated `checkout_idempotency_key` returns the same order.
- `ONEC_SYNC_ENABLED≠1` blocks all write sync/push routes; dry-run stays read-only.
- OTP memory fallback is **forbidden** when `VERCEL_ENV=production` or `NODE_ENV=production`.
