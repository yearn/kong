import { z } from 'zod'

// Append-only historical timeseries.
//
// A series is stored as one Redis hash: a `meta` field plus one field per UTC
// month (`m:YYYY-MM`) holding that month's daily rows. A refresh re-reads from
// Postgres only the days that can still change (a short recent window, days
// after the last stored point, days before the first one, and known interior
// gaps) and rewrites only the month fields those days fall in. Months outside
// them are never read or written again; a manual rebuild is the only path that
// replaces them (see refresh-historical.cli.ts).

export const DAY = 86400
// Re-read this many complete UTC days before the last refresh day, so late or
// corrected outputs land. Measured: outside the last 3 days, a 658-series
// sample across 12 chains matched a fresh full build exactly.
export const OVERLAP_DAYS = 2
export const META_FIELD = 'meta'
const MONTH_PREFIX = 'm:'
// Upper bound for an open range; any timestamp after the series could exist.
export const OPEN_END = 32503680000 // 3000-01-01

// pg returns NUMERIC as text unless a process installed a custom type parser.
// Keep the cached representation intact rather than coercing API values.
export const rowSchema = z.object({
  time: z.number().int(), component: z.string(), value: z.union([z.number(), z.string()]).nullable(),
})
export type Row = z.infer<typeof rowSchema>
export type Range = [number, number]

export const metaSchema = z.object({
  v: z.literal(1),
  refreshedAt: z.number().int().nonnegative(),
  // Day bucket of the first and last stored row; null while the series is empty.
  first: z.number().int().nullable(),
  last: z.number().int().nullable(),
  // Interior days with no row, as [from, to) ranges. Re-checked on every refresh
  // because ingest fills missing days anywhere in history.
  gaps: z.array(z.tuple([z.number().int(), z.number().int()])),
})
export type Meta = z.infer<typeof metaSchema>

const legacySchema = z.object({
  value: rowSchema.array(),
  refreshedAt: z.number().int().nonnegative(),
})

/** The one row shape stored and served: {time, component, value}, in that key order. */
export const toRow = (row: { time: number | bigint, component: string, value: Row['value'] }): Row =>
  ({ time: Number(row.time), component: row.component, value: row.value })

export const dayOf = (time: number) => Math.floor(time / DAY) * DAY

export function monthField(time: number): string {
  return MONTH_PREFIX + new Date(time * 1000).toISOString().slice(0, 7)
}

export const isMonthField = (field: string) => field.startsWith(MONTH_PREFIX)

export function compareRows(a: Row, b: Row) {
  return a.time - b.time || a.component.localeCompare(b.component)
}

export function parseMeta(raw: string | null | undefined): Meta | undefined {
  if (!raw) return undefined
  try {
    const parsed = metaSchema.safeParse(JSON.parse(raw))
    return parsed.success ? parsed.data : undefined
  } catch { return undefined }
}

// Validate, but keep the parsed objects: zod output rebuilds each row in schema
// key order, and the REST route serves stored rows byte for byte.
export function parseRows(raw: string | null | undefined): Row[] {
  if (!raw) return []
  const rows = JSON.parse(raw)
  rowSchema.array().parse(rows)
  return rows as Row[]
}

/** The pre-hash cache entry: one JSON blob per series (refresh-historical before append-only). */
export function parseLegacy(raw: string | null | undefined): z.infer<typeof legacySchema> | undefined {
  if (!raw) return undefined
  try {
    const parsed = legacySchema.safeParse(JSON.parse(raw))
    if (!parsed.success) return undefined
    // Every legacy run re-parsed the blob through zod, so rows older than its
    // window were served as {time, component, value}; keep that one shape.
    return { ...parsed.data, value: parsed.data.value.map(toRow) }
  } catch { return undefined }
}

/** Every month field a [from, to) range touches. */
export function monthsInRange([from, to]: Range): string[] {
  const months: string[] = []
  const date = new Date(from * 1000)
  date.setUTCDate(1)
  date.setUTCHours(0, 0, 0, 0)
  while (date.getTime() / 1000 < to) {
    months.push(monthField(date.getTime() / 1000))
    date.setUTCMonth(date.getUTCMonth() + 1)
  }
  return months
}

