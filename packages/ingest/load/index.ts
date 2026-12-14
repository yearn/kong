import { createHash } from 'node:crypto'
import { z } from 'zod'
import { mq, strider, types } from 'lib'
import db, { getTravelledStrides, invalidateSparkline, toUpsertSql, upsertThingDefaults, upsertSnapshotData } from '../db'
import { Processor } from 'lib/processor'
import { reportRetiredJob } from '../retired-jobs'
import { PoolClient } from 'pg'
import { Output, OutputSchema, SnapshotSchema, ThingSchema, zhexstring } from 'lib/types'
import { Worker } from 'bullmq'
import { endOfDay } from 'lib/dates'

export default class Load implements Processor {
  worker: Worker | undefined

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  handlers: Record<string, (data: any) => Promise<any>> = {
    [mq.job.load.block.name]: async data =>
      await upsert(data, 'latest_block', 'chain_id',
        'WHERE latest_block.block_number < EXCLUDED.block_number'
      ),

    [mq.job.load.monitor.name]: async data =>
      await upsert({ singleton: true, latest: data }, 'monitor', 'singleton'),

    [mq.job.load.evmlog.name]: async data =>
      await upsertEvmLog(data),

    [mq.job.load.snapshot.name]: async data =>
      await upsertSnapshot(data),

    [mq.job.load.thing.name]: async data =>
      await upsertThing(data),

    [mq.job.load.output.name]: async data =>
      await upsertBatchOutput(data.batch === undefined ? [data] : data.batch)
  }

  async up() {
    this.worker = mq.worker(mq.q.load, async job => {
      const label = `📀 ${job.name} ${job.id}`
      const handler = Object.prototype.hasOwnProperty.call(this.handlers, job.name) ? this.handlers[job.name] : undefined
      if (!handler) {
        if (job.name === 'price') {
          reportRetiredJob('load', job.name)
          return
        }
        throw new Error(`unknown load job ${job.name}`)
      }
      console.time(label)
      await handler(job.data)
      console.timeEnd(label)
    })
  }

  async down() {
    await this.worker?.close()
  }
}

export async function upsertEvmLog(data: object) {
  const { chainId, address, from, to, batch } = z.object({
    chainId: z.number(),
    address: zhexstring,
    from: z.bigint({ coerce: true }),
    to: z.bigint({ coerce: true }),
    batch: z.array(types.EvmLogSchema)
  }).parse(data)

  const client = await db.connect()
  try {
    await client.query('BEGIN')
    await upsertBatch(batch, 'evmlog', 'chain_id, address, signature, block_number, log_index, transaction_hash', undefined, client)

    // FOR UPDATE cannot lock a missing row. Seed it inside this transaction so
    // concurrent first loads wait before reading and merging completed ranges.
    await client.query(`
      INSERT INTO evmlog_strides(chain_id, address, strides)
      VALUES ($1, $2, '[]')
      ON CONFLICT (chain_id, address) DO NOTHING`, [chainId, address])
    const current = await getTravelledStrides(chainId, address, client)
    const next = strider.add({ from, to }, current)
    await client.query(`
      INSERT INTO evmlog_strides(chain_id, address, strides)
      VALUES ($1, $2, $3)
      ON CONFLICT (chain_id, address)
      DO UPDATE SET strides = $3`,
    [chainId, address, JSON.stringify(next)]
    )

    await client.query('COMMIT')
  } catch(error) {
    await client.query('ROLLBACK')
    throw error

  } finally {
    client.release()
  }
}


export async function upsertSnapshot(data: object) {
  await upsertSnapshotData(SnapshotSchema.parse(data))
}

