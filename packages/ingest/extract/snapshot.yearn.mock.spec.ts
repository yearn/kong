import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { zeroAddress } from 'viem'
import tradeHandler from '../abis/yearn/2/tradeHandler/snapshot/hook'
import roleManagerFactory from '../abis/yearn/3/roleManagerFactory/snapshot/hook'
import vault from '../abis/yearn/3/vault/snapshot/hook'
import pool from '../abis/yearn/staking/pool/snapshot/hook'
import { SnapshotExtractor } from './snapshot'

const { add, multicall, readContract, query, price } = vi.hoisted(() => ({
  add: vi.fn(), multicall: vi.fn(), readContract: vi.fn(), query: vi.fn(),
  price: vi.fn(async () => ({ priceUsd: 2 }))
}))

vi.mock('lib', () => ({ mq: { add, job: { load: { snapshot: 'load:snapshot' } } } }))
vi.mock('lib/blocks', () => ({ getBlock: async () => ({ number: 123n, timestamp: 1000n }) }))
vi.mock('lib/rpcs', () => ({ rpcs: { next: () => ({ multicall, readContract }) } }))
vi.mock('../db', () => ({ default: { query }, some: async () => true, getSparkline: async () => [] }))
vi.mock('../prices', () => ({ fetchErc20PriceUsd: price }))
vi.mock('../abis/yearn/lib', () => ({
  fetchOrExtractErc20: async () => ({ name: 'Token', symbol: 'T', decimals: 0n })
}))
vi.mock('../abis/yearn/lib/meta', () => ({ getVaultMeta: vi.fn(), getTokenMeta: vi.fn(), getStrategyMeta: vi.fn() }))
vi.mock('../abis/yearn/lib/risk', () => ({ getRiskScore: vi.fn() }))
vi.mock('../helpers/apy-apr', () => ({
  getLatestApy: vi.fn(), getLatestEstimatedAprV3: vi.fn(), getLatestEstimatedAprLabel: vi.fn(),
  getLatestOracleApr: async () => [undefined, undefined]
}))

const address = '0x0000000000000000000000000000000000000001'
const first = '0x0000000000000000000000000000000000000002'
const second = '0x0000000000000000000000000000000000000003'
const hooks = {
  'yearn/2/tradeHandler': tradeHandler,
  'yearn/3/roleManagerFactory': roleManagerFactory,
  'yearn/3/vault': vault,
  'yearn/staking/pool': pool
}

const success = (result: unknown) => ({ status: 'success', result })
const failure = { status: 'failure', error: new Error('reverted') }

// Let the extractor select the actual ABI fields and pass them to the real hook.
async function extract(abiPath: keyof typeof hooks, fields: Record<string, unknown> = {}) {
  multicall.mockImplementationOnce(async ({ contracts, blockNumber }) => {
    expect(blockNumber).toBe(123n)
    return contracts.map(({ functionName }: { functionName: string }) =>
      functionName in fields ? success(fields[functionName]) : failure)
  })
  const extractor = new SnapshotExtractor()
  extractor.resolveHooks = () => [{ type: 'snapshot', abiPath, module: { default: hooks[abiPath] } }]
  await extractor.extract({
    abi: { abiPath, sources: [], skip: false, only: false },
    source: { chainId: 1, address, inceptBlock: 0n, skip: false, only: false }
  })
  expect(add).toHaveBeenCalledTimes(1)
  expect(add).toHaveBeenCalledWith('load:snapshot', expect.objectContaining({
    chainId: 1, address, blockNumber: 123n, blockTime: 1000n
  }))
  return add.mock.calls[0][1]
}

beforeEach(() => {
  vi.clearAllMocks()
  multicall.mockReset()
  readContract.mockReset()
  query.mockReset().mockResolvedValue({ rows: [] })
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(1000 * 1000)
})

afterEach(() => vi.useRealTimers())

it('queues VeYFI rewards from the base snapshot without rereading gauge fields', async () => {
  query.mockResolvedValueOnce({ rows: [{ defaults: { source: 'VeYFI', vault: first } }] })
  const fields = { totalSupply: 100n, REWARD_TOKEN: second, periodFinish: 1060n, rewardRate: 2n }
  const { snapshot, hook } = await extract('yearn/staking/pool', fields)

  expect(snapshot).toMatchObject(fields)
  expect(hook).toMatchObject({
    address, source: 'VeYFI', available: true,
    rewards: [{ address: second, finishedAt: 1060n, isFinished: false, perWeek: 1209600, apr: expect.closeTo(631139.04, 6) }]
  })
  expect(multicall).toHaveBeenCalledTimes(1)
  expect(readContract).not.toHaveBeenCalled()
})

