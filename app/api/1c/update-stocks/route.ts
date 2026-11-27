import { NextRequest, NextResponse } from "next/server";
import {
  getSupabaseAdmin,
  isSupabaseAdminConfigured,
} from "@/lib/supabase-admin";
import { fetchOnecCatalog } from "@/lib/onec-catalog";
import { authorizeOnecSync } from "@/lib/onec-sync-auth";
import { requireCmsAdmin } from "@/lib/cms-auth";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 300;

function syncEnabled(): boolean {
  const v = process.env.ONEC_SYNC_ENABLED?.trim().toLowerCase();
  return v === "1" || v === "true" || v === "yes";
}

export async function GET(req: NextRequest) {
  if (!isSupabaseAdminConfigured()) {
    return NextResponse.json(
      { success: false, error: "Supabase admin не настроен" },
      { status: 503 }
    );
  }

  const auth = await authorizeOnecSync(req);
  if (!auth.ok) {
    return NextResponse.json(
      { success: false, error: auth.error },
      { status: auth.status }
    );
  }

  const isCms = await requireCmsAdmin().catch(() => false);
  if (!isCms && !syncEnabled()) {
    return NextResponse.json(
      {
        success: false,
        error: "Автосинхронизация остатков выключена (ONEC_SYNC_ENABLED)",
      },
      { status: 403 }
    );
  }

  try {
    const { rawCount, raw } = await fetchOnecCatalog();
    const { error } = await getSupabaseAdmin().rpc("update_stocks_from_1c", {
      json_data: raw,
    });
    if (error) throw error;

    return NextResponse.json({
      success: true,
      message: `Обновление остатков завершено (${rawCount} позиций из 1С).`,
      count: rawCount,
    });
  } catch (err: any) {
    console.error("update-stocks:", err?.message || err);
    return NextResponse.json(
      { success: false, error: err?.message || String(err) },
      { status: 500 }
    );
  }
}
