'use client'

import { useEffect, useState } from 'react'

type SyncResult = {
  ok?: boolean
  dryRun?: boolean
  feedComplete?: boolean
  blockReasons?: string[]
  supabaseProductCount?: number
  supabaseWithExternalId?: number
  onecRawCount?: number
  onecUniqueCount?: number
  onecMissingIdCount?: number
  onecDuplicateIdGroups?: number
  matchedCount?: number
  newCount?: number
  missingInFeedCount?: number
  priceChangedCount?: number
  priceConflictCount?: number
  stockChangedCount?: number
  stockConflictCount?: number
  stockCellsNew?: number
  stockCellsChanged?: number
  stockCellsMissing?: number
  stockCellsUnchanged?: number
  stockDriftCount?: number
  unknownWarehouses?: string[]
  toInsert?: number
  toUpdatePrice?: number
  toDeactivate?: number
  deactivateBlocked?: boolean
  stockZeroBlocked?: boolean
  priceConflicts?: {
    externalId: string
    name: string
    supabasePrice: number | null
    candidates: number[]
  }[]
  stockConflicts?: {
    externalId: string
    warehouseName: string
    candidates: number[]
  }[]
  proposedChanges?: string[]
  skippedChanges?: { reason: string; count: number; detail: string }[]
  appliedPlan?: {
    inserts: number
    priceUpdates: number
    stockHeaders: number
    stockCells: number
  }
  sampleInserts?: string[]
  sampleMissing?: string[]
  error?: string
}

type SyncStatus = {
  running?: {
    mode?: string
    started_at?: string
  } | null
  lastSuccess?: {
    finished_at?: string
    duration_ms?: number
    product_count?: number
    update_count?: number
    conflict_count?: number
  } | null
  lastError?: {
    finished_at?: string
    status?: string
    error?: string
  } | null
}

function formatWhen(value?: string) {
  if (!value) return '—'
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) return value
  return date.toLocaleString('ru-RU')
}

