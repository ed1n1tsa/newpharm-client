-- Atomic checkout: one transaction for the order header and its lines.
-- Server price, integer quantity, active product, warehouse stock, and cart
-- ownership are checked before any insert. Client prices are not accepted.
-- Apply after 02–05. Do not apply to Production from the agent.

ALTER TABLE public.orders
  ADD COLUMN IF NOT EXISTS checkout_idempotency_key text;

CREATE UNIQUE INDEX IF NOT EXISTS orders_user_checkout_idem_uidx
  ON public.orders (user_id, checkout_idempotency_key)
  WHERE checkout_idempotency_key IS NOT NULL;

-- A null cart_id used to delete every cart line whose cart_id is null.
CREATE OR REPLACE FUNCTION public.copy_cart_to_order_items()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  IF NEW.cart_id IS NULL THEN
    RETURN NEW;
  END IF;

  INSERT INTO public.order_items (order_id, product_id, quantity, price)
  SELECT NEW.id, ci.product_id, ci.quantity, ci.price
  FROM public.cart_items ci
  WHERE ci.cart_id = NEW.cart_id;

  DELETE FROM public.cart_items WHERE cart_id = NEW.cart_id;
  RETURN NEW;
END;
$$;

CREATE OR REPLACE FUNCTION public.create_checkout_order(
  p_user_id uuid,
  p_items jsonb,
  p_warehouse_id uuid,
  p_delivery_type text,
  p_delivery_address text,
  p_customer_name text,
  p_customer_phone text,
  p_cart_id uuid,
  p_idempotency_key text
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_existing public.orders%ROWTYPE;
  v_item jsonb;
  v_product_id uuid;
  v_qty integer;
  v_price numeric;
  v_active boolean;
  v_name text;
  v_available numeric;
  v_goods numeric := 0;
  v_delivery numeric;
  v_priced jsonb := '[]'::jsonb;
  v_shortfalls jsonb := '[]'::jsonb;
  v_order_id uuid;
  v_count integer;
  v_order public.orders%ROWTYPE;
BEGIN
  IF p_user_id IS NULL OR NOT EXISTS (SELECT 1 FROM auth.users WHERE id = p_user_id) THEN
    RETURN jsonb_build_object('ok', false, 'http_status', 401, 'error', 'Требуется вход');
  END IF;
  IF p_idempotency_key IS NULL OR p_idempotency_key !~ '^[A-Za-z0-9_-]{8,80}$' THEN
    RETURN jsonb_build_object('ok', false, 'http_status', 400, 'error', 'Нужен ключ идемпотентности заказа');
  END IF;
  IF p_customer_phone IS NULL OR length(p_customer_phone) < 11 THEN
    RETURN jsonb_build_object('ok', false, 'http_status', 400, 'error', 'Укажите телефон');
  END IF;
  IF p_delivery_type IS NULL OR p_delivery_type NOT IN ('pickup', 'delivery') THEN
    RETURN jsonb_build_object('ok', false, 'http_status', 400, 'error', 'Некорректный тип доставки');
  END IF;
  IF p_delivery_type = 'delivery' AND coalesce(btrim(p_delivery_address), '') = '' THEN
    RETURN jsonb_build_object('ok', false, 'http_status', 400, 'error', 'Укажите адрес доставки');
  END IF;
  IF jsonb_typeof(p_items) IS DISTINCT FROM 'array'
     OR jsonb_array_length(p_items) < 1
     OR jsonb_array_length(p_items) > 50 THEN
    RETURN jsonb_build_object('ok', false, 'http_status', 400, 'error', 'Корзина пуста');
  END IF;
  IF (
    SELECT count(*) FROM jsonb_array_elements(p_items)
  ) IS DISTINCT FROM (
    SELECT count(DISTINCT lower(e->>'product_id')) FROM jsonb_array_elements(p_items) e
  ) THEN
    RETURN jsonb_build_object('ok', false, 'http_status', 400, 'error', 'Повторяющийся товар в заказе');
  END IF;

  PERFORM pg_advisory_xact_lock(hashtext(p_user_id::text || ':' || p_idempotency_key)::bigint);

  SELECT * INTO v_existing
  FROM public.orders
  WHERE user_id = p_user_id
    AND checkout_idempotency_key = p_idempotency_key;
  IF FOUND THEN
    RETURN jsonb_build_object(
      'ok', true,
      'idempotent', true,
      'order', jsonb_build_object(
        'id', v_existing.id,
        'status', v_existing.status,
        'payment_status', v_existing.payment_status,
        'total', v_existing.total,
        'warehouse_id', v_existing.warehouse_id,
        'delivery_type', v_existing.delivery_type,
        'one_c_status', v_existing.one_c_status
      )
    );
  END IF;

  IF p_warehouse_id IS NULL OR NOT EXISTS (
    SELECT 1 FROM public.warehouses
    WHERE id = p_warehouse_id AND COALESCE(is_active, true)
    FOR UPDATE
  ) THEN
    RETURN jsonb_build_object('ok', false, 'http_status', 400, 'error', 'Аптека недоступна');
  END IF;

  IF p_cart_id IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM public.carts
    WHERE id = p_cart_id AND user_id = p_user_id
    FOR UPDATE
  ) THEN
    RETURN jsonb_build_object(
      'ok', false, 'http_status', 403, 'error', 'Корзина не принадлежит пользователю'
    );
  END IF;

  FOR v_item IN
    SELECT e FROM jsonb_array_elements(p_items) AS t(e)
    ORDER BY e->>'product_id'
  LOOP
    IF (v_item->>'product_id') IS NULL
       OR (v_item->>'product_id') !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' THEN
      RETURN jsonb_build_object('ok', false, 'http_status', 400, 'error', 'Некорректный товар');
    END IF;
    -- Cap digits before ::integer so values above int4 do not raise 22P02.
    IF (v_item->>'qty') IS NULL OR (v_item->>'qty') !~ '^[0-9]{1,3}$' THEN
      RETURN jsonb_build_object('ok', false, 'http_status', 400, 'error', 'Некорректное количество');
    END IF;
    v_product_id := (v_item->>'product_id')::uuid;
    v_qty := (v_item->>'qty')::integer;
    IF v_qty < 1 OR v_qty > 999 THEN
      RETURN jsonb_build_object('ok', false, 'http_status', 400, 'error', 'Некорректное количество');
    END IF;

    SELECT price, is_active, name
      INTO v_price, v_active, v_name
    FROM public.products
    WHERE id = v_product_id
    FOR UPDATE;
    IF NOT FOUND THEN
      RETURN jsonb_build_object('ok', false, 'http_status', 400, 'error', 'Товар не найден');
    END IF;
    IF v_active IS FALSE THEN
      RETURN jsonb_build_object(
        'ok', false, 'http_status', 400,
        'error', format('Товар недоступен: %s', COALESCE(v_name, v_product_id::text))
      );
    END IF;
    IF v_price IS NULL OR v_price < 0 THEN
      RETURN jsonb_build_object('ok', false, 'http_status', 400, 'error', 'У товара нет цены');
    END IF;

    SELECT quantity INTO v_available
    FROM public.product_stocks
    WHERE product_id = v_product_id AND warehouse_id = p_warehouse_id
    FOR UPDATE;
    IF NOT FOUND OR v_available IS NULL THEN
      v_available := 0;
    END IF;
    IF v_qty > v_available THEN
      v_shortfalls := v_shortfalls || jsonb_build_object(
        'product_id', v_product_id,
        'name', v_name,
        'requested', v_qty,
        'available', v_available
      );
    END IF;

    v_goods := v_goods + (v_price * v_qty);
    v_priced := v_priced || jsonb_build_object(
      'product_id', v_product_id,
      'qty', v_qty,
      'price', v_price
    );
  END LOOP;

  IF jsonb_array_length(v_shortfalls) > 0 THEN
    RETURN jsonb_build_object(
      'ok', false,
      'http_status', 409,
      'error', 'Некоторые позиции недоступны в выбранной аптеке',
      'shortfalls', v_shortfalls
    );
  END IF;

  v_delivery := CASE WHEN p_delivery_type = 'delivery' THEN 1000 ELSE 0 END;

  INSERT INTO public.orders (
    user_id, cart_id, phone, customer_phone, customer_name,
    warehouse_id, delivery_type, delivery_address, delivery_cost,
    total, currency, payment_status, status, one_c_status,
    address_json, checkout_idempotency_key
  ) VALUES (
    p_user_id,
    NULL,
    p_customer_phone,
    p_customer_phone,
    NULLIF(btrim(COALESCE(p_customer_name, '')), ''),
    p_warehouse_id,
    p_delivery_type,
    CASE WHEN p_delivery_type = 'delivery' THEN btrim(p_delivery_address) ELSE NULL END,
    v_delivery,
    v_goods + v_delivery,
    'KZT',
    'unpaid',
    'new',
    'pending',
    CASE
      WHEN p_delivery_type = 'delivery' THEN jsonb_build_object('addressLine', btrim(p_delivery_address))
      ELSE jsonb_build_object('pickup', true, 'warehouse_id', p_warehouse_id)
    END,
    p_idempotency_key
  )
  RETURNING id INTO v_order_id;

  INSERT INTO public.order_items (order_id, product_id, quantity, price)
  SELECT
    v_order_id,
    (e->>'product_id')::uuid,
    (e->>'qty')::integer,
    (e->>'price')::numeric
  FROM jsonb_array_elements(v_priced) AS t(e);

  GET DIAGNOSTICS v_count = ROW_COUNT;
  IF v_count IS DISTINCT FROM jsonb_array_length(v_priced) THEN
    RAISE EXCEPTION 'order_items count mismatch';
  END IF;

  IF p_cart_id IS NOT NULL THEN
    DELETE FROM public.cart_items WHERE cart_id = p_cart_id;
  END IF;

  SELECT * INTO v_order FROM public.orders WHERE id = v_order_id;
  RETURN jsonb_build_object(
    'ok', true,
    'idempotent', false,
    'order', jsonb_build_object(
      'id', v_order.id,
      'status', v_order.status,
      'payment_status', v_order.payment_status,
      'total', v_order.total,
      'warehouse_id', v_order.warehouse_id,
      'delivery_type', v_order.delivery_type,
      'one_c_status', v_order.one_c_status
    )
  );
EXCEPTION
  WHEN unique_violation THEN
    SELECT * INTO v_existing
    FROM public.orders
    WHERE user_id = p_user_id
      AND checkout_idempotency_key = p_idempotency_key;
    IF NOT FOUND THEN
      RAISE;
    END IF;
    RETURN jsonb_build_object(
      'ok', true,
      'idempotent', true,
      'order', jsonb_build_object(
        'id', v_existing.id,
        'status', v_existing.status,
        'payment_status', v_existing.payment_status,
        'total', v_existing.total,
        'warehouse_id', v_existing.warehouse_id,
        'delivery_type', v_existing.delivery_type,
        'one_c_status', v_existing.one_c_status
      )
    );
END;
$$;

REVOKE ALL ON FUNCTION public.create_checkout_order(uuid, jsonb, uuid, text, text, text, text, uuid, text)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.create_checkout_order(uuid, jsonb, uuid, text, text, text, text, uuid, text)
  TO service_role;
