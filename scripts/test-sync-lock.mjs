/**
 * Local lock, timeout, and TLS tests. Does not call the real 1C server.
 * Run: node --import tsx scripts/test-sync-lock.mjs
 */
import { execFile, execFileSync } from "node:child_process";
import { createServer as createNetServer } from "node:net";
import https from "node:https";
import { readFileSync, rmSync } from "node:fs";

const DB_PORT = "54322";
let failed = 0;

function assert(cond, msg) {
  if (!cond) {
    console.error("FAIL:", msg);
    failed += 1;
  } else {
    console.log("OK:", msg);
  }
}

function psql(sql) {
  const mapped = execFileSync("docker", ["port", "supabase_db_newpharm-staging", "5432"], {
    encoding: "utf8",
  }).trim();
  if (!mapped.includes(`127.0.0.1:${DB_PORT}`)) {
    throw new Error("Refusing: working database is not on 127.0.0.1:" + DB_PORT);
  }
  return execFileSync(
    "psql",
    ["-h", "127.0.0.1", "-p", DB_PORT, "-U", "postgres", "-d", "postgres", "-v", "ON_ERROR_STOP=1", "-t", "-A", "-c", sql],
    { encoding: "utf8", env: { ...process.env, PGPASSWORD: "postgres" } }
  ).trim();
}

function psqlAsync(sql) {
  return new Promise((resolve, reject) => {
    execFile(
      "psql",
      ["-h", "127.0.0.1", "-p", DB_PORT, "-U", "postgres", "-d", "postgres", "-v", "ON_ERROR_STOP=1", "-t", "-A", "-c", sql],
      { env: { ...process.env, PGPASSWORD: "postgres" } },
      (err, stdout, stderr) => {
        if (err) reject(new Error(stderr || err.message));
        else resolve(String(stdout).trim());
      }
    );
  });
}

psql("SELECT 1");
psql("DELETE FROM public.onec_sync_lock WHERE id = 'catalog'");

const [first, second] = await Promise.all([
  psqlAsync("SELECT public.acquire_onec_sync_lock('lock-a', 60)::text"),
  psqlAsync("SELECT public.acquire_onec_sync_lock('lock-b', 60)::text"),
]);
const wins = [first, second].filter((row) => row.includes('"ok": true') || row.includes('"ok":true'));
assert(wins.length === 1, "exactly one of two concurrent acquires wins");
psql("DELETE FROM public.onec_sync_lock WHERE id = 'catalog'");

psql("SELECT public.acquire_onec_sync_lock('owner-old', 60)");
psql("SELECT public.begin_onec_sync_run('owner-old', 'dry_run')");
psql("UPDATE public.onec_sync_lock SET expires_at = now() - interval '1 second' WHERE owner = 'owner-old'");
const renew = psql("SELECT public.renew_onec_sync_lock('owner-old', 60)::text");
assert(renew.includes('"ok": false') || renew.includes('"ok":false'), "expired owner cannot renew");
const taken = psql("SELECT public.acquire_onec_sync_lock('owner-new', 60)::text");
assert(taken.includes('"ok": true') || taken.includes('"ok":true'), "expired lease can be taken");
const abandoned = psql("SELECT status, coalesce(error,'') FROM public.onec_sync_runs WHERE owner = 'owner-old' ORDER BY started_at DESC LIMIT 1");
assert(abandoned.startsWith("error|lock_expired"), "crashed run is closed when the lease is gone: " + abandoned);

const missing = psql(`
  SELECT public.apply_onec_catalog_plan(jsonb_build_object(
    'plan_id', 'missing-lock-js',
    'feed_fingerprint', 'missing-lock-js',
    'expected_unique', -1,
    'strict_freshness', false,
    'conflict_count', 0,
    'inserts', jsonb_build_array(jsonb_build_object(
      'external_id_1c', 'LOCAL-MISSING-LOCK',
      'name', 'missing',
      'price', 1,
      'stock', 1
    )),
    'price_updates', '[]'::jsonb,
    'stock_header_updates', '[]'::jsonb,
    'stock_upserts', '[]'::jsonb,
    'stock_zeros', '[]'::jsonb,
    'deactivates', '[]'::jsonb
  ))::text
`);
assert(missing.includes("stale_lock"), "empty lock_owner cannot apply a plan");
assert(
  psql("SELECT count(*) FROM public.products WHERE external_id_1c = 'LOCAL-MISSING-LOCK'") === "0",
  "empty lock_owner inserted nothing"
);

