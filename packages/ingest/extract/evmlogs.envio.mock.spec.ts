import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { toEventSelector } from 'viem'

const { mqAdd, getLogs, fetchEnvioLogs, covered, invalidate, partition, hook } = vi.hoisted(() => ({
  mqAdd: vi.fn(), getLogs: vi.fn(), fetchEnvioLogs: vi.fn(), covered: vi.fn(), invalidate: vi.fn(), partition: vi.fn(), hook: vi.fn(async () => ({}))
}))
vi.mock('lib', () => ({ mq: { add: mqAdd, job: { load: { evmlog: {} } }, LOWEST_PRIORITY: 0 } }))
vi.mock('lib/blocks', () => ({ getBlockTime: vi.fn(async () => 1n), getDefaultStartBlockNumber: vi.fn(async () => 0n) }))
vi.mock('../rpcs', () => ({ rpcs: { next: () => ({ getLogs }) } }))
vi.mock('../db', () => ({ default: { query: vi.fn() } }))
vi.mock('../abis/yearn/lib', () => ({ safeFetchOrExtractDecimals: vi.fn(async () => ({ success: false })) }))
vi.mock('../abis', () => ({ requireHooks: async () => () => [{ module: { topics: [signature], default: hook } }] }))
vi.mock('../envio', async importOriginal => {
  const original = await importOriginal<typeof import('../envio')>()
  partition.mockImplementation(original.partitionEnvioEvents)
  return { ...original, fetchEnvioLogs, isEnvioSourceTrusted: covered, invalidateEnvioSource: invalidate, partitionEnvioEvents: partition }
})

import { EvmLogsExtractor } from './evmlogs'
import { EnvioLagError } from '../envio'
import { getDefaultStartBlockNumber } from 'lib/blocks'
const address = '0x0000000000000000000000000000000000000002'
const job = { abiPath: 'yearn/3/vault', chainId: 1, address, from: 1n, to: 9n }
const signature = toEventSelector('event StrategyChanged(address indexed strategy, uint256 change_type)')
const log = { address, eventName: 'StrategyChanged', topics: [signature], args: {},
  blockNumber: 1n, blockTime: 1n, logIndex: 1, transactionHash: '0x01', transactionIndex: 0 }

