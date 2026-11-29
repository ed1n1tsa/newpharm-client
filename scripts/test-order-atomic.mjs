/**
 * Checkout atomicity, server price, stock, cart ownership, idempotency.
 * Local Supabase only. No payment provider and no 1C.
 * Run: node --conditions=react-server --import tsx scripts/test-order-atomic.mjs
 */
import { readFileSync } from "node:fs";
import { execFile } from "node:child_process";
import { createClient } from "@supabase/supabase-js";

function loadEnv(path) {
  const text = readFileSync(path, "utf8");
  for (const line of text.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#") || !trimmed.includes("=")) continue;
    const i = trimmed.indexOf("=");
    const key = trimmed.slice(0, i);
    process.env[key] = trimmed.slice(i + 1);
  }
}

loadEnv(new URL("../.env.local", import.meta.url));
if (process.env.NEXT_PUBLIC_SUPABASE_URL !== "http://127.0.0.1:54321") {
  throw new Error("Refusing non-local Supabase");
}
if (process.env.ONEC_SYNC_ENABLED === "1") {
  throw new Error("Refusing: ONEC_SYNC_ENABLED=1");
}
if (process.env.MOBIZON_API_KEY?.trim() || process.env.OPENAI_API_KEY?.trim()) {
  throw new Error("Refusing: live provider key is set");
}
if (process.env.ONEC_BASE_URL?.trim()) {
  throw new Error("Refusing: ONEC_BASE_URL is set");
}

const admin = createClient(
  process.env.NEXT_PUBLIC_SUPABASE_URL,
  process.env.SUPABASE_SERVICE_ROLE,
  { auth: { persistSession: false } }
);

function psql(sql) {
  return new Promise((resolve, reject) => {
    execFile(
      "psql",
      [
        "-h", "127.0.0.1", "-p", "54322", "-U", "postgres", "-d", "postgres",
        "-v", "ON_ERROR_STOP=1", "-t", "-A", "-c", sql,
      ],
      { env: { ...process.env, PGPASSWORD: "postgres" } },
      (err, stdout, stderr) => {
        if (err) reject(new Error((stderr || err.message).trim()));
        else resolve(stdout.trim());
      }
    );
  });
}

function pass(name) {
  console.log("PASS:", name);
}

const { data: listed, error: listErr } = await admin.auth.admin.listUsers({
  page: 1,
  perPage: 200,
});
if (listErr) throw listErr;
const client = listed.users.find((u) => u.email === "synth-client@local.test");
const director = listed.users.find((u) => u.email === "synth-director@local.test");
if (!client || !director) throw new Error("synthetic users missing");

const { data: product, error: pErr } = await admin
  .from("products")
  .select("id, price")
  .eq("external_id_1c", "LOCAL-SYNTH-001")
  .single();
if (pErr) throw pErr;
const { data: hidden, error: hErr } = await admin
  .from("products")
  .select("id")
  .eq("external_id_1c", "LOCAL-SYNTH-HIDDEN")
  .single();
if (hErr) throw hErr;
const { data: warehouse, error: wErr } = await admin
  .from("warehouses")
  .select("id")
  .eq("external_id", "LOCAL-SYNTH-WH")
  .single();
if (wErr) throw wErr;

const catalogPrice = Number(product.price);
if (catalogPrice !== 1500) {
  throw new Error("fixture price changed: " + catalogPrice);
}

async function call(key, items, extra = {}) {
  const { data, error } = await admin.rpc("create_checkout_order", {
    p_user_id: client.id,
    p_items: items,
    p_warehouse_id: warehouse.id,
    p_delivery_type: "pickup",
    p_delivery_address: "",
    p_customer_name: "Synth Client",
    p_customer_phone: "+77071112233",
    p_cart_id: null,
    p_idempotency_key: key,
    ...extra,
  });
  if (error) throw error;
  return data;
}

async function countKey(key) {
  const { count, error } = await admin
    .from("orders")
    .select("id", { count: "exact", head: true })
    .eq("checkout_idempotency_key", key);
  if (error) throw error;
  return count || 0;
}

const priceKey = "reltest-price-0001";
const priced = await call(priceKey, [{ product_id: product.id, qty: 1, price: 1 }]);
if (!priced.ok) throw new Error("price order failed " + priced.error);
if (Number(priced.order.total) !== catalogPrice) {
  throw new Error("client price was accepted, total=" + priced.order.total);
}
const { data: line, error: lineErr } = await admin
  .from("order_items")
  .select("price, quantity")
  .eq("order_id", priced.order.id)
  .single();
