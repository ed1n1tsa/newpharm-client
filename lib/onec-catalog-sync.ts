import { createHash, randomUUID } from "crypto";
import type { SupabaseClient } from "@supabase/supabase-js";
import {
  detectCategory,
  fetchOnecCatalog,
  parsePrice,
  parseStockQty,
  type NormalizedOnecProduct,
} from "@/lib/onec-catalog";
import {
  completenessRatioThreshold,
  expectedMinUniqueCatalog,
} from "@/lib/onec-sync-gate";

const PLACEHOLDER_IMAGE = "/images/product.png";

export type SyncCatalogOptions = {
  dryRun?: boolean;
  /** Default false — never deactivate unless explicitly requested AND feed complete. */
  deactivateMissing?: boolean;
  syncWarehouseStocks?: boolean;
  /** Default false — legacy RPC has side effects. */
  callStocksRpc?: boolean;
  /** Default false — only zero missing cells when feed is complete AND flag set. */
  allowStockZero?: boolean;
  /** When false (default), skip all DB writes including queue/logs. */
  allowSideEffects?: boolean;
};

export type PriceConflictRow = {
  externalId: string;
  name: string;
  supabasePrice: number | null;
  candidates: number[];
};

export type StockConflictRow = {
  externalId: string;
  warehouseKey: string;
  warehouseName: string;
  candidates: number[];
};

export type StockCellDiff = {
  externalId: string;
  warehouseId: string;
  warehouseName: string;
  before: number | null;
  after: number;
  kind: "new" | "changed" | "unchanged" | "missing" | "skipped_conflict";
};

export type SyncCatalogResult = {
  ok: boolean;
  dryRun: boolean;
  feedComplete: boolean;
  blockReasons: string[];
  supabaseProductCount: number;
  supabaseWithExternalId: number;
  supabaseWithoutExternalId: number;
  onecRawCount: number;
  onecUniqueCount: number;
  onecMissingIdCount: number;
  onecDuplicateIdGroups: number;
  matchedCount: number;
  newCount: number;
  missingInFeedCount: number;
  priceChangedCount: number;
  priceConflictCount: number;
  stockChangedCount: number;
  stockConflictCount: number;
  stockCellsNew: number;
  stockCellsChanged: number;
  stockCellsUnchanged: number;
  stockCellsMissing: number;
  stockDriftCount: number;
  unknownWarehouses: string[];
  toInsert: number;
  toUpdatePrice: number;
  toUpdateStockHeader: number;
  toDeactivate: number;
  wouldKeepInactiveNew: number;
  inserted: number;
  updated: number;
  deactivated: number;
  stocksUpserted: number;
  stocksZeroed: number;
  stocksRpc: "skipped" | "ok" | "error" | "dry_run" | "blocked";
  stocksRpcError?: string;
  queueLogError?: string;
  deactivateBlocked?: boolean;
  stockZeroBlocked?: boolean;
  priceConflicts: PriceConflictRow[];
  stockConflicts: StockConflictRow[];
  stockCellDiffsSample: StockCellDiff[];
  stockDriftSample: string[];
  proposedChanges: string[];
  sampleInserts: string[];
  sampleUpdates: string[];
  sampleMissing: string[];
  sampleDeactivates: string[];
  error?: string;
  partial?: boolean;
  export?: {
    json: SyncCatalogResult;
  };
};

type ExistingProduct = {
  id: string;
  external_id_1c: string | null;
  is_active: boolean | null;
  name?: string | null;
  price?: number | null;
  stock?: number | null;
  image_url?: string | null;
  category?: string | null;
  short_desc?: string | null;
  full_desc?: string | null;
};

type WarehouseRow = {
  id: string;
  name: string;
  /** Production column used to match 1C warehouse ids */
  external_id: string | null;
};

type StockRow = {
  product_id: string;
  warehouse_id: string;
  quantity: number | null;
};

/** Process-local mutex only — real cross-instance lock is pg_try_advisory_xact_lock inside apply_onec_catalog_plan. */
let syncLock: Promise<void> | null = null;

async function withSyncLock<T>(fn: () => Promise<T>): Promise<T> {
  while (syncLock) {
    try {
      await syncLock;
    } catch {
      /* previous failed */
    }
  }
  let release!: () => void;
  syncLock = new Promise<void>((r) => {
    release = r;
  });
  try {
    return await fn();
  } finally {
    release();
    syncLock = null;
  }
}

function feedFingerprint(externalIds: string[]): string {
  return createHash("sha256")
    .update(externalIds.slice().sort().join("|"))
    .digest("hex");
}

