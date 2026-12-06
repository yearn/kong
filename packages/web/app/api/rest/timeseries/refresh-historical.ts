import type { Pool } from 'pg'
import { cronDb } from '../../db/cron'
import { getFullTimeseries, getTimeseriesRanges, getTrancheControllers, getTranches, getVaults } from './db'
import {
  buildFields, compareRows, coversAll, isMonthField, mergeRefresh, Meta, parseLegacy, parseMeta,
  parseRows, refreshRanges, toRow, touchedMonths,
} from './history'
import { trancheControllerLabels, trancheLabels, vaultLabels } from './labels'
import { getTimeseriesHistoryKey, getTimeseriesKey } from './redis'
import { deleteKeys, readFields, readMeta, readString, replaceHash, writeFields } from './store'

const BATCH_SIZE = 40

export type RefreshHistoricalOptions = {
  /**
   * Manual repair only, never scheduled: re-read each selected series in full
   * from Postgres and replace it. Use after a replay or backfill changed old
   * outputs (or `since`, below, when the change has a known start).
   */
  rebuild?: boolean
  /** Manual repair: also re-read every day from this epoch second onward. */
  since?: number
  chainId?: number
  address?: string
  label?: string
  /**
   * Epoch ms after which no further first builds or migrations start; they
   * resume on the next run. Appends to stored series always run.
   */
  deadline?: number
  now?: number
  pool?: Pool
}

type Series = { chainId: number, address: string, label: string, key: string }
type Outcome = 'appended' | 'built' | 'migrated' | 'rebuilt'


export async function refreshHistorical(options: RefreshHistoricalOptions = {}): Promise<void> {
  const started = Date.now()
  const now = options.now ?? Math.floor(started / 1000)
  const pool = options.pool ?? cronDb
  const summary = {
    series: 0, appended: 0, built: 0, migrated: 0, rebuilt: 0, deferred: 0,
    rowsRead: 0, bytesWritten: 0, monthsWritten: 0,
  }

  const count = (outcome: Outcome, rowsRead: number, fields: Record<string, string>) => {
    summary.series++
    summary[outcome]++
    summary.rowsRead += rowsRead
    for (const [field, value] of Object.entries(fields)) {
      summary.bytesWritten += Buffer.byteLength(field) + Buffer.byteLength(value)
      if (isMonthField(field)) summary.monthsWritten++
    }
  }

  async function build(series: Series, outcome: 'built' | 'rebuilt') {
    const rows = (await getFullTimeseries(series.chainId, series.address, series.label, pool)).map(toRow).sort(compareRows)
    const fields = buildFields(rows, now)
    await replaceHash(series.key, fields)
    count(outcome, rows.length, fields)
  }

  async function append(series: Series, meta: Meta) {
    const ranges = refreshRanges(meta, now, options.since)
    if (meta.first === null) {
      // Nothing stored yet (no outputs when it was built): re-read it whole,
      // which is cheap while it is empty, and build it once rows appear.
      const rows = (await getTimeseriesRanges(series.chainId, series.address, series.label, ranges, pool)).map(toRow).sort(compareRows)
      const fields = buildFields(rows, now)
      if (rows.length) await replaceHash(series.key, fields)
      else await writeFields(series.key, fields, [])
      return count(rows.length ? 'built' : 'appended', rows.length, fields)
    }
    if (coversAll(ranges)) return await build(series, 'rebuilt')
    const fresh = (await getTimeseriesRanges(series.chainId, series.address, series.label, ranges, pool)).map(toRow)
    const fields = touchedMonths(meta, ranges, fresh)
    const stored = await readFields(series.key, fields)
    const months = Object.fromEntries(fields.map((field, i) => [field, parseRows(stored[i])]))
    const merged = mergeRefresh(meta, months, ranges, fresh, now)
    if (merged.rebuild) return await build(series, 'rebuilt')
    await writeFields(series.key, merged.set, merged.del)
    count('appended', fresh.length, merged.set)
  }

  // Move a legacy blob into the hash without re-reading its history from
  // Postgres: it is current to its refreshedAt, so append from there.
  async function migrate(series: Series) {
    const legacy = parseLegacy(await readString(getTimeseriesKey(series.label, series.chainId, series.address)))
    if (!legacy) return await build(series, 'built')
    const rows = legacy.value
    const fields = buildFields(rows, legacy.refreshedAt)
    const meta = parseMeta(fields.meta)!
    const ranges = refreshRanges(meta, now, options.since)
    if (coversAll(ranges)) return await build(series, 'built')
    const fresh = (await getTimeseriesRanges(series.chainId, series.address, series.label, ranges, pool)).map(toRow)
    const months = Object.fromEntries(touchedMonths(meta, ranges, fresh)
      .map(field => [field, fields[field] ? parseRows(fields[field]) : []]))
    const merged = mergeRefresh(meta, months, ranges, fresh, now)
    if (merged.rebuild) return await build(series, 'built')
    for (const field of merged.del) delete fields[field]
    Object.assign(fields, merged.set)
    await replaceHash(series.key, fields)
    count('migrated', fresh.length, fields)
  }

  async function runBatches(items: Series[], run: (series: Series, index: number, batch: Series[]) => Promise<void>) {
    for (let i = 0; i < items.length; i += BATCH_SIZE) {
      const batch = items.slice(i, i + BATCH_SIZE)
      const settled = await Promise.allSettled(batch.map((series, index) => run(series, index, batch)))
      // Settle every series before failing, so slower successful writes are
      // counted and do not outlive the refresh job.
      for (const result of settled) if (result.status === 'rejected') throw result.reason
    }
  }

  try {
    const all = await listSeries(pool)
    const selected = all.filter(series =>
      (options.chainId === undefined || series.chainId === options.chainId)
      && (options.address === undefined || series.address.toLowerCase() === options.address.toLowerCase())
      && (options.label === undefined || series.label === options.label))

    if (options.rebuild) {
      await runBatches(selected, series => build(series, 'rebuilt'))
      return
    }

    // Appends first: they are cheap and keep every stored series current even
    // when first builds or migrations then run out of time.
    const unstored: Series[] = []
    for (let i = 0; i < selected.length; i += BATCH_SIZE) {
      const batch = selected.slice(i, i + BATCH_SIZE)
      const metas = (await readMeta(batch.map(series => series.key))).map(parseMeta)
      await runBatches(batch, async (series, index) => {
        const meta = metas[index]
        if (meta) await append(series, meta)
        else unstored.push(series)
      })
    }

    await runBatches(unstored, async series => {
      if (options.deadline !== undefined && Date.now() >= options.deadline) { summary.deferred++; return }
      await migrate(series)
    })
  } finally {
    console.info('timeseries-refresh-historical', {
      ...summary,
      rebuild: options.rebuild ?? false,
      since: options.since ?? null,
      filter: { chainId: options.chainId ?? null, address: options.address ?? null, label: options.label ?? null },
      durationMs: Date.now() - started,
      source: process.env.VERCEL_ENV || 'local',
      deployment: process.env.VERCEL_GIT_COMMIT_SHA || 'local',
    })
  }
}