export function toRanges(days: number[]): Range[] {
  const ranges: Range[] = []
  for (const day of [...new Set(days)].sort((a, b) => a - b)) {
    const last = ranges.at(-1)
    if (last && last[1] === day) last[1] = day + DAY
    else ranges.push([day, day + DAY])
  }
  return ranges
}

function daysIn([from, to]: Range): number[] {
  const days: number[] = []
  for (let day = from; day < to; day += DAY) days.push(day)
  return days
}

/** Interior days with no row, between the first and last row. Rows must be sorted by time. */
export function findGaps(rows: Row[], within?: Range): Range[] {
  if (rows.length === 0) return []
  const present = new Set(rows.map(row => dayOf(row.time)))
  const first = dayOf(rows[0].time)
  const last = dayOf(rows.at(-1)!.time)
  const from = Math.max(first, within?.[0] ?? first)
  const to = Math.min(last, (within?.[1] ?? last + DAY) - DAY)
  const missing: number[] = []
  for (let day = from; day <= to; day += DAY) if (!present.has(day)) missing.push(day)
  return toRanges(missing)
}

export function metaFor(rows: Row[], refreshedAt: number): Meta {
  return {
    v: 1, refreshedAt,
    first: rows.length ? dayOf(rows[0].time) : null,
    last: rows.length ? dayOf(rows.at(-1)!.time) : null,
    gaps: findGaps(rows),
  }
}

/** Split sorted rows into month fields, keeping their order. */
export function toMonthFields(rows: Row[]): Record<string, string> {
  const months = new Map<string, Row[]>()
  for (const row of rows) {
    const field = monthField(row.time)
    const month = months.get(field)
    if (month) month.push(row)
    else months.set(field, [row])
  }
  return Object.fromEntries([...months].map(([field, monthRows]) => [field, JSON.stringify(monthRows)]))
}

/** Fields for a complete hash: a first build, a rebuild or a migrated legacy entry. */
export function buildFields(rows: Row[], refreshedAt: number): Record<string, string> {
  return { [META_FIELD]: JSON.stringify(metaFor(rows, refreshedAt)), ...toMonthFields(rows) }
}

/** Assemble a stored hash (HGETALL) into the rows the REST route serves; undefined without meta. */
export function assembleRows(hash: Record<string, string>): Row[] | undefined {
  if (!parseMeta(hash[META_FIELD])) return undefined
  return Object.keys(hash).filter(isMonthField).sort()
    .flatMap(field => JSON.parse(hash[field]) as Row[])
}

/**
 * The Postgres ranges an append refresh re-reads for a stored series:
 * - [since, ∞): the recent window, extended back to the day after the last
 *   stored row so a series that stopped (or was mid-backfill) catches up;
 * - [0, first): rows that appeared before the first stored day;
 * - interior gaps, which ingest may fill late.
 * An empty series is re-read in full; it holds nothing to preserve.
 */
export function refreshRanges(meta: Meta, now: number, sinceOverride?: number): Range[] {
  if (meta.first === null || meta.last === null) return [[0, OPEN_END]]
  const windowStart = dayOf(Math.min(meta.refreshedAt, now)) - OVERLAP_DAYS * DAY
  const since = Math.min(windowStart, meta.last + DAY, sinceOverride ?? Infinity)
  return mergeRanges([[0, meta.first], ...meta.gaps, [Math.max(since, 0), OPEN_END]])
}

function mergeRanges(ranges: Range[]): Range[] {
  const merged: Range[] = []
  for (const [from, to] of ranges.filter(([from, to]) => to > from).sort((a, b) => a[0] - b[0])) {
    const last = merged.at(-1)
    if (last && from <= last[1]) last[1] = Math.max(last[1], to)
    else merged.push([from, to])
  }
  return merged
}

const inRanges = (time: number, ranges: Range[]) => ranges.some(([from, to]) => time >= from && time < to)

