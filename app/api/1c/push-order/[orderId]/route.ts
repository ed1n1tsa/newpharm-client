import { NextRequest, NextResponse } from "next/server";
import {
  getSupabaseAdmin,
  isSupabaseAdminConfigured,
} from "@/lib/supabase-admin";
import { authorizeOnecSync } from "@/lib/onec-sync-auth";
import { buildCreateDocPayload } from "@/lib/push-order";

function basicAuth() {
  const token = Buffer.from(
    `${process.env.ONEC_USER}:${process.env.ONEC_PASS}`
  ).toString("base64");
  return `Basic ${token}`;
}

/**
 * Export order to 1C.
 * Supports product_id schema; falls back to legacy variant_id.
 * Set ONEC_PUSH_MOCK=1 to skip real HTTP POST (tests).
 */
export async function POST(req: NextRequest, context: any) {
  const auth = await authorizeOnecSync(req);
  if (!auth.ok) {
    return NextResponse.json(
      { ok: false, error: auth.error },
      { status: auth.status }
    );
  }

  if (!isSupabaseAdminConfigured()) {
    return NextResponse.json(
      { ok: false, error: "Supabase admin не настроен" },
      { status: 503 }
    );
  }

  const orderId =
    context?.params?.orderId ||
    (await context?.params)?.orderId;
  const sb = getSupabaseAdmin();

  // Idempotency: already exported
  const { data: existing } = await sb
    .from("orders")
    .select("id, status, phone, address_json, warehouse_id")
    .eq("id", orderId)
    .maybeSingle();

  if (!existing) {
    return NextResponse.json({ ok: false, error: "Order not found" }, { status: 404 });
  }
  if (existing.status === "exported_to_1c") {
    return NextResponse.json({
      ok: true,
      idempotent: true,
      message: "Уже экспортирован",
    });
  }

  // Prefer current schema
  let items: any[] = [];
  const modern = await sb
    .from("order_items")
    .select(
      "qty:quantity, quantity, price, product_id, product:products(id, name, external_id_1c)"
    )
    .eq("order_id", orderId);

  if (!modern.error && modern.data?.length) {
    items = modern.data;
  } else {
    // Legacy variant path
    const legacy = await sb
      .from("order_items")
      .select(
        `
        qty, quantity, price,
        variant:product_variants(
          barcode,
          product:products(name, external_id_1c)
        )
      `
      )
      .eq("order_id", orderId);
    if (legacy.error) {
      return NextResponse.json(
        { ok: false, error: legacy.error.message || modern.error?.message },
        { status: 500 }
      );
    }
    items = legacy.data || [];
  }

  let warehouseName: string | null = null;
  if (existing.warehouse_id) {
    const { data: wh } = await sb
      .from("warehouses")
      .select("name")
      .eq("id", existing.warehouse_id)
      .maybeSingle();
    warehouseName = wh?.name ?? null;
  }

  const payload = buildCreateDocPayload({
    phone: existing.phone,
    address_json: existing.address_json,
    warehouse_name: warehouseName,
    items,
  });

  if (!payload[0]?.Товары?.length) {
    return NextResponse.json(
      { ok: false, error: "Нет позиций заказа для выгрузки в 1С" },
      { status: 400 }
    );
  }

  const mock =
    process.env.ONEC_PUSH_MOCK === "1" ||
    process.env.ONEC_PUSH_MOCK === "true" ||
    process.env.ONEC_MOCK === "1";

  let text = '{"mock":true}';
  let status = 200;

  if (!mock) {
    const res = await fetch(
      `${process.env.ONEC_BASE_URL}/counterparties/create_doc`,
      {
        method: "POST",
        headers: {
          Authorization: basicAuth(),
          "Content-Type": "application/json; charset=utf-8",
        },
        body: JSON.stringify(payload),
      }
    );
    text = await res.text();
    status = res.status;
  }

  if (status < 200 || status >= 300) {
    await sb.from("integration_1c_queue").insert({
      direction: "out",
      kind: "order",
      status: "error",
      payload_json: payload,
      last_error: `HTTP ${status}: ${text}`,
    });
    return NextResponse.json(
      { ok: false, status, error: text },
      { status: 500 }
    );
  }

  await sb.from("integration_1c_queue").insert({
    direction: "out",
    kind: "order",
    status: "exported",
    payload_json: { ...payload, mock },
  });

  await sb.from("orders").update({ status: "exported_to_1c" }).eq("id", orderId);

  return NextResponse.json({ ok: true, response: text, mock });
}
