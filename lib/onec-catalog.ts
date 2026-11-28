/**
 * Safe 1C catalog helpers: fetch, dedupe, normalize.
 * Conflicts are reported — never auto-pick max/min/last price or sum stocks.
 */

export type OnecWarehouseStock = {
  Id?: string;
  Sklad?: string;
  Ostatok?: number | string;
};

export type OnecRawItem = {
  Id?: string;
  Name?: string;
  Price?: number | string;
  Склады?: OnecWarehouseStock[];
};

export type NormalizedWarehouseQty = {
  onecWarehouseId: string | null;
  name: string;
  quantity: number;
  conflict: boolean;
  quantityCandidates: number[];
};

export type NormalizedOnecProduct = {
  externalId: string;
  name: string;
  /** Resolved price when unambiguous; null on conflict or invalid. */
  price: number | null;
  priceCandidates: number[];
  priceConflict: boolean;
  /**
   * Explicit unit from the feed when every row names the same one.
   * Null when the feed does not say, or the rows disagree.
   * Never inferred from the price or the quantity.
   */
  unit: string | null;
  unitCandidates: string[];
  /** True only when every source row carries the same non-empty unit. */
  feedUnitConsistent: boolean;
  /** Sum of non-conflict warehouse quantities only. */
  stock: number;
  warehouses: NormalizedWarehouseQty[];
  stockConflicts: number;
  duplicateRows: number;
  invalidPriceRows: number;
  invalidStockRows: number;
};

const UNIT_KEYS = [
  "Unit",
  "unit",
  "ЕдИзм",
  "ЕдиницаИзмерения",
  "Единица",
  "UOM",
  "Ед",
];

/** Read an explicit unit field. Missing or blank is null, not a guessed unit. */
export function readExplicitUnit(row: object | null | undefined): string | null {
  if (!row || typeof row !== "object") return null;
  const rec = row as Record<string, unknown>;
  for (const key of UNIT_KEYS) {
    if (!Object.prototype.hasOwnProperty.call(rec, key)) continue;
    const value = String(rec[key] ?? "").trim();
    if (value) return value;
  }
  return null;
}

export type UnitCompatibility =
  | "confirmed"
  | "feed_unit_missing"
  | "feed_units_disagree"
  | "stored_unit_missing"
  | "unit_mismatch";

/**
 * Stocks of a price-conflicted SKU are usable only when the feed and the
 * stored product name the same unit. Anything else is not confirmed.
 */
export function assessUnitCompatibility(
  product: Pick<NormalizedOnecProduct, "unit" | "unitCandidates" | "feedUnitConsistent">,
  existingUnit: string | null | undefined
): { compatible: boolean; reason: UnitCompatibility } {
  if (product.unitCandidates.length > 1) {
    return { compatible: false, reason: "feed_units_disagree" };
  }
  if (!product.feedUnitConsistent || !product.unit) {
    return { compatible: false, reason: "feed_unit_missing" };
  }
  const stored = String(existingUnit ?? "").trim();
  if (!stored) return { compatible: false, reason: "stored_unit_missing" };
  if (stored.toLocaleLowerCase("ru") !== product.unit.toLocaleLowerCase("ru")) {
    return { compatible: false, reason: "unit_mismatch" };
  }
  return { compatible: true, reason: "confirmed" };
}

export function basicAuthHeader(user: string, pass: string) {
  return `Basic ${Buffer.from(`${user}:${pass}`).toString("base64")}`;
}

export function detectCategory(name: string): string {
  const lower = name.toLowerCase();
  if (lower.includes("таб") || lower.includes("амп") || lower.includes("мг"))
    return "Лекарственные средства";
  if (
    lower.includes("витамин") ||
    lower.includes("b12") ||
    lower.includes("b6") ||
    lower.includes("омега")
  )
    return "Витамины и БАДы";
  if (
    lower.includes("спрей") ||
    lower.includes("раствор") ||
    lower.includes("мазь") ||
    lower.includes("капли")
  )
    return "Медицинские препараты";
  if (lower.includes("масло") || lower.includes("гель") || lower.includes("уход"))
    return "Косметика и уход";
  if (
    lower.includes("дет") ||
    lower.includes("пустышка") ||
    lower.includes("пеленк") ||
    lower.includes("нагрудник")
  )
    return "Товары для детей";
  if (
    lower.includes("тест") ||
    lower.includes("термометр") ||
    lower.includes("тонометр")
  )
    return "Медицинские приборы";
  if (lower.includes("трав") || lower.includes("чай") || lower.includes("каркаде"))
    return "Травы и сборы";
  return "Прочее";
}

/** Finite number, not NaN/Infinity. Prices must be >= 0. */
export function parsePrice(value: unknown): number | null {
  if (value === null || value === undefined || value === "") return null;
  const n = typeof value === "number" ? value : Number(String(value).replace(",", "."));
  if (!Number.isFinite(n) || n < 0) return null;
  return n;
}