/** True when the ranges re-read the whole series; such a refresh replaces the hash instead. */
export const coversAll = (ranges: Range[]) => ranges.some(([from, to]) => from <= 0 && to >= OPEN_END)

export type MergeResult =
  | { rebuild: false; set: Record<string, string>; del: string[]; meta: Meta }
  // Stored rows at the series' first or last day vanished (a replay or a delete):
  // the new bounds lie in months this refresh did not read, so rebuild the series.
  | { rebuild: true }

/**
 * Merge freshly read rows for `ranges` into the stored months they touch.
 * Every stored row inside a range is replaced, so a corrected bucket that is
 * now all-null disappears even though SQL no longer returns it.
 *
 * `months` holds the current content of every month field that can change
 * (see touchedMonths); `meta` must describe a non-empty series. Only months
 * whose content changed are returned in `set`.
 */
export function mergeRefresh(
  meta: Meta,
  months: Record<string, Row[]>,
  ranges: Range[],
  fresh: Row[],
  refreshedAt: number,
): MergeResult {
  if (meta.first === null || meta.last === null) throw new Error('mergeRefresh needs a non-empty series')
  const byMonth = new Map<string, Row[]>()
  for (const [field, rows] of Object.entries(months)) {
    byMonth.set(field, rows.filter(row => !inRanges(row.time, ranges)))
  }
  const keptDays = [...byMonth.values()].flat().map(row => dayOf(row.time))
  for (const row of fresh) {
    const field = monthField(row.time)
    const month = byMonth.get(field)
    if (month) month.push(row)
    else byMonth.set(field, [row])
  }

  // Bounds: rows outside the ranges are kept, and the stored first/last day
  // stays a bound unless it was re-read.
  const freshDays = fresh.map(row => dayOf(row.time))
  const bounds = [...freshDays, ...keptDays]
  if (!inRanges(meta.first, ranges)) bounds.push(meta.first)
  if (!inRanges(meta.last, ranges)) bounds.push(meta.last)
  if (bounds.length === 0) return { rebuild: true }
  const first = Math.min(...bounds)
  const last = Math.max(...bounds)
  if (first > meta.first || last < meta.last) return { rebuild: true }

  const set: Record<string, string> = {}
  const del: string[] = []
  for (const [field, rows] of byMonth) {
    if (rows.length === 0) { if (months[field]?.length) del.push(field); continue }
    const value = JSON.stringify(rows.sort(compareRows))
    // Unchanged months are not rewritten.
    if (!months[field] || value !== JSON.stringify(months[field])) set[field] = value
  }

  const present = new Set(freshDays)
  const missing = [
    // Gaps outside the re-read ranges stay as they were.
    ...meta.gaps.flatMap(daysIn).filter(day => !inRanges(day, ranges)),
    // Inside re-read ranges, a day is a gap when nothing came back for it.
    ...ranges.flatMap(([from, to]) => daysIn([Math.max(from, first), Math.min(to, last + DAY)]))
      .filter(day => !present.has(day)),
  ].filter(day => day > first && day < last)

  const nextMeta: Meta = { v: 1, refreshedAt, first, last, gaps: toRanges(missing) }
  set[META_FIELD] = JSON.stringify(nextMeta)
  return { rebuild: false, set, del, meta: nextMeta }
}

/**
 * Month fields a refresh over `ranges` must read: months that can hold stored
 * rows inside the ranges, and months that receive fresh rows. Gaps and the
 * days before the first row hold no stored rows by definition, so their months
 * are read only when something arrived for them.
 */
export function touchedMonths(meta: Meta, ranges: Range[], fresh: Row[]): string[] {
  const fields = new Set(fresh.map(row => monthField(row.time)))
  if (meta.first !== null && meta.last !== null) {
    const gapDays = new Set(meta.gaps.flatMap(daysIn))
    for (const [from, to] of ranges) {
      const lo = Math.max(from, meta.first)
      const hi = Math.min(to, meta.last + DAY)
      for (let day = lo; day < hi; day += DAY) if (!gapDays.has(day)) fields.add(monthField(day))
    }
  }
  return [...fields].sort()
}
