/**
 * External catalog scheduler. Does not run inside a Vercel Hobby function.
 *
 * Dry-run starts only when ONEC_AUTO_DRY_RUN=1.
 * A write starts only when that is requested with --write and both
 * ONEC_SYNC_ENABLED=1 and ONEC_AUTO_WRITE=1 are set.
 * Otherwise the process exits without calling 1C.
 *
 *   node --import tsx scripts/run-catalog-auto.mjs
 */
import { createClient } from "@supabase/supabase-js";
import { config } from "dotenv";

config({ path: ".env.local" });

const writeRequested = process.argv.includes("--write");
const syncOn = /^(1|true|yes)$/i.test(process.env.ONEC_SYNC_ENABLED || "");
const autoDry = /^(1|true|yes)$/i.test(process.env.ONEC_AUTO_DRY_RUN || "");
const autoWrite = /^(1|true|yes)$/i.test(process.env.ONEC_AUTO_WRITE || "");

if (writeRequested) {
  if (!(syncOn && autoWrite)) {
    console.log("AUTO_WRITE_BLOCKED");
    process.exit(0);
  }
} else if (!autoDry) {
  console.log("AUTO_DRY_RUN_OFF");
  process.exit(0);
}

const url = process.env.NEXT_PUBLIC_SUPABASE_URL || "";
if (!url || !process.env.SUPABASE_SERVICE_ROLE) {
  throw new Error("Supabase admin is not configured");
}

const { syncCatalogFromOnec } = await import("../lib/onec-catalog-sync.ts");
const sb = createClient(url, process.env.SUPABASE_SERVICE_ROLE, {
  auth: { persistSession: false },
});
const result = await syncCatalogFromOnec(sb, {
  dryRun: !writeRequested,
  allowSideEffects: writeRequested,
});
console.log(JSON.stringify({
  ok: result.ok,
  dryRun: result.dryRun,
  error: result.error || null,
  unique: result.onecUniqueCount,
  conflicts: (result.priceConflictCount || 0) + (result.stockConflictCount || 0),
}));
process.exit(result.ok ? 0 : result.error === "lock_busy" ? 0 : 1);
