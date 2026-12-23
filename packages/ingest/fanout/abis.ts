import { abisConfig, chains, mq, sentry } from 'lib'
import { Thing } from 'lib/types'
import { getAddress } from 'viem'
import * as things from '../things'
import { getVaultMetas } from '../abis/yearn/lib/meta'
import db from '../db'
import { clearNegativePriceCache } from '../prices'
import { clearNegativeAprOracleCache } from '../abis/yearn/3/vault/timeseries/apr-oracle/hook'
import WebhookCollector from './webhooks'
import { findIdleV2Strategies } from './idle-v2-strategies'
import { findBusyMatch } from './isBusy'

const DUST_REFRESH = '6 hours'

async function findFreshDust(): Promise<Set<string>> {
  const result = await db.query(`
  SELECT chain_id, address FROM snapshot
  WHERE (hook->'tvl'->>'close')::numeric < $1
    AND block_time > now() - $2::interval`,
  [Number(process.env.MIN_TVL_USD ?? 100), DUST_REFRESH])
  return new Set(result.rows.map(row => `${row.chain_id}:${row.address}`))
}

const toKey = (chainId: number, address: string) => `${chainId}:${address.toLowerCase()}`

async function findStrategies(vaults: Set<string>): Promise<Set<string>> {
  const result = await db.query<{ chain_id: number, address: string, strategies: string[] | null }>(`
  SELECT chain_id, address, hook->'strategies' AS strategies FROM snapshot
  WHERE (chain_id, address) IN (SELECT chain_id, address FROM thing WHERE label = 'vault')`)
  return new Set(result.rows
    .filter(row => vaults.has(toKey(row.chain_id, row.address)))
    .flatMap(row => (row.strategies ?? []).map(strategy => toKey(row.chain_id, strategy))))
}

async function activeYearnVaults(vaults: Thing[]): Promise<Thing[]> {
  const chainIds = [...new Set(vaults.map(vault => vault.chainId))]
  const metas = new Map(await Promise.all(
    chainIds.map(async chainId => [chainId, await getVaultMetas(chainId)] as const)
  ))
  return vaults.filter(vault => {
    if (String(vault.defaults.yearn) !== 'true' && vault.defaults.origin !== 'yearn') return false
    const meta = metas.get(vault.chainId)?.[getAddress(vault.address)]
    return !meta?.isRetired && !meta?.isHidden
  })
}

export default class AbisFanout {
  async fanout(data: object) {
    const match = await findBusyMatch()
    if (match) {
      console.error(`🚨 ABI_FANOUT_SKIPPED_BUSY: previous ingestion work is still active or queued, queue=${match.queue} job=${match.jobName} status=${match.status}`)
      sentry.captureMessage('ABI_FANOUT_SKIPPED_BUSY', {
        level: 'warning',
        tags: { component: 'ingest', job: 'fanout.abis', reason: 'busy' },
        extra: { queue: match.queue, jobName: match.jobName, status: match.status }
      })
      return
    }

    const replay = (data as { replay?: { enabled?: boolean } }).replay?.enabled
    if (replay) {
      await Promise.all([clearNegativePriceCache(), clearNegativeAprOracleCache()])
    }

    const [dust, idleStrategies] = replay ? [new Set<string>(), new Set<string>()]
      : await Promise.all([findFreshDust(), findIdleV2Strategies(DUST_REFRESH)])
    const chainIds = chains.map(chain => chain.id) as number[]
    const vaults = await activeYearnVaults((await things.get({ label: 'vault', filter: [], skip: false, only: false }))
      .filter(thing => chainIds.includes(thing.chainId)))
    const active = new Set(vaults.map(vault => toKey(vault.chainId, vault.address)))
    const strategies = await findStrategies(active)

    const webhookCollector = new WebhookCollector()

    await mq.add(mq.job.extract.manuals, data)

    for (const abi of abisConfig.abis) {
      for (const source of abi.sources) {
        console.info('🤝', 'source', 'abiPath', abi.abiPath, source.chainId, source.address)
        const _data = { ...data, chainId: source.chainId, abi, source }
        await mq.add(mq.job.fanout.events, _data)
        await mq.add(mq.job.extract.snapshot, _data)
        await mq.add(mq.job.fanout.timeseries, _data)
        webhookCollector.collect(abi, source)
      }

      if (abi.things) {
        const listed = (await things.get(abi.things)).filter(thing => chainIds.includes(thing.chainId))
        const _things = abi.things.label === 'vault'
          ? listed.filter(thing => [active, strategies].some(set => set.has(toKey(thing.chainId, thing.address))))
          : listed
        for (const _thing of _things) {
          console.info('🤝', 'thing', 'abiPath', abi.abiPath, _thing.chainId, _thing.address)
          const _data = {
            ...data,
            chainId: _thing.chainId,
            abi,
            source: {
              chainId: _thing.chainId,
              address: _thing.address,
              inceptBlock: _thing.defaults.inceptBlock,
              inceptTime: _thing.defaults.inceptTime,
              skip: false,
              only: false
            } }
          // A strategy's vault thing would mark blocks as read that its strategy thing still needs.
          if (abi.things.label !== 'vault' || active.has(toKey(_thing.chainId, _thing.address))) {
            await mq.add(mq.job.fanout.events, _data)
          }
          const key = `${_thing.chainId}:${_thing.address}`
          const defer = abi.abiPath === 'yearn/2/strategy' ? idleStrategies.has(key) : dust.has(key)
          if (!defer) {
            await mq.add(mq.job.extract.snapshot, _data)
            await mq.add(mq.job.fanout.timeseries, _data)
          }
          webhookCollector.collect(abi, _data.source)
        }
      }
    }

    await webhookCollector.flush()
  }
}
