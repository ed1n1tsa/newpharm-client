import { createHash, randomUUID } from "crypto";
import type { SupabaseClient } from "@supabase/supabase-js";
import {
  assessUnitCompatibility,
  detectCategory,
  fetchOnecCatalog,
  parsePrice,
  parseStockQty,
  type NormalizedOnecProduct,
  type UnitCompatibility,
} from "@/lib/onec-catalog";
import {
  completenessRatioThreshold,
  expectedMinUniqueCatalog,
} from "@/lib/onec-sync-gate";
import {
  acquireSyncLock,
  beginSyncRun,
  finishSyncRun,
  recordSkippedSyncRun,
  releaseSyncLock,
  renewSyncLock,
} from "@/lib/onec-sync-lock";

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
  /** When false (default), skip catalog writes. The run journal is still recorded. */
  allowSideEffects?: boolean;
  /** Set by the distributed lock wrapper. Not a caller option. */
  lockOwner?: string;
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
  kind:
    | "new"
    | "changed"
    | "unchanged"
    | "missing"
    | "skipped_conflict"
    | "skipped_sku";
};

export type SkippedChange = {
  reason: string;
  count: number;
  detail: string;
};

export type AppliedPlan = {
  inserts: number;
  priceUpdates: number;
  stockHeaders: number;
  stockCells: number;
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
  /** What the correct plan will write. Conflicts are already excluded. */
  appliedPlan: AppliedPlan;
  /** Changes left out of the plan, with the reason. */
  skippedChanges: SkippedChange[];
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
  /** Not selected: the restored catalog has no unit column. */
  unit?: string | null;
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

/** Process-local mutex. The cross-instance lease is acquire_onec_sync_lock. */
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
    appliedPlan: { inserts: 0, priceUpdates: 0, stockHeaders: 0, stockCells: 0 },
    skippedChanges: [],
  };
}

const SKIP_DETAIL: Record<string, string> = {
  price_conflict_keep_price:
    "конфликт цены: текущая цена сохранена, min/max/первая цена не выбирается",
  price_conflict_new:
    "новый товар с конфликтом цены не вставляется до разрешения конфликта",
  feed_unit_missing:
    "единица измерения в выгрузке не указана, весь SKU пропущен",
  feed_units_disagree:
    "в выгрузке несколько единиц измерения, весь SKU пропущен",
  stored_unit_missing:
    "у товара нет подтверждённой единицы измерения, весь SKU пропущен",
  unit_mismatch:
    "единица выгрузки не совпадает с единицей товара, весь SKU пропущен",
  stock_qty_conflict:
    "в одной ячейке несколько количеств, ячейка пропущена",
  mass_deactivate_forbidden:
    "массовая деактивация запрещена до отдельного согласования бизнес-правил",
  mass_stock_zero_forbidden:
    "массовое обнуление остатков запрещено до отдельного согласования бизнес-правил",
};

function hasPriceConflict(product: NormalizedOnecProduct): boolean {
  return product.priceConflict || product.priceCandidates.length > 1;
}

function skip(reason: string, count: number, detail?: string): SkippedChange {
  return {
    reason,
    count,
    detail: detail || SKIP_DETAIL[reason] || reason,
  };
}

/** Quantity scale used by the real assortment (at most 3 decimal places). */
export function roundQty(value: number): number {
  return Math.round(value * 1000) / 1000;
}

/**
 * Header stock after a partial cell plan.
 * Skipped and missing cells keep the quantity already stored.
 * A skipped cell with no stored quantity contributes nothing.
 */
export function headerStockAfterPlan(
  existing: { warehouseId: string; quantity: number }[],
  feed: { warehouseId: string; quantity: number; apply: boolean }[]
): number {
  const existingByWh = new Map<string, number>();
  for (const cell of existing) {
    existingByWh.set(cell.warehouseId, roundQty(cell.quantity));
  }
  const covered = new Set<string>();
  let milli = 0;
  for (const cell of feed) {
    covered.add(cell.warehouseId);
    if (cell.apply) milli += Math.round(cell.quantity * 1000);
    else if (existingByWh.has(cell.warehouseId)) {
      milli += Math.round(existingByWh.get(cell.warehouseId)! * 1000);
    }
  }
  for (const [warehouseId, quantity] of existingByWh) {
    if (covered.has(warehouseId)) continue;
    milli += Math.round(quantity * 1000);
  }
  return milli / 1000;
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
  return withSyncLock(() => runWithDistributedLock(sb, options));
}

