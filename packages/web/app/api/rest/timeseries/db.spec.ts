import { strict as assert } from 'node:assert'
import { beforeEach, describe, it, vi } from 'vitest'

const query = vi.fn()

vi.mock('../../db', () => ({
  default: { query }
}))

const ADDRESS = '0x1111111111111111111111111111111111111111'

// COALESCE(AVG(...), 0) reads an all-null 1-day bucket (price service outage) as 0.
// HAVING COUNT(value) > 0 is the only thing excluding those buckets — pin it.
describe('rest timeseries queries', () => {
  beforeEach(() => {
    query.mockReset()
    query.mockResolvedValue({ rows: [] })
  })

  it('getFullTimeseries excludes all-null buckets', async () => {
    const { getFullTimeseries } = await import('./db')
    await getFullTimeseries(1, ADDRESS, 'tvl')

    const sql = query.mock.calls[0][0] as string
    assert.equal(sql.includes('HAVING COUNT(value) > 0'), true)
  })

  it('getTimeseriesRanges reads one plain range per UNION ALL branch, excluding all-null buckets', async () => {
    const { getTimeseriesRanges } = await import('./db')
    query.mockImplementation(async (_sql: string, params: unknown[]) => ({ rows: [{ time: BigInt(params[3] as number) }] }))
    const ranges = Array.from({ length: 51 }, (_, i): [number, number] => [i * 86400, (i + 1) * 86400])
    const rows = await getTimeseriesRanges(1, ADDRESS, 'tvl', ranges)

    assert.equal(query.mock.calls.length, 2) // 50 ranges per statement
    const [sql, params] = query.mock.calls[0] as [string, unknown[]]
    assert.equal(sql.split('UNION ALL').length, 50)
    assert.equal(sql.split('HAVING COUNT(value) > 0').length, 51)
    assert.deepEqual(params.slice(0, 7), [1, ADDRESS, 'tvl', 0, 86400, 86400, 172800])
    assert.deepEqual(query.mock.calls[1][1], [1, ADDRESS, 'tvl', 50 * 86400, 51 * 86400])
    assert.equal(rows.length, 2)
    assert.equal((await getTimeseriesRanges(1, ADDRESS, 'tvl', [])).length, 0)
  })

  it('getRecentTimeseries excludes all-null buckets', async () => {
    const { getRecentTimeseries } = await import('./db')
    await getRecentTimeseries(1, ADDRESS, 'tvl')

    const sql = query.mock.calls[0][0] as string
    assert.equal(sql.includes('HAVING COUNT(value) > 0'), true)
  })
})
