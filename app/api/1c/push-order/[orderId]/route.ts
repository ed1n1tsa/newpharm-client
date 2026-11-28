import { NextRequest, NextResponse } from "next/server";
import {
  getSupabaseAdmin,
  isSupabaseAdminConfigured,
} from "@/lib/supabase-admin";
import { authorizeOnecSync } from "@/lib/onec-sync-auth";
import { assertOnecWriteAllowed } from "@/lib/onec-sync-gate";
import { buildCreateDocPayload } from "@/lib/push-order";

function basicAuth() {
  const token = Buffer.from(
    `${process.env.ONEC_USER}:${process.env.ONEC_PASS}`
  ).toString("base64");
  return `Basic ${token}`;
}

/**
 * Export order to 1C using orders.one_c_status / sent_to_1c_at.
 * Atomic claim prevents double send across instances.
 * Does NOT overwrite orders.status with technical export states.
 * Real POST to 1C is blocked unless ONEC_PUSH_MOCK=1 or ONEC_ALLOW_REAL_PUSH=1
 * (default: mock-only / blocked — Production real push not enabled from this agent).
 *
 * Timeout after request may have reached 1C → needs_reconciliation (no auto-retry).
 * Exactly-once is NOT claimed until 1C idempotency is confirmed.
 */
export async function POST(req: NextRequest, context: any) {
  const auth = await authorizeOnecSync(req);
  if (!auth.ok) {
    return NextResponse.json(
      { ok: false, error: auth.error },
      { status: auth.status }
    );
  }

  const writeGate = assertOnecWriteAllowed();
  if (!writeGate.ok) {
    return NextResponse.json(
      { ok: false, error: writeGate.error },
      { status: writeGate.status }
    );
  }

  if (!isSupabaseAdminConfigured()) {
    return NextResponse.json(
      { ok: false, error: "Supabase admin не настроен" },
      { status: 503 }
    );
  }

  const orderId =
    context?.params?.orderId || (await context?.params)?.orderId;
  const sb = getSupabaseAdmin();

  const { data: existing } = await sb
    .from("orders")
    .select(
      "id, status, one_c_status, sent_to_1c_at, one_c_idempotency_key, phone, address_json, warehouse_id"
    )
    .eq("id", orderId)
    .maybeSingle();

  if (!existing) {
    return NextResponse.json({ ok: false, error: "Order not found" }, { status: 404 });
  }

  if (existing.sent_to_1c_at || existing.one_c_status === "exported") {
    return NextResponse.json({
      ok: true,
      idempotent: true,
      message: "Уже экспортирован",
      one_c_status: existing.one_c_status,
    });
  }

  if (existing.one_c_status === "needs_reconciliation") {
    return NextResponse.json(
      {
        ok: false,
        error:
          "Заказ требует сверки с 1С (неопределённый результат). Автоповтор запрещён.",
        one_c_status: "needs_reconciliation",
      },
      { status: 409 }
    );
  }

  if (existing.one_c_status === "exporting") {
    return NextResponse.json(
      {
        ok: false,
        error: "Экспорт уже выполняется",
        one_c_status: "exporting",
      },
      { status: 409 }
    );
  }

  const idempotencyKey =
    existing.one_c_idempotency_key || `order:${orderId}`;

  const { data: claim, error: claimErr } = await sb.rpc("claim_order_for_1c", {
    p_order_id: orderId,
    p_idempotency_key: idempotencyKey,
  });
  if (claimErr) {
    return NextResponse.json(
      { ok: false, error: claimErr.message },
      { status: 500 }
    );
  }
  const claimRow = (claim || {}) as { ok?: boolean; claimed?: boolean };
  if (!claimRow.claimed) {
    return NextResponse.json({
      ok: true,
      idempotent: true,
      message: "Уже claimed/exported другим воркером",
      claim,
    });
  }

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
    const legacy = await sb
      .from("order_items")
      .select(
        `
        qty, quantity, price,
        variant_id,
        variant:product_variants(
          barcode,
          product:products(name, external_id_1c)
        )
      `
      )
      .eq("order_id", orderId);
    if (legacy.error) {
      await sb.rpc("release_order_1c_claim", {
        p_order_id: orderId,
        p_error: legacy.error.message || modern.error?.message,
      });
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
    await sb.rpc("release_order_1c_claim", {
      p_order_id: orderId,
      p_error: "no_items",
    });
    return NextResponse.json(
      { ok: false, error: "Нет позиций заказа для выгрузки в 1С" },
      { status: 400 }
    );
  }

  const mock =
    process.env.ONEC_PUSH_MOCK === "1" ||
    process.env.ONEC_PUSH_MOCK === "true" ||
    process.env.ONEC_MOCK === "1";
  const allowReal =
    process.env.ONEC_ALLOW_REAL_PUSH === "1" ||
    process.env.ONEC_ALLOW_REAL_PUSH === "true";

  if (!mock && !allowReal) {
    await sb.rpc("release_order_1c_claim", {
      p_order_id: orderId,
      p_error: "real_push_disabled",
    });
    return NextResponse.json(
      {
        ok: false,
        error:
          "Реальные POST в 1С запрещены. Используйте ONEC_PUSH_MOCK=1 для тестов.",
      },
      { status: 403 }
    );
  }

  let text = '{"mock":true,"idempotency_key":"' + idempotencyKey + '"}';
  let status = 200;
  let reachedOnecUnknown = false;

  if (!mock && allowReal) {
    const controller = new AbortController();
    const timeoutMs = Number(process.env.ONEC_PUSH_TIMEOUT_MS || 20000);
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const res = await fetch(
        `${process.env.ONEC_BASE_URL}/counterparties/create_doc`,
        {
          method: "POST",
          headers: {
            Authorization: basicAuth(),
            "Content-Type": "application/json; charset=utf-8",
            "Idempotency-Key": idempotencyKey,
            "X-Idempotency-Key": idempotencyKey,
          },
          body: JSON.stringify(payload),
          signal: controller.signal,
        }
      );
      text = await res.text();
      status = res.status;
    } catch (err: any) {
      // Abort/timeout AFTER request may have been accepted → reconcile, no auto-retry.
      reachedOnecUnknown = true;
      text = err?.message || String(err);
      status = 0;
    } finally {
      clearTimeout(timer);
    }
  }

  if (reachedOnecUnknown) {
    await sb.rpc("mark_order_1c_needs_reconciliation", {
      p_order_id: orderId,
      p_reason: "timeout_or_network_after_send",
    });
    try {
      await sb.from("integration_1c_queue").insert({
        direction: "out",
        kind: "order",
        status: "needs_reconciliation",
        payload_json: { ...payload, idempotencyKey },
        last_error: text,
      });
    } catch {
      /* ignore */
    }
    return NextResponse.json(
      {
        ok: false,
        needs_reconciliation: true,
        error: text,
        note: "Неопределённый результат — автоповтор запрещён до сверки с 1С. Exactly-once не гарантируется.",
      },
      { status: 504 }
    );
  }

  if (status < 200 || status >= 300) {
    await sb.rpc("release_order_1c_claim", {
      p_order_id: orderId,
      p_error: `HTTP ${status}`,
    });
    try {
      await sb.from("integration_1c_queue").insert({
        direction: "out",
        kind: "order",
        status: "error",
        payload_json: payload,
        last_error: `HTTP ${status}: ${text}`,
      });
    } catch {
      /* ignore */
    }
    return NextResponse.json(
      { ok: false, status, error: text },
      { status: 500 }
    );
  }

  await sb.rpc("finalize_order_1c_export", {
    p_order_id: orderId,
    p_external_ref: mock ? "mock" : null,
  });

  try {
    await sb.from("integration_1c_queue").insert({
      direction: "out",
      kind: "order",
      status: "exported",
      payload_json: { ...payload, mock, idempotencyKey },
    });
  } catch {
    /* ignore */
  }

  return NextResponse.json({
    ok: true,
    response: text,
    mock,
    one_c_status: "exported",
    idempotency_key: idempotencyKey,
    exactly_once: false,
    note: "At-least-once with claim; exactly-once requires confirmed 1C idempotency support",
  });
}
