import { beforeEach, describe, expect, it, vi } from 'vitest'
import { Keyv } from 'keyv'
import { labels } from './labels'
import { getTimeseriesHistoryKey, getTimeseriesKey, getTimeseriesLatestKey } from './redis'

type DbRow = { chainId: number, address: string, label: string, component: string, value: string | null, time: number }

// In-memory stand-ins: an `output` table already bucketed by day, and a Redis
// holding strings (Keyv/legacy/latest) and hashes (append-only history).
const state = vi.hoisted(() => ({
  strings: new Map<string, string>(),
  hashes: new Map<string, Map<string, string>>(),
  output: [] as DbRow[],
  calls: { full: [] as string[], ranges: [] as Array<{ series: string, ranges: [number, number][] }>, hSet: [] as Array<{ key: string, fields: string[] }> },
  failWrite: false,
  vaults: [] as Array<{ chainId: number, address: string }>,
  pool: {},
}))

const seriesId = (chainId: number, address: string, label: string) => `${chainId}:${address.toLowerCase()}:${label}`
const select = (chainId: number, address: string, label: string, ranges: [number, number][]) => state.output
  .filter(r => r.chainId === chainId && r.address.toLowerCase() === address.toLowerCase() && r.label === label
    && ranges.some(([from, to]) => r.time >= from && r.time < to))
  // SQL orders by time only; reverse components to prove callers do not rely on it
  .sort((a, b) => a.time - b.time || b.component.localeCompare(a.component))
  .map(r => ({ component: r.component, value: r.value, time: BigInt(r.time) })) // pg's column order

vi.mock('./db', () => ({
  getVaults: async () => state.vaults,
  getTranches: async () => state.vaults,
  getTrancheControllers: async () => state.vaults,
  getFullTimeseries: async (chainId: number, address: string, label: string) => {
    state.calls.full.push(seriesId(chainId, address, label))
    return select(chainId, address, label, [[0, Number.MAX_SAFE_INTEGER]])
  },
  getTimeseriesRanges: async (chainId: number, address: string, label: string, ranges: [number, number][]) => {
    state.calls.ranges.push({ series: seriesId(chainId, address, label), ranges })
    return select(chainId, address, label, ranges)
  },
}))
vi.mock('../../db/cron', () => ({ cronDb: state.pool }))

const fakeRedis = {
  get: async (key: string) => state.strings.get(key) ?? null,
  hGet: async (key: string, field: string) => state.hashes.get(key)?.get(field),
  hmGet: async (key: string, fields: string[]) => fields.map(f => state.hashes.get(key)?.get(f) ?? null),
  hGetAll: async (key: string) => Object.fromEntries(state.hashes.get(key) ?? []),
  hSet: async (key: string, fields: Record<string, string>) => {
    if (state.failWrite) throw new Error('Redis write failed')
    state.calls.hSet.push({ key, fields: Object.keys(fields) })
    const hash = state.hashes.get(key) ?? new Map()
    for (const [f, v] of Object.entries(fields)) hash.set(f, v)
    state.hashes.set(key, hash)
    return Object.keys(fields).length
  },
  del: async (keys: string[]) => keys.filter(k => state.strings.delete(k) || state.hashes.delete(k)).length,
  multi() {
    const ops: Array<() => Promise<unknown>> = []
    const tx = {
      del: (key: string) => { ops.push(async () => { state.hashes.delete(key) }); return tx },
      hSet: (key: string, fields: Record<string, string>) => { ops.push(() => fakeRedis.hSet(key, fields)); return tx },
      hDel: (key: string, fields: string[]) => { ops.push(async () => { for (const f of fields) state.hashes.get(key)?.delete(f) }); return tx },
      exec: async () => {
        // all-or-nothing, like MULTI/EXEC
        if (state.failWrite) throw new Error('Redis write failed')
        for (const op of ops) await op()
      },
    }
    return tx
  },
}

vi.mock('../cache', () => {
  const keyv = new Keyv({ store: state.strings, useKeyPrefix: false })
  return {
    getKeyvClient: () => ({ get: (key: string) => keyv.get(key) }),
    lastRefreshHeaders: async () => ({}),
    cacheClient: async () => fakeRedis,
  }
})

