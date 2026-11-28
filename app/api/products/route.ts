import { NextRequest, NextResponse } from "next/server";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * Legacy «Обновить из 1С» entrypoint — disabled.
 * Use /api/1c/sync-catalog exclusively.
 */
export async function GET(_req: NextRequest) {
  return NextResponse.json(
    {
      ok: false,
      error:
        "Legacy sync через /api/products отключён. Используйте /api/1c/sync-catalog?dry_run=1.",
      deprecated: true,
    },
    { status: 410 }
  );
}
