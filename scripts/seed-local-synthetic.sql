-- Synthetic catalog for the local NewPharm database only.
-- Safe to re-run. Does not touch auth users or orders.

INSERT INTO public.categories (id, name)
VALUES ('local-synth', 'Локальная синтетика')
ON CONFLICT (id) DO UPDATE SET name = EXCLUDED.name;

INSERT INTO public.warehouses (external_id, name, address, phone, is_active)
VALUES (
  'LOCAL-SYNTH-WH',
  'Склад Алмагул',
  'локальный тестовый адрес',
  '+77070000001',
  true
)
ON CONFLICT (external_id) DO UPDATE
SET
  name = EXCLUDED.name,
  address = EXCLUDED.address,
  phone = EXCLUDED.phone,
  is_active = true;

INSERT INTO public.products (
  name, category, price, stock, is_active, external_id_1c, image_url
) VALUES
  ('LOCAL-SYNTH Тестовый сироп 100 мл', 'Тестовая категория', 1500, 20, true, 'LOCAL-SYNTH-001', '/images/product.png'),
  ('LOCAL-SYNTH Витамин C 500 мг', 'Тестовая категория', 890, 15, true, 'LOCAL-SYNTH-002', '/images/product.png'),
  ('LOCAL-SYNTH Неактивный образец', 'Тестовая категория', 100, 0, false, 'LOCAL-SYNTH-HIDDEN', '/images/product.png'),
  ('LOCAL-SYNTH Вне фида 1С', 'Тестовая категория', 500, 4, true, 'LOCAL-SYNTH-KEEP', '/images/product.png')
ON CONFLICT (external_id_1c) DO UPDATE
SET
  name = EXCLUDED.name,
  category = EXCLUDED.category,
  price = EXCLUDED.price,
  stock = EXCLUDED.stock,
  is_active = EXCLUDED.is_active,
  image_url = EXCLUDED.image_url,
  updated_at = now();

INSERT INTO public.product_stocks (product_id, warehouse_id, quantity)
SELECT p.id, w.id, CASE p.external_id_1c
  WHEN 'LOCAL-SYNTH-001' THEN 20
  WHEN 'LOCAL-SYNTH-002' THEN 15
  ELSE 4
END
FROM public.products p
JOIN public.warehouses w ON w.external_id = 'LOCAL-SYNTH-WH'
WHERE p.external_id_1c IN ('LOCAL-SYNTH-001', 'LOCAL-SYNTH-002', 'LOCAL-SYNTH-KEEP')
ON CONFLICT (product_id, warehouse_id) DO UPDATE
SET quantity = EXCLUDED.quantity, updated_at = now();