async function loadAllProducts(sb: SupabaseClient): Promise<ExistingProduct[]> {
  const pageSize = 1000;
  let from = 0;
  const all: ExistingProduct[] = [];
  for (;;) {
    const { data, error } = await sb
      .from("products")
      .select(
        "id, external_id_1c, is_active, name, price, stock, image_url, category, short_desc, full_desc"
      )
      .order("id", { ascending: true })
      .range(from, from + pageSize - 1);
    if (error) throw error;
    const rows = (data || []) as ExistingProduct[];
    all.push(...rows);
    if (rows.length < pageSize) break;
    from += pageSize;
  }
  return all;
}

async function loadWarehouses(sb: SupabaseClient): Promise<WarehouseRow[]> {
  const { data, error } = await sb
    .from("warehouses")
    .select("id, name, external_id")
    .eq("is_active", true);
  if (error) {
    throw error;
  }
  return (data || []) as WarehouseRow[];
}

async function loadAllStocks(sb: SupabaseClient): Promise<StockRow[]> {
  const pageSize = 1000;
  let from = 0;
  const all: StockRow[] = [];
  for (;;) {
    const { data, error } = await sb
      .from("product_stocks")
      .select("product_id, warehouse_id, quantity")
      .order("product_id", { ascending: true })
      .range(from, from + pageSize - 1);
    if (error) throw error;
    const rows = (data || []) as StockRow[];
    all.push(...rows);
    if (rows.length < pageSize) break;
    from += pageSize;
  }
  return all;
}

function matchWarehouseByExternalId(
  onecWhId: string | null,
  warehouses: WarehouseRow[]
): WarehouseRow | null {
  const key = String(onecWhId ?? "").trim();
  if (!key) return null;
  const hits = warehouses.filter(
    (w) => w.external_id && String(w.external_id).trim() === key
  );
  if (hits.length === 1) return hits[0];
  return null;
}

function emptyResult(dryRun: boolean): SyncCatalogResult {
  return {
    ok: false,
    dryRun,
    feedComplete: false,
    blockReasons: [],
    supabaseProductCount: 0,
    supabaseWithExternalId: 0,
    supabaseWithoutExternalId: 0,
    onecRawCount: 0,
    onecUniqueCount: 0,
    onecMissingIdCount: 0,
    onecDuplicateIdGroups: 0,
    matchedCount: 0,
    newCount: 0,
    missingInFeedCount: 0,
    priceChangedCount: 0,
    priceConflictCount: 0,
    stockChangedCount: 0,
    stockConflictCount: 0,
    stockCellsNew: 0,
    stockCellsChanged: 0,
    stockCellsUnchanged: 0,
    stockCellsMissing: 0,
    stockDriftCount: 0,
    unknownWarehouses: [],
    toInsert: 0,
    toUpdatePrice: 0,
    toUpdateStockHeader: 0,
    toDeactivate: 0,
    wouldKeepInactiveNew: 0,
    inserted: 0,
    updated: 0,
    deactivated: 0,
    stocksUpserted: 0,
    stocksZeroed: 0,
    stocksRpc: "skipped",
    priceConflicts: [],
    stockConflicts: [],
    stockCellDiffsSample: [],
    stockDriftSample: [],
    proposedChanges: [],
    sampleInserts: [],
    sampleUpdates: [],
    sampleMissing: [],
    sampleDeactivates: [],
  };
}

export function assessFeedCompleteness(uniqueCount: number): {
  complete: boolean;
  reason?: string;
} {
  if (uniqueCount === 0) {
    return { complete: false, reason: "Пустой каталог 1С (0 unique Id)" };
  }
  const baseline = expectedMinUniqueCatalog();
  if (baseline == null) {
    return {
      complete: false,
      reason:
        "ONEC_EXPECTED_MIN_UNIQUE не задан — полнота выгрузки не подтверждена",
    };
  }
  const ratio = completenessRatioThreshold();
  const min = Math.ceil(baseline * ratio);
  if (uniqueCount < min) {
    return {
      complete: false,
      reason: `Unique ${uniqueCount} < baseline ${baseline}×${ratio} (=${min})`,
    };
  }
  return { complete: true };
}

export async function syncCatalogFromOnec(
  sb: SupabaseClient,
  options: SyncCatalogOptions = {}
): Promise<SyncCatalogResult> {
  return withSyncLock(() => syncCatalogFromOnecUnlocked(sb, options));
}