/** Finite number >= 0 for stock quantities. */
export function parseStockQty(value: unknown): number | null {
  if (value === null || value === undefined || value === "") return null;
  const n = typeof value === "number" ? value : Number(String(value).replace(",", "."));
  if (!Number.isFinite(n) || n < 0) return null;
  return n;
}

function warehouseKey(w: OnecWarehouseStock): string {
  const id = String(w.Id ?? "").trim();
  const name = String(w.Sklad ?? "").trim();
  return id || name || "_unknown";
}

type WhAcc = {
  onecWarehouseId: string | null;
  name: string;
  quantities: number[];
};

function rowUnit(item: OnecRawItem): { missing: boolean; units: string[] } {
  const found: string[] = [];
  const own = readExplicitUnit(item);
  if (own) found.push(own);
  const rows = Array.isArray(item.Склады) ? item.Склады : [];
  let lineMissing = false;
  for (const w of rows) {
    const unit = readExplicitUnit(w);
    if (unit) found.push(unit);
    else lineMissing = true;
  }
  const units = Array.from(new Set(found));
  if (units.length > 0 && lineMissing) return { missing: true, units };
  return { missing: units.length === 0, units };
}

/**
 * Merge duplicate 1C rows for the same Id.
 * - Prices: collect candidates; conflict if >1 unique valid price (no max/min/last).
 * - Warehouse qty: same key with differing qty → conflict (no sum).
 */
export function mergeOnecItems(items: OnecRawItem[]): NormalizedOnecProduct[] {
  const byId = new Map<
    string,
    {
      name: string;
      prices: number[];
      warehouses: Map<string, WhAcc>;
      duplicateRows: number;
      invalidPriceRows: number;
      invalidStockRows: number;
      unitValues: string[];
      missingUnitRows: number;
      unitDisagree: boolean;
    }
  >();

  for (const item of items) {
    const externalId = String(item.Id ?? "").trim();
    if (!externalId) continue;

    const name = String(item.Name ?? "").trim() || "Без названия";
    const price = parsePrice(item.Price);
    const rows = Array.isArray(item.Склады) ? item.Склады : [];

    let entry = byId.get(externalId);
    if (!entry) {
      entry = {
        name,
        prices: [],
        warehouses: new Map(),
        duplicateRows: 0,
        invalidPriceRows: 0,
        invalidStockRows: 0,
        unitValues: [],
        missingUnitRows: 0,
        unitDisagree: false,
      };
      byId.set(externalId, entry);
    } else {
      entry.duplicateRows += 1;
      if (name && name !== "Без названия") entry.name = name;
    }

    if (price === null) entry.invalidPriceRows += 1;
    else entry.prices.push(price);

    const unit = rowUnit(item);
    if (unit.missing) entry.missingUnitRows += 1;
    if (unit.units.length > 1) entry.unitDisagree = true;
    for (const value of unit.units) {
      if (!entry.unitValues.includes(value)) entry.unitValues.push(value);
    }

    for (const w of rows) {
      const key = warehouseKey(w);
      const qty = parseStockQty(w.Ostatok);
      if (qty === null) {
        entry.invalidStockRows += 1;
        continue;
      }
      let acc = entry.warehouses.get(key);
      if (!acc) {
        acc = {
          onecWarehouseId: w.Id != null ? String(w.Id).trim() || null : null,
          name: String(w.Sklad ?? "").trim() || key,
          quantities: [],
        };
        entry.warehouses.set(key, acc);
      }
      acc.quantities.push(qty);
    }
  }

  const out: NormalizedOnecProduct[] = [];
  for (const [externalId, entry] of byId) {
    const uniquePrices = Array.from(new Set(entry.prices));
    const priceConflict = uniquePrices.length > 1;
    const price =
      uniquePrices.length === 1 ? uniquePrices[0] : null;
    const unitCandidates = entry.unitValues.slice();
    const feedUnitConsistent =
      !entry.unitDisagree &&
      entry.missingUnitRows === 0 &&
      unitCandidates.length === 1;

    const warehouses: NormalizedWarehouseQty[] = [];
    let stockConflicts = 0;
    let stock = 0;
    for (const acc of entry.warehouses.values()) {
      const uniqueQty = Array.from(new Set(acc.quantities));
      const conflict = uniqueQty.length > 1;
      if (conflict) stockConflicts += 1;
      else stock += uniqueQty[0] ?? 0;
      warehouses.push({
        onecWarehouseId: acc.onecWarehouseId,
        name: acc.name,
        quantity: conflict ? NaN : (uniqueQty[0] ?? 0),
        conflict,
        quantityCandidates: uniqueQty,
      });
    }

    out.push({
      externalId,
      name: entry.name,
      price,
      priceCandidates: uniquePrices,
      priceConflict,
      unit: feedUnitConsistent ? unitCandidates[0] : null,
      unitCandidates,
      feedUnitConsistent,
      stock,
      warehouses,
      stockConflicts,
      duplicateRows: entry.duplicateRows,
      invalidPriceRows: entry.invalidPriceRows,
      invalidStockRows: entry.invalidStockRows,
    });
  }
  return out;
}

const DEFAULT_TIMEOUT_MS = 120_000;

