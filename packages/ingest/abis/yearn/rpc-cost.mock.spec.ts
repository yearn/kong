import { beforeEach, expect, it, vi } from 'vitest'
import {
  createPublicClient, custom, decodeFunctionData, encodeAbiParameters,
  type Hex, multicall3Abi, toEventSelector, zeroAddress
} from 'viem'
import { mainnet } from 'viem/chains'
import tradeHandler from './2/tradeHandler/snapshot/hook'
import roleManagerFactory from './3/roleManagerFactory/snapshot/hook'
import { extractDebts } from './3/vault/snapshot/hook'
import { extractFees__v2 } from './lib/apy'
import { extractTotalDelegatedAssets } from './lib/tvl'
import pool from './staking/pool/snapshot/hook'

const { next, query, price } = vi.hoisted(() => ({
  next: vi.fn(), query: vi.fn(), price: vi.fn(async () => ({ priceUsd: 2 }))
}))
vi.mock('../../rpcs', () => ({ rpcs: { next } }))
vi.mock('../../db', () => ({ default: { query } }))
vi.mock('../../prices', () => ({ fetchErc20PriceUsd: price }))

const vault = '0x0000000000000000000000000000000000000001'
const a = '0x0000000000000000000000000000000000000002'
const b = '0x0000000000000000000000000000000000000003'
const block = 22_000_000n
const uints = (...values: bigint[]) => encodeAbiParameters(values.map(() => ({ type: 'uint256' })), values)
const address = (value: Hex) => encodeAbiParameters([{ type: 'address' }], [value])
const string = (value: string) => encodeAbiParameters([{ type: 'string' }], [value])

// Exercise viem's actual chunking and ABI decoding. Each transport request is one
// eth_call. An undefined reply represents a reverted subcall inside aggregate3.
function provider(...replies: (Hex | undefined)[]) {
  const batches: { blockTag: string, targets: Hex[] }[] = []
  next.mockReturnValue(createPublicClient({
    chain: mainnet,
    transport: custom({
      async request({ method, params }) {
        if (method !== 'eth_call') throw new Error(method)
        const [{ data }, blockTag] = params
        const decoded = decodeFunctionData({ abi: multicall3Abi, data })
        if (decoded.functionName !== 'aggregate3') throw new Error(decoded.functionName)
        const [calls] = decoded.args
        batches.push({ blockTag, targets: calls.map(call => call.target) })
        const results = calls.map(() => {
          const reply = replies.shift()
          return { success: reply !== undefined, returnData: reply ?? '0x' } as const
        })
        return encodeAbiParameters(multicall3Abi[0].outputs, [results])
      }
    }, { retryCount: 0 })
  }))
  return batches
}

beforeEach(() => {
  next.mockReset()
  price.mockClear()
  query.mockReset().mockResolvedValue({ rows: [{ chainId: 1, address: a, decimals: 0, name: 'Token', symbol: 'T' }] })
})

it('keeps strategy debts and optional ratios aligned across failed fields and multiple chunks', async () => {
  query.mockResolvedValueOnce({ rows: [{ asset: a, decimals: 1 }] })
  const strategies = Array.from({ length: 10 }, (_, i) => i % 2 ? b : a)
  const batches = provider(...strategies.flatMap((_, i) => [
    uints(1n, 2n, BigInt(i * 10), 200n), i === 1 ? undefined : uints(10n),
    uints(BigInt(i + 1)), uints(100n)
  ]))
  const debts = await extractDebts(1, vault, strategies, vault)
  expect(batches.map(batch => batch.targets.length)).toEqual([36, 4])
  expect(price).toHaveBeenCalledTimes(1)
  expect(debts[1]).toMatchObject({ strategy: b, performanceFee: 0n, targetDebtRatio: 2, maxDebtRatio: 100 })
  expect(debts[9]).toMatchObject({ strategy: b, performanceFee: 10n, targetDebtRatio: 10, currentDebtUsd: 18 })
})

it('uses two fields per strategy without an allocator and skips empty lists', async () => {
  query.mockResolvedValue({ rows: [{ asset: a, decimals: 1 }] })
  const batches = provider(undefined, uints(70n), uints(1n, 2n, 3n, 4n), uints(90n))
  expect(await extractDebts(1, vault, [], undefined)).toEqual([])
  const debts = await extractDebts(1, vault, [a, b], undefined)
  expect(batches.map(batch => batch.targets)).toEqual([[vault, a, vault, b]])
  expect(debts[0]).toMatchObject({ currentDebt: 0n, performanceFee: 70n, targetDebtRatio: undefined })
  expect(debts[1]).toMatchObject({ currentDebt: 3n, performanceFee: 90n })
  expect(price).toHaveBeenCalledTimes(1)
})

