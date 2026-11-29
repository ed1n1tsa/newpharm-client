-- Atomic claim / finalize / reconcile for 1C order export.
-- Uses existing orders.one_c_status and orders.sent_to_1c_at.
-- Does NOT overwrite orders.status with technical export states.
-- EXECUTE only for service_role.

-- Ensure columns exist (Production already has them; IF NOT EXISTS is safe).
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'orders' AND column_name = 'one_c_status'
  ) THEN
    ALTER TABLE public.orders ADD COLUMN one_c_status text;
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'orders' AND column_name = 'sent_to_1c_at'
  ) THEN
    ALTER TABLE public.orders ADD COLUMN sent_to_1c_at timestamptz;
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'orders' AND column_name = 'one_c_idempotency_key'
  ) THEN
    ALTER TABLE public.orders ADD COLUMN one_c_idempotency_key text;
  END IF;
END $$;

CREATE INDEX IF NOT EXISTS orders_one_c_status_idx ON public.orders (one_c_status);
CREATE UNIQUE INDEX IF NOT EXISTS orders_one_c_idempotency_key_uidx
  ON public.orders (one_c_idempotency_key)
  WHERE one_c_idempotency_key IS NOT NULL;

-- Claim: two parallel callers → only one gets claimed=true.
CREATE OR REPLACE FUNCTION public.claim_order_for_1c(
  p_order_id uuid,
  p_idempotency_key text DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  claimed_row public.orders%ROWTYPE;
BEGIN
  UPDATE public.orders
  SET
    one_c_status = 'exporting',
    one_c_idempotency_key = COALESCE(one_c_idempotency_key, p_idempotency_key, id::text),
    updated_at = now()
  WHERE id = p_order_id
    AND sent_to_1c_at IS NULL
    AND (
      one_c_status IS NULL
      OR one_c_status IN ('', 'pending', 'error')
    )
  RETURNING * INTO claimed_row;

  IF NOT FOUND THEN
    RETURN jsonb_build_object(
      'ok', true,
      'claimed', false,
      'reason', 'already_claimed_or_exported'
    );
  END IF;

  RETURN jsonb_build_object(
    'ok', true,
    'claimed', true,
    'order_id', claimed_row.id,
    'idempotency_key', claimed_row.one_c_idempotency_key,
    'one_c_status', claimed_row.one_c_status
  );
END;
$$;

-- Mark successfully sent (after confirmed 1C acceptance).
CREATE OR REPLACE FUNCTION public.finalize_order_1c_export(
  p_order_id uuid,
  p_external_ref text DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  updated_id uuid;
BEGIN
  UPDATE public.orders
  SET
    one_c_status = 'exported',
    sent_to_1c_at = now(),
    updated_at = now()
  WHERE id = p_order_id
    AND one_c_status = 'exporting'
  RETURNING id INTO updated_id;

  IF updated_id IS NULL THEN
    RETURN jsonb_build_object('ok', false, 'error', 'not_in_exporting');
  END IF;

  RETURN jsonb_build_object(
    'ok', true,
    'order_id', updated_id,
    'one_c_status', 'exported',
    'external_ref', p_external_ref
  );
END;
$$;

-- Timeout / unknown outcome after request may have reached 1C:
-- requires manual reconciliation; no automatic retry.
CREATE OR REPLACE FUNCTION public.mark_order_1c_needs_reconciliation(
  p_order_id uuid,
  p_reason text DEFAULT 'timeout_after_send'
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  updated_id uuid;
BEGIN
  UPDATE public.orders
  SET
    one_c_status = 'needs_reconciliation',
    updated_at = now()
  WHERE id = p_order_id
    AND one_c_status = 'exporting'
    AND sent_to_1c_at IS NULL
  RETURNING id INTO updated_id;

  IF updated_id IS NULL THEN
    RETURN jsonb_build_object('ok', false, 'error', 'not_in_exporting');
  END IF;

  RETURN jsonb_build_object(
    'ok', true,
    'order_id', updated_id,
    'one_c_status', 'needs_reconciliation',
    'reason', p_reason
  );
END;
$$;

-- Deterministic failure before/without confirmed send: release claim for retry.
CREATE OR REPLACE FUNCTION public.release_order_1c_claim(
  p_order_id uuid,
  p_error text DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  updated_id uuid;
BEGIN
  UPDATE public.orders
  SET
    one_c_status = 'error',
    updated_at = now()
  WHERE id = p_order_id
    AND one_c_status = 'exporting'
    AND sent_to_1c_at IS NULL
  RETURNING id INTO updated_id;

  IF updated_id IS NULL THEN
    RETURN jsonb_build_object('ok', false, 'error', 'not_in_exporting');
  END IF;

  RETURN jsonb_build_object(
    'ok', true,
    'order_id', updated_id,
    'one_c_status', 'error',
    'error', p_error
  );
END;
$$;

REVOKE ALL ON FUNCTION public.claim_order_for_1c(uuid, text) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.finalize_order_1c_export(uuid, text) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.mark_order_1c_needs_reconciliation(uuid, text) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.release_order_1c_claim(uuid, text) FROM PUBLIC, anon, authenticated;

GRANT EXECUTE ON FUNCTION public.claim_order_for_1c(uuid, text) TO service_role;
GRANT EXECUTE ON FUNCTION public.finalize_order_1c_export(uuid, text) TO service_role;
GRANT EXECUTE ON FUNCTION public.mark_order_1c_needs_reconciliation(uuid, text) TO service_role;
GRANT EXECUTE ON FUNCTION public.release_order_1c_claim(uuid, text) TO service_role;
