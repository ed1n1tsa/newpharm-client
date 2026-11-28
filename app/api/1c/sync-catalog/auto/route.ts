import { NextRequest, NextResponse } from "next/server";
import {
  getSupabaseAdmin,
  isSupabaseAdminConfigured,
} from "@/lib/supabase-admin";
import { syncCatalogFromOnec } from "@/lib/onec-catalog-sync";
import { authorizeOnecSync } from "@/lib/onec-sync-auth";
import {
  isAutoDryRunEnabled,
  isAutoWriteEnabled,
} from "@/lib/onec-sync-gate";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 300;

/**
 * Scheduled catalog sync.
 * Dry-run requires ONEC_AUTO_DRY_RUN=1 and never writes the catalog.
 * A write requires ONEC_AUTO_WRITE=1 and ONEC_SYNC_ENABLED=1 together.
 * Vercel Hobby cannot host this: its cron is daily and its function cap is 60s,
 * while the live 1C GET measured 78s. Use an external runner. See RELEASE-CHECKLIST.md.
 */
export async function GET(req: NextRequest) {
  const auth = await authorizeOnecSync(req);
  if (!auth.ok) {
    return NextResponse.json(
      { ok: false, error: auth.error },
      { status: auth.status }
    );
  }

  const wantsWrite = req.nextUrl.searchParams.get("write") === "1";
  if (wantsWrite) {
    if (!isAutoWriteEnabled()) {
      return NextResponse.json(
        {
          ok: false,
          error:
            "Автоматическая запись выключена. Нужны ONEC_SYNC_ENABLED=1 и ONEC_AUTO_WRITE=1. Dry-run этим флагом не включается.",
        },
        { status: 403 }
      );
    }
  } else if (!isAutoDryRunEnabled()) {
    return NextResponse.json(
      {
        ok: false,
        error:
          "Автоматический dry-run выключен (ONEC_AUTO_DRY_RUN≠1). Запрос к 1С не выполнялся.",
      },
      { status: 403 }
    );
  }

  if (!isSupabaseAdminConfigured()) {
    return NextResponse.json(
      { ok: false, error: "Supabase admin не настроен" },
      { status: 503 }
    );
  }

  const result = await syncCatalogFromOnec(getSupabaseAdmin(), {
    dryRun: !wantsWrite,
    allowSideEffects: wantsWrite,
  });
  return NextResponse.json(result, { status: result.ok ? 200 : 500 });
}

export async function POST(req: NextRequest) {
  return GET(req);
}
