import { beforeEach, describe, expect, it, vi } from 'vitest'

const { abisConfig, add, clearApr, clearPrices, findBusyMatch, captureMessage, getThings, getVaultMetas, query } = vi.hoisted(() => ({
  getVaultMetas: vi.fn(),
  abisConfig: { abis: [] as object[] },
  add: vi.fn(),
  getThings: vi.fn(),
  query: vi.fn(),
  clearApr: vi.fn(),
  clearPrices: vi.fn(),
  findBusyMatch: vi.fn(),
  captureMessage: vi.fn(),
}))

vi.mock('lib', () => ({
  abisConfig,
  chains: [{ id: 1 }],
  mq: { add, job: {
    extract: { manuals: 'manuals', snapshot: 'snapshot' },
    fanout: { events: 'events', timeseries: 'timeseries' }
  } },
  sentry: { captureMessage },
}))
vi.mock('../things', () => ({ get: getThings }))
vi.mock('../db', () => ({ default: { query } }))
vi.mock('../abis/yearn/lib/meta', () => ({ getVaultMetas }))
vi.mock('../prices', () => ({ clearNegativePriceCache: clearPrices }))
vi.mock('../abis/yearn/3/vault/timeseries/apr-oracle/hook', () => ({ clearNegativeAprOracleCache: clearApr }))
vi.mock('./isBusy', () => ({ findBusyMatch }))
vi.mock('./webhooks', () => ({ default: class WebhookCollector { collect() {} async flush() {} } }))

import AbisFanout from './abis'

beforeEach(() => {
  add.mockReset()
  clearApr.mockReset().mockResolvedValue(undefined)
  clearPrices.mockReset().mockResolvedValue(undefined)
  findBusyMatch.mockReset().mockResolvedValue(undefined)
  captureMessage.mockReset()
  abisConfig.abis = []
  getThings.mockReset().mockResolvedValue([])
  getVaultMetas.mockReset().mockResolvedValue({})
  query.mockReset().mockResolvedValue({ rows: [] })
})

const address = (digit: number) => `0x${String(digit).repeat(40)}`
const thing = (digit: number, defaults: object = { yearn: true }) => ({
  chainId: 1, address: address(digit), defaults: { inceptBlock: 1n, inceptTime: 1n, ...defaults }
})
const jobsFor = (digit: number) => add.mock.calls
  .filter(([, data]) => data.source?.address === address(digit))
  .map(([job]) => job)

describe('ABI replay cache invalidation', () => {
  it('clears both price and historical APR negative caches before replay fanout', async () => {
    await new AbisFanout().fanout({ replay: { enabled: true } })

    expect(clearPrices).toHaveBeenCalledOnce()
    expect(clearApr).toHaveBeenCalledOnce()
    expect(add).toHaveBeenCalledWith('manuals', { replay: { enabled: true } })
  })
})

describe('ABI fanout dust gate', () => {
  beforeEach(() => {
    abisConfig.abis = [{ abiPath: 'yearn/3/vault', sources: [], things: { label: 'vault', filter: [] } }]
    getThings.mockResolvedValue([thing(1), thing(2)])
    query.mockResolvedValue({ rows: [{ chain_id: 1, address: address(1) }] })
  })

  it('skips snapshot and timeseries for freshly snapshotted dust vaults', async () => {
    await new AbisFanout().fanout({})

    expect(jobsFor(1)).toEqual(['events'])
    expect(jobsFor(2)).toEqual(['events', 'snapshot', 'timeseries'])
  })

  it('replays every vault regardless of tvl', async () => {
    await new AbisFanout().fanout({ replay: { enabled: true } })

    expect(jobsFor(1)).toEqual(['events', 'snapshot', 'timeseries'])
  })
})

describe('v2 strategy cadence', () => {
  const abi = { abiPath: 'yearn/2/strategy', sources: [], things: { label: 'strategy', filter: [] } }

  it('continues scanning idle strategies and refreshes active strategies even at a dust vault address', async () => {
    abisConfig.abis = [abi]
    getThings.mockResolvedValue([thing(1), thing(2)])
    query.mockResolvedValueOnce({ rows: [{ chain_id: 1, address: address(2) }] }) // vault dust
    query.mockResolvedValueOnce({ rows: [{ chain_id: 1, address: address(1) }] }) // idle strategy
    await new AbisFanout().fanout({})
    expect(jobsFor(1)).toEqual(['events'])
    expect(jobsFor(2)).toEqual(['events', 'snapshot', 'timeseries'])
  })

  it('refreshes historical replays regardless of the last idle observation', async () => {
    abisConfig.abis = [abi]
    getThings.mockResolvedValue([thing(1)])
    query.mockResolvedValue({ rows: [{ chain_id: 1, address: address(1) }] })
    await new AbisFanout().fanout({ replay: { enabled: true } })
    expect(jobsFor(1)).toEqual(['events', 'snapshot', 'timeseries'])
  })
})

