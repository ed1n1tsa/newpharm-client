/**
 * Build 1C create_doc payload from an order row with flexible item shapes.
 * Supports order_items.product_id (current) and legacy variant_id → product_variants.
 */

export type PushOrderLine = {
  Name: string;
  Id: string;
  Количество: number;
  Цена: number;
};

export function mapOrderItemsToOnec(items: any[]): PushOrderLine[] {
  const out: PushOrderLine[] = [];
  for (const oi of items || []) {
    const qty = Number(oi.qty ?? oi.quantity ?? 1) || 1;
    const price = Number(oi.price ?? 0) || 0;

    // Current schema: product_id → products
    const product = oi.product || oi.products || null;
    if (product) {
      out.push({
        Name: String(product.name || "Товар"),
        Id: String(
          product.external_id_1c || product.barcode || product.id || ""
        ),
        Количество: qty,
        Цена: price,
      });
      continue;
    }

    // Legacy: variant → product_variants → product
    const variant = oi.variant || oi.product_variants || null;
    if (variant) {
      const p = variant.product || variant.products || {};
      out.push({
        Name: String(p.name || "Товар"),
        Id: String(variant.barcode || p.external_id_1c || p.id || ""),
        Количество: qty,
        Цена: price,
      });
      continue;
    }

    // Flat fallback
    if (oi.product_id || oi.external_id_1c) {
      out.push({
        Name: String(oi.name || "Товар"),
        Id: String(oi.external_id_1c || oi.product_id),
        Количество: qty,
        Цена: price,
      });
    }
  }
  return out.filter((l) => l.Id);
}

export function buildCreateDocPayload(order: {
  phone?: string | null;
  address_json?: any;
  warehouse_name?: string | null;
  items: any[];
}): any[] {
  return [
    {
      Контрагент: "KaspyDentKZ",
      ЮрАдрес:
        order.address_json?.legalAddress ??
        order.address_json?.addressLine ??
        order.address_json?.delivery_address ??
        "—",
      Склад: order.warehouse_name || "Склад Алмагул",
      Телефон: order.phone ?? "",
      Товары: mapOrderItemsToOnec(order.items),
    },
  ];
}