const stale = psql(`
  SELECT public.apply_onec_catalog_plan(jsonb_build_object(
    'plan_id', 'stale-lock-js',
    'feed_fingerprint', 'stale-lock-js',
    'expected_unique', -1,
    'strict_freshness', false,
    'conflict_count', 0,
    'lock_owner', 'owner-old',
    'inserts', jsonb_build_array(jsonb_build_object(
      'external_id_1c', 'LOCAL-STALE-LOCK',
      'name', 'stale',
      'price', 1,
      'stock', 1
    )),
    'price_updates', '[]'::jsonb,
    'stock_header_updates', '[]'::jsonb,
    'stock_upserts', '[]'::jsonb,
    'stock_zeros', '[]'::jsonb,
    'deactivates', '[]'::jsonb
  ))::text
`);
assert(stale.includes("stale_lock"), "expired owner cannot apply a plan");
assert(
  psql("SELECT count(*) FROM public.products WHERE external_id_1c = 'LOCAL-STALE-LOCK'") === "0",
  "stale plan inserted nothing"
);
psql("SELECT public.release_onec_sync_lock('owner-old')");
const still = psql("SELECT owner FROM public.onec_sync_lock WHERE id = 'catalog'");
assert(still === "owner-new", "release by the old owner does not drop the new lease");

{
  const hold = psqlAsync(`
    BEGIN;
    SELECT 1 FROM public.onec_sync_lock
     WHERE id = 'catalog' AND owner = 'owner-new' AND expires_at > now()
     FOR UPDATE;
    SELECT pg_sleep(2);
    COMMIT;
  `);
  await new Promise((resolve) => setTimeout(resolve, 250));
  const started = Date.now();
  const steal = await psqlAsync("SELECT public.acquire_onec_sync_lock('owner-steal', 60)::text");
  const waited = Date.now() - started;
  await hold;
  assert(waited >= 1500, "lease steal waits while apply holds FOR UPDATE (" + waited + "ms)");
  assert(
    steal.includes("lock_busy"),
    "live lease is not stolen after waiting out FOR UPDATE"
  );
}

psql("SELECT public.release_onec_sync_lock('owner-new')");
assert(psql("SELECT count(*) FROM public.onec_sync_lock WHERE id = 'catalog'") === "0", "current owner release clears the lease");
psql("DELETE FROM public.onec_sync_runs WHERE owner IN ('owner-old', 'owner-new', 'lock-a', 'lock-b', 'owner-steal')");

process.env.ONEC_MOCK = "0";
process.env.ONEC_CATALOG_FILE = "";
process.env.ONEC_BASE_URL = "";
const { fetchOnecCatalog } = await import("../lib/onec-catalog.ts");

{
  const sockets = new Set();
  const server = createNetServer((socket) => sockets.add(socket));
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = server.address().port;
  try {
    await fetchOnecCatalog({
      baseUrl: `https://127.0.0.1:${port}/hs`,
      user: "local",
      pass: "local",
      timeoutMs: 400,
    });
    assert(false, "hung TLS handshake resolved");
  } catch (err) {
    assert(/Таймаут запроса к 1С/.test(err.message), "timeout surfaces as a 1C timeout");
  }
  for (const socket of sockets) socket.destroy();
  await new Promise((resolve) => server.close(resolve));
}

{
  const key = "/tmp/newpharm-lock-test.key";
  const cert = "/tmp/newpharm-lock-test.crt";
  execFileSync("openssl", [
    "req", "-x509", "-newkey", "rsa:2048", "-keyout", key, "-out", cert,
    "-days", "1", "-nodes", "-subj", "/CN=localhost",
  ], { stdio: "ignore" });
  let httpHits = 0;
  const sockets = new Set();
  const server = https.createServer(
    { key: readFileSync(key), cert: readFileSync(cert) },
    (_req, res) => {
      httpHits += 1;
      res.writeHead(200, { "content-type": "application/json" });
      res.end("[]");
    }
  );
  server.on("connection", (socket) => sockets.add(socket));
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = server.address().port;
  try {
    await fetchOnecCatalog({
      baseUrl: `https://127.0.0.1:${port}/hs`,
      user: "local",
      pass: "local",
      timeoutMs: 3000,
    });
    assert(false, "self-signed 1C response was accepted");
  } catch (err) {
    assert(
      /certificate|CERT_|self.signed|UNABLE_TO_VERIFY|unable to verify/i.test(err.message),
      "TLS error is not bypassed: " + err.message
    );
  }
  assert(httpHits === 0, "no HTTP request after a bad certificate");
  for (const socket of sockets) socket.destroy();
  await new Promise((resolve) => server.close(resolve));
  rmSync(key, { force: true });
  rmSync(cert, { force: true });
}

if (failed) {
  console.error("FAILED", failed);
  process.exit(1);
}
console.log("PASS sync lock and TLS");
