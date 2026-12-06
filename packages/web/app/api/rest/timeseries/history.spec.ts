import { describe, expect, it } from 'vitest'
import {
  assembleRows, buildFields, coversAll, DAY, findGaps, mergeRefresh, Meta, metaFor, monthField, monthsInRange,
  OPEN_END, parseLegacy, parseMeta, parseRows, refreshRanges, Row, toMonthFields, toRanges, touchedMonths,
} from './history'

const D = (iso: string) => Date.parse(`${iso}T00:00:00Z`) / 1000
const row = (iso: string, value: string | number | null = '1', component = 'tvl'): Row => ({ time: D(iso), component, value })

describe('history layout', () => {
  it('splits rows into UTC month fields without reordering them', () => {
    const rows = [row('2026-01-31', '1', 'b'), row('2026-01-31', '2', 'a'), row('2026-02-01')]
    expect(toMonthFields(rows)).toEqual({
      'm:2026-01': JSON.stringify(rows.slice(0, 2)),
      'm:2026-02': JSON.stringify(rows.slice(2)),
    })
  })

  it('assembles months in calendar order and ignores hashes without meta', () => {
    const rows = [row('2025-12-30'), row('2026-01-02'), row('2026-10-01'), row('2026-11-01')]
    const fields = buildFields(rows, D('2026-11-02'))
    expect(assembleRows(fields)).toEqual(rows)
    const { meta, ...months } = fields
    void meta
    expect(assembleRows(months)).toBeUndefined()
    expect(assembleRows({})).toBeUndefined()
  })

  it('lists every month a range touches', () => {
    expect(monthsInRange([D('2025-12-31'), D('2026-02-01')])).toEqual(['m:2025-12', 'm:2026-01'])
    expect(monthsInRange([D('2026-02-01'), D('2026-02-01') + 1])).toEqual(['m:2026-02'])
    expect(monthField(D('2026-02-28') + DAY - 1)).toBe('m:2026-02')
  })

  it('finds interior gaps as day ranges', () => {
    const rows = [row('2026-01-01'), row('2026-01-02'), row('2026-01-05'), row('2026-01-07')]
    expect(findGaps(rows)).toEqual([[D('2026-01-03'), D('2026-01-05')], [D('2026-01-06'), D('2026-01-07')]])
    expect(toRanges([D('2026-01-03'), D('2026-01-04'), D('2026-01-06')])).toEqual(findGaps(rows))
    expect(findGaps([])).toEqual([])
  })

  it('serves one row shape: legacy rows are normalized to {time, component, value}, stored rows kept as is', () => {
    const legacy = '{"value":[{"time":1,"component":"tvl","value":"1.50"},{"component":"tvl","value":"2","time":2}],"refreshedAt":5,"reconciledAt":5}'
    expect(JSON.stringify(parseLegacy(legacy)!.value))
      .toBe('[{"time":1,"component":"tvl","value":"1.50"},{"time":2,"component":"tvl","value":"2"}]')
    expect(JSON.stringify(parseRows('[{"time":1,"component":"tvl","value":null}]'))).toBe('[{"time":1,"component":"tvl","value":null}]')
    expect(() => parseRows('[{"time":"x"}]')).toThrow()
  })

  it('parses meta and legacy entries, rejecting anything else', () => {
    const meta = metaFor([row('2026-01-01')], 5)
    expect(parseMeta(JSON.stringify(meta))).toEqual(meta)
    expect(parseMeta('{invalid')).toBeUndefined()
    expect(parseMeta(JSON.stringify({ ...meta, v: 2 }))).toBeUndefined()
    expect(parseLegacy(JSON.stringify({ value: [row('2026-01-01')], refreshedAt: 5, reconciledAt: 5 }))?.refreshedAt).toBe(5)
    // pre-refreshedAt blobs carry no point to append from
    expect(parseLegacy(JSON.stringify({ value: [] }))).toBeUndefined()
  })
})

