import { beforeEach, expect, it, vi } from 'vitest'

const { exist, registerStrategy, captureException } = vi.hoisted(() => ({
  exist: vi.fn(),
  registerStrategy: vi.fn(),
  captureException: vi.fn()
}))

vi.mock('lib', async importOriginal => ({ ...await importOriginal<object>(), sentry: { captureException } }))
vi.mock('../../../../../db', () => ({ default: { query: async () => ({ rows: [] }) }, getSparkline: async () => [] }))
vi.mock('../../../../../things', () => ({ exist }))
vi.mock('../../../../../rpcs', () => ({ rpcs: { next: () => ({ readContract: async () => 0 }) } }))
vi.mock('../../../../../helpers/apy-apr', () => ({
  getLatestApy: async () => undefined,
  getLatestEstimatedAprLabel: async () => undefined,
  getLatestEstimatedAprV3: async () => undefined,
  getLatestOracleApr: async () => [undefined, undefined],
  promoteEstimatedApr: () => undefined
}))
vi.mock('../../../lib', () => ({ fetchOrExtractErc20: async () => ({}) }))
vi.mock('../../../lib/meta', () => ({
  getStrategyMeta: async () => undefined, getTokenMeta: async () => undefined, getVaultMeta: async () => undefined
}))
vi.mock('../../../lib/risk', () => ({ getRiskScore: async () => undefined }))
vi.mock('../event/StrategyChanged/hook', () => ({ registerStrategy }))

import process from './hook'

const vault = '0x9000000000000000000000000000000000000009'
const known = '0x1000000000000000000000000000000000000001'
const broken = '0x2000000000000000000000000000000000000002'
const missing = '0x3000000000000000000000000000000000000003'

beforeEach(() => {
  exist.mockReset().mockImplementation(async (_chainId: number, address: string) => address === known)
  registerStrategy.mockReset().mockImplementation(async (_chainId: number, address: string) => {
    if (address === broken) throw new Error('asset() reverted')
  })
  captureException.mockReset()
})

it('registers default queue strategies StrategyChanged never delivered, past one that cannot be read', async () => {
  const hook = await process(1, vault, { asset: vault, get_default_queue: [known, broken, missing] })

  expect(registerStrategy.mock.calls).toEqual([[1, broken], [1, missing]])
  expect(captureException).toHaveBeenCalledOnce()
  expect(hook.strategies).toEqual([known, broken, missing])
})