async function syncCatalogFromOnecUnlocked(
  sb: SupabaseClient,
  options: SyncCatalogOptions = {}
): Promise<SyncCatalogResult> {
  const dryRun = Boolean(options.dryRun);
  const deactivateMissing = options.deactivateMissing === true;
  const syncWarehouseStocks = options.syncWarehouseStocks !== false;
  const callStocksRpc = options.callStocksRpc === true;
  const allowStockZero = options.allowStockZero === true;
  const allowSideEffects = options.allowSideEffects === true && !dryRun;

  const result = emptyResult(dryRun);

  try {
    const { rawCount, products, missingIdCount } = await fetchOnecCatalog();
    result.onecRawCount = rawCount;
    result.onecUniqueCount = products.length;
    result.onecMissingIdCount = missingIdCount;
    result.onecDuplicateIdGroups = products.filter((p) => p.duplicateRows > 0)
      .length;

    const completeness = assessFeedCompleteness(products.length);
    result.feedComplete = completeness.complete;
    if (!completeness.complete && completeness.reason) {
      result.blockReasons.push(completeness.reason);
    }

    if (products.length === 0) {
      result.error =
        "Пустой каталог 1С — sync прерван (deactivate/update не выполнялись)";
      result.blockReasons.push(result.error);
      result.ok = false;
      result.stocksRpc = dryRun ? "dry_run" : "blocked";
      return result;
    }

    const existing = await loadAllProducts(sb);
    result.supabaseProductCount = existing.length;
    result.supabaseWithExternalId = existing.filter((r) => r.external_id_1c)
      .length;
    result.supabaseWithoutExternalId =
      result.supabaseProductCount - result.supabaseWithExternalId;

    const byExternal = new Map<string, ExistingProduct>();
    for (const row of existing) {
      if (row.external_id_1c) {
        byExternal.set(String(row.external_id_1c), row);
      }
    }

    const onecIds = new Set(products.map((p) => p.externalId));
    const toInsert: NormalizedOnecProduct[] = [];
    const matched: {
      product: NormalizedOnecProduct;
      existing: ExistingProduct;
    }[] = [];

    for (const p of products) {
      const found = byExternal.get(p.externalId);
      if (found) matched.push({ product: p, existing: found });
      else toInsert.push(p);
    }

    const missingInFeed = existing.filter((r) => {
      const ext = r.external_id_1c ? String(r.external_id_1c) : "";
      return Boolean(ext) && !onecIds.has(ext);
    });

    result.matchedCount = matched.length;
    result.newCount = toInsert.length;
    result.missingInFeedCount = missingInFeed.length;
    result.toInsert = toInsert.length;
    result.wouldKeepInactiveNew = toInsert.length;

    const priceConflicts: PriceConflictRow[] = [];
    let priceChangedCount = 0;
    let toUpdatePrice = 0;
    const sampleUpdates: string[] = [];

    for (const { product: p, existing: prev } of matched) {
      if (p.priceConflict || p.priceCandidates.length > 1) {
        priceConflicts.push({
          externalId: p.externalId,
          name: p.name,
          supabasePrice:
            prev.price == null ? null : Number(prev.price) || null,
          candidates: p.priceCandidates,
        });
        continue;
      }
      if (p.price === null) continue;
      const prevPrice = parsePrice(prev.price);
      if (prevPrice === null || prevPrice !== p.price) {
        priceChangedCount += 1;
        toUpdatePrice += 1;
        if (sampleUpdates.length < 12) {
          sampleUpdates.push(
            `${p.externalId} price ${prevPrice ?? "∅"}→${p.price}`
          );
        }
      }
    }

    // New products with price conflict: block auto publish (already inactive) + report
    for (const p of toInsert) {
      if (p.priceConflict || p.priceCandidates.length > 1) {
        priceConflicts.push({
          externalId: p.externalId,
          name: p.name,
          supabasePrice: null,
          candidates: p.priceCandidates,
        });
      }
    }

    result.priceConflicts = priceConflicts.slice(0, 500);
    result.priceConflictCount = priceConflicts.length;
    result.priceChangedCount = priceChangedCount;
    result.toUpdatePrice = toUpdatePrice;

    const stockConflicts: StockConflictRow[] = [];
    for (const p of products) {
      for (const w of p.warehouses) {
        if (w.conflict) {
          stockConflicts.push({
            externalId: p.externalId,
            warehouseKey: w.onecWarehouseId || w.name,
            warehouseName: w.name,
            candidates: w.quantityCandidates,
          });
        }
      }
    }
    result.stockConflicts = stockConflicts.slice(0, 500);
    result.stockConflictCount = stockConflicts.length;

    // Warehouse mapping + stock cell plan
    const warehouses = await loadWarehouses(sb);
    const stocks = await loadAllStocks(sb);
    const stockIndex = new Map<string, number>();
    for (const s of stocks) {
      stockIndex.set(
        `${s.product_id}::${s.warehouse_id}`,
        Number(s.quantity) || 0
      );
    }

    const unknownWh = new Set<string>();
    const cellPlan: {
      productId: string;
      externalId: string;
      warehouseId: string;
      warehouseName: string;
      qty: number;
      kind: StockCellDiff["kind"];
      before: number | null;
    }[] = [];
    const plannedKeys = new Set<string>();
    const productHeaderStock = new Map<string, number>();

    for (const p of products) {
      const existingProd = byExternal.get(p.externalId);
      // For dry-run inserts we don't have UUID yet — use placeholder key for header calc only
      const productId = existingProd?.id;
      let headerSum = 0;

      for (const w of p.warehouses) {
        if (w.conflict) {
          cellPlan.push({
            productId: productId || "",
            externalId: p.externalId,
            warehouseId: "",
            warehouseName: w.name,
            qty: 0,
            kind: "skipped_conflict",
            before: null,
          });
          continue;
        }
        const wh = matchWarehouseByExternalId(w.onecWarehouseId, warehouses);
        if (!wh) {
          unknownWh.add(
            `${w.onecWarehouseId || "∅"}:${w.name || "без имени"}`
          );
          continue;
        }
        if (!productId) {
          // new product — will insert stocks after product insert on write
          headerSum += w.quantity;
          cellPlan.push({
            productId: "",
            externalId: p.externalId,
            warehouseId: wh.id,
            warehouseName: wh.name,
            qty: w.quantity,
            kind: "new",
            before: null,
          });
          continue;
        }
        const key = `${productId}::${wh.id}`;
        plannedKeys.add(key);
        const before = stockIndex.has(key) ? stockIndex.get(key)! : null;
        let kind: StockCellDiff["kind"] = "unchanged";
        if (before === null) kind = "new";
        else if (before !== w.quantity) kind = "changed";
        headerSum += w.quantity;
        cellPlan.push({
          productId,
          externalId: p.externalId,
          warehouseId: wh.id,
          warehouseName: wh.name,
          qty: w.quantity,
          kind,
          before,
        });
      }
      if (productId) productHeaderStock.set(productId, headerSum);
      else productHeaderStock.set(`new:${p.externalId}`, headerSum);
    }

    // Missing cells for matched products present in feed (only if feed complete meaningful)
    for (const { existing: prev } of matched) {
      for (const s of stocks) {
        if (s.product_id !== prev.id) continue;
        const key = `${s.product_id}::${s.warehouse_id}`;
        if (plannedKeys.has(key)) continue;
        if ((Number(s.quantity) || 0) <= 0) continue;
        const wh = warehouses.find((w) => w.id === s.warehouse_id);
        cellPlan.push({
          productId: prev.id,
          externalId: String(prev.external_id_1c),
          warehouseId: s.warehouse_id,
          warehouseName: wh?.name || s.warehouse_id,
          qty: 0,
          kind: "missing",
          before: Number(s.quantity) || 0,
        });
      }
    }

    result.unknownWarehouses = Array.from(unknownWh).sort();
    result.stockCellsNew = cellPlan.filter((c) => c.kind === "new").length;
    result.stockCellsChanged = cellPlan.filter(
      (c) => c.kind === "changed"
    ).length;
    result.stockCellsUnchanged = cellPlan.filter(
      (c) => c.kind === "unchanged"
    ).length;
    result.stockCellsMissing = cellPlan.filter(
      (c) => c.kind === "missing"
    ).length;
    result.stockChangedCount =
      result.stockCellsNew + result.stockCellsChanged;
    result.stockCellDiffsSample = cellPlan
      .filter((c) => c.kind !== "unchanged")
      .slice(0, 100)
      .map((c) => ({
        externalId: c.externalId,
        warehouseId: c.warehouseId,
        warehouseName: c.warehouseName,
        before: c.before,
        after: c.qty,
        kind: c.kind,
      }));

    // products.stock vs sum(product_stocks) drift for matched
    const driftSample: string[] = [];
    let driftCount = 0;
    let toUpdateStockHeader = 0;
    for (const { existing: prev } of matched) {
      let cellSum = 0;
      for (const s of stocks) {
        if (s.product_id === prev.id) cellSum += Number(s.quantity) || 0;
      }
      const header = parseStockQty(prev.stock) ?? 0;
      if (header !== cellSum) {
        driftCount += 1;
        if (driftSample.length < 40) {
          driftSample.push(
            `${prev.external_id_1c}: products.stock=${header} cells=${cellSum}`
          );
        }
      }
      const planned = productHeaderStock.get(prev.id);
      if (planned != null && planned !== header) toUpdateStockHeader += 1;
    }
    result.stockDriftCount = driftCount;
    result.stockDriftSample = driftSample;
    result.toUpdateStockHeader = toUpdateStockHeader;

    // Deactivate plan — only if explicitly requested AND feed complete
    let toDeactivate = deactivateMissing
      ? missingInFeed.filter((r) => r.is_active !== false)
      : [];
    if (deactivateMissing && !result.feedComplete) {
      result.deactivateBlocked = true;
      result.blockReasons.push(
        "Массовая деактивация запрещена: полнота выгрузки не подтверждена"
      );
      toDeactivate = [];
    }
    result.toDeactivate = toDeactivate.length;

    if (allowStockZero && !result.feedComplete) {
      result.stockZeroBlocked = true;
      result.blockReasons.push(
        "Обнуление отсутствующих остатков запрещено: полнота выгрузки не подтверждена"
      );
    }

    result.sampleInserts = toInsert
      .slice(0, 12)
      .map((p) => `${p.externalId} · ${p.name} (is_active=false)`);
    result.sampleUpdates = sampleUpdates;
    result.sampleMissing = missingInFeed
      .slice(0, 12)
      .map((r) => String(r.external_id_1c));
    result.sampleDeactivates = toDeactivate
      .slice(0, 12)
      .map((r) => String(r.external_id_1c));

    result.proposedChanges = [
      `insert_inactive=${toInsert.length}`,
      `update_price=${toUpdatePrice} (conflicts_skipped=${priceConflicts.length})`,
      `update_stock_header=${toUpdateStockHeader}`,
      `stock_cells_upsert=${result.stockCellsNew + result.stockCellsChanged}`,
      `stock_cells_missing_report=${result.stockCellsMissing}`,
      `stock_zero=${
        allowStockZero && result.feedComplete && !result.stockZeroBlocked
          ? result.stockCellsMissing
          : 0
      }`,
      `deactivate=${toDeactivate.length}`,
      `name/photo/desc/category/is_active_existing=preserved`,
      `rpc=${callStocksRpc ? "requested" : "off"}`,
    ];

    result.ok = true;
    result.stocksRpc = dryRun ? "dry_run" : callStocksRpc ? "skipped" : "skipped";

    if (dryRun || !allowSideEffects) {
      // Absolutely no writes: Storage, queue, RPC, products, stocks
      return result;
    }

    // ——— WRITE PATH: single atomic RPC (xact advisory lock inside) ———
    if (callStocksRpc) {
      result.stocksRpc = "blocked";
      result.stocksRpcError =
        "update_stocks_from_1c disabled; use apply_onec_catalog_plan only";
      result.blockReasons.push(result.stocksRpcError);
    }

    const conflictCount =
      result.priceConflictCount + result.stockConflictCount;
    if (conflictCount > 0) {
      result.ok = false;
      result.error = `unresolved_conflicts=${conflictCount}`;
      result.blockReasons.push(result.error);
      return result;
    }

    const whById = new Map(warehouses.map((w) => [w.id, w]));
    const priceUpdates: { id: string; price: number }[] = [];
    const stockHeaderUpdates: { id: string; stock: number }[] = [];

    for (const { product: p, existing: prev } of matched) {
      if (
        !p.priceConflict &&
        p.price !== null &&
        parsePrice(prev.price) !== p.price
      ) {
        priceUpdates.push({ id: prev.id, price: p.price });
      }
      const header = productHeaderStock.get(prev.id);
      if (header != null && parseStockQty(prev.stock) !== header) {
        stockHeaderUpdates.push({ id: prev.id, stock: header });
      }
    }

    const stockUpserts: {
      product_external_id: string;
      warehouse_external_id: string;
      quantity: number;
    }[] = [];
    const stockZeros: {
      product_external_id: string;
      warehouse_external_id: string;
    }[] = [];

    if (syncWarehouseStocks) {
      for (const c of cellPlan) {
        if (c.kind === "skipped_conflict") continue;
        const wh = whById.get(c.warehouseId);
        const whExt = wh?.external_id ? String(wh.external_id).trim() : "";
        if (!whExt || !c.externalId) continue;
        if (c.kind === "new" || c.kind === "changed") {
          stockUpserts.push({
            product_external_id: c.externalId,
            warehouse_external_id: whExt,
            quantity: c.qty,
          });
        } else if (
          c.kind === "missing" &&
          allowStockZero &&
          result.feedComplete &&
          !result.stockZeroBlocked
        ) {
          stockZeros.push({
            product_external_id: c.externalId,
            warehouse_external_id: whExt,
          });
        }
      }
    }

    const plan = {
      plan_id: randomUUID(),
      feed_fingerprint: feedFingerprint(products.map((p) => p.externalId)),
      expected_unique: result.supabaseWithExternalId,
      strict_freshness: true,
      conflict_count: conflictCount,
      inserts: toInsert.map((p) => ({
        external_id_1c: p.externalId,
        name: p.name,
        category: detectCategory(p.name),
        price: p.priceConflict || p.price === null ? 0 : p.price,
        stock: productHeaderStock.get(`new:${p.externalId}`) ?? p.stock,
        image_url: PLACEHOLDER_IMAGE,
      })),
      price_updates: priceUpdates,
      stock_header_updates: stockHeaderUpdates,
      stock_upserts: stockUpserts,
      stock_zeros: stockZeros,
      deactivates:
        deactivateMissing && result.feedComplete
          ? toDeactivate.map((r) => ({ id: r.id }))
          : [],
    };

    const { data: applyResult, error: applyErr } = await sb.rpc(
      "apply_onec_catalog_plan",
      { p_plan: plan }
    );
    if (applyErr) throw applyErr;

    const applied = (applyResult || {}) as Record<string, unknown>;
    if (applied.ok !== true) {
      result.ok = false;
      result.error = String(applied.error || "apply_failed");
      if (result.error === "lock_busy") {
        result.blockReasons.push(
          "Другой sync удерживает advisory xact lock — запись отменена (fail closed)"
        );
      }
      result.stocksRpc = "blocked";
      return result;
    }

    result.inserted = Number(applied.inserted) || 0;
    result.updated =
      (Number(applied.price_updates) || 0) +
      (Number(applied.stock_header_updates) || 0);
    result.deactivated = Number(applied.deactivated) || 0;
    result.stocksUpserted = Number(applied.stock_upserts) || 0;
    result.stocksZeroed = Number(applied.stock_zeros) || 0;
    result.stocksRpc = "skipped";
    return result;
  } catch (err: any) {
    const message = err?.message || String(err);
    result.ok = false;
    result.error = message;
    // Atomic RPC: either fully applied or fully rolled back — no partial writes.
    result.partial = false;
    return result;
  }
}

