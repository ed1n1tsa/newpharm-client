import type { SupabaseClient } from "@supabase/supabase-js";

type JournalResult = {
  ok: boolean;
  dryRun: boolean;
  error?: string;
  onecUniqueCount: number;
  priceConflictCount: number;
  stockConflictCount: number;
  inserted: number;
  updated: number;
  stocksUpserted: number;
  appliedPlan: {
    inserts: number;
    priceUpdates: number;
    stockHeaders: number;
    stockCells: number;
  };
};

/** Covers a 120s 1C timeout plus planning. A dead process loses the lease. */
export const SYNC_LOCK_LEASE_SECONDS = 180;

type LockResult = { ok?: boolean; error?: string };

async function callLock(
  sb: SupabaseClient,
  fn: string,
  args: Record<string, unknown>
): Promise<LockResult> {
  const { data, error } = await sb.rpc(fn, args);
  if (error) throw new Error(error.message || fn);
  return (data || {}) as LockResult;
}

export async function acquireSyncLock(
  sb: SupabaseClient,
  owner: string
): Promise<LockResult> {
  return callLock(sb, "acquire_onec_sync_lock", {
    p_owner: owner,
    p_lease_seconds: SYNC_LOCK_LEASE_SECONDS,
  });
}

/** True only when this owner still holds an unexpired lease. */
export async function renewSyncLock(
  sb: SupabaseClient,
  owner: string
): Promise<boolean> {
  const row = await callLock(sb, "renew_onec_sync_lock", {
    p_owner: owner,
    p_lease_seconds: SYNC_LOCK_LEASE_SECONDS,
  });
  return row.ok === true;
}

export async function releaseSyncLock(
  sb: SupabaseClient,
  owner: string
): Promise<void> {
  try {
    await callLock(sb, "release_onec_sync_lock", { p_owner: owner });
  } catch {
    /* The lease expires on its own if this process is already dying. */
  }
}

export async function beginSyncRun(
  sb: SupabaseClient,
  owner: string,
  mode: "dry_run" | "write"
): Promise<string | null> {
  try {
    const { data, error } = await sb.rpc("begin_onec_sync_run", {
      p_owner: owner,
      p_mode: mode,
    });
    if (error) return null;
    return typeof data === "string" ? data : null;
  } catch {
    return null;
  }
}

export async function finishSyncRun(
  sb: SupabaseClient,
  runId: string,
  result: JournalResult
): Promise<void> {
  const status =
    result.error === "stale_lock"
      ? "stale_lock"
      : result.ok
        ? "ok"
        : "error";
  const updates = result.dryRun
    ? (result.appliedPlan?.inserts || 0) +
      (result.appliedPlan?.priceUpdates || 0) +
      (result.appliedPlan?.stockHeaders || 0) +
      (result.appliedPlan?.stockCells || 0)
    : (result.inserted || 0) +
      (result.updated || 0) +
      (result.stocksUpserted || 0);
  try {
    await sb.rpc("finish_onec_sync_run", {
      p_id: runId,
      p_status: status,
      p_product_count: result.onecUniqueCount || 0,
      p_update_count: updates,
      p_conflict_count:
        (result.priceConflictCount || 0) + (result.stockConflictCount || 0),
      p_error: (result.error || "").slice(0, 500),
    });
  } catch {
    /* Journal failure must not keep the catalog lock. */
  }
}

export async function recordSkippedSyncRun(
  sb: SupabaseClient,
  owner: string,
  mode: "dry_run" | "write"
): Promise<void> {
  try {
    await sb.rpc("record_skipped_onec_sync_run", {
      p_owner: owner,
      p_mode: mode,
    });
  } catch {
    /* A busy lock is still busy if the journal is down. */
  }
}
