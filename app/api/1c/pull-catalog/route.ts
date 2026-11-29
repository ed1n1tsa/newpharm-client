import { NextRequest, NextResponse } from "next/server";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * Legacy unsafe import path — disabled.
 * Use GET /api/1c/sync-catalog?dry_run=1 then write with ONEC_SYNC_ENABLED=1.
 */
export async function GET(_req: NextRequest) {
  return NextResponse.json(
    {
      ok: false,
      error:
        "Эндпоинт /api/1c/pull-catalog отключён. Используйте /api/1c/sync-catalog (dry_run=1; запись только при ONEC_SYNC_ENABLED=1).",
      deprecated: true,
    },
    { status: 410 }
  );
}

export async function POST(req: NextRequest) {
  return GET(req);
}
