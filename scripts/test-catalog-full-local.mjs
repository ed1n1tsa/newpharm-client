/**
 * Full-catalog dry-run and write attempt against an isolated Postgres.
 * Reads the local 1C dump via ONEC_CATALOG_FILE. Does not open 1C or the
 * working Supabase on 54322.
 *
 * Run: node --import tsx scripts/test-catalog-full-local.mjs
 */
import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";

const DB_PORT = "55433";
const CATALOG = "/Users/raim/Desktop/newpharm-audit/1c_catalog.json";

if (process.env.ONEC_BASE_URL?.trim()) {
  throw new Error("Refusing: ONEC_BASE_URL is set");
}
process.env.ONEC_SYNC_ENABLED = "0";
process.env.ONEC_MOCK = "0";
process.env.ONEC_BASE_URL = "";
process.env.ONEC_CATALOG_FILE = CATALOG;
process.env.ONEC_EXPECTED_MIN_UNIQUE = "4600";
process.env.ONEC_COMPLETENESS_RATIO = "0.9";

function psql(sql) {
  const mapped = execFileSync("docker", ["port", "newpharm-catalog-full", "5432"], {
    encoding: "utf8",
  }).trim();
  if (!mapped.includes(`127.0.0.1:${DB_PORT}`)) {
    throw new Error("Refusing: catalog test database is not on 127.0.0.1:" + DB_PORT);
  }
  return execFileSync(
    "psql",
    [
      "-h", "127.0.0.1", "-p", DB_PORT, "-U", "postgres", "-d", "postgres",
      "-v", "ON_ERROR_STOP=1", "-t", "-A", "-c", sql,
    ],
    { encoding: "utf8", env: { ...process.env, PGPASSWORD: "postgres" }, maxBuffer: 64 * 1024 * 1024 }
  ).trim();
}

function loadTable(table, orderCol) {
  const sql = `
    SELECT coalesce(json_agg(row_to_json(t)), '[]'::json)
    FROM (
      SELECT
        id::text,
        ${table === "products" ? "external_id_1c, is_active, name, price::float8 AS price, stock::float8 AS stock, image_url, category, short_desc, full_desc" : ""}
        ${table === "warehouses" ? "name, external_id, is_active" : ""}
        ${table === "product_stocks" ? "product_id::text, warehouse_id::text, quantity::float8 AS quantity" : ""}
      FROM public.${table}
      ORDER BY ${orderCol}
    ) t`;
  return JSON.parse(psql(sql));
}

function snapshot() {
  const row = psql(`
    SELECT json_build_object(
      'products', (SELECT count(*) FROM products),
      'active', (SELECT count(*) FROM products WHERE is_active),
      'inactive', (SELECT count(*) FROM products WHERE is_active IS NOT TRUE),
      'skus', (SELECT count(DISTINCT external_id_1c) FROM products),
      'stock_rows', (SELECT count(*) FROM product_stocks),
      'stock_sum', (SELECT coalesce(sum(quantity),0) FROM product_stocks),
      'header_stock', (SELECT coalesce(sum(stock),0) FROM products),
      'preserved', (
        SELECT md5(coalesce(string_agg(
          md5(
            coalesce(image_url,'') || '|' ||
            coalesce(short_desc,'') || '|' ||
            coalesce(full_desc,'') || '|' ||
            coalesce(category,'') || '|' ||
            coalesce(name,'') || '|' ||
            coalesce(is_active::text,'')
          ), '' ORDER BY id
        ), ''))
        FROM products
      ),
      'price_stock', (
        SELECT md5(coalesce(string_agg(
          external_id_1c || ':' || coalesce(price::text,'') || ':' || coalesce(stock::text,''),
          ',' ORDER BY external_id_1c
        ), ''))
        FROM products
      )
    )::text
  `);
  return JSON.parse(row);
}

