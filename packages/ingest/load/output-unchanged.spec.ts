import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { getAddress } from 'viem'
import { endOfDay } from 'lib/dates'
import db from '../db'
import { upsertBatchOutput } from './index'

const ADDRESS = getAddress('0x00000000000000000000000000000000000000f2')
const STRATEGY = getAddress('0x00000000000000000000000000000000000000f3')
const CHAIN_ID = 1
const LABEL = 'unchanged-output-spec'

const now = () => BigInt(Math.floor(Date.now() / 1000))
const yesterday = () => now() - 86_400n

function row(component: string, value: number | null | undefined, blockNumber: bigint, blockTime = now(), address = ADDRESS) {
  const output: Record<string, unknown> = { chainId: CHAIN_ID, address, label: LABEL, component, blockNumber, blockTime }
  if (value !== undefined) output.value = value
  return output
}

async function read(component: string, blockTime = now(), address = ADDRESS) {
  const { rows } = await db.query(`
    SELECT value, block_number AS "blockNumber", xmin::text AS xmin
    FROM output
    WHERE chain_id = $1 AND address = $2 AND label = $3 AND component = $4
      AND series_time = to_timestamp($5::double precision)`,
  [CHAIN_ID, address, LABEL, component, Number(endOfDay(blockTime))])
  return rows[0] as { value: number | null, blockNumber: string, xmin: string } | undefined
}

describe('unchanged open-day output batches', () => {
  const clean = () => db.query('DELETE FROM output WHERE chain_id = $1 AND label = $2', [CHAIN_ID, LABEL])
  const previousFlag = process.env.OUTPUT_SKIP_UNCHANGED

  beforeEach(async () => {
    delete process.env.OUTPUT_SKIP_UNCHANGED
    await clean()
  })

  afterEach(async () => {
    if (previousFlag === undefined) delete process.env.OUTPUT_SKIP_UNCHANGED
    else process.env.OUTPUT_SKIP_UNCHANGED = previousFlag
    await clean()
  })

  it('does not rewrite the current day when no value changed', async () => {
    await upsertBatchOutput([row('net', 1.25, 100n), row('gross', 0.1, 100n), row('omitted', 7, 100n)])
    const before = await read('net')

    await upsertBatchOutput([row('net', 1.25, 200n), row('gross', 0.1, 200n), row('omitted', undefined, 200n)])

    const after = await read('net')
    expect(after?.blockNumber).toBe('100')
    expect(after?.xmin).toBe(before?.xmin)
    expect(Number((await read('omitted'))?.value)).toBe(7)
  })

  it('rewrites the whole current-day batch when any value changed', async () => {
    await upsertBatchOutput([row('net', 1.25, 100n), row('gross', 0.1, 100n)])

    await upsertBatchOutput([row('net', 1.25, 200n), row('gross', 0.2, 200n)])

    expect(await read('net')).toMatchObject({ blockNumber: '200' })
    expect(await read('gross')).toMatchObject({ blockNumber: '200', value: 0.2 })
  })

  it('advances every address in a batch together, so emissions keep one block_time', async () => {
    await upsertBatchOutput([row('netAPR', 0.05, 100n), row('netAPR', 0.04, 100n, now(), STRATEGY)])

    await upsertBatchOutput([row('netAPR', 0.05, 200n), row('netAPR', 0.03, 200n, now(), STRATEGY)])

    expect(await read('netAPR')).toMatchObject({ blockNumber: '200' })
    expect(await read('netAPR', now(), STRATEGY)).toMatchObject({ blockNumber: '200' })
  })

  it('distinguishes explicit NULL from a value and from an omitted value', async () => {
    await upsertBatchOutput([row('tvl', 5, 100n)])
    await upsertBatchOutput([row('tvl', null, 200n)])
    expect(await read('tvl')).toMatchObject({ blockNumber: '200', value: null })

    await upsertBatchOutput([row('tvl', null, 300n)])
    expect(await read('tvl')).toMatchObject({ blockNumber: '200', value: null })

    await upsertBatchOutput([row('tvl', undefined, 400n)])
    expect(await read('tvl')).toMatchObject({ blockNumber: '200', value: null })
  })

  it('writes new rows and keeps order for a repeated conflict key', async () => {
    await upsertBatchOutput([row('net', 1, 100n)])

    await upsertBatchOutput([row('net', 1, 200n), row('weeklyNet', 2, 200n)])
    expect(await read('net')).toMatchObject({ blockNumber: '200' })
    expect(await read('weeklyNet')).toMatchObject({ blockNumber: '200' })

    await upsertBatchOutput([row('net', 3, 300n), row('net', 1, 400n)])
    expect(await read('net')).toMatchObject({ blockNumber: '400', value: 1 })
  })

  it('ignores APY reference blocks that move with the observation block', async () => {
    const apy = (net: number, blockNumber: bigint) => [
      { ...row('net', net, blockNumber), label: 'apy-bwd-delta-pps' },
      { ...row('weeklyBlockNumber', Number(blockNumber) - 50, blockNumber), label: 'apy-bwd-delta-pps' }
    ]
    const readApy = async (component: string) => (await db.query(
      `SELECT value, block_number AS "blockNumber" FROM output
       WHERE chain_id = $1 AND address = $2 AND label = 'apy-bwd-delta-pps' AND component = $3`,
      [CHAIN_ID, ADDRESS, component])).rows[0]
    try {
      await upsertBatchOutput(apy(0.05, 100n))
      await upsertBatchOutput(apy(0.05, 200n))
      expect(await readApy('weeklyBlockNumber')).toMatchObject({ blockNumber: '100', value: 50 })

      await upsertBatchOutput(apy(0.06, 300n))
      expect(await readApy('weeklyBlockNumber')).toMatchObject({ blockNumber: '300', value: 250 })
      expect(await readApy('net')).toMatchObject({ blockNumber: '300', value: 0.06 })
    } finally {
      await db.query('DELETE FROM output WHERE chain_id = $1 AND address = $2 AND label = $3', [CHAIN_ID, ADDRESS, 'apy-bwd-delta-pps'])
    }
  })

  it('always rewrites a closed day, as replays and corrections do', async () => {
    await upsertBatchOutput([row('net', 1.25, 100n, yesterday())])
    await upsertBatchOutput([row('net', 1.25, 200n, yesterday())])
    expect(await read('net', yesterday())).toMatchObject({ blockNumber: '200' })
  })

  it('always writes when OUTPUT_SKIP_UNCHANGED=false', async () => {
    await upsertBatchOutput([row('net', 1.25, 100n)])
    process.env.OUTPUT_SKIP_UNCHANGED = 'false'
    await upsertBatchOutput([row('net', 1.25, 200n)])
    expect(await read('net')).toMatchObject({ blockNumber: '200' })
  })
})
