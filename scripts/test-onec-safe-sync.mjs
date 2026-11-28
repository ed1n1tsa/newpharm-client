/**
 * Automated tests for safe 1C merge/sync rules (no network, no Production).
 * Run: OTP_ALLOW_MEMORY=1 NODE_ENV=test npx tsx scripts/test-onec-safe-sync.mjs
 */
import { mergeOnecItems, parsePrice, parseStockQty } from "../lib/onec-catalog.ts";
import {
  assessFeedCompleteness,
  syncResultToCsv,
} from "../lib/onec-catalog-sync.ts";
import { assertOnecWriteAllowed, isOnecWriteSyncEnabled } from "../lib/onec-sync-gate.ts";
import { mapOrderItemsToOnec, buildCreateDocPayload } from "../lib/push-order.ts";
import {
  generateOtpCode,
  hashOtp,
  OTP_TTL_MS,
} from "../lib/otp-crypto.ts";
import crypto from "crypto";

let failed = 0;
function assert(cond, msg) {
  if (!cond) {
    console.error("FAIL:", msg);
    failed += 1;
  } else {
    console.log("OK:", msg);
  }
}

// --- merge: duplicates / price conflict / no sum ---
{
  const out = mergeOnecItems([
    {
      Id: "RZ1",
      Name: "Test",
      Price: 100,
      Склады: [{ Id: "W1", Sklad: "A", Ostatok: 2 }],
    },
    {
      Id: "RZ1",
      Name: "Test",
      Price: 250,
      Склады: [{ Id: "W1", Sklad: "A", Ostatok: 3 }],
    },
  ]);
  const rz1 = out.find((p) => p.externalId === "RZ1");
  assert(out.length === 1, "dedupe to 1 product");
  assert(rz1.priceConflict === true, "price conflict flagged");
  assert(rz1.price === null, "no auto price on conflict");
  assert(rz1.priceCandidates.includes(100) && rz1.priceCandidates.includes(250), "priceCandidates kept");
  assert(rz1.warehouses[0].conflict === true, "stock qty conflict flagged");
  assert(rz1.stock === 0, "conflict warehouse not summed into stock");
}

{
  const out = mergeOnecItems([
    {
      Id: "OK1",
      Name: "Ok",
      Price: 10,
      Склады: [
        { Id: "W1", Sklad: "A", Ostatok: 2 },
        { Id: "W2", Sklad: "B", Ostatok: 5 },
      ],
    },
  ]);
  assert(out[0].price === 10, "single price ok");
  assert(out[0].stock === 7, "distinct warehouses sum header stock");
  assert(out[0].priceConflict === false, "no price conflict");
}

{
  const out = mergeOnecItems([
    { Id: "P1", Name: "X", Price: "nope", Склады: [{ Id: "W1", Ostatok: -5 }] },
    { Id: "", Name: "NoId", Price: 1, Склады: [] },
  ]);
  assert(out.length === 1, "skip missing Id");
  assert(out[0].invalidPriceRows >= 1, "invalid price counted");
  assert(out[0].invalidStockRows >= 1, "negative stock invalid");
}

assert(parsePrice(Infinity) === null, "reject Infinity price");
assert(parsePrice(NaN) === null, "reject NaN price");
assert(parseStockQty(-1) === null, "reject negative stock");

// --- feed completeness ---
{
  const prev = process.env.ONEC_EXPECTED_MIN_UNIQUE;
  delete process.env.ONEC_EXPECTED_MIN_UNIQUE;
  const a = assessFeedCompleteness(5000);
  assert(a.complete === false, "no baseline → incomplete");
  process.env.ONEC_EXPECTED_MIN_UNIQUE = "4600";
  process.env.ONEC_COMPLETENESS_RATIO = "0.9";
  assert(assessFeedCompleteness(4200).complete === true, "4200 >= 4140 complete");
  assert(assessFeedCompleteness(1000).complete === false, "1000 incomplete");
  if (prev == null) delete process.env.ONEC_EXPECTED_MIN_UNIQUE;
  else process.env.ONEC_EXPECTED_MIN_UNIQUE = prev;
}

// --- write gate ---
{
  const prev = process.env.ONEC_SYNC_ENABLED;
  delete process.env.ONEC_SYNC_ENABLED;
  assert(isOnecWriteSyncEnabled() === false, "write off by default");
  assert(assertOnecWriteAllowed().ok === false, "write blocked");
  process.env.ONEC_SYNC_ENABLED = "1";
  assert(assertOnecWriteAllowed().ok === true, "write allowed when enabled");
  if (prev == null) delete process.env.ONEC_SYNC_ENABLED;
  else process.env.ONEC_SYNC_ENABLED = prev;
}

