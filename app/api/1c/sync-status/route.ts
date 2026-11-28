import { NextRequest, NextResponse } from "next/server";
import {
  getSupabaseAdmin,
  isSupabaseAdminConfigured,
} from "@/lib/supabase-admin";
import { authorizeOnecSync } from "@/lib/onec-sync-auth";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const columns =
  "status, mode, started_at, finished_at, duration_ms, product_count, update_count, conflict_count, error";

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

  const sb = getSupabaseAdmin();
  const [running, success, failure] = await Promise.all([
    sb
      .from("onec_sync_runs")
      .select(columns)
      .eq("status", "running")
      .order("started_at", { ascending: false })
      .limit(1)
      .maybeSingle(),
    sb
      .from("onec_sync_runs")
      .select(columns)
      .eq("status", "ok")
      .order("finished_at", { ascending: false })
      .limit(1)
      .maybeSingle(),
    sb
      .from("onec_sync_runs")
      .select(columns)
      .in("status", ["error", "stale_lock"])
      .order("finished_at", { ascending: false })
      .limit(1)
      .maybeSingle(),
  ]);

  const failed = running.error || success.error || failure.error;
  if (failed) {
    return NextResponse.json(
      { ok: false, error: failed.message },
      { status: 500 }
    );
  }

  return NextResponse.json({
    ok: true,
    running: running.data,
    lastSuccess: success.data,
    lastError: failure.data,
  });
}