function client() {
  return {
    from(table) {
      const q = { order: "id", eq: [] };
      const exec = async () => {
        const order = q.order || "id";
        let rows = loadTable(
          table,
          table === "product_stocks" ? "product_id" : order
        );
        for (const [col, val] of q.eq) {
          rows = rows.filter((r) => r[col] === val);
        }
        return rows;
      };
      const b = {
        select() { return b; },
        order(col) { q.order = col; return b; },
        eq(col, val) { q.eq.push([col, val]); return b; },
        range(from, to) {
          return exec().then((rows) => ({ data: rows.slice(from, to + 1), error: null }));
        },
        then(resolve, reject) {
          return exec().then((data) => resolve({ data, error: null }), reject);
        },
      };
      return b;
    },
    async rpc(name, args) {
      if (name === "acquire_onec_sync_lock" || name === "renew_onec_sync_lock") {
        return { data: { ok: true }, error: null };
      }
      if (name === "release_onec_sync_lock" || name === "finish_onec_sync_run" || name === "record_skipped_onec_sync_run") {
        return { data: { ok: true }, error: null };
      }
      if (name === "begin_onec_sync_run") {
        return { data: "00000000-0000-4000-8000-000000000001", error: null };
      }
      if (name !== "apply_onec_catalog_plan") {
        return { data: null, error: { message: "unexpected rpc " + name } };
      }
      const file = "/tmp/newpharm-catalog-plan.json";
      writeFileSync(file, JSON.stringify(args.p_plan));
      execFileSync("docker", ["cp", file, "newpharm-catalog-full:/tmp/newpharm-catalog-plan.json"]);
      const raw = psql(
        "SELECT public.apply_onec_catalog_plan(pg_read_file('/tmp/newpharm-catalog-plan.json')::jsonb)::text"
      );
      return { data: JSON.parse(raw), error: null };
    },
  };
}

function brief(label, result, ms) {
  const pick = {
    ok: result.ok,
    dryRun: result.dryRun,
    error: result.error || null,
    feedComplete: result.feedComplete,
    blockReasons: result.blockReasons,
    onecRawCount: result.onecRawCount,
    onecUniqueCount: result.onecUniqueCount,
    onecDuplicateIdGroups: result.onecDuplicateIdGroups,
    supabaseProductCount: result.supabaseProductCount,
    matchedCount: result.matchedCount,
    newCount: result.newCount,
    missingInFeedCount: result.missingInFeedCount,
    priceConflictCount: result.priceConflictCount,
    priceChangedCount: result.priceChangedCount,
    toUpdatePrice: result.toUpdatePrice,
    stockConflictCount: result.stockConflictCount,
    stockCellsNew: result.stockCellsNew,
    stockCellsChanged: result.stockCellsChanged,
    stockCellsUnchanged: result.stockCellsUnchanged,
    stockCellsMissing: result.stockCellsMissing,
    unknownWarehouses: result.unknownWarehouses,
    toInsert: result.toInsert,
    wouldKeepInactiveNew: result.wouldKeepInactiveNew,
    toDeactivate: result.toDeactivate,
    deactivateBlocked: result.deactivateBlocked || false,
    stockZeroBlocked: result.stockZeroBlocked || false,
    inserted: result.inserted,
    updated: result.updated,
    deactivated: result.deactivated,
    stocksUpserted: result.stocksUpserted,
    stocksZeroed: result.stocksZeroed,
    appliedPlan: result.appliedPlan,
    skippedChanges: result.skippedChanges,
    proposedChanges: result.proposedChanges,
    sampleInserts: result.sampleInserts?.slice(0, 3),
    sampleUpdates: result.sampleUpdates?.slice(0, 3),
    ms,
  };
  console.log("\n== " + label + " ==");
  console.log(JSON.stringify(pick, null, 2));
}

