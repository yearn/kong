import { toEventSelector } from 'viem'
import type { PoolClient } from 'pg'
import strategyAbi from '../abis/yearn/2/strategy/abi'
import vaultAbi from '../abis/yearn/2/vault/abi'
import db from '../db'

const strategyEvents = strategyAbi.filter(item => item.type === 'event').map(event => toEventSelector(event))
const strategyArgs = new Set(['strategy', 'oldVersion', 'newVersion'])
const parentEvents = vaultAbi.filter(item => item.type === 'event')
  .filter(event => event.inputs.some(input => strategyArgs.has(input.name)))
  .map(event => toEventSelector(event))

export async function findIdleV2Strategies(refreshInterval: string, client?: PoolClient): Promise<Set<string>> {
  // The block marker belongs to the v2 strategy hook. Another ABI can update the
  // same snapshot row, but its block_time must never extend this observation.
  // Seek by chain/address/signature/block using the evmlog primary key.
  const result = await (client ?? db).query<{ chain_id: number, address: string }>(`
    SELECT s.chain_id, s.address FROM snapshot s
    WHERE s.hook->>'idleV2StrategyBlock' = s.block_number::text
      AND s.block_time > now() - $1::interval
      AND s.hook->>'totalDebt' = '0'
      AND s.snapshot->>'estimatedTotalAssets' = '0'
      AND NOT EXISTS (
        SELECT 1 FROM evmlog e
        WHERE e.chain_id = s.chain_id AND e.address = s.address
          AND e.signature = ANY($2::text[]) AND e.block_number > s.block_number
      )
      AND NOT EXISTS (
        SELECT 1 FROM evmlog e
        WHERE e.chain_id = s.chain_id AND e.address = s.snapshot->>'vault'
          AND e.signature = ANY($3::text[]) AND e.block_number > s.block_number
          AND lower(s.address) IN (lower(e.args->>'strategy'), lower(e.args->>'oldVersion'), lower(e.args->>'newVersion'))
      )
  `, [refreshInterval, strategyEvents, parentEvents])
  return new Set(result.rows.map(row => `${row.chain_id}:${row.address}`))
}