import { refreshHistorical } from './refresh-historical'
import { parseArgs } from './refresh-historical-args'
import { GET } from './[segment]/[chainId]/[address]/route'

const DAY = 86400
const D = (iso: string) => Date.parse(`${iso}T00:00:00Z`) / 1000
const address = '0x1111111111111111111111111111111111111111'
const other = '0x2222222222222222222222222222222222222222'

const readResponse = async (segment: string, components = '', at = address) => {
  const response = await GET(new Request(`http://localhost/api/rest/timeseries/${segment}/1/${at}${components}`) as never,
    { params: Promise.resolve({ segment, chainId: '1', address: at }) })
  expect(response.status).toBe(200)
  return await response.text()
}
const put = (time: number, value: string | null, component = 'tvl', label = 'tvl-c', at = address) => {
  state.output = state.output.filter(r => !(r.time === time && r.component === component && r.label === label && r.address === at))
  if (value !== null) state.output.push({ chainId: 1, address: at, label, component, value, time })
}
const history = (label = 'tvl-c', at = address) => state.hashes.get(getTimeseriesHistoryKey(label, 1, at))
const fieldsWritten = (label = 'tvl-c', at = address) => state.calls.hSet
  .filter(c => c.key === getTimeseriesHistoryKey(label, 1, at)).flatMap(c => c.fields).sort()
const resetCalls = () => { state.calls.full = []; state.calls.ranges = []; state.calls.hSet = [] }
const quiet = () => vi.spyOn(console, 'info').mockImplementation(() => {})