it('combines v2 vault and strategy fees at the requested height and ignores reverted strategies', async () => {
  const batches = provider(uints(1000n), uints(200n), uints(500n, 1n, 5000n, 0n, 0n, 0n, 0n, 0n), undefined)
  const fees = await extractFees__v2(1, vault, '0.3.0', [a, b], block)
  expect(fees).toEqual({ performance: 0.125, management: 0.02 })
  expect(batches).toEqual([{ blockTag: '0x' + block.toString(16), targets: [vault, vault, vault, vault] }])
})

it('avoids an empty delegated-assets call after an empty withdrawal queue', async () => {
  const batches = provider(...Array(20).fill(address(zeroAddress)))
  expect(await extractTotalDelegatedAssets(1, vault, block)).toBe(0n)
  expect(batches).toHaveLength(1)
})

it('reads shared token metadata once and preserves both trade pairs', async () => {
  const signature = toEventSelector('event TradeEnabled(address indexed seller, address indexed tokenIn, address indexed tokenOut)')
  query.mockResolvedValueOnce({ rows: [a, b].map(seller => ({ signature, seller, tokenIn: vault })) })
  const batches = provider(string('Token'), string('T'), uints(6n))
  const { tradeables } = await tradeHandler(1, vault)
  expect(batches.map(batch => batch.targets)).toEqual([[vault, vault, vault]])
  expect(tradeables.map(t => [t.strategy, t.symbol, t.decimals])).toEqual([[a, 'T', 6n], [b, 'T', 6n]])
})

it('reads project names in event order and propagates a failed name lookup', async () => {
  query.mockResolvedValue({ rows: [a, b].map(roleManager => ({ args: { projectId: roleManager, roleManager } })) })
  const batches = provider(string('A Role Manager'), string('B Role Manager'), string('A Role Manager'), undefined)
  const { projects } = await roleManagerFactory(1, vault)
  expect(projects.map(p => p.name)).toEqual(['A', 'B'])
  expect(batches).toHaveLength(1)
  await expect(roleManagerFactory(1, vault)).rejects.toThrow()
})

it.each([undefined, address(zeroAddress)])('stops reward discovery at the first missing slot (%s)', async stop => {
  query.mockResolvedValueOnce({ rows: [{ defaults: { source: 'Juiced', vault } }] })
  const slots = [address(a), address(b), stop, address(a), ...Array(17).fill(undefined)]
  const finish = BigInt(Math.floor(Date.now() / 1000)) + 3600n
  const batches = provider(...slots, uints(finish, 1n, 60n, 0n), uints(finish, 2n, 60n, 0n))
  const { rewards } = await pool(1, vault, { totalSupply: 100n })
  expect(batches.map(batch => batch.targets.length)).toEqual([21, 2])
  expect(rewards.map(r => [r.address, r.perWeek])).toEqual([[a, 604800], [b, 1209600]])
})

it('uses the VeYFI snapshot directly, including a zero rate', async () => {
  query.mockResolvedValueOnce({ rows: [{ defaults: { source: 'VeYFI', vault } }] })
  const readContract = vi.fn()
  next.mockReturnValue({ readContract })
  const { rewards } = await pool(1, vault, { totalSupply: 1n, REWARD_TOKEN: a, periodFinish: 1n, rewardRate: 0n })
  expect(rewards).toMatchObject([{ address: a, finishedAt: 1n, isFinished: true }])
  expect(readContract).not.toHaveBeenCalled()
})

it('retries only the missing VeYFI field and preserves required reward data failures', async () => {
  query.mockResolvedValueOnce({ rows: [{ defaults: { source: 'VeYFI', vault } }] })
  const readContract = vi.fn().mockRejectedValue(new Error('missing rate'))
  next.mockReturnValue({ readContract })
  await expect(pool(1, vault, { totalSupply: 1n, REWARD_TOKEN: a, periodFinish: 1n })).rejects.toThrow('missing rate')
  expect(readContract).toHaveBeenCalledTimes(1)
  expect(readContract).toHaveBeenCalledWith(expect.objectContaining({ functionName: 'rewardRate' }))
})
