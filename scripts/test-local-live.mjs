/**
 * Local-only integration checks against 127.0.0.1 Supabase.
 * Does not call 1C, Mobizon, OpenAI, or any non-local host.
 * Run: npx tsx scripts/test-local-live.mjs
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
    if (process.env[key] == null || process.env[key] === "") {
      process.env[key] = trimmed.slice(i + 1);
    }
  }
}

function assertLocal() {
  const api = process.env.NEXT_PUBLIC_SUPABASE_URL || "";
  if (api !== "http://127.0.0.1:54321") {
    throw new Error("Refusing to run: Supabase URL is not local");
  }
  if (process.env.MOBIZON_API_KEY?.trim()) {
    throw new Error("Refusing to run: MOBIZON_API_KEY is set");
  }
  if (process.env.OPENAI_API_KEY?.trim()) {
    throw new Error("Refusing to run: OPENAI_API_KEY is set");
  }
  if (process.env.ONEC_BASE_URL?.trim()) {
    throw new Error("Refusing to run: ONEC_BASE_URL is set");
  }
  if (process.env.ONEC_ALLOW_REAL_PUSH === "1") {
    throw new Error("Refusing to run: real 1C push is enabled");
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

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

const passes = [];
function pass(name) {
  passes.push(name);
  console.log("PASS:", name);
}

const emptyPlan =
  "$json$" +
  JSON.stringify({
    plan_id: "hold-lock",
    feed_fingerprint: "hold-lock",
    expected_unique: -1,
    strict_freshness: false,
    conflict_count: 0,
    lock_owner: "local-live-lock",
    inserts: [],
    price_updates: [],
    stock_header_updates: [],
    stock_upserts: [],
    stock_zeros: [],
    deactivates: [],
  }) +
  "$json$::jsonb";

async function testAdvisoryLock() {
  await psql(`SELECT public.acquire_onec_sync_lock('local-live-lock', 120);`);
  const hold = psql(
    `BEGIN; SELECT public.apply_onec_catalog_plan(${emptyPlan}); SELECT pg_sleep(3); COMMIT;`
  );
  await sleep(400);
  const busy = await psql(
    `SELECT public.apply_onec_catalog_plan(${emptyPlan});`
  );
  if (!busy.includes("lock_busy")) {
    throw new Error("expected lock_busy, got " + busy);
  }
  await hold;
  await psql(`SELECT public.release_onec_sync_lock('local-live-lock');`);
  pass("concurrent catalog sync returns lock_busy");
}

async function testParallelOtpConsume() {
  const phone = "+77009990001";
  const hash = "ab".repeat(32);
  await psql(
    `SELECT public.upsert_auth_otp('${phone}', '${hash}', now() + interval '5 minutes', 5);`
  );
  const [a, b] = await Promise.all([
    psql(`SELECT public.consume_auth_otp('${phone}', '${hash}', now());`),
    psql(`SELECT public.consume_auth_otp('${phone}', '${hash}', now());`),
  ]);
  const oks = [a, b].filter((row) => row.includes('"ok": true') || row.includes('"ok":true'));
  if (oks.length !== 1) {
    throw new Error("parallel OTP consume oks=" + oks.length + " a=" + a + " b=" + b);
  }
  await psql(`DELETE FROM public.auth_otp_codes WHERE phone = '${phone}';`);
  pass("parallel OTP consume is one-time");
}

async function testParallelClaim() {
  const id = await psql(
    `INSERT INTO public.orders (status, payment_status, one_c_status)
     VALUES ('new', 'unpaid', 'pending') RETURNING id;`
  );
  const [a, b] = await Promise.all([
    psql(`SELECT public.claim_order_for_1c('${id}', 'parallel-${id}');`),
    psql(`SELECT public.claim_order_for_1c('${id}', 'parallel-${id}');`),
  ]);
  const claimed = [a, b].filter((row) => row.includes('"claimed": true') || row.includes('"claimed":true'));
  if (claimed.length !== 1) {
    throw new Error("parallel claim count=" + claimed.length);
  }
  const status = await psql(`SELECT status FROM public.orders WHERE id = '${id}';`);
  if (status !== "new") throw new Error("claim overwrote status " + status);
  await psql(`DELETE FROM public.orders WHERE id = '${id}';`);
  pass("parallel order claim is exclusive and keeps orders.status");
}

async function testSync() {
  process.env.ONEC_MOCK = "1";
  process.env.ONEC_EXPECTED_MIN_UNIQUE = "4600";
  process.env.ONEC_COMPLETENESS_RATIO = "0.9";
  const { syncCatalogFromOnec } = await import("../lib/onec-catalog-sync.ts");
  const { assertOnecWriteAllowed } = await import("../lib/onec-sync-gate.ts");
  process.env.ONEC_SYNC_ENABLED = "0";
  const blocked = assertOnecWriteAllowed();
  if (blocked.ok) throw new Error("write gate open while disabled");
  pass("catalog write gate blocks when ONEC_SYNC_ENABLED is off");

  const admin = createClient(
    process.env.NEXT_PUBLIC_SUPABASE_URL,
    process.env.SUPABASE_SERVICE_ROLE,
    { auth: { persistSession: false } }
  );
  const before = await admin
    .from("products")
    .select("id, external_id_1c, price, is_active, updated_at");
  if (before.error) throw before.error;

  const dry = await syncCatalogFromOnec(admin, {
    dryRun: true,
    deactivateMissing: true,
    allowStockZero: true,
    allowSideEffects: false,
  });
  if (!dry.ok) throw new Error("dry-run failed: " + dry.error);
  if (!dry.dryRun) throw new Error("dry-run flag missing");
  if (dry.feedComplete) throw new Error("small mock feed was treated as complete");
  if (!dry.deactivateBlocked) throw new Error("mass deactivate was not blocked");
  if (!dry.stockZeroBlocked) throw new Error("mass stock zero was not blocked");

  const afterDry = await admin
    .from("products")
    .select("id, external_id_1c, price, is_active, updated_at");
  if (afterDry.error) throw afterDry.error;
  if (JSON.stringify(before.data) !== JSON.stringify(afterDry.data)) {
    throw new Error("dry-run changed products");
  }
  pass("dry-run blocks mass deactivate and stock zero without writes");

  const keepBefore = before.data.find((p) => p.external_id_1c === "LOCAL-SYNTH-KEEP");
  if (!keepBefore) throw new Error("seed product LOCAL-SYNTH-KEEP missing");

  const wrote = await syncCatalogFromOnec(admin, {
    dryRun: false,
    deactivateMissing: true,
    allowStockZero: true,
    allowSideEffects: true,
  });
  if (!wrote.deactivateBlocked || !wrote.stockZeroBlocked) {
    throw new Error("write path did not block mass changes");
  }
  if (wrote.deactivated) throw new Error("products were deactivated");
  if (wrote.stocksZeroed) throw new Error("stocks were zeroed");

  const keep = await admin
    .from("products")
    .select("price, is_active")
    .eq("external_id_1c", "LOCAL-SYNTH-KEEP")
    .single();
  if (keep.error) throw keep.error;
  if (!keep.data.is_active) throw new Error("KEEP product was deactivated");
  if (Number(keep.data.price) !== Number(keepBefore.price)) {
    throw new Error("KEEP product price changed");
  }
  pass("incomplete feed write does not mass-deactivate or reprice kept SKUs");

  const fixtureIds = ["RZ000004946", "RZ000005226", "RZ000003333"];
  const { error: delErr } = await admin
    .from("products")
    .delete()
    .in("external_id_1c", fixtureIds);
  if (delErr) throw delErr;
}

async function testRolesAndStorage() {
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const anonKey = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;
  const admin = createClient(url, process.env.SUPABASE_SERVICE_ROLE, {
    auth: { persistSession: false },
  });
  const email = process.env.LOCAL_TEST_CLIENT_EMAIL;
  const directorEmail = process.env.LOCAL_TEST_DIRECTOR_EMAIL;
  const password = process.env.LOCAL_TEST_CLIENT_PASSWORD;

  for (const e of [email, directorEmail]) {
    const { data: listed } = await admin.auth.admin.listUsers({ perPage: 200 });
    const existing = listed?.users?.find((u) => u.email === e);
    if (existing) await admin.auth.admin.deleteUser(existing.id);
  }

  const clientUser = await admin.auth.admin.createUser({
    email,
    password,
    email_confirm: true,
    user_metadata: { phone: "+77071112233", full_name: "Synth Client" },
  });
  if (clientUser.error) throw clientUser.error;
  const directorUser = await admin.auth.admin.createUser({
    email: directorEmail,
    password,
    email_confirm: true,
    user_metadata: { phone: "+77071112234", full_name: "Synth Director" },
  });
  if (directorUser.error) throw directorUser.error;

  const { error: roleErr } = await admin
    .from("profiles")
    .update({ role: "director", phone: "+77071112234" })
    .eq("id", directorUser.data.user.id);
  if (roleErr) throw roleErr;
  await admin
    .from("profiles")
    .update({ phone: "+77071112233", full_name: "Synth Client" })
    .eq("id", clientUser.data.user.id);

  const client = createClient(url, anonKey, { auth: { persistSession: false } });
  const signed = await client.auth.signInWithPassword({ email, password });
  if (signed.error) throw signed.error;
  const escalated = await client
    .from("profiles")
    .update({ role: "director" })
    .eq("id", clientUser.data.user.id)
    .select("role");
  const still = await admin
    .from("profiles")
    .select("role")
    .eq("id", clientUser.data.user.id)
    .single();
  if (still.error) throw still.error;
  if (still.data.role !== "client") {
    throw new Error("role escalated to " + still.data.role + " update=" + JSON.stringify(escalated.error || escalated.data));
  }
  pass("authenticated client cannot escalate profiles.role");

  const anon = createClient(url, anonKey, { auth: { persistSession: false } });
  const queue = await anon.from("integration_1c_queue").select("id").limit(1);
  if (!queue.error) throw new Error("anon read integration_1c_queue");
  pass("anon cannot read integration_1c_queue via API");

  const anonUpload = await anon.storage
    .from("products")
    .upload("local-test/anon.txt", new Blob(["nope"]), { upsert: true });
  if (!anonUpload.error) throw new Error("anon uploaded to products bucket");

  const clientUpload = await client.storage
    .from("products")
    .upload("local-test/client.txt", new Blob(["nope"]), { upsert: true });
  if (!clientUpload.error) throw new Error("client uploaded to products bucket");
  pass("anon and client cannot write the products bucket");

  const director = createClient(url, anonKey, { auth: { persistSession: false } });
  const dsign = await director.auth.signInWithPassword({
    email: directorEmail,
    password,
  });
  if (dsign.error) throw dsign.error;
  const staffUpload = await director.storage
    .from("products")
    .upload("local-test/staff.txt", new Blob(["ok"]), {
      upsert: true,
      contentType: "text/plain",
    });
  if (staffUpload.error) throw staffUpload.error;
  await admin.storage.from("products").remove(["local-test/staff.txt"]);
  pass("director can write the products bucket");
}

loadEnv(new URL("../.env.local", import.meta.url));
assertLocal();

const steps = [
  testAdvisoryLock,
  testParallelOtpConsume,
  testParallelClaim,
  testSync,
  testRolesAndStorage,
];
for (const step of steps) {
  await step();
}
console.log("LOCAL LIVE OK", passes.length);