describe('append-only historical timeseries', () => {
  beforeEach(() => {
    vi.restoreAllMocks()
    state.strings.clear()
    state.hashes.clear()
    state.output = []
    state.failWrite = false
    state.vaults = [{ chainId: 1, address }]
    resetCalls()
    quiet()
  })

  it('first build reads full history once, then appends only the recent window', async () => {
    for (let t = D('2025-01-01'); t <= D('2026-11-30'); t += DAY) put(t, String(t))
    await refreshHistorical({ now: D('2026-11-30') + 7200 })
    expect(state.calls.full).toHaveLength(labels.length)
    expect(state.calls.ranges).toEqual([])
    expect(history()!.size).toBe(23 + 1) // 23 months + meta

    resetCalls()
    put(D('2026-12-01'), 'new')
    await refreshHistorical({ now: D('2026-12-01') + 7200 })
    expect(state.calls.full).toEqual([])
    const read = state.calls.ranges.find(c => c.series.endsWith(':tvl-c'))!
    expect(read.ranges).toEqual([[0, D('2025-01-01')], [D('2026-11-28'), 32503680000]])
    // old months were neither re-read from Postgres nor rewritten
    expect(fieldsWritten()).toEqual(['m:2026-12', 'meta'])
    const rows = JSON.parse(await readResponse('tvl'))
    expect(rows).toHaveLength(699 + 1)
    expect(rows.at(-1)).toEqual({ component: 'tvl', value: 'new', time: D('2026-12-01') })
  })

  it('lands late and corrected points inside the overlap and drops buckets that became empty', async () => {
    for (const day of ['2026-11-25', '2026-11-26', '2026-11-27', '2026-11-28', '2026-11-29']) put(D(day), '1')
    await refreshHistorical({ now: D('2026-11-29') + 60 })
    put(D('2026-11-28'), 'corrected')
    put(D('2026-11-27'), null) // all-null now: SQL no longer returns it
    put(D('2026-11-30'), '2')
    resetCalls()
    await refreshHistorical({ now: D('2026-11-30') + 60 })
    expect(JSON.parse(await readResponse('tvl')).map((r: { value: string }) => r.value)).toEqual(['1', '1', 'corrected', '1', '2'])
    expect(JSON.parse(history()!.get('meta')!).gaps).toEqual([[D('2026-11-27'), D('2026-11-28')]])
  })

  it('picks up a gap that ingest fills late, rewriting only that month', async () => {
    for (const day of ['2026-06-01', '2026-06-03', '2026-11-29', '2026-11-30']) put(D(day), '1')
    await refreshHistorical({ now: D('2026-11-30') + 60 })
    expect(JSON.parse(history()!.get('meta')!).gaps).toEqual([[D('2026-06-02'), D('2026-06-03')], [D('2026-06-04'), D('2026-11-29')]])
    put(D('2026-06-02'), 'late')
    resetCalls()
    await refreshHistorical({ now: D('2026-12-01') + 60 })
    expect(fieldsWritten()).toEqual(['m:2026-06', 'meta'])
    expect(JSON.parse(await readResponse('tvl')).map((r: { value: string }) => r.value)).toEqual(['1', 'late', '1', '1', '1'])
    expect(JSON.parse(history()!.get('meta')!).gaps).toEqual([[D('2026-06-04'), D('2026-11-29')]])
  })

  it('catches up a series whose last stored day is older than the window (unfinished backfill)', async () => {
    for (let t = D('2026-01-01'); t <= D('2026-01-10'); t += DAY) put(t, 'early')
    await refreshHistorical({ now: D('2026-11-30') + 60 })
    for (let t = D('2026-01-11'); t <= D('2026-12-01'); t += DAY) put(t, 'backfilled')
    await refreshHistorical({ now: D('2026-12-01') + 60 })
    expect(JSON.parse(await readResponse('tvl'))).toHaveLength(335)
    expect(JSON.parse(history()!.get('meta')!).gaps).toEqual([])
  })

  it('rebuilds only the series whose key is missing', async () => {
    state.vaults = [{ chainId: 1, address }, { chainId: 1, address: other }]
    for (const at of [address, other]) { put(D('2026-10-01'), '0', 'tvl', 'tvl-c', at); put(D('2026-11-29'), '1', 'tvl', 'tvl-c', at) }
    await refreshHistorical({ now: D('2026-11-30') })
    state.hashes.delete(getTimeseriesHistoryKey('tvl-c', 1, other))
    resetCalls()
    await refreshHistorical({ now: D('2026-12-01') })
    expect(state.calls.full).toEqual([`1:${other}:tvl-c`])
    expect(JSON.parse(await readResponse('tvl', '', other)).map((r: { value: string }) => r.value)).toEqual(['0', '1'])
  })

  it('treats an empty series as unbuilt history and picks up its backfill in full', async () => {
    await refreshHistorical({ now: D('2026-11-30') })
    expect(JSON.parse(history()!.get('meta')!)).toMatchObject({ first: null, last: null })
    for (let t = D('2025-01-01'); t <= D('2025-01-05'); t += DAY) put(t, '1')
    await refreshHistorical({ now: D('2026-12-01') })
    expect(JSON.parse(await readResponse('tvl'))).toHaveLength(5)
  })

  it('migrates a legacy blob without reading full history, serving what the legacy job would', async () => {
    for (let t = D('2024-01-01'); t <= D('2026-11-30'); t += DAY) {
      put(t, `${t}.50`, 'tvl'); put(t, '1.0', 'priceUsd')
    }
    // A legacy blob as the old daily job left it: rows in either key order.
    const refreshedAt = D('2026-11-29') + 60
    const legacyRows = select(1, address, 'tvl-c', [[0, D('2026-11-30')]])
      .map(r => r.time < BigInt(D('2026-11-27'))
        ? { time: Number(r.time), component: r.component, value: r.value }
        : { component: r.component, value: r.value, time: Number(r.time) })
      .sort((a, b) => a.time - b.time || a.component.localeCompare(b.component))
    const legacyBlob = JSON.stringify({ value: legacyRows, refreshedAt, reconciledAt: refreshedAt })
    state.strings.set(getTimeseriesLatestKey('tvl-c', 1, address), JSON.stringify({ value: [{ time: D('2026-11-30'), component: 'tvl', value: 'latest' }] }))
    const now = D('2026-11-30') + 3600

    // What the removed legacy job (mergeHistorical) would have stored at `now`:
    // zod-parsed older rows ({time, component, value}) plus the re-read window.
    const since = D('2026-11-29') - 2 * DAY
    const legacyNext = [
      ...legacyRows.filter(r => r.time < since).map(r => ({ time: r.time, component: r.component, value: r.value })),
      ...select(1, address, 'tvl-c', [[since, Number.MAX_SAFE_INTEGER]]).map(r => ({ ...r, time: Number(r.time) })),
    ].sort((a, b) => a.time - b.time || a.component.localeCompare(b.component))
    state.strings.set(getTimeseriesKey('tvl-c', 1, address), JSON.stringify({ value: legacyNext, refreshedAt: now, reconciledAt: refreshedAt }))
    const expected = await readResponse('tvl', '?components=tvl&components=priceUsd')
    state.strings.set(getTimeseriesKey('tvl-c', 1, address), legacyBlob)

    await refreshHistorical({ now, label: 'tvl-c' })
    expect(state.calls.full).toEqual([])
    expect(history()?.has('meta')).toBe(true)
    const migrated = await readResponse('tvl', '?components=tvl&components=priceUsd')
    // Same rows, same order, same values; every row now in the one served key order.
    expect(JSON.parse(migrated)).toEqual(JSON.parse(expected))
    expect(migrated).toBe(JSON.stringify(JSON.parse(expected).map((r: Record<string, unknown>) => ({ time: r.time, component: r.component, value: r.value }))))
    // the legacy blob is kept until deleted by hand (rollback safety)
    expect(state.strings.get(getTimeseriesKey('tvl-c', 1, address))).toBe(legacyBlob)
  })

  it('keeps the response shape for every segment: value strings, keys, null filtering, latest overlay', async () => {
    for (const { label, segment, defaultComponent } of labels) {
      put(D('2026-11-01'), '12345678901234567890.1234567890', defaultComponent, label)
      put(D('2026-11-02'), '0', 'extra-component', label)
      await refreshHistorical({ now: D('2026-11-03'), label })
      const rows = JSON.parse(await readResponse(segment))
      expect(rows).toEqual([{ component: defaultComponent, value: '12345678901234567890.1234567890', time: D('2026-11-01') }])
      state.strings.set(getTimeseriesLatestKey(label, 1, address), JSON.stringify({ value: [{ time: D('2026-11-01'), component: defaultComponent, value: null }] }))
      expect(JSON.parse(await readResponse(segment))).toEqual([])
    }
  })

  it('stops starting first builds after the deadline but still appends stored series', async () => {
    state.vaults = [{ chainId: 1, address }, { chainId: 1, address: other }]
    put(D('2026-10-01'), '0')
    put(D('2026-11-29'), '1')
    await refreshHistorical({ now: D('2026-11-30'), chainId: 1, address })
    put(D('2026-11-30'), '2')
    resetCalls()
    const info = vi.spyOn(console, 'info').mockImplementation(() => {})
    await refreshHistorical({ now: D('2026-12-01'), deadline: Date.now() - 1 })
    expect(state.calls.full).toEqual([])
    expect(history(undefined, other)).toBeUndefined()
    expect(JSON.parse(await readResponse('tvl'))).toHaveLength(3)
    expect(info).toHaveBeenCalledWith('timeseries-refresh-historical', expect.objectContaining({ appended: labels.length, deferred: labels.length }))
  })

  it('repairs by hand: --rebuild replaces old history, --since re-reads from a date, filters narrow it', async () => {
    put(D('2026-01-01'), 'old')
    put(D('2026-11-29'), '1')
    await refreshHistorical({ now: D('2026-11-30') })
    put(D('2026-01-01'), 'replayed') // a replay rewrote an old point
    await refreshHistorical({ now: D('2026-12-01') })
    expect(JSON.parse(await readResponse('tvl'))[0].value).toBe('old') // appends never touch it

    await refreshHistorical({ now: D('2026-12-01'), since: D('2025-12-31'), label: 'pps' })
    expect(JSON.parse(await readResponse('tvl'))[0].value).toBe('old') // filtered out
    await refreshHistorical({ now: D('2026-12-01'), since: D('2025-12-31'), label: 'tvl-c' })
    expect(JSON.parse(await readResponse('tvl'))[0].value).toBe('replayed')

    put(D('2026-01-01'), 'again')
    resetCalls()
    await refreshHistorical({ now: D('2026-12-01'), rebuild: true, label: 'tvl-c' })
    expect(state.calls.full).toEqual([`1:${address}:tvl-c`])
    expect(JSON.parse(await readResponse('tvl'))[0].value).toBe('again')
  })

  it('rebuilds a series whose newest rows vanished (replay or delete)', async () => {
    for (const day of ['2026-10-01', '2026-11-28', '2026-11-29']) put(D(day), '1')
    await refreshHistorical({ now: D('2026-11-29') + 60 })
    put(D('2026-11-28'), null)
    put(D('2026-11-29'), null)
    resetCalls()
    await refreshHistorical({ now: D('2026-11-30') + 60, label: 'tvl-c' })
    expect(state.calls.full).toEqual([`1:${address}:tvl-c`])
    expect(JSON.parse(await readResponse('tvl'))).toEqual([{ component: 'tvl', value: '1', time: D('2026-10-01') }])
  })

  it('settles the batch and reports completed work when a Redis write fails', async () => {
    put(D('2026-11-29'), '1')
    state.failWrite = true
    const info = vi.spyOn(console, 'info').mockImplementation(() => {})
    await expect(refreshHistorical({ now: D('2026-11-30') })).rejects.toThrow('Redis write failed')
    expect(state.calls.full).toHaveLength(labels.length)
    expect(info).toHaveBeenCalledWith('timeseries-refresh-historical', expect.objectContaining({ series: 0 }))
    expect(state.hashes.size).toBe(0)
  })

  it('falls back to the legacy blob only while no hash exists', async () => {
    state.strings.set(getTimeseriesKey('tvl-c', 1, address), JSON.stringify({ value: [{ time: 1, component: 'tvl', value: 'legacy' }], refreshedAt: 1, reconciledAt: 1 }))
    expect(JSON.parse(await readResponse('tvl'))).toEqual([{ time: 1, component: 'tvl', value: 'legacy' }])
    state.hashes.set(getTimeseriesHistoryKey('tvl-c', 1, address), new Map([
      ['meta', JSON.stringify({ v: 1, refreshedAt: 2, first: 0, last: 0, gaps: [] })],
      ['m:1970-01', JSON.stringify([{ component: 'tvl', value: 'hash', time: 1 }])],
    ]))
    expect(JSON.parse(await readResponse('tvl'))).toEqual([{ component: 'tvl', value: 'hash', time: 1 }])
  })

  it('deletes legacy blobs by hand, only for migrated series', async () => {
    const { deleteLegacyHistory } = await import('./refresh-historical')
    state.vaults = [{ chainId: 1, address }, { chainId: 1, address: other }]
    for (const at of [address, other]) state.strings.set(getTimeseriesKey('tvl-c', 1, at), JSON.stringify({ value: [], refreshedAt: 1, reconciledAt: 1 }))
    await refreshHistorical({ now: D('2026-11-30'), address })
    await deleteLegacyHistory()
    expect(state.strings.has(getTimeseriesKey('tvl-c', 1, address))).toBe(false)
    expect(state.strings.has(getTimeseriesKey('tvl-c', 1, other))).toBe(true)
  })
})

describe('refresh-historical CLI arguments', () => {
  it('parses repair options and keeps the legacy env switch', () => {
    expect(parseArgs([], {})).toEqual({ options: { rebuild: false }, deleteLegacy: false })
    expect(parseArgs(['--rebuild'], {}).options.rebuild).toBe(true)
    expect(parseArgs([], { TIMESERIES_HISTORICAL_FULL_REFRESH: 'true' }).options.rebuild).toBe(true)
    expect(parseArgs(['--since=2026-11-01', '--chain=1', `--address=${address}`, '--label=tvl-c'], {}).options)
      .toEqual({ rebuild: false, since: D('2026-11-01'), chainId: 1, address, label: 'tvl-c' })
    expect(parseArgs(['--delete-legacy'], {}).deleteLegacy).toBe(true)
    expect(() => parseArgs(['--since=yesterday'], {})).toThrow()
    expect(() => parseArgs(['--full'], {})).toThrow('unknown argument --full')
  })
})

