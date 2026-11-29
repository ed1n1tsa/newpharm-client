import { NextRequest, NextResponse } from "next/server";
import {
  getSupabaseAdmin,
  isSupabaseAdminConfigured,
} from "@/lib/supabase-admin";
import {
  syncCatalogFromOnec,
  syncResultToCsv,
} from "@/lib/onec-catalog-sync";
import { authorizeOnecSync } from "@/lib/onec-sync-auth";
import { assertOnecWriteAllowed } from "@/lib/onec-sync-gate";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 300;

/**
 * Safe 1C → Supabase catalog sync.
 *
 * GET /api/1c/sync-catalog?dry_run=1
 * GET /api/1c/sync-catalog?dry_run=1&format=csv
 *
 * Auth: ONE_C_SECRET / CRON_SECRET / CMS cookie
 * Write sync: requires ONEC_SYNC_ENABLED=1 for ALL callers (including CMS).
 * Dry-run: no DB/Storage/RPC/queue side effects.
 */
export async function GET(req: NextRequest) {
  const auth = await authorizeOnecSync(req);
  if (!auth.ok) {
    return NextResponse.json(
      { ok: false, error: auth.error },
      { status: auth.status }
    );
  }

  if (!isSupabaseAdminConfigured()) {
    return NextResponse.json(
      { ok: false, error: "Supabase admin не настроен" },
      { status: 503 }
    );
  }

  const dryRun =
    req.nextUrl.searchParams.get("dry_run") === "1" ||
    req.nextUrl.searchParams.get("dryRun") === "true";
  const deactivateMissing =
    req.nextUrl.searchParams.get("deactivate") === "1";
  const syncWarehouseStocks = req.nextUrl.searchParams.get("stocks") !== "0";
  const callStocksRpc = req.nextUrl.searchParams.get("rpc") === "1";
  const allowStockZero =
    req.nextUrl.searchParams.get("allow_stock_zero") === "1";
  const format = req.nextUrl.searchParams.get("format") || "json";

  if (!dryRun) {
    const gate = assertOnecWriteAllowed();
    if (!gate.ok) {
      return NextResponse.json(
        { ok: false, error: gate.error },
        { status: gate.status }
      );
    }
  }

  const result = await syncCatalogFromOnec(getSupabaseAdmin(), {
    dryRun,
    deactivateMissing,
    syncWarehouseStocks,
    callStocksRpc,
    allowStockZero,
    allowSideEffects: !dryRun,
  });

  if (format === "csv") {
    const csv = syncResultToCsv(result);
    return new NextResponse(csv, {
      status: result.ok ? 200 : 500,
      headers: {
        "Content-Type": "text/csv; charset=utf-8",
        "Content-Disposition": `attachment; filename="onec-sync-${dryRun ? "dryrun" : "write"}.csv"`,
      },
    });
  }

  const status = result.ok ? 200 : 500;
  return NextResponse.json(result, { status });
}

export async function POST(req: NextRequest) {
  return GET(req);
}
