/**
 * Hard gate for any 1C → catalog write path.
 * ONEC_SYNC_ENABLED must be explicitly on — no CMS/cron exceptions.
 * Dry-run never requires this flag.
 */

export function isOnecWriteSyncEnabled(): boolean {
  const v = process.env.ONEC_SYNC_ENABLED?.trim().toLowerCase();
  return v === "1" || v === "true" || v === "yes";
}

export function assertOnecWriteAllowed():
  | { ok: true }
  | { ok: false; status: number; error: string } {
  if (!isOnecWriteSyncEnabled()) {
    return {
      ok: false,
      status: 403,
      error:
        "Запись каталога из 1С заблокирована (ONEC_SYNC_ENABLED≠1). Разрешён только dry-run без побочных эффектов.",
    };
  }
  return { ok: true };
}

/** Baseline unique catalog size for completeness checks. */
export function expectedMinUniqueCatalog(): number | null {
  const raw = process.env.ONEC_EXPECTED_MIN_UNIQUE?.trim();
  if (!raw) return null;
  const n = Number(raw);
  if (!Number.isFinite(n) || n <= 0) return null;
  return Math.floor(n);
}

export function completenessRatioThreshold(): number {
  const raw = process.env.ONEC_COMPLETENESS_RATIO?.trim();
  const n = raw ? Number(raw) : 0.9;
  if (!Number.isFinite(n) || n <= 0 || n > 1) return 0.9;
  return n;
}