describe('Envio extraction coverage', () => {
  beforeEach(() => {
    vi.clearAllMocks(); covered.mockReturnValue(true); invalidate.mockResolvedValue(undefined); getLogs.mockResolvedValue([])
    vi.stubEnv('ENVIO_AUDIT_RATE', '0')
  })
  afterEach(() => { vi.unstubAllEnvs() })

  it('skips RPC for an unaudited chunk whose events are all mapped', async () => {
    partition.mockImplementationOnce((_abiPath: string, events: unknown[]) => ({ mapped: events, unmapped: [] }))
    fetchEnvioLogs.mockResolvedValue([log])
    await new EvmLogsExtractor().extract(job)
    expect(getLogs).not.toHaveBeenCalled()
    expect(mqAdd.mock.calls[0][1].batch).toHaveLength(1)
  })

  it('catches a partially indexed event only when the chunk is audited', async () => {
    const missed = { ...log, blockNumber: 2n, logIndex: 5 }
    fetchEnvioLogs.mockResolvedValue([log])
    getLogs.mockImplementation(async ({ events }: { events: never[] }) =>
      events.map(event => toEventSelector(event)).includes(signature) ? [log, missed] : [])
    await new EvmLogsExtractor().extract(job)
    expect(invalidate).not.toHaveBeenCalled()
    expect(mqAdd.mock.calls[0][1].batch).toHaveLength(1)

    vi.stubEnv('ENVIO_AUDIT_RATE', '1')
    const warning = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    try {
      await new EvmLogsExtractor().extract(job)
      expect(invalidate).toHaveBeenCalledWith(1, address, job.abiPath)
      expect(warning).toHaveBeenCalledWith('ENVIO_RPC_MISMATCH', expect.objectContaining({ audit: true }))
      expect(mqAdd.mock.calls[1][1].batch.map((row: { logIndex: number }) => row.logIndex)).toEqual([1, 5])
    } finally { warning.mockRestore() }
  })

  it('keeps Envio rows and adds only unmapped RPC logs when an audit passes', async () => {
    vi.stubEnv('ENVIO_AUDIT_RATE', '1')
    const roleStatus = { ...log, eventName: 'RoleStatusChanged', logIndex: 2,
      topics: [toEventSelector('event RoleStatusChanged(uint256 indexed role, uint256 indexed status)')] }
    fetchEnvioLogs.mockResolvedValue([log])
    getLogs.mockResolvedValue([{ ...log, blockTime: undefined }, roleStatus])
    await new EvmLogsExtractor().extract(job)
    expect(invalidate).not.toHaveBeenCalled()
    expect(getLogs).toHaveBeenCalledOnce()
    expect(mqAdd.mock.calls[0][1].batch.map((row: { logIndex: number }) => row.logIndex)).toEqual([1, 2])
  })

  it('fetches unmapped ABI events from RPC alongside Envio events', async () => {
    fetchEnvioLogs.mockResolvedValue([log])
    await new EvmLogsExtractor().extract(job)
    const rpcEvents = getLogs.mock.calls[0][0].events.map((event: never) => toEventSelector(event))
    expect(rpcEvents).toContain(toEventSelector('event RoleStatusChanged(uint256 indexed role, uint256 indexed status)'))
    expect(rpcEvents).not.toContain(signature)
    expect(rpcEvents).toContain(toEventSelector('event Deposit(address indexed sender, address indexed owner, uint256 assets, uint256 shares)'))
    expect(mqAdd.mock.calls[0][1].batch).toHaveLength(1)
  })

  it('keeps a chunk split at the default start block on RPC', async () => {
    vi.mocked(getDefaultStartBlockNumber).mockResolvedValueOnce(5n)
    await new EvmLogsExtractor().extract(job)
    expect(covered).not.toHaveBeenCalled()
    expect(fetchEnvioLogs).not.toHaveBeenCalled()
    expect(getLogs.mock.calls.map(call => [call[0].fromBlock, call[0].toBlock])).toEqual([[1n, 4n], [5n, 9n]])
  })

  it('verifies an empty Envio result using the full requested RPC event set', async () => {
    const warning = vi.spyOn(console, 'warn')
    fetchEnvioLogs.mockResolvedValue([])
    getLogs.mockResolvedValue([log])
    await new EvmLogsExtractor().extract(job)
    expect(getLogs.mock.calls[0][0].events.map((event: never) => toEventSelector(event))).toContain(signature)
    expect(warning).toHaveBeenCalledWith('ENVIO_RPC_MISMATCH', expect.any(Object))
    warning.mockRestore()
    expect(mqAdd.mock.calls[0][1].batch).toHaveLength(1)
  })

  it('uses RPC for the next chunk once an empty-result mismatch revokes the source', async () => {
    fetchEnvioLogs.mockResolvedValue([])
    getLogs.mockResolvedValue([log])
    invalidate.mockImplementationOnce(async () => { covered.mockReturnValue(false) })
    await new EvmLogsExtractor().extract(job)
    await new EvmLogsExtractor().extract({ ...job, from: 10n, to: 19n })
    expect(fetchEnvioLogs).toHaveBeenCalledOnce()
    expect(invalidate).toHaveBeenCalledWith(1, address, job.abiPath)
    expect(getLogs).toHaveBeenCalledTimes(3)
  })

  it('fails before persistence if the source revocation cannot be stored', async () => {
    fetchEnvioLogs.mockResolvedValue([]); getLogs.mockResolvedValue([log])
    invalidate.mockRejectedValueOnce(new Error('redis unavailable'))
    await expect(new EvmLogsExtractor().extract(job)).rejects.toThrow('redis unavailable')
    expect(mqAdd).not.toHaveBeenCalled()
  })

  it('checks a sibling mapped event even when another entity returned rows', async () => {
    const depositSignature = toEventSelector('event Deposit(address indexed sender, address indexed owner, uint256 assets, uint256 shares)')
    fetchEnvioLogs.mockResolvedValue([{ ...log, logIndex: 999 }])
    const deposit = { ...log, eventName: 'Deposit', topics: [depositSignature], logIndex: 2 }
    getLogs.mockResolvedValueOnce([deposit]).mockResolvedValue([log, deposit])
    const warning = vi.spyOn(console, 'warn')
    try {
      await new EvmLogsExtractor().extract(job)
      expect(getLogs.mock.calls[0][0].events.map((event: never) => toEventSelector(event))).toContain(depositSignature)
      expect(warning).toHaveBeenCalledWith('ENVIO_RPC_MISMATCH', expect.any(Object))
      expect(getLogs.mock.calls[1][0].events.map((event: never) => toEventSelector(event))).toContain(signature)
      expect(mqAdd.mock.calls[0][1].batch.map((row: { logIndex: number }) => row.logIndex)).toEqual([1, 2])
    } finally { warning.mockRestore() }
  })

  it('fails without crediting the chunk if full RPC re-extraction fails after revocation', async () => {
    fetchEnvioLogs.mockResolvedValue([])
    getLogs.mockResolvedValueOnce([log]).mockRejectedValueOnce(new Error('full RPC unavailable'))
    await expect(new EvmLogsExtractor().extract(job)).rejects.toThrow('full RPC unavailable')
    expect(invalidate).toHaveBeenCalledWith(1, address, job.abiPath)
    expect(mqAdd).not.toHaveBeenCalled()
  })

  it('attaches the same timestamp before hooks on the RPC path', async () => {
    covered.mockReturnValue(false)
    const rpcLog = { ...log, blockTime: undefined }
    getLogs.mockResolvedValue([rpcLog])
    await new EvmLogsExtractor().extract(job)
    expect(hook).toHaveBeenCalledWith(1, address, expect.objectContaining({ blockTime: 1n }))
  })

  it('uses only RPC for sources Envio is not trusted for', async () => {
    covered.mockReturnValue(false)
    await new EvmLogsExtractor().extract(job)
    expect(fetchEnvioLogs).not.toHaveBeenCalled()
    expect(getLogs).toHaveBeenCalledOnce()
  })

  it('distinguishes routine watermark lag from indexer breakage', async () => {
    fetchEnvioLogs.mockRejectedValue(new EnvioLagError(1, 9n, 8n))
    const info = vi.spyOn(console, 'info')
    const warning = vi.spyOn(console, 'warn')
    try {
      await new EvmLogsExtractor().extract(job)
      expect(info).toHaveBeenCalledWith('ENVIO_LAG_RPC', expect.objectContaining({ progress: '8' }))
      expect(warning).not.toHaveBeenCalled()
      expect(mqAdd).toHaveBeenCalledOnce()
    } finally { info.mockRestore(); warning.mockRestore() }
  })

  it('does not enqueue persistence when both Envio and RPC extraction fail', async () => {
    fetchEnvioLogs.mockRejectedValue(new Error('bad response'))
    getLogs.mockRejectedValue(new Error('RPC unavailable'))
    await expect(new EvmLogsExtractor().extract(job)).rejects.toThrow('RPC unavailable')
    expect(mqAdd).not.toHaveBeenCalled()
  })

  it('fetches full RPC coverage after an Envio failure', async () => {
    fetchEnvioLogs.mockRejectedValue(new Error('bad response'))
    await new EvmLogsExtractor().extract(job)
    expect(getLogs).toHaveBeenCalledOnce()
    expect(mqAdd).toHaveBeenCalledOnce()
  })
})
