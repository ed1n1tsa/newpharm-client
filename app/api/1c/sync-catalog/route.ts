import { NextRequest, NextResponse } from "next/server";
import {
  getSupabaseAdmin,
  isSupabaseAdminConfigured,
} from "@/lib/supabase-admin";
import { syncCatalogFromOnec } from "@/lib/onec-catalog-sync";
import { authorizeOnecSync } from "@/lib/onec-sync-auth";
import { requireCmsAdmin } from "@/lib/cms-auth";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 300;

function syncEnabled(): boolean {
  const v = process.env.ONEC_SYNC_ENABLED?.trim().toLowerCase();
  return v === "1" || v === "true" || v === "yes";
}

/**
 * Safe 1C → Supabase catalog sync.
 *
 * GET /api/1c/sync-catalog?dry_run=1
 *
 * Auth: ONE_C_SECRET / CRON_SECRET / CMS cookie
 * Write sync (non dry-run):
 * - CMS admin may run manually
 * - Cron/secret callers require ONEC_SYNC_ENABLED=1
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
  const deactivateMissing = req.nextUrl.searchParams.get("deactivate") !== "0";
  const syncWarehouseStocks = req.nextUrl.searchParams.get("stocks") !== "0";
  const callStocksRpc = req.nextUrl.searchParams.get("rpc") !== "0";

  if (!dryRun) {
    const isCms = await requireCmsAdmin().catch(() => false);
    if (!isCms && !syncEnabled()) {
      return NextResponse.json(
        {
          ok: false,
          error:
            "Автосинхронизация выключена. Установите ONEC_SYNC_ENABLED=1 после проверки dry-run, либо запустите из CMS-админки.",
        },
        { status: 403 }
      );
    }
  }

  const result = await syncCatalogFromOnec(getSupabaseAdmin(), {
    dryRun,
    deactivateMissing,
    syncWarehouseStocks,
    callStocksRpc,
  });

  const status = result.ok ? 200 : 500;
  return NextResponse.json(result, { status });
}

export async function POST(req: NextRequest) {
  return GET(req);
}