if (lineErr) throw lineErr;
if (Number(line.price) !== catalogPrice || line.quantity !== 1) {
  throw new Error("line price/qty " + line.price + " x " + line.quantity);
}
const replay = await call(priceKey, [{ product_id: product.id, qty: 1, price: 1 }]);
if (!replay.idempotent || replay.order.id !== priced.order.id) {
  throw new Error("repeat checkout created another order");
}
if ((await countKey(priceKey)) !== 1) throw new Error("idempotency key is not unique");
pass("server price ignores client price; repeat key returns the same order");

const parallelKey = "reltest-parallel-01";
const parallel = await Promise.all([
  call(parallelKey, [{ product_id: product.id, qty: 1 }]),
  call(parallelKey, [{ product_id: product.id, qty: 1 }]),
  call(parallelKey, [{ product_id: product.id, qty: 1 }]),
]);
if (parallel.some((r) => !r.ok)) throw new Error("parallel checkout failed");
const ids = new Set(parallel.map((r) => r.order.id));
if (ids.size !== 1 || (await countKey(parallelKey)) !== 1) {
  throw new Error("parallel checkout created " + ids.size + " orders");
}
pass("parallel checkout with one key creates one order");

for (const [key, qty] of [
  ["reltest-qty-zero01", 0],
  ["reltest-qty-neg001", -3],
]) {
  const bad = await call(key, [{ product_id: product.id, qty }]);
  if (bad.ok) throw new Error("qty " + qty + " was accepted");
  if ((await countKey(key)) !== 0) throw new Error("qty " + qty + " left an order");
}
pass("zero and negative quantity are rejected");

const stock = await call("reltest-stock-0001", [{ product_id: product.id, qty: 21 }]);
if (stock.ok || stock.http_status !== 409) {
  throw new Error("oversell was accepted " + JSON.stringify(stock));
}
if ((await countKey("reltest-stock-0001")) !== 0) throw new Error("shortfall left an order");
pass("quantity above warehouse stock is rejected");

const inactive = await call("reltest-hidden001", [{ product_id: hidden.id, qty: 1 }]);
if (inactive.ok) throw new Error("inactive product was accepted");
if ((await countKey("reltest-hidden001")) !== 0) throw new Error("inactive product left an order");
pass("inactive product is rejected");

const mixedKey = "reltest-atomic-001";
const before = await countKey(mixedKey);
const mixed = await call(mixedKey, [
  { product_id: product.id, qty: 1 },
  { product_id: "00000000-0000-4000-8000-000000000099", qty: 1 },
]);
if (mixed.ok) throw new Error("unknown product was accepted");
if ((await countKey(mixedKey)) !== before) {
  throw new Error("failed checkout left an order header");
}
pass("invalid line rolls back the order header");

const { data: foreignCart, error: cartErr } = await admin
  .from("carts")
  .insert({ user_id: director.id, warehouse_id: warehouse.id, status: "active" })
  .select("id")
  .single();
if (cartErr) throw cartErr;
const stolen = await call(
  "reltest-cart-00001",
  [{ product_id: product.id, qty: 1 }],
  { p_cart_id: foreignCart.id }
);
if (stolen.ok || stolen.http_status !== 403) {
  throw new Error("foreign cart was accepted " + JSON.stringify(stolen));
}
if ((await countKey("reltest-cart-00001")) !== 0) throw new Error("foreign cart left an order");
await admin.from("carts").delete().eq("id", foreignCart.id);
pass("another user's cart is rejected");

const rolled = await psql(`
BEGIN;
SELECT (public.create_checkout_order(
  '${client.id}'::uuid,
  jsonb_build_array(jsonb_build_object('product_id', '${product.id}', 'qty', 1)),
  '${warehouse.id}'::uuid,
  'pickup', '', 'Synth Client', '+77071112233', NULL,
  'reltest-rollback01'
)->>'ok');
ROLLBACK;
SELECT count(*) FROM public.orders WHERE checkout_idempotency_key = 'reltest-rollback01';
`);
const rolledCount = rolled.trim().split("\n").pop();
if (rolledCount !== "0") throw new Error("rolled back order still exists: " + rolled);
pass("checkout function does not commit outside the caller transaction");

const delivery = await call("reltest-deliver001", [{ product_id: product.id, qty: 1 }], {
  p_delivery_type: "delivery",
  p_delivery_address: "локальный тестовый адрес",
});
if (!delivery.ok || Number(delivery.order.total) !== catalogPrice + 1000) {
  throw new Error("delivery total " + delivery.order?.total + " " + delivery.error);
}
pass("delivery fee is the server amount");

console.log("ORDER ATOMIC OK");