async function runWithDistributedLock(
  sb: SupabaseClient,
  options: SyncCatalogOptions
): Promise<SyncCatalogResult> {
  const owner = randomUUID();
  const dryRun = Boolean(options.dryRun);
  const mode = dryRun ? "dry_run" : "write";
  let held = false;
  let runId: string | null = null;
  let result = emptyResult(dryRun);
  try {
    const acquired = await acquireSyncLock(sb, owner);
    if (acquired.ok !== true) {
      result.ok = false;
      result.error = "lock_busy";
      result.blockReasons.push(
        "Другой экземпляр уже выполняет синхронизацию"
      );
      await recordSkippedSyncRun(sb, owner, mode);
      return result;
    }
    held = true;
    runId = await beginSyncRun(sb, owner, mode);
    result = await syncCatalogFromOnecUnlocked(sb, {
      ...options,
      lockOwner: owner,
    });
    return result;
  } catch (err: any) {
    result.ok = false;
    result.error = err?.message || String(err);
    result.partial = false;
    return result;
  } finally {
    if (runId) await finishSyncRun(sb, runId, result);
    if (held) await releaseSyncLock(sb, owner);
  }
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

    const insertable = toInsert.filter((p) => !hasPriceConflict(p));
    const priceConflictNew = toInsert.filter((p) => hasPriceConflict(p));
    for (const p of priceConflictNew) {
      priceConflicts.push({
        externalId: p.externalId,
        name: p.name,
        supabasePrice: null,
        candidates: p.priceCandidates,
      });
    }

    result.priceConflicts = priceConflicts.slice(0, 500);
    result.priceConflictCount = priceConflicts.length;
    result.priceChangedCount = priceChangedCount;
    result.toUpdatePrice = toUpdatePrice;
    result.toInsert = insertable.length;
    result.wouldKeepInactiveNew = insertable.length;
    const matchedPriceConflicts = matched.filter(({ product }) =>
      hasPriceConflict(product)
    ).length;
    result.skippedChanges.push(
      skip("price_conflict_keep_price", matchedPriceConflicts)
    );
    result.skippedChanges.push(skip("price_conflict_new", priceConflictNew.length));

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

    const stocksByProduct = new Map<string, StockRow[]>();
    for (const s of stocks) {
      const list = stocksByProduct.get(s.product_id);
      if (list) list.push(s);
      else stocksByProduct.set(s.product_id, [s]);
    }

    const skipEntireSku = new Set<string>(
      priceConflictNew.map((p) => p.externalId)
    );
    const skuSkipCounts = new Map<UnitCompatibility, number>();
    for (const { product, existing: prev } of matched) {
      if (!hasPriceConflict(product)) continue;
      const decision = assessUnitCompatibility(product, prev.unit ?? null);
      if (decision.compatible) continue;
      skipEntireSku.add(product.externalId);
      skuSkipCounts.set(
        decision.reason,
        (skuSkipCounts.get(decision.reason) || 0) + 1
      );
    }
    for (const [reason, count] of skuSkipCounts) {
      result.skippedChanges.push(skip(reason, count));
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
      const productId = existingProd?.id;
      const entireSkipped = skipEntireSku.has(p.externalId);
      const feedCells: {
        warehouseId: string;
        quantity: number;
        apply: boolean;
      }[] = [];

      for (const w of p.warehouses) {
        const wh = matchWarehouseByExternalId(w.onecWarehouseId, warehouses);
        if (w.conflict) {
          cellPlan.push({
            productId: productId || "",
            externalId: p.externalId,
            warehouseId: wh?.id || "",
            warehouseName: w.name,
            qty: 0,
            kind: "skipped_conflict",
            before:
              productId && wh && stockIndex.has(`${productId}::${wh.id}`)
                ? stockIndex.get(`${productId}::${wh.id}`)!
                : null,
          });
          if (productId && wh) {
            plannedKeys.add(`${productId}::${wh.id}`);
            feedCells.push({
              warehouseId: wh.id,
              quantity: 0,
              apply: false,
            });
          }
          continue;
        }
        if (!wh) {
          unknownWh.add(
            `${w.onecWarehouseId || "∅"}:${w.name || "без имени"}`
          );
          continue;
        }
        const qty = roundQty(w.quantity);
        if (entireSkipped) {
          const before =
            productId && stockIndex.has(`${productId}::${wh.id}`)
              ? stockIndex.get(`${productId}::${wh.id}`)!
              : null;
          if (productId) plannedKeys.add(`${productId}::${wh.id}`);
          cellPlan.push({
            productId: productId || "",
            externalId: p.externalId,
            warehouseId: wh.id,
            warehouseName: wh.name,
            qty,
            kind: "skipped_sku",
            before,
          });
          continue;
        }
        if (!productId) {
          feedCells.push({ warehouseId: wh.id, quantity: qty, apply: true });
          cellPlan.push({
            productId: "",
            externalId: p.externalId,
            warehouseId: wh.id,
            warehouseName: wh.name,
            qty,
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
        else if (roundQty(before) !== qty) kind = "changed";
        feedCells.push({ warehouseId: wh.id, quantity: qty, apply: true });
        cellPlan.push({
          productId,
          externalId: p.externalId,
          warehouseId: wh.id,
          warehouseName: wh.name,
          qty,
          kind,
          before,
        });
      }

      if (entireSkipped) continue;
      if (productId) {
        const existingCells = (stocksByProduct.get(productId) || []).map(
          (s) => ({
            warehouseId: s.warehouse_id,
            quantity: Number(s.quantity) || 0,
          })
        );
        productHeaderStock.set(
          productId,
          headerStockAfterPlan(existingCells, feedCells)
        );
      } else if (!hasPriceConflict(p)) {
        productHeaderStock.set(
          `new:${p.externalId}`,
          headerStockAfterPlan([], feedCells)
        );
      }
    }

    for (const { existing: prev } of matched) {
      for (const s of stocksByProduct.get(prev.id) || []) {
        const key = `${s.product_id}::${s.warehouse_id}`;
        if (plannedKeys.has(key)) continue;
        if (roundQty(Number(s.quantity) || 0) <= 0) continue;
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
    for (const { existing: prev } of matched) {
      let cellMilli = 0;
      for (const s of stocksByProduct.get(prev.id) || []) {
        cellMilli += Math.round((Number(s.quantity) || 0) * 1000);
      }
      const cellSum = cellMilli / 1000;
      const header = roundQty(parseStockQty(prev.stock) ?? 0);
      if (header !== cellSum) {
        driftCount += 1;
        if (driftSample.length < 40) {
          driftSample.push(
            `${prev.external_id_1c}: products.stock=${header} cells=${cellSum}`
          );
        }
      }
    }
    result.stockDriftCount = driftCount;
    result.stockDriftSample = driftSample;

    const whById = new Map(warehouses.map((w) => [w.id, w]));
    const priceUpdates: { id: string; price: number }[] = [];
    const stockHeaderUpdates: { id: string; stock: number }[] = [];
    for (const { product: p, existing: prev } of matched) {
      if (skipEntireSku.has(p.externalId) || hasPriceConflict(p)) continue;
      if (p.price !== null && parsePrice(prev.price) !== p.price) {
        priceUpdates.push({ id: prev.id, price: p.price });
      }
      const planned = productHeaderStock.get(prev.id);
      const current = roundQty(parseStockQty(prev.stock) ?? 0);
      if (planned != null && roundQty(planned) !== current) {
        stockHeaderUpdates.push({ id: prev.id, stock: roundQty(planned) });
      }
    }
    result.toUpdatePrice = priceUpdates.length;
    result.toUpdateStockHeader = stockHeaderUpdates.length;

    const stockUpserts: {
      product_external_id: string;
      warehouse_external_id: string;
      quantity: number;
    }[] = [];
    if (syncWarehouseStocks) {
      for (const c of cellPlan) {
        if (c.kind !== "new" && c.kind !== "changed") continue;
        const wh = whById.get(c.warehouseId);
        const whExt = wh?.external_id ? String(wh.external_id).trim() : "";
        if (!whExt || !c.externalId) continue;
        stockUpserts.push({
          product_external_id: c.externalId,
          warehouse_external_id: whExt,
          quantity: c.qty,
        });
      }
    }

    const deactivateCandidates = missingInFeed.filter(
      (r) => r.is_active !== false
    );
    result.deactivateBlocked = true;
    result.stockZeroBlocked = true;
    result.toDeactivate = 0;
    result.skippedChanges.push(
      skip(
        "mass_deactivate_forbidden",
        deactivateMissing ? deactivateCandidates.length : 0,
        `кандидатов ${deactivateCandidates.length}; записано 0; ${SKIP_DETAIL.mass_deactivate_forbidden}`
      )
    );
    result.skippedChanges.push(
      skip(
        "mass_stock_zero_forbidden",
        allowStockZero ? result.stockCellsMissing : 0,
        `кандидатов ${result.stockCellsMissing}; записано 0; ${SKIP_DETAIL.mass_stock_zero_forbidden}`
      )
    );
    const skippedConflictCells = cellPlan.filter(
      (c) => c.kind === "skipped_conflict"
    ).length;
    result.skippedChanges.push(skip("stock_qty_conflict", skippedConflictCells));
    if (deactivateMissing) {
      result.blockReasons.push(SKIP_DETAIL.mass_deactivate_forbidden);
    }
    if (allowStockZero) {
      result.blockReasons.push(SKIP_DETAIL.mass_stock_zero_forbidden);
    }

    result.appliedPlan = {
      inserts: insertable.length,
      priceUpdates: priceUpdates.length,
      stockHeaders: stockHeaderUpdates.length,
      stockCells: stockUpserts.length,
    };

    result.sampleInserts = insertable
      .slice(0, 12)
      .map((p) => `${p.externalId} · ${p.name} (is_active=false)`);
    result.sampleUpdates = sampleUpdates;
    result.sampleMissing = missingInFeed
      .slice(0, 12)
      .map((r) => String(r.external_id_1c));
    result.sampleDeactivates = [];

    result.proposedChanges = [
      `applied_insert_inactive=${result.appliedPlan.inserts}`,
      `applied_price=${result.appliedPlan.priceUpdates}`,
      `applied_stock_header=${result.appliedPlan.stockHeaders}`,
      `applied_stock_cells=${result.appliedPlan.stockCells}`,
      `stock_cells_missing_report=${result.stockCellsMissing}`,
      `stock_zero=0`,
      `deactivate=0`,
      `name/photo/desc/category/is_active_existing=preserved`,
      `rpc=${callStocksRpc ? "blocked" : "off"}`,
      ...result.skippedChanges.map(
        (s) => `skipped ${s.reason}=${s.count} (${s.detail})`
      ),
    ];

    result.ok = true;
    result.stocksRpc = dryRun ? "dry_run" : "skipped";

    if (dryRun || !allowSideEffects) {
      return result;
    }

    if (callStocksRpc) {
      result.stocksRpc = "blocked";
      result.stocksRpcError =
        "update_stocks_from_1c disabled; use apply_onec_catalog_plan only";
      result.blockReasons.push(result.stocksRpcError);
    }

    const plan = {
      plan_id: randomUUID(),
      feed_fingerprint: feedFingerprint(products.map((p) => p.externalId)),
      expected_unique: result.supabaseWithExternalId,
      strict_freshness: true,
      conflict_count: 0,
      inserts: insertable.map((p) => ({
        external_id_1c: p.externalId,
        name: p.name,
        category: detectCategory(p.name),
        price: p.price === null ? 0 : p.price,
        stock: productHeaderStock.get(`new:${p.externalId}`) ?? roundQty(p.stock),
        image_url: PLACEHOLDER_IMAGE,
        price_conflict: false,
      })),
      price_updates: priceUpdates,
      stock_header_updates: stockHeaderUpdates,
      stock_upserts: stockUpserts,
      stock_zeros: [] as never[],
      deactivates: [] as never[],
      lock_owner: options.lockOwner || "",
    };
    if (plan.stock_zeros.length > 0 || plan.deactivates.length > 0) {
      throw new Error("mass change leaked into the catalog plan");
    }

    if (options.lockOwner) {
      const stillHeld = await renewSyncLock(sb, options.lockOwner);
      if (!stillHeld) {
        result.ok = false;
        result.error = "stale_lock";
        result.blockReasons.push(
          "Блокировка истекла до записи, устаревший план не применён"
        );
        return result;
      }
    }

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
      if (result.error === "stale_lock") {
        result.blockReasons.push(
          "Блокировка истекла до записи, устаревший план не применён"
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
  for (const s of result.skippedChanges || []) {
    add("skipped", s.reason, `${s.count}|${s.detail}`);
  }
  if (result.appliedPlan) {
    add("applied", "inserts", result.appliedPlan.inserts);
    add("applied", "priceUpdates", result.appliedPlan.priceUpdates);
    add("applied", "stockHeaders", result.appliedPlan.stockHeaders);
    add("applied", "stockCells", result.appliedPlan.stockCells);
  }
  for (const p of result.proposedChanges) add("proposed", "change", p);
  return lines.join("\n");
}
