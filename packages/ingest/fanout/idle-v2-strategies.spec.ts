import { expect } from 'chai'
import type { PoolClient } from 'pg'
import { toEventSelector } from 'viem'
import db from '../db'
import { findIdleV2Strategies } from './idle-v2-strategies'

describe('v2 idle strategy observations', () => {
  let client: PoolClient
  const strategy = '0x000000000000000000000000000000000000000a'
  const vault = '0x000000000000000000000000000000000000000b'
  const idle = async () => (await findIdleV2Strategies('6 hours', client)).has(`1:${strategy}`)

  beforeEach(async () => {
    client = await db.connect()
    await client.query('BEGIN')
    await client.query('CREATE TEMP TABLE snapshot (LIKE public.snapshot) ON COMMIT DROP')
    await client.query('CREATE TEMP TABLE evmlog (LIKE public.evmlog) ON COMMIT DROP')
    await client.query(`INSERT INTO snapshot (chain_id,address,snapshot,hook,block_number,block_time)
      VALUES (1,$1,$2,$3,100,now())`,
    [strategy, { estimatedTotalAssets: '0', vault }, { totalDebt: '0', idleV2StrategyBlock: '100' }])
  })

  afterEach(async () => {
    try { await client.query('ROLLBACK') } finally { client.release() }
  })

  it('requires both zero balances, a matching observation block, and a fresh timestamp', async () => {
    expect(await idle()).to.equal(true)
    for (const patch of [
      { snapshot: { estimatedTotalAssets: '1' }, hook: {} },
      { snapshot: {}, hook: { totalDebt: '1' } },
      { snapshot: {}, hook: { idleV2StrategyBlock: null } },
      { snapshot: {}, hook: { idleV2StrategyBlock: '99' } }
    ]) {
      await client.query('SAVEPOINT eligibility')
      await client.query('UPDATE snapshot SET snapshot = snapshot || $1::jsonb, hook = hook || $2::jsonb',
        [patch.snapshot, patch.hook])
      expect(await idle()).to.equal(false)
      await client.query('ROLLBACK TO SAVEPOINT eligibility')
    }
    await client.query('UPDATE snapshot SET block_time = now() - $1::interval', ['6 hours'])
    expect(await idle()).to.equal(false)
  })

  it('refreshes after newer indexed activity on the strategy or referring to it on its vault', async () => {
    const harvest = toEventSelector('event Harvested(uint256 profit, uint256 loss, uint256 debtPayment, uint256 debtOutstanding)')
    const migrated = toEventSelector('event StrategyMigrated(address indexed oldVersion, address indexed newVersion)')
    async function addLog(address: string, signature: string, args: object, block: number) {
      await client.query(`INSERT INTO evmlog
        (chain_id,address,event_name,signature,topics,args,block_number,log_index,transaction_hash,transaction_index)
        VALUES (1,$1,'fixture',$2,'{}',$3,$4,0,'0x',0)`, [address, signature, args, block])
    }
    await addLog(strategy, harvest, {}, 100)
    await addLog(vault, migrated, { newVersion: vault }, 101)
    expect(await idle()).to.equal(true)
    for (const arg of ['oldVersion', 'newVersion']) {
      await addLog(vault, migrated, { [arg]: strategy.toUpperCase() }, 101)
      expect(await idle()).to.equal(false)
      await client.query('DELETE FROM evmlog')
    }
    await addLog(strategy, harvest, {}, 101)
    expect(await idle()).to.equal(false)
  })
})