export async function upsertThing(data: object) {
  const thing = ThingSchema.parse(data)
  await upsertThingDefaults(thing)
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export async function upsertBatchOutput(batch: any[]) {
  const outputs = OutputSchema.array().parse(batch).map(({ seriesTime, ...output }) => {
    // Old load jobs contain no seriesTime and continue to derive coverage from
    // the actual block timestamp. New historical rows can retain their requested
    // day without changing that actual timestamp.
    const series_time = endOfDay(seriesTime ?? output.blockTime)
    if (series_time < output.blockTime) {
      throw new Error(`seriesTime precedes actual blockTime for ${output.label}`)
    }
    return { ...output, series_time }
  })
  if (await isUnchangedOpenDayBatch(outputs)) return
  const usePreparedStatements = process.env.OUTPUT_PREPARED_STATEMENTS === 'true'
  await upsertBatch(
    outputs,
    'output',
    'chain_id, address, label, component, series_time',
    undefined,
    undefined,
    usePreparedStatements ? outputPreparedStatementName : undefined
  )
  for (const output of outputs) {
    invalidateSparkline(output.chainId, output.address, output.label, output.blockTime)
  }
}

// Fanout re-extracts the open day every cycle (~96 a day), rewriting every row
// of that day; measured on production, about half of those rows change no value.
// Skip a batch only when it would change no value:
// - Open day only. Closed days, replays and corrections always write, so a
//   recomputed past day still records its new block.
// - The whole batch or nothing. Readers (helpers/apy-apr.ts, lib/estimated-apr.ts)
//   join components, and a vault's strategy rows, on one shared block_time, so
//   advancing part of a batch would split an emission.
// - An unchanged batch keeps its stored block_number and block_time: the block
//   where that value was first observed today. The stored row stays a true
//   observation, and the next real change rewrites the whole batch with its block.
// - Omitted values never count as changes; explicit NULL compares with IS NOT
//   DISTINCT FROM; any new row or repeated conflict key writes.
// - APY reference blocks (block_number minus a week or a month) move with the
//   observation block, like block_number itself, so they are not compared.
// Set OUTPUT_SKIP_UNCHANGED=false to always write.
type LoadedOutput = Output & { series_time: bigint }

const referenceBlockComponents: Record<string, Set<string>> = {
  'apy-bwd-delta-pps': new Set(['weeklyBlockNumber', 'monthlyBlockNumber'])
}

function comparesValue(output: LoadedOutput) {
  if (!Object.prototype.hasOwnProperty.call(output, 'value')) return false
  return !referenceBlockComponents[output.label]?.has(output.component ?? '')
}

export async function isUnchangedOpenDayBatch(outputs: LoadedOutput[]) {
  if (process.env.OUTPUT_SKIP_UNCHANGED === 'false') return false
  if (outputs.length === 0) return false

  const openDay = endOfDay(BigInt(Math.floor(Date.now() / 1000)))
  if (outputs.some(output => output.series_time !== openDay)) return false

  const keys = new Set(outputs.map(({ chainId, address, label, component }) =>
    JSON.stringify([chainId, address, label, component ?? null])
  ))
  if (keys.size !== outputs.length) return false

  const { rows } = await db.query(`
    SELECT count(*)::int AS unchanged
    FROM unnest($1::int4[], $2::text[], $3::text[], $4::text[], $5::text[], $6::bool[])
      AS v(chain_id, address, label, component, value, compare_value)
    JOIN output o
      ON o.chain_id = v.chain_id AND o.address = v.address
      AND o.label = v.label AND o.component = v.component
    WHERE o.series_time = to_timestamp($7::double precision)
      AND (NOT v.compare_value OR o.value IS NOT DISTINCT FROM v.value::numeric)`,
  [
    outputs.map(output => output.chainId),
    outputs.map(output => output.address),
    outputs.map(output => output.label),
    outputs.map(output => output.component ?? null),
    // Same text node-postgres sends for the upsert; undefined writes NULL.
    outputs.map(output => output.value == null ? null : String(output.value)),
    outputs.map(comparesValue),
    Number(openDay)
  ])
  return rows[0].unchanged === outputs.length
}

// Keep output statement names bounded and derived from the complete SQL text so
// column order and omitted optional fields cannot share a prepared statement.
const preparedStatementNames = new Map<string, string>()

function outputPreparedStatementName(sql: string) {
  let name = preparedStatementNames.get(sql)
  if (!name) {
    name = `kong_output_${createHash('sha256').update(sql).digest('hex').slice(0, 48)}`
    preparedStatementNames.set(sql, name)
  }
  return name
}

export async function upsert(data: object, table: string, pk: string, where?: string, _client?: PoolClient) {
  await (_client ?? db).query(
    toUpsertSql(table, pk, data, where),
    Object.values(data)
  )
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export async function upsertBatch(
  batch: any[],
  table: string,
  pk: string,
  where?: string,
  _client?: PoolClient,
  preparedStatementName?: (sql: string) => string
) {
  const client = _client ?? await db.connect()
  try {
    if(!_client) await client.query('BEGIN')
    for(const object of batch) {
      const sql = toUpsertSql(table, pk, object, where)
      const values = Object.values(object)
      if (preparedStatementName) {
        await client.query({ name: preparedStatementName(sql), text: sql, values })
      } else {
        await client.query(sql, values)
      }
    }
    if(!_client) await client.query('COMMIT')
  } catch (error) {
    if(!_client) await client.query('ROLLBACK')
    throw error
  } finally {
    if(!_client) client.release()
  }
}
