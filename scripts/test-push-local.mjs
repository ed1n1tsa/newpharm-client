/**
 * Parallel mock push and local timeout. Never calls a non-local host.
 * Run: node --conditions=react-server --import tsx scripts/test-push-local.mjs
 */
import { readFileSync } from "node:fs";
import http from "node:http";
import { execFile } from "node:child_process";

function loadEnv(path) {
  const text = readFileSync(path, "utf8");
  for (const line of text.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#") || !trimmed.includes("=")) continue;
    const i = trimmed.indexOf("=");
    process.env[trimmed.slice(0, i)] = trimmed.slice(i + 1);
  }
}

function psql(sql) {
  return new Promise((resolve, reject) => {
    execFile(
      "psql",
      [
        "-h",
        "127.0.0.1",
        "-p",
        "54322",
        "-U",
        "postgres",
        "-d",
        "postgres",
        "-v",
        "ON_ERROR_STOP=1",
        "-t",
        "-A",
        "-c",
        sql,
      ],
      { env: { ...process.env, PGPASSWORD: "postgres" } },
      (err, stdout, stderr) => {
        if (err) reject(new Error((stderr || err.message).trim()));
        else resolve(stdout.trim().split("\n")[0].trim());
      }
    );
  });
}

loadEnv(new URL("../.env.local", import.meta.url));
if (process.env.NEXT_PUBLIC_SUPABASE_URL !== "http://127.0.0.1:54321") {
  throw new Error("Refusing non-local Supabase");
}
process.env.ONEC_SYNC_ENABLED = "1";
process.env.ONEC_PUSH_MOCK = "1";
process.env.ONEC_MOCK = "1";
process.env.ONEC_ALLOW_REAL_PUSH = "0";
process.env.ONEC_BASE_URL = "";

const { NextRequest } = await import("next/server");
const { POST } = await import("../app/api/1c/push-order/[orderId]/route.ts");

async function makeOrder() {
  const product = await psql(
    `SELECT id FROM public.products WHERE external_id_1c = 'LOCAL-SYNTH-001';`
  );
  const warehouse = await psql(
    `SELECT id FROM public.warehouses WHERE external_id = 'LOCAL-SYNTH-WH';`
  );
  const orderId = await psql(
    `INSERT INTO public.orders (status, payment_status, one_c_status, phone, warehouse_id)
     VALUES ('new', 'unpaid', 'pending', '+77070000099', '${warehouse}')
     RETURNING id;`
  );
  await psql(
    `INSERT INTO public.order_items (order_id, product_id, quantity, price)
     VALUES ('${orderId}', '${product}', 1, 1500);`
  );
  return orderId;
}

async function push(orderId) {
  const req = new NextRequest(
    `http://127.0.0.1:3000/api/1c/push-order/${orderId}`,
    {
      method: "POST",
      headers: { "x-onec-secret": process.env.ONE_C_SECRET },
    }
  );
  const res = await POST(req, { params: Promise.resolve({ orderId }) });
  const body = await res.json();
  return { status: res.status, body };
}

const orderId = await makeOrder();
const [first, second] = await Promise.all([push(orderId), push(orderId)]);
const exported = [first, second].filter(
  (r) => r.body?.one_c_status === "exported" || r.body?.mock === true && r.body?.ok
);
const winners = [first, second].filter((r) => r.body?.ok && r.body?.mock === true);
if (winners.length !== 1) {
  throw new Error(
    "expected one mock export, got " + JSON.stringify([first, second])
  );
}
const status = await psql(
  `SELECT one_c_status || '|' || COALESCE(status, '') FROM public.orders WHERE id = '${orderId}';`
);
if (!status.startsWith("exported|new")) {
  throw new Error("unexpected order state " + status);
}
const dup = await push(orderId);
if (!dup.body?.idempotent) throw new Error("third push was not idempotent");
await psql(`DELETE FROM public.orders WHERE id = '${orderId}';`);
console.log("PASS: parallel mock push exports once");

process.env.ONEC_PUSH_MOCK = "0";
process.env.ONEC_MOCK = "0";
process.env.ONEC_ALLOW_REAL_PUSH = "1";
process.env.ONEC_PUSH_TIMEOUT_MS = "400";
let hits = 0;
const server = http.createServer((_req, _res) => {
  hits += 1;
});
await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
const port = server.address().port;
const base = `http://127.0.0.1:${port}`;
if (!base.startsWith("http://127.0.0.1:")) {
  throw new Error("timeout mock is not local");
}
process.env.ONEC_BASE_URL = base;

const timeoutOrder = await makeOrder();
const timed = await push(timeoutOrder);
if (timed.status !== 504 || !timed.body?.needs_reconciliation) {
  throw new Error("timeout result " + timed.status + " " + JSON.stringify(timed.body));
}
const again = await push(timeoutOrder);
if (again.status !== 409) {
  throw new Error("retry after timeout status " + again.status);
}
if (hits !== 1) throw new Error("timeout path called mock " + hits + " times");
const oneC = await psql(
  `SELECT one_c_status FROM public.orders WHERE id = '${timeoutOrder}';`
);
if (oneC !== "needs_reconciliation") throw new Error("status " + oneC);
await psql(`DELETE FROM public.orders WHERE id = '${timeoutOrder}';`);
server.close();
console.log("PASS: local timeout sets needs_reconciliation and does not retry");
console.log("PUSH LOCAL OK");