describe('refresh ranges', () => {
  const meta = (over: Partial<Meta> = {}): Meta => ({
    v: 1, refreshedAt: D('2026-11-30') + 3600, first: D('2024-01-01'), last: D('2026-11-30'), gaps: [], ...over,
  })
  const now = D('2026-12-01') + 2 * 3600

  it('re-reads two complete days before the last refresh day, plus anything before the first day', () => {
    expect(refreshRanges(meta(), now)).toEqual([[0, D('2024-01-01')], [D('2026-11-28'), OPEN_END]])
  })

  it('reaches back over missed refresh days', () => {
    expect(refreshRanges(meta({ refreshedAt: D('2026-11-20') }), now)[1]).toEqual([D('2026-11-18'), OPEN_END])
  })

  it('reaches back to the day after the last stored row (stopped series, unfinished backfill)', () => {
    expect(refreshRanges(meta({ last: D('2026-10-01') }), now)[1]).toEqual([D('2026-10-02'), OPEN_END])
  })

  it('re-reads known gaps and honours a manual since', () => {
    const gaps: [number, number][] = [[D('2025-03-01'), D('2025-03-03')]]
    expect(refreshRanges(meta({ gaps }), now)).toEqual([[0, D('2024-01-01')], gaps[0], [D('2026-11-28'), OPEN_END]])
    expect(refreshRanges(meta(), now, D('2026-06-01'))[1]).toEqual([D('2026-06-01'), OPEN_END])
  })

  it('re-reads an empty series in full, and a since before the first day covers everything', () => {
    expect(coversAll(refreshRanges(meta({ first: null, last: null }), now))).toBe(true)
    expect(coversAll(refreshRanges(meta(), now, D('2023-01-01')))).toBe(true)
    expect(coversAll(refreshRanges(meta(), now))).toBe(false)
  })
})

describe('merge', () => {
  const now = D('2026-12-03')
  const stored = [row('2026-10-15'), row('2026-11-29', '1'), row('2026-11-30', '2'), row('2026-12-01', '3')]
  const meta = metaFor(stored, D('2026-12-01') + 60)
  const ranges = refreshRanges(meta, now)
  const monthsOf = (fields: string[]) => Object.fromEntries(fields.map(f => [f, stored.filter(r => monthField(r.time) === f)]))

  it('reads only months that can hold re-read rows: not gap-only months, unless a gap filled', () => {
    // October holds a known gap (10-16..11-28) that is re-read but stays empty
    expect(touchedMonths(meta, ranges, [row('2026-12-02')])).toEqual(['m:2026-11', 'm:2026-12'])
    expect(touchedMonths(meta, ranges, [row('2026-10-20', 'late')])).toEqual(['m:2026-10', 'm:2026-11', 'm:2026-12'])
  })

  it('does not rewrite months whose content did not change', () => {
    const fresh = stored.filter(r => r.time >= D('2026-11-29'))
    const result = mergeRefresh(meta, monthsOf(touchedMonths(meta, ranges, fresh)), ranges, fresh, now)
    expect(result.rebuild === false && Object.keys(result.set)).toEqual(['meta'])
  })

  it('writes an old month only when a gap in it filled', () => {
    const fresh = [row('2026-10-20', 'late'), ...stored.filter(r => r.time >= D('2026-11-29'))]
    const result = mergeRefresh(meta, monthsOf(touchedMonths(meta, ranges, fresh)), ranges, fresh, now)
    if (result.rebuild) throw new Error('unexpected rebuild')
    expect(Object.keys(result.set).sort()).toEqual(['m:2026-10', 'meta'])
    expect(JSON.parse(result.set['m:2026-10'])).toEqual([row('2026-10-15'), row('2026-10-20', 'late')])
    expect(result.meta.gaps).toEqual([[D('2026-10-16'), D('2026-10-20')], [D('2026-10-21'), D('2026-11-29')]])
  })

  it('replaces the overlap: corrected values land, vanished buckets drop, older rows stay', () => {
    const fresh = [row('2026-11-29', '9'), row('2026-12-01', '3'), row('2026-12-02', '4')]
    const result = mergeRefresh(meta, monthsOf(touchedMonths(meta, ranges, fresh)), ranges, fresh, now)
    expect(result.rebuild).toBe(false)
    if (result.rebuild) return
    expect(Object.keys(result.set).sort()).toEqual(['m:2026-11', 'm:2026-12', 'meta'])
    expect(JSON.parse(result.set['m:2026-11'])).toEqual([row('2026-11-29', '9')])
    expect(JSON.parse(result.set['m:2026-12'])).toEqual([row('2026-12-01', '3'), row('2026-12-02', '4')])
    expect(result.del).toEqual([])
    // 2026-11-30 came back empty inside the window: it is now an interior gap
    expect(result.meta).toEqual({ v: 1, refreshedAt: now, first: D('2026-10-15'), last: D('2026-12-02'),
      gaps: [[D('2026-10-16'), D('2026-11-29')], [D('2026-11-30'), D('2026-12-01')]] })
  })

  it('deletes a month the overlap emptied, and asks for a rebuild when the last rows vanish', () => {
    const fresh = [row('2026-11-29', '1'), row('2026-12-02', '4')]
    const ok = mergeRefresh(meta, monthsOf(touchedMonths(meta, ranges, fresh)), ranges, fresh, now)
    expect(ok.rebuild).toBe(false)
    // nothing left in November: the field is deleted, not written empty
    const emptied = mergeRefresh(meta, monthsOf(touchedMonths(meta, ranges, [row('2026-12-02')])), ranges,
      [row('2026-12-01'), row('2026-12-02')], now)
    expect(emptied.rebuild === false && emptied.del).toEqual(['m:2026-11'])
    // the stored last day re-read and gone, with no newer row: rebuild
    expect(mergeRefresh(meta, monthsOf(touchedMonths(meta, ranges, [])), ranges, [], now)).toEqual({ rebuild: true })
    const shrink = mergeRefresh(metaFor([row('2026-10-15'), row('2026-12-01')], now), { 'm:2026-12': [row('2026-12-01')] },
      [[D('2026-11-29'), OPEN_END]], [], now)
    expect(shrink).toEqual({ rebuild: true })
  })
})