function httpsGetJson(
  url: string,
  headers: Record<string, string>,
  opts: { timeoutMs: number; rejectUnauthorized: boolean }
): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    import("node:https")
      .then((https) => {
        const u = new URL(url);
        const req = https.request(
          {
            protocol: u.protocol,
            hostname: u.hostname,
            port: u.port || 443,
            path: `${u.pathname}${u.search}`,
            method: "GET",
            headers,
            rejectUnauthorized: opts.rejectUnauthorized,
            timeout: opts.timeoutMs,
          },
          (res) => {
            const chunks: Buffer[] = [];
            res.on("data", (c) =>
              chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c))
            );
            res.on("end", () =>
              resolve({
                status: res.statusCode || 0,
                body: Buffer.concat(chunks).toString("utf8"),
              })
            );
          }
        );
        req.on("timeout", () => {
          req.destroy();
          reject(new Error(`Таймаут запроса к 1С (${opts.timeoutMs} мс)`));
        });
        req.on("error", reject);
        req.end();
      })
      .catch(reject);
  });
}

async function loadMockCatalog(): Promise<OnecRawItem[]> {
  const fs = await import("node:fs/promises");
  const path = await import("node:path");
  const file = path.join(process.cwd(), "fixtures", "onec_sample.json");
  const text = await fs.readFile(file, "utf8");
  const parsed = JSON.parse(text);
  if (!Array.isArray(parsed)) {
    throw new Error("fixtures/onec_sample.json должен быть массивом");
  }
  return parsed.map((row: any) => ({
    Id: row.Id,
    Name: row.Name,
    Price: row.Price,
    Склады: row.Склады
      ? row.Склады
      : row.Warehouse
        ? [
            {
              Id: row.WarehouseId,
              Sklad: String(row.Warehouse),
              Ostatok: Number(row.Stock ?? 0) || 0,
            },
          ]
        : [],
  }));
}

export async function fetchOnecCatalog(opts?: {
  baseUrl?: string;
  user?: string;
  pass?: string;
  timeoutMs?: number;
}): Promise<{
  rawCount: number;
  products: NormalizedOnecProduct[];
  raw: OnecRawItem[];
  missingIdCount: number;
}> {
  const mock =
    process.env.ONEC_MOCK === "1" ||
    process.env.ONEC_MOCK === "true" ||
    process.env.ONEC_MOCK === "yes";

  const finalize = (raw: OnecRawItem[]) => {
    const missingIdCount = raw.filter((r) => !String(r.Id ?? "").trim()).length;
    return {
      rawCount: raw.length,
      products: mergeOnecItems(raw),
      raw,
      missingIdCount,
    };
  };

  const localFile = process.env.ONEC_CATALOG_FILE?.trim();
  if (localFile) {
    if (/^[a-z][a-z0-9+.-]*:/i.test(localFile)) {
      throw new Error("ONEC_CATALOG_FILE должен быть локальным файлом, не URL");
    }
    const fs = await import("node:fs/promises");
    const text = await fs.readFile(localFile, "utf8");
    const parsed = JSON.parse(text);
    if (!Array.isArray(parsed)) {
      throw new Error("ONEC_CATALOG_FILE должен содержать JSON-массив");
    }
    return finalize(parsed as OnecRawItem[]);
  }

  if (mock) {
    return finalize(await loadMockCatalog());
  }

  const baseUrl = (opts?.baseUrl || process.env.ONEC_BASE_URL || "").replace(
    /\/$/,
    ""
  );
  const user = opts?.user || process.env.ONEC_USER || "";
  const pass = opts?.pass || process.env.ONEC_PASS || "";
  const timeoutMs = opts?.timeoutMs ?? DEFAULT_TIMEOUT_MS;

  if (!baseUrl || !user || !pass) {
    throw new Error("ONEC_BASE_URL / ONEC_USER / ONEC_PASS не заданы");
  }

  const url = `${baseUrl}/counterparties/counterparties_list`;
  const headers = { Authorization: basicAuthHeader(user, pass) };

  let status = 0;
  let body = "";

  try {
    const res = await httpsGetJson(url, headers, {
      timeoutMs,
      rejectUnauthorized: true,
    });
    status = res.status;
    body = res.body;
  } catch (err: any) {
    const msg = String(err?.message || err);
    const certIssue =
      /certificate|CERT_|UNABLE_TO_VERIFY|self.signed|unable to verify/i.test(
        msg
      );
    if (!certIssue) throw err;
    const res = await httpsGetJson(url, headers, {
      timeoutMs,
      rejectUnauthorized: false,
    });
    status = res.status;
    body = res.body;
  }

  if (status < 200 || status >= 300) {
    throw new Error(`Ошибка 1С (${status}): ${body.slice(0, 500)}`);
  }

  let raw: OnecRawItem[];
  try {
    raw = JSON.parse(body) as OnecRawItem[];
  } catch {
    throw new Error("Ответ 1С не является JSON");
  }
  if (!Array.isArray(raw)) {
    throw new Error("Ответ 1С не является массивом");
  }

  return finalize(raw);
}
