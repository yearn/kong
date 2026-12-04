import { encodeAbiParameters, encodeEventTopics, parseAbiParameters, zeroHash } from 'viem'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const { add, estimateCreationBlock, getLogs, query } = vi.hoisted(() => ({
  add: vi.fn(),
  estimateCreationBlock: vi.fn(),
  getLogs: vi.fn(),
  query: vi.fn()
}))

vi.mock('lib', () => ({
  mq: { LOWEST_PRIORITY: -1, add, job: { load: { evmlog: 'load:evmlog', thing: 'load:thing' } } }
}))
vi.mock('lib/blocks', () => ({
  estimateCreationBlock,
  getBlockTime: async () => 1_700_000_000n,
  getDefaultStartBlockNumber: async () => 0n
}))
vi.mock('../../../../../rpcs', () => ({ rpcs: { next: () => ({ getLogs }) } }))
vi.mock('../../../../../db', () => ({ default: { query } }))
vi.mock('../../../lib', () => ({
  fetchOrExtractErc20: async (chainId: number, address: string) => ({
    chainId, address, name: 'USD Coin', symbol: 'USDC', decimals: 6
  }),
  safeFetchOrExtractDecimals: vi.fn()
}))
vi.mock('../../../../index', async () => {
  const module = await import('./hook')
  return { requireHooks: async () => () => [{ type: 'event', abiPath: 'yearn/2/registry', module }] }
})

import { EvmLogsExtractor } from '../../../../../extract/evmlogs'
import abi from '../abi'

const REGISTRY = '0x50c1a2eA0a861A967D9d0FFE2AE4012c2E053804'
const TOKEN = '0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48'
const VAULT = '0x4Fdd1B06eF986238446be0F3EA163C1b6Fe28cC1'
const CREATED = { chainId: 1, number: 12_100_000n, timestamp: 1_616_000_000n }

function registryLog(eventName: 'NewVault' | 'NewExperimentalVault', blockNumber: bigint) {
  const indexed = eventName === 'NewVault'
    ? { token: TOKEN, deployment_id: 1n } as const
    : { token: TOKEN, deployer: REGISTRY } as const
  return {
    chainId: 1,
    address: REGISTRY,
    eventName,
    topics: encodeEventTopics({ abi, eventName, args: indexed }),
    data: encodeAbiParameters(parseAbiParameters('address, string'), [VAULT, '0.4.3']),
    args: { ...indexed, vault: VAULT, api_version: '0.4.3' },
    blockNumber,
    logIndex: 0,
    transactionHash: zeroHash,
    transactionIndex: 0
  }
}

async function extract(replay: boolean, ...logs: ReturnType<typeof registryLog>[]) {
  getLogs.mockResolvedValue(logs)
  query.mockResolvedValue({ rows: logs.map(({ topics, ...log }) => ({
    ...log, topics, signature: topics[0], hook: {}, blockTime: 1_700_000_000n
  })) })
  await new EvmLogsExtractor().extract({
    abiPath: 'yearn/2/registry', chainId: 1, address: REGISTRY, from: 0n, to: 20_000_000n, replay
  })
  return add.mock.calls.filter(([job]) => job === 'load:thing').map(([, thing]) => thing)
}

beforeEach(() => {
  vi.clearAllMocks()
  estimateCreationBlock.mockResolvedValue(CREATED)
})

describe.each([{ replay: false }, { replay: true }])('v2 registry vaults, replay $replay', ({ replay }) => {
  it('does not ingest anything from NewExperimentalVault', async () => {
    expect(await extract(replay, registryLog('NewExperimentalVault', 12_100_000n))).toEqual([])
    expect(add).toHaveBeenCalledWith('load:evmlog', expect.objectContaining({
      batch: [expect.objectContaining({ eventName: 'NewExperimentalVault' })]
    }), expect.anything())
  })

  it('ingests a vault from NewVault', async () => {
    const things = await extract(replay, registryLog('NewVault', 12_100_000n))
    expect(things.map(thing => thing.label)).toEqual(['erc20', 'vault'])
  })

  it('ingests an experimental vault once endorsed, from its creation block', async () => {
    const things = await extract(
      replay,
      registryLog('NewExperimentalVault', 12_100_000n),
      registryLog('NewVault', 13_000_000n)
    )
    const vaults = things.filter(thing => thing.label === 'vault')
    expect(vaults).toEqual([expect.objectContaining({
      chainId: 1,
      address: VAULT,
      defaults: expect.objectContaining({
        origin: 'yearn',
        registry: REGISTRY,
        apiVersion: '0.4.3',
        inceptBlock: CREATED.number,
        inceptTime: CREATED.timestamp
      })
    })])
  })
})