// --- CSV export ---
{
  const csv = syncResultToCsv({
    ok: true,
    dryRun: true,
    feedComplete: false,
    blockReasons: ["baseline missing"],
    supabaseProductCount: 1,
    supabaseWithExternalId: 1,
    supabaseWithoutExternalId: 0,
    onecRawCount: 2,
    onecUniqueCount: 1,
    onecMissingIdCount: 0,
    onecDuplicateIdGroups: 0,
    matchedCount: 1,
    newCount: 0,
    missingInFeedCount: 0,
    priceChangedCount: 0,
    priceConflictCount: 1,
    stockChangedCount: 0,
    stockConflictCount: 0,
    stockCellsNew: 0,
    stockCellsChanged: 0,
    stockCellsUnchanged: 0,
    stockCellsMissing: 0,
    stockDriftCount: 0,
    unknownWarehouses: ["W9:Unknown"],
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
    stocksRpc: "dry_run",
    priceConflicts: [
      { externalId: "X", name: "N", supabasePrice: 1, candidates: [1, 2] },
    ],
    stockConflicts: [],
    stockCellDiffsSample: [],
    stockDriftSample: [],
    proposedChanges: ["insert_inactive=0"],
    sampleInserts: [],
    sampleUpdates: [],
    sampleMissing: [],
    sampleDeactivates: [],
  });
  assert(csv.includes("price_conflict"), "csv has price_conflict");
  assert(csv.includes("unknown_warehouse"), "csv has unknown warehouse");
}

// --- push-order mapping ---
{
  const lines = mapOrderItemsToOnec([
    {
      quantity: 2,
      price: 100,
      product: { name: "A", external_id_1c: "EXT1" },
    },
    {
      qty: 1,
      price: 50,
      variant: {
        barcode: "BAR",
        product: { name: "B", external_id_1c: "EXT2" },
      },
    },
  ]);
  assert(lines.length === 2, "map modern+legacy lines");
  assert(lines[0].Id === "EXT1" && lines[0].Количество === 2, "modern product_id path");
  assert(lines[1].Id === "BAR", "legacy barcode preferred");
  const payload = buildCreateDocPayload({
    phone: "+7700",
    items: [{ quantity: 1, price: 1, product: { name: "A", external_id_1c: "E" } }],
  });
  assert(payload[0].Товары.length === 1, "create_doc payload");
}

// --- OTP crypto + one-time memory semantics ---
{
  process.env.OTP_ALLOW_MEMORY = "1";
  process.env.OTP_PEPPER = "test-pepper";
  process.env.NODE_ENV = "test";
  const phone = "+77001112233";
  const code = generateOtpCode();
  assert(/^\d{4}$/.test(code), "otp 4 digits");
  assert(hashOtp(phone, "1234").length === 64, "sha256 hex");
  const store = new Map();
  const save = (p, c) => {
    store.set(p, {
      hash: hashOtp(p, c),
      exp: Date.now() + OTP_TTL_MS,
      attempts: 0,
    });
  };
  const verify = (p, c) => {
    const rec = store.get(p);
    if (!rec) return false;
    if (Date.now() > rec.exp) {
      store.delete(p);
      return false;
    }
    rec.attempts += 1;
    const ok = rec.hash === hashOtp(p, c);
    if (ok) store.delete(p);
    return ok;
  };
  save(phone, code);
  assert(verify(phone, "0000") === false, "wrong otp rejected");
  save(phone, code);
  assert(verify(phone, code) === true, "otp accepted once");
  assert(verify(phone, code) === false, "otp one-time");
  assert(OTP_TTL_MS === 5 * 60 * 1000, "otp ttl 5m");
}

// --- CMS HMAC fail-closed semantics (mirrors lib/cms-auth without next/headers) ---
{
  function sign(user, secret) {
    if (!secret) throw new Error("missing");
    const exp = Date.now() + 10000;
    const payload = `${user}.${exp}`;
    const sig = crypto.createHmac("sha256", secret).update(payload).digest("hex");
    return `${payload}.${sig}`;
  }
  function verify(token, secret) {
    if (!secret || !token) return false;
    const parts = token.split(".");
    if (parts.length !== 3) return false;
    const [user, expStr, sig] = parts;
    const payload = `${user}.${expStr}`;
    const expected = crypto.createHmac("sha256", secret).update(payload).digest("hex");
    try {
      return crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(expected));
    } catch {
      return false;
    }
  }
  let threw = false;
  try {
    sign("admin", "");
  } catch {
    threw = true;
  }
  assert(threw, "CMS sign fails closed without secrets");
  const token = sign("admin", "secret-pass-value");
  assert(verify(token, "secret-pass-value") === true, "cms token verifies");
  assert(verify(token + "x", "secret-pass-value") === false, "tampered token rejected");
  assert(verify(token, "") === false, "verify false without secrets");
}

if (failed) {
  console.error(`\n${failed} assertion(s) failed`);
  process.exit(1);
}
console.log("\nAll safe-sync assertions passed");
