# Supabase migrations (NewPharm)

These SQL files are **versioned locally** for review. They must **not** be applied to Production by the Cloud Agent.

## Files

1. `20261128_01_warehouses_external_id.sql` — `warehouses.external_id_1c` for strict 1C warehouse matching.
2. `20261128_02_auth_otp_codes.sql` — persistent OTP table + `consume_auth_otp` RPC (service_role only).
3. `20261128_03_sync_lock_and_hardening.sql` — advisory lock RPCs, unique `products.external_id_1c`, revoke dangerous RPC from anon.

## Apply (manual)

1. Review in SQL Editor / migration pipeline.
2. Backfill `warehouses.external_id_1c` from 1C warehouse Ids.
3. Set `ONEC_EXPECTED_MIN_UNIQUE` after measuring unique catalog size.
4. Confirm RLS/Storage policies for `cms` bucket and `profiles` role immutability.

## Compatibility

- Public catalog, cart, orders: no breaking column drops.
- OTP: app falls back to memory only when `OTP_ALLOW_MEMORY=1` or `NODE_ENV=test`.
