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

type SnapshotRow = { chain_id: number, address: string, tvl: string | null, vault: string | null, strategies: string[] | null }

const toKey = (chainId: number, address: string) => `${chainId}:${address.toLowerCase()}`

async function getThingSnapshots(): Promise<Map<string, SnapshotRow>> {
  const result = await db.query<SnapshotRow>(`
  SELECT chain_id, address, (hook->'tvl'->>'close')::numeric AS tvl, snapshot->>'vault' AS vault, hook->'strategies' AS strategies
  FROM snapshot
  WHERE (chain_id, address) IN (SELECT chain_id, address FROM thing WHERE label IN ('vault', 'strategy'))`)
  return new Map(result.rows.map(row => [toKey(row.chain_id, row.address), row]))
}

function strategiesOf(vaults: Thing[], snapshots: Map<string, SnapshotRow>): Set<string> {
  return new Set(vaults.flatMap(vault =>
    (snapshots.get(toKey(vault.chainId, vault.address))?.strategies ?? []).map(strategy => toKey(vault.chainId, strategy))
  ))
}

function findEventSources(vaults: Thing[], snapshots: Map<string, SnapshotRow>): (thing: Thing, label: string) => boolean {
  const min = Number(process.env.EVENTS_MIN_TVL_USD ?? 1_000_000)
  const keptVaults = vaults.filter(vault => {
    const tvl = snapshots.get(toKey(vault.chainId, vault.address))?.tvl
    return tvl == null || Number(tvl) >= min
  })
  const kept = new Set(keptVaults.map(vault => toKey(vault.chainId, vault.address)))
  const strategies = strategiesOf(keptVaults, snapshots)
  return (thing, label) => {
    const id = toKey(thing.chainId, thing.address)
    if (label === 'vault') return kept.has(id)
    if (label !== 'strategy') return true
    const row = snapshots.get(id)
    return !row || Number(row.tvl ?? 0) >= min || strategies.has(id) || (!!row.vault && kept.has(toKey(thing.chainId, row.vault)))
  }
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
    const snapshots = await getThingSnapshots()
    const strategies = strategiesOf(vaults, snapshots)
    const eventSource = replay
      ? (thing: Thing, label: string) => label !== 'vault' || active.has(toKey(thing.chainId, thing.address))
      : findEventSources(vaults, snapshots)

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
          if (eventSource(_thing, abi.things.label)) await mq.add(mq.job.fanout.events, _data)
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