it('fills only a missing gauge field and keeps the original snapshot intact', async () => {
  query.mockResolvedValueOnce({ rows: [{ defaults: { source: 'VeYFI', vault: first } }] })
  readContract.mockResolvedValueOnce(900n)
  const { snapshot, hook } = await extract('yearn/staking/pool', {
    totalSupply: 100n, REWARD_TOKEN: second, rewardRate: 0n
  })

  expect(readContract).toHaveBeenCalledTimes(1)
  expect(readContract).toHaveBeenCalledWith(expect.objectContaining({ address, functionName: 'periodFinish' }))
  expect(snapshot.periodFinish).toBeUndefined()
  expect(hook.rewards).toMatchObject([{ address: second, isFinished: true, finishedAt: 900n, apr: 0, perWeek: 0 }])
})

it('skips reward data when the first indexed slot is empty', async () => {
  query.mockResolvedValueOnce({ rows: [{ defaults: { source: 'Juiced', vault: first } }] })
  multicall.mockResolvedValue([success(zeroAddress), success(second)])
  const { hook } = await extract('yearn/staking/pool', { totalSupply: 100n })

  expect(hook).toEqual({ address, source: 'Juiced', available: false, rewards: [] })
  expect(multicall).toHaveBeenCalledTimes(2)
  expect(readContract).not.toHaveBeenCalled()
})

it('never queues a partial snapshot when required reward data fails', async () => {
  query.mockResolvedValueOnce({ rows: [{ defaults: { source: 'Juiced', vault: first } }] })
  multicall.mockImplementation(async ({ contracts, allowFailure }) => {
    if (contracts[0].functionName === 'rewardTokens') return [success(first), success(second), failure]
    expect(allowFailure).toBe(false)
    expect(contracts.map(c => c.args)).toEqual([[first], [second]])
    throw new Error('reward data unavailable')
  })
  await expect(extract('yearn/staking/pool', { totalSupply: 100n })).rejects.toThrow('reward data unavailable')
  expect(add).not.toHaveBeenCalled()
})

it('queues V3 composition in strategy order with one debt batch and one asset price', async () => {
  query.mockImplementation(async (sql: string) => {
    if (sql.includes('AS decimals')) return { rows: [{ asset: address, decimals: 1 }] }
    if (sql.includes('"defaultQueue"')) return { rows: [{ defaultQueue: [first, second] }] }
    return { rows: [] }
  })
  multicall.mockResolvedValue([success([1n, 2n, 30n, 50n]), failure, success([3n, 4n, 0n, 70n]), success(25)])
  readContract.mockResolvedValueOnce(100)
  const { hook } = await extract('yearn/3/vault', { asset: address, get_default_queue: [first, second] })

  expect(multicall).toHaveBeenCalledTimes(2)
  expect(multicall.mock.calls[1][0].contracts).toMatchObject([
    { address, functionName: 'strategies', args: [first] }, { address: first, functionName: 'performanceFee' },
    { address, functionName: 'strategies', args: [second] }, { address: second, functionName: 'performanceFee' }
  ])
  expect(price).toHaveBeenCalledTimes(1)
  expect(readContract).toHaveBeenCalledTimes(1)
  expect(readContract).toHaveBeenCalledWith(expect.objectContaining({ address, functionName: 'performanceFee' }))
  expect(hook.composition).toMatchObject([
    { address: first, status: 'active', currentDebtUsd: 6, performanceFee: 0n },
    { address: second, status: 'inactive', maxDebtUsd: 14, performanceFee: 25n }
  ])
})

it.each([
  ['yearn/2/tradeHandler', { tradeables: [] }],
  ['yearn/3/roleManagerFactory', { projects: [] }]
] as const)('queues empty %s results without extra RPCs', async (abiPath, expected) => {
  const { hook } = await extract(abiPath)
  expect(hook).toEqual(expected)
  expect(multicall).toHaveBeenCalledTimes(1)
  expect(readContract).not.toHaveBeenCalled()
})