// The core claim: appending day by day, with late, corrected and vanished
// points landing anywhere ingest can put them, ends with exactly what a
// from-scratch build of the final data would store.
describe('append-only refresh equals a from-scratch build', () => {
  // Deterministic PRNG so failures reproduce.
  const rng = (seed: number) => () => ((seed = (seed * 1103515245 + 12345) % 2 ** 31) / 2 ** 31)

  function simulate(seed: number) {
    const random = rng(seed)
    const start = D('2026-01-20')
    const table = new Map<string, Row>() // `${time}|${component}` -> row
    const components = ['a', 'b']
    const write = (time: number, component: string, value: string) => table.set(`${time}|${component}`, { time, component, value })
    const read = (ranges: [number, number][]) => [...table.values()]
      .filter(r => ranges.some(([from, to]) => r.time >= from && r.time < to))
      .sort((x, y) => x.time - y.time || x.component.localeCompare(y.component))

    let hash: Record<string, string> | undefined
    for (let day = 0; day < 120; day++) {
      const today = start + day * DAY
      const now = today + Math.floor(random() * DAY)
      // ingest: today's point, usually; sometimes it lands late
      if (random() < 0.85) for (const c of components) write(today, c, String(Math.floor(random() * 1000)))
      // a correction inside the overlap window
      if (random() < 0.3) write(today - DAY, 'a', String(Math.floor(random() * 1000)))
      // a corrected bucket that is now all-null (no row) inside the window
      if (random() < 0.1) table.delete(`${today - 2 * DAY}|b`)
      // a late fill of an old missing day anywhere in history. Ingest's
      // anti-join refills only days with no row at all; a day missing just
      // some components counts as computed and changes only by replay.
      if (random() < 0.2 && day > 10) {
        const old = start + Math.floor(random() * (day - 5)) * DAY
        if (components.every(c => !table.has(`${old}|${c}`))) for (const c of components) write(old, c, 'late')
      }
      // history before the first point appears (vault backfill from inception)
      if (day === 60) write(start - 40 * DAY, 'a', 'early')
      // the cron does not run every day
      if (random() < 0.15) continue

      const meta = hash && parseMeta(hash.meta)
      if (!meta) { hash = buildFields(read([[0, OPEN_END]]), now); continue }
      const ranges = refreshRanges(meta, now)
      if (coversAll(ranges)) { hash = buildFields(read([[0, OPEN_END]]), now); continue }
      const fresh = read(ranges)
      const fields = touchedMonths(meta, ranges, fresh)
      const months = Object.fromEntries(fields.map(f => [f, hash![f] ? JSON.parse(hash![f]) : []]))
      const merged = mergeRefresh(meta, months, ranges, fresh, now)
      if (merged.rebuild) { hash = buildFields(read([[0, OPEN_END]]), now); continue }
      hash = { ...hash, ...merged.set }
      for (const f of merged.del) delete hash[f]
    }
    // Days changed after the last run can only be compared after one more run.
    const final = refreshRanges(parseMeta(hash!.meta)!, start + 121 * DAY)
    const fresh = read(final)
    const meta = parseMeta(hash!.meta)!
    const fields = touchedMonths(meta, final, fresh)
    const merged = mergeRefresh(meta, Object.fromEntries(fields.map(f => [f, hash![f] ? JSON.parse(hash![f]) : []])), final, fresh, 0)
    if (!merged.rebuild) { hash = { ...hash, ...merged.set }; for (const f of merged.del) delete hash[f] }
    return { appended: assembleRows(hash!), scratch: read([[0, OPEN_END]]) }
  }

  it.each(Array.from({ length: 25 }, (_, i) => i + 1))('seed %i', seed => {
    const { appended, scratch } = simulate(seed)
    expect(JSON.stringify(appended)).toBe(JSON.stringify(scratch))
  })
})