describe('ABI fanout vault eligibility', () => {
  const vaultAbi = (label: string) => ({ abiPath: 'yearn/3/vault', sources: [], things: { label, filter: [] } })

  beforeEach(() => {
    getThings.mockResolvedValue([
      thing(1), thing(2, {}), thing(3), thing(4, { origin: 'yearn' }), thing(5, { origin: 'yearn' })
    ])
    getVaultMetas.mockResolvedValue({
      [address(3)]: { isRetired: true, isHidden: false },
      [address(4)]: { isRetired: false, isHidden: true }
    })
  })

  it('fans out only yearn vaults that are neither retired nor hidden', async () => {
    abisConfig.abis = [vaultAbi('vault')]

    await new AbisFanout().fanout({ replay: { enabled: true } })

    expect(jobsFor(1)).toEqual(['events', 'snapshot', 'timeseries'])
    expect(jobsFor(5)).toEqual(['events', 'snapshot', 'timeseries'])
    expect([2, 3, 4].flatMap(jobsFor)).toEqual([])
  })

  it.each([{}, { replay: { enabled: true } }])('refreshes the strategies of active vaults without crawling their events, %o', async data => {
    abisConfig.abis = [vaultAbi('vault')]
    getThings.mockResolvedValue([thing(1), thing(2, {}), thing(3), thing(4, {}), thing(5), thing(6, {})])
    getVaultMetas.mockResolvedValue({
      [address(3)]: { isRetired: true, isHidden: false },
      [address(5)]: { isRetired: true, isHidden: false }
    })
    query.mockImplementation(async (sql: string) => ({ rows: sql.includes('hook->\'strategies\'') ? [
      { chain_id: 1, address: address(1), tvl: '2000000', strategies: [address(2), address(3)] },
      { chain_id: 1, address: address(5), tvl: '2000000', strategies: [address(4)] }
    ] : [] }))

    await new AbisFanout().fanout(data)

    expect(jobsFor(1)).toEqual(['events', 'snapshot', 'timeseries'])
    expect(jobsFor(2)).toEqual(['snapshot', 'timeseries'])
    expect(jobsFor(3)).toEqual(['snapshot', 'timeseries'])
    expect([4, 5, 6].flatMap(jobsFor)).toEqual([])
  })

  it('leaves non-vault things alone', async () => {
    abisConfig.abis = [vaultAbi('strategy')]

    await new AbisFanout().fanout({})

    expect([1, 2, 3, 4, 5].map(digit => jobsFor(digit).length)).toEqual([3, 3, 3, 3, 3])
  })
})

describe('ABI fanout events TVL gate', () => {
  const snapshots = (rows: object[]) => query.mockImplementation(async (sql: string) =>
    ({ rows: sql.includes('hook->\'strategies\'') ? rows : [] }))
  const things = (byLabel: Record<string, object[]>) => getThings.mockImplementation(async ({ label }: { label: string }) => byLabel[label] ?? [])

  it('extracts events only for vaults at or above the threshold or without a known tvl', async () => {
    abisConfig.abis = [{ abiPath: 'yearn/3/vault', sources: [], things: { label: 'vault', filter: [] } }]
    things({ vault: [thing(1), thing(2), thing(3)] })
    snapshots([{ chain_id: 1, address: address(1), tvl: '999999' }, { chain_id: 1, address: address(2), tvl: '1000000' }])
    await new AbisFanout().fanout({})
    expect(jobsFor(1)).toEqual(['snapshot', 'timeseries'])
    expect(jobsFor(2)).toEqual(['events', 'snapshot', 'timeseries'])
    expect(jobsFor(3)).toEqual(['events', 'snapshot', 'timeseries'])
  })

  it('extracts strategy events when the strategy or its vault clears the threshold', async () => {
    abisConfig.abis = [{ abiPath: 'yearn/3/strategy', sources: [], things: { label: 'strategy', filter: [] } }]
    things({ vault: [thing(1), thing(2)], strategy: [thing(3), thing(4), thing(5), thing(6), thing(7)] })
    snapshots([
      { chain_id: 1, address: address(1), tvl: '2000000', strategies: [address(4)] },
      { chain_id: 1, address: address(2), tvl: '10' },
      { chain_id: 1, address: address(3), tvl: '5000000' },
      { chain_id: 1, address: address(4), tvl: null },
      { chain_id: 1, address: address(5), tvl: null, vault: address(1) },
      { chain_id: 1, address: address(6), tvl: '10', vault: address(2) }
    ])
    await new AbisFanout().fanout({})
    expect([3, 4, 5, 6, 7].map(digit => jobsFor(digit).includes('events'))).toEqual([true, true, true, false, true])
  })

  it('replays events for every source regardless of tvl', async () => {
    abisConfig.abis = [{ abiPath: 'yearn/3/vault', sources: [], things: { label: 'vault', filter: [] } }]
    things({ vault: [thing(1)] })
    snapshots([{ chain_id: 1, address: address(1), tvl: '1' }])
    await new AbisFanout().fanout({ replay: { enabled: true } })
    expect(jobsFor(1)).toContain('events')
  })
})