export default function IntegrationPage() {
  const [loading, setLoading] = useState(false)
  const [logs, setLogs] = useState<string[]>([])
  const [lastResult, setLastResult] = useState<SyncResult | null>(null)
  const [status, setStatus] = useState<SyncStatus | null>(null)
  const [statusError, setStatusError] = useState<string | null>(null)

  async function loadStatus() {
    try {
      const res = await fetch('/api/1c/sync-status', { cache: 'no-store' })
      const data = await res.json()
      if (!res.ok || data.ok === false) {
        setStatusError(data.error || 'Журнал недоступен')
        return
      }
      setStatusError(null)
      setStatus(data)
    } catch (err: any) {
      setStatusError(err.message || 'Журнал недоступен')
    }
  }

  useEffect(() => {
    loadStatus()
  }, [])

  function pushLog(line: string) {
    setLogs((prev) => [...prev, line])
  }

  function describeResult(r: SyncResult, dryRun: boolean) {
    const lines = [
      dryRun
        ? '📋 Dry-run (запись в БД / Storage / queue / RPC не выполнялась)'
        : '✅ Write sync',
      `Feed complete: ${r.feedComplete ? 'yes' : 'NO'}`,
      `Supabase: ${r.supabaseProductCount ?? '—'} (external_id: ${r.supabaseWithExternalId ?? '—'})`,
      `1С raw: ${r.onecRawCount ?? '—'} · unique: ${r.onecUniqueCount ?? '—'} · без Id: ${r.onecMissingIdCount ?? 0} · dup groups: ${r.onecDuplicateIdGroups ?? 0}`,
      `Match: ${r.matchedCount ?? 0} · new(inactive): ${r.newCount ?? r.toInsert ?? 0} · missing in feed: ${r.missingInFeedCount ?? 0}`,
      `Prices: changed ${r.priceChangedCount ?? 0} · conflicts ${r.priceConflictCount ?? 0}`,
      `Stocks cells: new ${r.stockCellsNew ?? 0} · changed ${r.stockCellsChanged ?? 0} · missing ${r.stockCellsMissing ?? 0} · unchanged ${r.stockCellsUnchanged ?? 0} · qty conflicts ${r.stockConflictCount ?? 0}`,
      `Drift products.stock vs cells: ${r.stockDriftCount ?? 0}`,
      `Unknown warehouses: ${(r.unknownWarehouses || []).length}`,
      `Would deactivate: ${r.toDeactivate ?? 0}`,
    ]
    if (r.appliedPlan) {
      lines.push(
        `Plan: insert ${r.appliedPlan.inserts} · price ${r.appliedPlan.priceUpdates} · stock header ${r.appliedPlan.stockHeaders} · stock cells ${r.appliedPlan.stockCells}`
      )
    }
    for (const s of r.skippedChanges || []) {
      if (s.count > 0) lines.push(`Skipped ${s.reason}: ${s.count} — ${s.detail}`)
    }
    for (const b of r.blockReasons || []) lines.push(`⛔ ${b}`)
    if (r.deactivateBlocked) lines.push('⛔ Деактивация заблокирована')
    if (r.stockZeroBlocked) lines.push('⛔ Stock zero заблокирован')
    if (r.priceConflicts?.length) {
      lines.push('Price conflicts (sample):')
      for (const c of r.priceConflicts.slice(0, 8)) {
        lines.push(
          `  ${c.externalId} ${c.name}: sb=${c.supabasePrice} candidates=${c.candidates.join('/')}`
        )
      }
    }
    if (r.unknownWarehouses?.length) {
      lines.push('Unknown warehouses: ' + r.unknownWarehouses.slice(0, 8).join(' | '))
    }
    if (r.proposedChanges?.length) {
      lines.push('Proposed: ' + r.proposedChanges.join('; '))
    }
    if (r.sampleInserts?.length) {
      lines.push('New sample: ' + r.sampleInserts.slice(0, 3).join(' | '))
    }
    return lines
  }

  async function runSync(dryRun: boolean) {
    setLoading(true)
    pushLog(dryRun ? '🔎 Dry-run…' : '🚀 Write sync (requires ONEC_SYNC_ENABLED=1)…')
    try {
      const qs = dryRun ? '?dry_run=1' : ''
      const res = await fetch(`/api/1c/sync-catalog${qs}`, { method: 'GET' })
      const data = (await res.json()) as SyncResult
      setLastResult(data)
      if (res.ok && data.ok !== false) {
        for (const line of describeResult(data, dryRun)) pushLog(line)
      } else {
        pushLog(`❌ ${data.error || 'Ошибка'}`)
        for (const b of data.blockReasons || []) pushLog(`⛔ ${b}`)
      }
      await loadStatus()
    } catch (err: any) {
      pushLog(`⚠️ ${err.message}`)
    } finally {
      setLoading(false)
    }
  }

  function downloadJson() {
    if (!lastResult) return
    const blob = new Blob([JSON.stringify(lastResult, null, 2)], {
      type: 'application/json',
    })
    const a = document.createElement('a')
    a.href = URL.createObjectURL(blob)
    a.download = 'onec-sync-report.json'
    a.click()
  }

  async function downloadCsv() {
    try {
      const res = await fetch('/api/1c/sync-catalog?dry_run=1&format=csv')
      const text = await res.text()
      const blob = new Blob([text], { type: 'text/csv;charset=utf-8' })
      const a = document.createElement('a')
      a.href = URL.createObjectURL(blob)
      a.download = 'onec-sync-dryrun.csv'
      a.click()
    } catch (err: any) {
      pushLog(`CSV export error: ${err.message}`)
    }
  }

  return (
    <main className="p-6">
      <h1 className="text-2xl font-bold mb-2">Интеграция с 1С</h1>
      <p className="text-sm text-gray-600 mb-6 max-w-3xl">
        Сопоставление только по <code className="text-xs bg-gray-100 px-1 rounded">external_id_1c</code>.
        Новые товары — <code className="text-xs bg-gray-100 px-1 rounded">is_active=false</code>.
        Цены/остатки с конфликтами не авто-резолвятся. Фото, описания, категории и
        существующий <code className="text-xs bg-gray-100 px-1 rounded">is_active</code> не
        перезаписываются. Запись каталога только при{' '}
        <code className="text-xs bg-gray-100 px-1 rounded">ONEC_SYNC_ENABLED=1</code> (без
        исключений для CMS).
      </p>

      <div className="flex flex-col gap-4">
        <div className="grid gap-3 sm:grid-cols-3 max-w-3xl">
          <div className="rounded-lg border border-gray-200 bg-white p-3">
            <div className="text-xs text-gray-500">Последняя успешная</div>
            <div className="mt-1 text-sm font-medium">
              {formatWhen(status?.lastSuccess?.finished_at)}
            </div>
            <div className="mt-1 text-xs text-gray-600">
              {status?.lastSuccess
                ? `${Math.round((status.lastSuccess.duration_ms || 0) / 1000)} с · товаров ${status.lastSuccess.product_count ?? 0} · обновлений ${status.lastSuccess.update_count ?? 0} · конфликтов ${status.lastSuccess.conflict_count ?? 0}`
                : 'Ещё не было'}
            </div>
          </div>
          <div className="rounded-lg border border-gray-200 bg-white p-3">
            <div className="text-xs text-gray-500">Текущий запуск</div>
            <div className="mt-1 text-sm font-medium">
              {status?.running
                ? `Идёт ${status.running.mode === 'write' ? 'запись' : 'dry-run'}`
                : 'Нет'}
            </div>
            <div className="mt-1 text-xs text-gray-600">
              {status?.running ? formatWhen(status.running.started_at) : 'Свободно'}
            </div>
          </div>
          <div className="rounded-lg border border-gray-200 bg-white p-3">
            <div className="text-xs text-gray-500">Последняя ошибка</div>
            <div className="mt-1 text-sm font-medium">
              {status?.lastError?.error || 'Нет'}
            </div>
            <div className="mt-1 text-xs text-gray-600">
              {formatWhen(status?.lastError?.finished_at)}
            </div>
          </div>
        </div>
        {statusError ? (
          <p className="text-sm text-red-700">{statusError}</p>
        ) : null}
        <div className="flex flex-wrap gap-3">
          <button
            onClick={() => runSync(true)}
            disabled={loading}
            className={`px-5 py-2.5 font-semibold rounded-lg transition ${
              loading
                ? 'bg-gray-400 cursor-not-allowed text-white'
                : 'bg-slate-700 hover:bg-slate-800 text-white'
            }`}
          >
            {loading ? '⏳…' : '🔎 Dry-run'}
          </button>
          <button
            onClick={() => runSync(false)}
            disabled={loading}
            className={`px-5 py-2.5 font-semibold rounded-lg transition ${
              loading
                ? 'bg-gray-400 cursor-not-allowed text-white'
                : 'bg-teal-600 hover:bg-teal-700 text-white'
            }`}
          >
            {loading ? '⏳…' : '🔄 Write sync'}
          </button>
          <button
            onClick={downloadJson}
            disabled={!lastResult}
            className="px-4 py-2.5 rounded-lg border border-gray-300 text-sm disabled:opacity-40"
          >
            Export JSON
          </button>
          <button
            onClick={downloadCsv}
            className="px-4 py-2.5 rounded-lg border border-gray-300 text-sm"
          >
            Export CSV (dry-run)
          </button>
        </div>

        <div className="bg-amber-50 border border-amber-200 rounded-lg p-3 text-sm text-amber-900 max-w-3xl">
          Нужны: CMS cookie или ONE_C_SECRET/CRON_SECRET. Для write — ещё{' '}
          <code className="text-xs bg-white/80 px-1 rounded">ONEC_SYNC_ENABLED=1</code> и
          baseline <code className="text-xs bg-white/80 px-1 rounded">ONEC_EXPECTED_MIN_UNIQUE</code>.
          Склады сопоставляются по <code className="text-xs bg-white/80 px-1 rounded">warehouses.external_id</code>.
          Запись — атомарный RPC <code className="text-xs bg-white/80 px-1 rounded">apply_onec_catalog_plan</code>.
        </div>

        <div className="bg-white border border-gray-200 rounded-lg p-4 shadow-sm">
          <h2 className="font-semibold text-gray-700 mb-2">Логи</h2>
          <div className="text-sm text-gray-800 space-y-1 max-h-96 overflow-y-auto font-mono">
            {logs.length ? (
              logs.map((log, i) => (
                <p key={i} className="whitespace-pre-wrap">
                  {log}
                </p>
              ))
            ) : (
              <p className="text-gray-500">Сначала dry-run.</p>
            )}
          </div>
        </div>
      </div>
    </main>
  )
}
