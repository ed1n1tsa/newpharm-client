import { NextRequest, NextResponse } from "next/server";
import { authorizeOnecSync } from "@/lib/onec-sync-auth";
import { assertOnecWriteAllowed } from "@/lib/onec-sync-gate";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * Legacy stocks RPC path — write blocked unless ONEC_SYNC_ENABLED=1.
 * Prefer /api/1c/sync-catalog for safe per-cell updates.
 */
export async function GET(req: NextRequest) {
  const auth = await authorizeOnecSync(req);
  if (!auth.ok) {
    return NextResponse.json(
      { success: false, error: auth.error },
      { status: auth.status }
    );
  }

  const dryRun =
    req.nextUrl.searchParams.get("dry_run") === "1" ||
    req.nextUrl.searchParams.get("dryRun") === "true";

  if (dryRun) {
    return NextResponse.json({
      success: true,
      dryRun: true,
      message:
        "Dry-run: используйте /api/1c/sync-catalog?dry_run=1 для полного отчёта. Этот legacy RPC путь не пишет данные в dry-run.",
    });
  }

  const gate = assertOnecWriteAllowed();
  if (!gate.ok) {
    return NextResponse.json(
      { success: false, error: gate.error },
      { status: gate.status }
    );
  }

  return NextResponse.json(
    {
      success: false,
      error:
        "Legacy /api/1c/update-stocks отключён. Используйте /api/1c/sync-catalog при ONEC_SYNC_ENABLED=1.",
      deprecated: true,
    },
    { status: 410 }
  );
}