/**
 * Manual, after rollout: delete the legacy blob of every series that is stored
 * as a hash. The REST route stops falling back to a series' blob once its hash
 * exists, so this only frees memory; a rollback to the blob-based code then
 * rebuilds deleted series in full.
 */
export async function deleteLegacyHistory(pool: Pool = cronDb): Promise<void> {
  const series = await listSeries(pool)
  let deleted = 0, kept = 0
  for (let i = 0; i < series.length; i += BATCH_SIZE) {
    const batch = series.slice(i, i + BATCH_SIZE)
    const metas = (await readMeta(batch.map(({ key }) => key))).map(parseMeta)
    const legacy = batch.filter((_, index) => metas[index]).map(({ label, chainId, address }) => getTimeseriesKey(label, chainId, address))
    kept += batch.length - legacy.length
    deleted += await deleteKeys(legacy)
  }
  console.info('timeseries-delete-legacy', { series: series.length, deleted, notMigrated: kept })
}

async function listSeries(pool: Pool): Promise<Series[]> {
  const [vaults, tranches, controllers] = await Promise.all([
    getVaults(pool), getTranches(pool), getTrancheControllers(pool),
  ])
  const scopes = [
    { addresses: vaults, labels: vaultLabels },
    { addresses: tranches, labels: trancheLabels },
    { addresses: controllers, labels: trancheControllerLabels },
  ]
  return scopes.flatMap(({ addresses, labels }) => addresses.flatMap(({ chainId, address }) =>
    labels.map(({ label }) => ({ chainId, address, label, key: getTimeseriesHistoryKey(label, chainId, address) })),
  ))
}

