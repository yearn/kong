import { beforeEach, describe, expect, it, vi } from 'vitest'

const { abisConfig, add, clearApr, clearPrices, findBusyMatch, captureMessage, getThings, query } = vi.hoisted(() => ({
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
  getThings.mockReset()
  query.mockReset().mockResolvedValue({ rows: [] })
})

describe('ABI replay cache invalidation', () => {
  it('clears both price and historical APR negative caches before replay fanout', async () => {
    await new AbisFanout().fanout({ replay: { enabled: true } })

    expect(clearPrices).toHaveBeenCalledOnce()
    expect(clearApr).toHaveBeenCalledOnce()
    expect(add).toHaveBeenCalledWith('manuals', { replay: { enabled: true } })
  })
})

describe('ABI fanout dust gate', () => {
  const thing = (address: string) => ({ chainId: 1, address, defaults: { inceptBlock: 1n, inceptTime: 1n } })
  const jobsFor = (address: string) => add.mock.calls
    .filter(([, data]) => data.source?.address === address)
    .map(([job]) => job)

  beforeEach(() => {
    abisConfig.abis = [{ abiPath: 'yearn/3/vault', sources: [], things: { label: 'vault', filter: [] } }]
    getThings.mockResolvedValue([thing('0xdust'), thing('0xfunded')])
    query.mockResolvedValue({ rows: [{ chain_id: 1, address: '0xdust' }] })
  })

  it('skips snapshot and timeseries for freshly snapshotted dust vaults', async () => {
    await new AbisFanout().fanout({})

    expect(jobsFor('0xdust')).toEqual(['events'])
    expect(jobsFor('0xfunded')).toEqual(['events', 'snapshot', 'timeseries'])
  })

  it('replays every vault regardless of tvl', async () => {
    await new AbisFanout().fanout({ replay: { enabled: true } })

    expect(query).not.toHaveBeenCalled()
    expect(jobsFor('0xdust')).toEqual(['events', 'snapshot', 'timeseries'])
  })
})
