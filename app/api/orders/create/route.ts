import { NextRequest, NextResponse } from "next/server";
import { createClient } from "@supabase/supabase-js";
import {
  getSupabaseAdmin,
  isSupabaseAdminConfigured,
} from "@/lib/supabase-admin";
import { normalizePhone } from "@/lib/phone";
import {
  CartLine,
  WarehouseStock,
  WarehouseInfo,
  autoSelectWarehouse,
} from "@/lib/pharmacy";

export const runtime = "nodejs";

async function getUserFromAuthHeader(req: NextRequest) {
  const auth = req.headers.get("authorization") || "";
  const token = auth.startsWith("Bearer ") ? auth.slice(7) : null;
  if (!token) return null;

  const url = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const anon = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;
  if (!url || !anon) return null;

  const client = createClient(url, anon, {
    global: { headers: { Authorization: `Bearer ${token}` } },
    auth: { persistSession: false, autoRefreshToken: false },
  });
  const { data, error } = await client.auth.getUser();
  if (error || !data.user) return null;
  return data.user;
}

/**
 * Creates an order WITHOUT online payment.
 * Does not mutate product_stocks (1C sync owns stock levels).
 */
export async function POST(req: NextRequest) {
  try {
    if (!isSupabaseAdminConfigured()) {
      return NextResponse.json(
        { ok: false, error: "Supabase не настроен" },
        { status: 503 }
      );
    }
    const supabaseAdmin = getSupabaseAdmin();

    const user = await getUserFromAuthHeader(req);
    if (!user) {
      return NextResponse.json(
        { ok: false, error: "Требуется вход по телефону" },
        { status: 401 }
      );
    }

    const body = await req.json();
    const items: { productId: string; qty: number; price?: number; name?: string }[] =
      Array.isArray(body.items) ? body.items : [];
    if (!items.length) {
      return NextResponse.json({ ok: false, error: "Корзина пуста" }, { status: 400 });
    }

    const deliveryType = body.delivery_type === "delivery" ? "delivery" : "pickup";
    const customerName = String(body.customer_name || "").trim();
    const customerPhone =
      normalizePhone(String(body.customer_phone || body.phone || "")) ||
      normalizePhone(String(user.user_metadata?.phone || user.phone || "")) ||
      null;
    const deliveryAddress = String(body.delivery_address || "").trim();
    let warehouseId = body.warehouse_id ? String(body.warehouse_id) : null;
    const idempotencyKey = String(body.idempotency_key || "").trim();
    if (!/^[A-Za-z0-9_-]{8,80}$/.test(idempotencyKey)) {
      return NextResponse.json(
        { ok: false, error: "Нужен ключ идемпотентности заказа" },
        { status: 400 }
      );
    }

    if (!customerPhone) {
      return NextResponse.json(
        { ok: false, error: "Укажите телефон" },
        { status: 400 }
      );
    }
    if (deliveryType === "delivery" && !deliveryAddress) {
      return NextResponse.json(
        { ok: false, error: "Укажите адрес доставки" },
        { status: 400 }
      );
    }

    const productIds = items.map((i) => i.productId);
    const { data: products, error: pErr } = await supabaseAdmin
      .from("products")
      .select("id, name, price, is_active")
      .in("id", productIds);
    if (pErr) throw pErr;

    const productMap = new Map((products || []).map((p) => [p.id, p]));
    for (const item of items) {
      const product = productMap.get(item.productId);
      if (!product) {
        return NextResponse.json(
          { ok: false, error: `Товар не найден: ${item.productId}` },
          { status: 400 }
        );
      }
      if (product.is_active === false) {
        return NextResponse.json(
          { ok: false, error: `Товар недоступен: ${product.name || item.productId}` },
          { status: 400 }
        );
      }
    }

    const cartLines: CartLine[] = [];
    for (const item of items) {
      const qty = Number(item.qty);
      if (!Number.isInteger(qty) || qty < 1 || qty > 999) {
        return NextResponse.json(
          { ok: false, error: "Некорректное количество" },
          { status: 400 }
        );
      }
      cartLines.push({ productId: item.productId, qty });
    }

    const { data: warehouses } = await supabaseAdmin
      .from("warehouses")
      .select("id, name, address, phone, is_active")
      .eq("is_active", true);

    const { data: stocks } = await supabaseAdmin
      .from("product_stocks")
      .select("warehouse_id, product_id, quantity")
      .in("product_id", productIds);

    const ranked = autoSelectWarehouse(
      (warehouses || []) as WarehouseInfo[],
      cartLines,
      (stocks || []) as WarehouseStock[]
    );

    if (!warehouseId) {
      warehouseId = ranked?.warehouse.id ?? null;
    }

    if (!warehouseId) {
      return NextResponse.json(
        { ok: false, error: "Нет доступных аптек" },
        { status: 400 }
      );
    }

    // Validate stock for chosen warehouse; surface shortfalls instead of inventing stock.
    const stockMap = new Map<string, number>();
    for (const s of stocks || []) {
      if (s.warehouse_id === warehouseId) {
        stockMap.set(s.product_id, Number(s.quantity) || 0);
      }
    }
    const shortfalls = cartLines
      .map((line) => {
        const available = stockMap.get(line.productId) ?? 0;
        return {
          productId: line.productId,
          name: productMap.get(line.productId)?.name,
          requested: line.qty,
          available,
          shortfall: Math.max(0, line.qty - available),
        };
      })
      .filter((l) => l.shortfall > 0);

    if (shortfalls.length) {
      return NextResponse.json(
        {
          ok: false,
          error: "Некоторые позиции недоступны в выбранной аптеке",
          shortfalls,
          recommendedWarehouseId: ranked?.warehouse.id ?? null,
        },
        { status: 409 }
      );
    }

    // Client item.price is ignored. create_checkout_order prices from products.

    // Ensure / refresh profile phone
    // Do not overwrite elevated roles via order create
    const { data: existingProfile } = await supabaseAdmin
      .from("profiles")
      .select("id, role")
      .eq("id", user.id)
      .maybeSingle();
    if (!existingProfile) {
      await supabaseAdmin.from("profiles").insert({
        id: user.id,
        phone: customerPhone,
        full_name: customerName || user.user_metadata?.full_name || null,
        role: "client",
        email: user.email,
        ...(deliveryType === "delivery" ? { address: deliveryAddress } : {}),
      });
    } else {
      await supabaseAdmin
        .from("profiles")
        .update({
          phone: customerPhone,
          full_name: customerName || user.user_metadata?.full_name || null,
          email: user.email,
          ...(deliveryType === "delivery" ? { address: deliveryAddress } : {}),
        })
        .eq("id", user.id);
    }

    // Prefer cart_id so copy_cart_to_order_items trigger owns line copy (avoids duplicates).
    const { data: cart } = await supabaseAdmin
      .from("carts")
      .select("id")
      .eq("user_id", user.id)
      .order("created_at", { ascending: false })
      .limit(1)
      .maybeSingle();

    let cartId: string | null = cart?.id ?? null;
    if (cartId) {
      const { count } = await supabaseAdmin
        .from("cart_items")
        .select("id", { count: "exact", head: true })
        .eq("cart_id", cartId);
      if (!count) cartId = null;
    }

    const { data: created, error: rpcErr } = await supabaseAdmin.rpc(
      "create_checkout_order",
      {
        p_user_id: user.id,
        p_items: cartLines.map((line) => ({
          product_id: line.productId,
          qty: line.qty,
        })),
        p_warehouse_id: warehouseId,
        p_delivery_type: deliveryType,
        p_delivery_address: deliveryAddress,
        p_customer_name: customerName || null,
        p_customer_phone: customerPhone,
        p_cart_id: cartId,
        p_idempotency_key: idempotencyKey,
      }
    );
    if (rpcErr) throw rpcErr;
    if (!created?.ok) {
      return NextResponse.json(
        {
          ok: false,
          error: created?.error || "Не удалось создать заказ",
          shortfalls: created?.shortfalls,
        },
        { status: created?.http_status || 400 }
      );
    }

    return NextResponse.json({
      ok: true,
      order: created.order,
      idempotent: Boolean(created.idempotent),
      message: "Заказ создан. Оплата онлайн не требуется.",
    });
  } catch (err: any) {
    console.error("orders/create", err?.message || err);
    return NextResponse.json(
      { ok: false, error: err?.message || "Ошибка создания заказа" },
      { status: 500 }
    );
  }
}
