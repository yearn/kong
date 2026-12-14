import { expect } from 'chai'
import { mainnet } from 'viem/chains'
import db, { toUpsertSql } from '../../../../../db'
import * as dbModule from '../../../../../db'
import { rpcs } from '../../../../../rpcs'
import { getLatestApy, getLatestEstimatedApr, getLatestEstimatedAprV3 } from '../../../../../helpers/apy-apr'
import { parseLenderStatuses, fetchApiVersion, processTradeFactory, routerTarget } from './hook'
import { lenderAbi } from '../abi'
import * as things from '../../../../../things'
import * as blocks from 'lib/blocks'
import { mq } from 'lib'

describe('abis/yearn/2/strategy/snapshot/hook', function() {
  describe('trade handler discovery', function() {
    const tradeFactory = '0x1000000000000000000000000000000000000001' as const
    const snapshot = { vault: tradeFactory, want: tradeFactory, tradeFactory }

    it('does not search creation history again once the handler is stored', async function() {
      const exist = vi.spyOn(things, 'exist').mockImplementation(async (_chain, _address, label) => label === 'tradeHandler')
      const estimate = vi.spyOn(blocks, 'estimateCreationBlock').mockResolvedValue({ chainId: 1, number: 10n, timestamp: 100n })
      const add = vi.spyOn(mq, 'add').mockResolvedValue({} as Awaited<ReturnType<typeof mq.add>>)
      try {
        await processTradeFactory(1, snapshot)
        expect(exist.mock.calls).to.deep.equal([[1, tradeFactory, 'tradeHandler']])
        expect(estimate.mock.calls).to.have.length(0)
        expect(add.mock.calls).to.have.length(0)
      } finally {
        exist.mockRestore()
        estimate.mockRestore()
        add.mockRestore()
      }
    })

    it('still discovers and queues an unknown handler', async function() {
      const exist = vi.spyOn(things, 'exist').mockResolvedValue(false)
      const estimate = vi.spyOn(blocks, 'estimateCreationBlock').mockResolvedValue({ chainId: 1, number: 10n, timestamp: 100n })
      const add = vi.spyOn(mq, 'add').mockResolvedValue({} as Awaited<ReturnType<typeof mq.add>>)
      try {
        await processTradeFactory(1, snapshot)
        expect(estimate.mock.calls).to.deep.equal([[1, tradeFactory]])
        expect(add.mock.calls).to.have.length(1)
        expect(add.mock.calls[0][1]).to.deep.include({ chainId: 1, address: tradeFactory, label: 'tradeHandler' })
        expect(add.mock.calls[0][1].defaults).to.deep.equal({ inceptBlock: 10n, inceptTime: 100n })
      } finally {
        exist.mockRestore()
        estimate.mockRestore()
        add.mockRestore()
      }
    })
  })

  describe('routerTarget', function() {
    const vault = '0xa354F35829Ae975e850e23e9615b11Da1B3dC4DE' as const
    const want = '0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48' as const
    const yVault = '0xBe53A109B494E5c9f97b9Cd39Fe969BE68BF6204' as const

    it('targets the router destination vault', function() {
      expect(routerTarget(1, { vault, want, yVault })).to.deep.equal({ chainId: 1, address: yVault })
    })

    it('targets nothing for non-router strategies', function() {
      expect(routerTarget(1, { vault, want })).to.equal(null)
      expect(routerTarget(1, { vault, want, yVault: '0x0000000000000000000000000000000000000000' })).to.equal(null)
    })
  })

  async function historicalLenderStatuses(address: `0x${string}`, blockNumber: bigint) {
    const [field] = await rpcs.next(mainnet.id, blockNumber).multicall({
      contracts: [{ address, abi: lenderAbi, functionName: 'lendStatuses' }], blockNumber
    })
    return parseLenderStatuses(field.result)
  }

  it.skipIf(!process.env.HTTP_ARCHIVE_1)('extracts lender statuses', async function() {
    const statuses = await historicalLenderStatuses('0x2216E44fA633ABd2540dB72Ad34b42C7F1557cd4', 18530014n)
    expect(statuses).to.be.an('array')
    expect(statuses).to.have.length(2)
    expect(statuses[1]).to.deep.equal({
      name: 'GenericCompV3',
      assets: 1125403759558n,
      rate: 63939160081334480n,
      address: '0x2eD5eAf929Fee1F5F9B32d83dB8ed06b52692A74'
    })
  })

  it.skipIf(!process.env.HTTP_ARCHIVE_1)('extracts no lender statuses', async function() {
    const statuses = await historicalLenderStatuses('0x120FA5738751b275aed7F7b46B98beB38679e093', 18530014n)
    expect(statuses).to.be.an('array')
    expect(statuses).to.have.length(0)
  })


  it('extracts estimated apr', async function() {
    const chainId = 1337
    const address = '0x1000000000000000000000000000000000000000'
    // must be recent: getLatestEstimatedApr filters block_time > NOW() - 7 days
    const blockTime = BigInt(Math.floor(Date.now() / 1000))
    const now = Number(blockTime)
    const blockNumber = 1000n

    const outputData = {
      chain_id: chainId,
      address,
      label: 'crv-estimated-apr',
      component: 'netAPR',
      value: 0.05,
      block_number: blockNumber,
      block_time: now,
      series_time: now
    }

    await db.query(toUpsertSql('output', 'chain_id, address, label, component, series_time', outputData), Object.values(outputData))

    const result = await getLatestEstimatedApr(chainId, address)
    expect(result).to.not.be.undefined
    expect(result?.type).to.equal('crv')
    expect(result?.apr).to.equal(0.05)
  })

  it('ignores vault-level v3 estimated apr rows with debt ratios', async function() {
    const chainId = 1337
    const address = '0x3000000000000000000000000000000000000003'
    const blockTime = BigInt(Math.floor(Date.now() / 1000))
    const blockNumber = blockTime

    for (const [component, value] of [['netAPR', 0.05], ['debtRatio', 1]]) {
      const outputData = {
        chain_id: chainId,
        address,
        label: 'foo-estimated-apr',
        component,
        value,
        block_number: blockNumber,
        block_time: Number(blockTime),
        series_time: Number(blockTime)
      }

      await db.query(toUpsertSql('output', 'chain_id, address, label, component, series_time', outputData), Object.values(outputData))
    }

    const result = await getLatestEstimatedAprV3(chainId, address)
    expect(result).to.be.undefined
  })

  it('bounds getLatestApy to the lookback window', async function() {
    const chainId = 1337
    const address = '0x4444444444444444444444444444444444444444' // unique to this test, no cross-spec contamination
    const now = Math.floor(Date.now() / 1000)
    const stale = now - 30 * 24 * 60 * 60 // outside the default 7-day CURRENT_PERFORMANCE_LOOKBACK_DAYS window

    const apyRow = (component: string, value: number, time: number, blockNumber: bigint) => ({
      chain_id: chainId,
      address,
      label: 'apy-bwd-delta-pps',
      component,
      value,
      block_number: blockNumber,
      block_time: time,
      series_time: time
    })

    const upsert = (row: ReturnType<typeof apyRow>) =>
      db.query(toUpsertSql('output', 'chain_id, address, label, component, series_time', row), Object.values(row))

    // only a stale row exists -> outside window -> ignored
    await upsert(apyRow('net', 0.1, stale, 4001n))
    expect(await getLatestApy(chainId, address)).to.be.undefined

    // add an in-window row -> returned, proving the undefined above was the window bound
    await upsert(apyRow('net', 0.2, now, 4002n))
    const result = await getLatestApy(chainId, address)
    expect(result).to.not.be.undefined
    expect(result?.net).to.equal(0.2)
  })

  describe('fetchApiVersion', function() {
    it('prefers the thing row over rpc', async function() {
      const chainId = mainnet.id
      const vault = '0x5000000000000000000000000000000000000005'
      const firstRow = vi.spyOn(dbModule, 'firstRow').mockResolvedValue({ apiVersion: '0.4.3' })
      const readContract = vi.spyOn(rpcs.next(chainId), 'readContract')

      try {
        const apiVersion = await fetchApiVersion(chainId, vault)
        expect(apiVersion).to.equal('0.4.3')
        expect(readContract.mock.calls.length).to.equal(0)
      } finally {
        firstRow.mockRestore()
        readContract.mockRestore()
      }
    })

    it('falls back to rpc when there is no thing row', async function() {
      const chainId = mainnet.id
      const vault = '0x6000000000000000000000000000000000000006'
      const firstRow = vi.spyOn(dbModule, 'firstRow').mockResolvedValue(undefined)
      const readContract = vi.spyOn(rpcs.next(chainId), 'readContract').mockResolvedValue('0.3.5')

      try {
        const apiVersion = await fetchApiVersion(chainId, vault)
        expect(apiVersion).to.equal('0.3.5')
        expect(readContract.mock.calls.length).to.equal(1)
      } finally {
        firstRow.mockRestore()
        readContract.mockRestore()
      }
    })

    it('memoizes by chainId:vault', async function() {
      const chainId = mainnet.id
      const vault = '0x7000000000000000000000000000000000000007'
      const firstRow = vi.spyOn(dbModule, 'firstRow').mockResolvedValue({ apiVersion: '0.4.6' })
      const readContract = vi.spyOn(rpcs.next(chainId), 'readContract')

      try {
        const first = await fetchApiVersion(chainId, vault)
        const second = await fetchApiVersion(chainId, vault)
        expect(first).to.equal('0.4.6')
        expect(second).to.equal('0.4.6')
        expect(firstRow.mock.calls.length).to.equal(1)
        expect(readContract.mock.calls.length).to.equal(0)
      } finally {
        firstRow.mockRestore()
        readContract.mockRestore()
      }
    })
  })
})