/** Build CSV export from dry-run / sync result (no secrets). */
export function syncResultToCsv(result: SyncCatalogResult): string {
  const lines: string[] = [];
  lines.push("section,key,value");
  const add = (section: string, key: string, value: string | number | boolean) => {
    const v = String(value).replace(/"/g, '""');
    lines.push(`${section},${key},"${v}"`);
  };
  add("summary", "onecRawCount", result.onecRawCount);
  add("summary", "onecUniqueCount", result.onecUniqueCount);
  add("summary", "matchedCount", result.matchedCount);
  add("summary", "newCount", result.newCount);
  add("summary", "missingInFeedCount", result.missingInFeedCount);
  add("summary", "priceConflictCount", result.priceConflictCount);
  add("summary", "priceChangedCount", result.priceChangedCount);
  add("summary", "stockCellsNew", result.stockCellsNew);
  add("summary", "stockCellsChanged", result.stockCellsChanged);
  add("summary", "stockCellsMissing", result.stockCellsMissing);
  add("summary", "feedComplete", result.feedComplete);
  for (const r of result.blockReasons) add("block", "reason", r);
  for (const c of result.priceConflicts) {
    add(
      "price_conflict",
      c.externalId,
      `${c.name}|sb=${c.supabasePrice}|candidates=${c.candidates.join("/")}`
    );
  }
  for (const c of result.stockConflicts) {
    add(
      "stock_conflict",
      c.externalId,
      `${c.warehouseName}|${c.candidates.join("/")}`
    );
  }
  for (const w of result.unknownWarehouses) add("unknown_warehouse", "wh", w);
  for (const p of result.proposedChanges) add("proposed", "change", p);
  return lines.join("\n");
}