function conflictIds() {
  const raw = JSON.parse(readFileSync(CATALOG, "utf8"));
  const prices = new Map();
  for (const row of raw) {
    const id = String(row.Id || "").trim();
    if (!id) continue;
    const n = Number(row.Price);
    if (!Number.isFinite(n) || n < 0) continue;
    if (!prices.has(id)) prices.set(id, new Set());
    prices.get(id).add(n);
  }
  return [...prices]
    .filter(([, set]) => set.size > 1)
    .map(([id]) => id.replace(/'/g, "''"));
}

psql("SELECT 1");
execFileSync(
  "psql",
  [
    "-h", "127.0.0.1", "-p", DB_PORT, "-U", "postgres", "-d", "postgres",
    "-v", "ON_ERROR_STOP=1",
    "-f", "/Users/raim/Desktop/newpharm-client/supabase/migrations/20261128_07_partial_catalog_conflicts.sql",
  ],
  { encoding: "utf8", env: { ...process.env, PGPASSWORD: "postgres" } }
);

psql(`
DO $$
BEGIN
  IF to_regclass('public.sync_test_baseline') IS NULL THEN
    IF (SELECT count(*) FROM public.products) <> 4995 THEN
      RAISE EXCEPTION 'baseline missing and products is not the original 4995';
    END IF;
    CREATE TABLE public.sync_test_baseline AS
      SELECT id, external_id_1c, price, stock, is_active, image_url, short_desc, full_desc, category, name
      FROM public.products;
    CREATE TABLE public.sync_test_baseline_stocks AS
      SELECT product_id, warehouse_id, quantity FROM public.product_stocks;
  END IF;
END $$;
`);

const { syncCatalogFromOnec } = await import("../lib/onec-catalog-sync.ts");
const sb = client();
const before = snapshot();
console.log("BEFORE", JSON.stringify(before));

let t = Date.now();
const dry = await syncCatalogFromOnec(sb, { dryRun: true, allowSideEffects: false });
brief("DRY-RUN default", dry, Date.now() - t);

t = Date.now();
const dryDanger = await syncCatalogFromOnec(sb, {
  dryRun: true,
  allowSideEffects: false,
  deactivateMissing: true,
  allowStockZero: true,
});
brief("DRY-RUN deactivate+stock-zero requested", dryDanger, Date.now() - t);

t = Date.now();
const write = await syncCatalogFromOnec(sb, {
  dryRun: false,
  allowSideEffects: true,
  deactivateMissing: false,
  allowStockZero: false,
});
brief("WRITE default", write, Date.now() - t);
const afterWrite = snapshot();
console.log("AFTER WRITE", JSON.stringify(afterWrite));
console.log("PRESERVED_EQUAL", before.preserved === afterWrite.preserved);
console.log("PRICE_STOCK_EQUAL", before.price_stock === afterWrite.price_stock);
console.log("COUNTS_EQUAL", JSON.stringify({ ...before, preserved: "", price_stock: "" }) === JSON.stringify({ ...afterWrite, preserved: "", price_stock: "" }));

t = Date.now();
const write2 = await syncCatalogFromOnec(sb, {
  dryRun: false,
  allowSideEffects: true,
});
brief("WRITE repeat", write2, Date.now() - t);
const afterRepeat = snapshot();
console.log("AFTER REPEAT", JSON.stringify(afterRepeat));
console.log("REPEAT_UNCHANGED", JSON.stringify(afterWrite) === JSON.stringify(afterRepeat));

t = Date.now();
const flagged = await syncCatalogFromOnec(sb, {
  dryRun: false,
  allowSideEffects: true,
  deactivateMissing: true,
  allowStockZero: true,
});
brief("WRITE with deactivate+stock-zero requested", flagged, Date.now() - t);
const afterFlagged = snapshot();
console.log("FLAGGED_UNCHANGED", JSON.stringify(afterRepeat) === JSON.stringify(afterFlagged));

const ids = conflictIds();
const values = ids.map((id) => `('${id}')`).join(",");
const check = JSON.parse(psql(`
  WITH conflict(id) AS (VALUES ${values})
  SELECT json_build_object(
    'conflict_ids', (SELECT count(*) FROM conflict),
    'content_changed', (
      SELECT count(*) FROM products p
      JOIN sync_test_baseline b ON b.id = p.id
      WHERE p.image_url IS DISTINCT FROM b.image_url
         OR p.short_desc IS DISTINCT FROM b.short_desc
         OR p.full_desc IS DISTINCT FROM b.full_desc
         OR p.category IS DISTINCT FROM b.category
         OR p.name IS DISTINCT FROM b.name
         OR p.is_active IS DISTINCT FROM b.is_active
    ),
    'conflict_price_changed', (
      SELECT count(*) FROM products p
      JOIN sync_test_baseline b ON b.external_id_1c = p.external_id_1c
      JOIN conflict c ON c.id = p.external_id_1c
      WHERE p.price IS DISTINCT FROM b.price
    ),
    'conflict_header_changed', (
      SELECT count(*) FROM products p
      JOIN sync_test_baseline b ON b.external_id_1c = p.external_id_1c
      JOIN conflict c ON c.id = p.external_id_1c
      WHERE p.stock IS DISTINCT FROM b.stock
    ),
    'conflict_cells_changed', (
      SELECT count(*) FROM product_stocks s
      JOIN products p ON p.id = s.product_id
      JOIN conflict c ON c.id = p.external_id_1c
      JOIN sync_test_baseline_stocks bs
        ON bs.product_id = s.product_id AND bs.warehouse_id = s.warehouse_id
      WHERE s.quantity IS DISTINCT FROM bs.quantity
    ),
    'conflict_cells_added', (
      SELECT count(*) FROM product_stocks s
      JOIN products p ON p.id = s.product_id
      JOIN conflict c ON c.id = p.external_id_1c
      WHERE NOT EXISTS (
        SELECT 1 FROM sync_test_baseline_stocks bs
        WHERE bs.product_id = s.product_id AND bs.warehouse_id = s.warehouse_id
      )
    ),
    'dup_skus', (
      SELECT count(*) FROM (
        SELECT external_id_1c FROM products
        WHERE external_id_1c IS NOT NULL
        GROUP BY 1 HAVING count(*) > 1
      ) d
    ),
    'new_rows', (
      SELECT count(*) FROM products p
      WHERE NOT EXISTS (
        SELECT 1 FROM sync_test_baseline b WHERE b.external_id_1c = p.external_id_1c
      )
    ),
    'new_active', (
      SELECT count(*) FROM products p
      WHERE NOT EXISTS (
        SELECT 1 FROM sync_test_baseline b WHERE b.external_id_1c = p.external_id_1c
      )
      AND p.is_active IS TRUE
    ),
    'products', (SELECT count(*) FROM products),
    'baseline', (SELECT count(*) FROM sync_test_baseline)
  )::text
`));
console.log("CHECK", JSON.stringify(check));

const failures = [];
if (!write.ok) failures.push("write failed: " + write.error);
if (write.deactivated !== 0 || write.stocksZeroed !== 0) failures.push("write applied a mass change");
if (write.inserted !== write.appliedPlan.inserts) failures.push("inserted != plan");
if (!write2.ok || write2.inserted !== 0) failures.push("repeat inserted rows");
if (JSON.stringify(afterWrite) !== JSON.stringify(afterRepeat)) failures.push("repeat changed the snapshot");
if (flagged.deactivated !== 0 || flagged.stocksZeroed !== 0) failures.push("flagged write applied a mass change");
if (JSON.stringify(afterRepeat) !== JSON.stringify(afterFlagged)) failures.push("flagged write changed the snapshot");
if (dry.toDeactivate !== 0 || dryDanger.toDeactivate !== 0) failures.push("dry-run planned deactivation");
if (check.content_changed !== 0) failures.push("existing content changed");
if (check.conflict_price_changed !== 0) failures.push("conflict prices changed");
if (check.conflict_header_changed !== 0) failures.push("conflict headers changed");
if (check.conflict_cells_changed !== 0 || check.conflict_cells_added !== 0) failures.push("conflict stocks changed");
if (check.dup_skus !== 0) failures.push("duplicate skus");
if (check.new_active !== 0) failures.push("new products were active");
if (check.new_rows !== write.inserted) failures.push("new rows != inserted");
if (check.products !== check.baseline + write.inserted) failures.push("product count mismatch");
if (check.conflict_ids !== 639) failures.push("expected 639 price conflicts, got " + check.conflict_ids);
if (failures.length) {
  console.error("FAIL", failures.join("; "));
  process.exit(1);
}
console.log("PASS full catalog partial sync");
