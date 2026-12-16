import { compare } from 'compare-versions'
import { math, multicall3 } from 'lib'
import { estimateHeightWithAge, getBlock } from 'lib/blocks'
import { EvmLog, EvmLogSchema, Output, OutputSchema, Thing, ThingSchema, zhexstring } from 'lib/types'
import { getAddress, parseAbi } from 'viem'
import { mainnet } from 'viem/chains'
import { z } from 'zod'
import { first, query } from '../../../db'
import { Data } from '../../../extract/timeseries'
import { rpcs } from '../../../rpcs'
import { resolveTimeseriesBlock } from '../../../helpers/timeseries-block'
import vaultAbi from '../2/vault/abi'
import * as snapshot__v2 from '../2/vault/snapshot/hook'
import * as snapshot__v3 from '../3/vault/snapshot/hook'
import { readPps, readVanillaPps } from './tranches/assets'

export const APYSchema = z.object({
  chainId: z.number(),
  address: zhexstring,
  weeklyNet: z.number().optional(),
  weeklyPricePerShare: z.bigint({ coerce: true }).optional(),
  weeklyBlockNumber: z.bigint({ coerce: true }),
  monthlyNet: z.number().optional(),
  monthlyPricePerShare: z.bigint({ coerce: true }).optional(),
  monthlyBlockNumber: z.bigint({ coerce: true }),
  inceptionNet: z.number().optional(),
  inceptionPricePerShare: z.bigint({ coerce: true }).optional(),
  inceptionBlockNumber: z.bigint({ coerce: true }),
  net: z.number().optional(),
  grossApr: z.number().optional(),
  pricePerShare: z.bigint({ coerce: true }),
  lockedProfit: z.bigint({ coerce: true }).optional(),
  blockNumber: z.bigint({ coerce: true }),
  blockTime: z.bigint({ coerce: true })
})

export type APY = z.infer<typeof APYSchema>

export default async function _process(
  chainId: number,
  address: `0x${string}`,
  label: 'vault' | 'strategy',
  data: Data,
  knownBlockNumber?: bigint,
): Promise<Output[]> {
  console.info('🧮', data.outputLabel, chainId, address, (new Date(Number(data.blockTime) * 1000)).toDateString())

  const blockNumber = knownBlockNumber ?? await resolveTimeseriesBlock(chainId, data)
  if (blockNumber === undefined) return []

  if(!multicall3.supportsBlock(chainId, blockNumber)) {
    console.warn('🚨', 'block not supported', chainId, blockNumber)
    return []
  }

  const vault = await first<Thing>(ThingSchema,
    'SELECT * FROM thing WHERE chain_id = $1 AND address = $2 AND label = $3',
    [chainId, address, label]
  )

  if (!vault) return []

  const strategies: `0x${string}`[] = []
  if (compare(vault.defaults.apiVersion, '3.0.0', '>=')) {
    strategies.push(...await snapshot__v3.projectStrategies(chainId, address, blockNumber))
  } else {
    strategies.push(...await snapshot__v2.projectStrategies(chainId, address, blockNumber))
  }

  const apy = await _compute(vault, strategies, blockNumber, { includeLockedProfit: false })
  if (!apy) return []

  return OutputSchema.array().parse([
    {
      chainId, address, blockNumber: apy.blockNumber, blockTime: apy.blockTime,
      label: data.outputLabel, component: 'net', value: apy.net
    },
    {
      chainId, address, blockNumber: apy.blockNumber, blockTime: apy.blockTime,
      label: data.outputLabel, component: 'grossApr', value: apy.grossApr
    },
    {
      chainId, address, blockNumber: apy.blockNumber, blockTime: apy.blockTime,
      label: data.outputLabel, component: 'pricePerShare', value: Number(apy.pricePerShare)
    },
    {
      chainId, address, blockNumber: apy.blockNumber, blockTime: apy.blockTime,
      label: data.outputLabel, component: 'weeklyNet', value: apy.weeklyNet
    },
    {
      chainId, address, blockNumber: apy.blockNumber, blockTime: apy.blockTime,
      label: data.outputLabel, component: 'weeklyPricePerShare', value: Number(apy.weeklyPricePerShare)
    },
    {
      chainId, address, blockNumber: apy.blockNumber, blockTime: apy.blockTime,
      label: data.outputLabel, component: 'weeklyBlockNumber', value: Number(apy.weeklyBlockNumber)
    },
    {
      chainId, address, blockNumber: apy.blockNumber, blockTime: apy.blockTime,
      label: data.outputLabel, component: 'monthlyNet', value: apy.monthlyNet
    },
    {
      chainId, address, blockNumber: apy.blockNumber, blockTime: apy.blockTime,
      label: data.outputLabel, component: 'monthlyPricePerShare', value: Number(apy.monthlyPricePerShare)
    },
    {
      chainId, address, blockNumber: apy.blockNumber, blockTime: apy.blockTime,
      label: data.outputLabel, component: 'monthlyBlockNumber', value: Number(apy.monthlyBlockNumber)
    },
    {
      chainId, address, blockNumber: apy.blockNumber, blockTime: apy.blockTime,
      label: data.outputLabel, component: 'inceptionNet', value: apy.inceptionNet
    },
    {
      chainId, address, blockNumber: apy.blockNumber, blockTime: apy.blockTime,
      label: data.outputLabel, component: 'inceptionPricePerShare', value: Number(apy.inceptionPricePerShare)
    },
    {
      chainId, address, blockNumber: apy.blockNumber, blockTime: apy.blockTime,
      label: data.outputLabel, component: 'inceptionBlockNumber', value: Number(apy.inceptionBlockNumber)
    }
  ])
}

export async function _compute(
  vault: Thing,
  strategies: `0x${string}`[],
  blockNumber: bigint,
  options: { includeLockedProfit?: boolean } = {}
) {
  const { chainId, address } = vault
  const block = await getBlock(chainId, blockNumber)

  const result = APYSchema.parse({
    chainId,
    address,
    weeklyNet: undefined,
    weeklyPricePerShare: 0n,
    weeklyBlockNumber: 0n,
    monthlyNet: undefined,
    monthlyPricePerShare: 0n,
    monthlyBlockNumber: 0n,
    inceptionNet: undefined,
    inceptionPricePerShare: 0n,
    inceptionBlockNumber: 0n,
    net: undefined,
    grossApr: undefined,
    pricePerShare: 0n,
    blockNumber,
    blockTime: block.timestamp,
  })

  const inception = await getInception(vault, blockNumber)
  if (!inception) return result

  result.inceptionBlockNumber = inception.blockNumber

  // When the vault's asset is itself a yield-bearing vault (e.g. Locked yvUSD wraps yvUSD),
  // compose PPS values to capture the full economic return, not just the wrapper's bonus.
  // Require apiVersion on the inner vault to confirm it has pricePerShare() (excludes
  // non-Yearn ERC4626 like sDAI which only expose convertToAssets).
  const assetVault = vault.defaults.asset
    ? await first<Thing>(ThingSchema,
      `
         SELECT * FROM thing WHERE chain_id = $1 AND address = $2 AND label = $3 AND (defaults->'v3')::boolean IS TRUE
      `,
      [chainId, getAddress(vault.defaults.asset as `0x${string}`), 'vault'])
    : undefined
  const assetScale = assetVault ? 10n ** BigInt(assetVault.defaults.decimals ?? 0) : 1n

  const day = 24n * 60n * 60n
  const weeklyTime = block.timestamp - 7n * day
  const monthlyTime = block.timestamp - 30n * day
  const [weeklyEstimate, monthlyEstimate] = await Promise.all([
    estimateHeightWithAge(chainId, weeklyTime),
    estimateHeightWithAge(chainId, monthlyTime)
  ])
  result.weeklyBlockNumber = weeklyEstimate.height
  result.monthlyBlockNumber = monthlyEstimate.height

  // every observation goes through the shared pps reader, so a controller-backed
  // tranche and an ordinary vault are measured the same way
  result.pricePerShare = await readPps(vault, blockNumber, { blockTime: block.timestamp })
  result.inceptionPricePerShare = await readPps(vault, result.inceptionBlockNumber, { blockTime: inception.blockTime })

  if (assetVault) {
    const assetPps = await readVanillaPps(chainId, assetVault.address, blockNumber, { blockTime: block.timestamp })
    result.pricePerShare = result.pricePerShare * assetPps / assetScale
    const assetInceptionPps = await readVanillaPps(chainId, assetVault.address, result.inceptionBlockNumber, { blockTime: inception.blockTime })
    result.inceptionPricePerShare = result.inceptionPricePerShare * assetInceptionPps / assetScale
  }

  if (result.pricePerShare === result.inceptionPricePerShare) return result

  result.weeklyPricePerShare = result.weeklyBlockNumber < result.inceptionBlockNumber ? undefined :
    await readPps(vault, result.weeklyBlockNumber, { isHistorical: weeklyEstimate.historical })
  result.monthlyPricePerShare = result.monthlyBlockNumber < result.inceptionBlockNumber ? undefined :
    await readPps(vault, result.monthlyBlockNumber, { isHistorical: monthlyEstimate.historical })

  if (assetVault) {
    if (result.weeklyPricePerShare !== undefined) {
      const assetWeeklyPps = await readVanillaPps(chainId, assetVault.address, result.weeklyBlockNumber,
        { isHistorical: weeklyEstimate.historical })
      result.weeklyPricePerShare = result.weeklyPricePerShare * assetWeeklyPps / assetScale
    }
    if (result.monthlyPricePerShare !== undefined) {
      const assetMonthlyPps = await readVanillaPps(chainId, assetVault.address, result.monthlyBlockNumber,
        { isHistorical: monthlyEstimate.historical })
      result.monthlyPricePerShare = result.monthlyPricePerShare * assetMonthlyPps / assetScale
    }
  }

  result.weeklyNet = result.weeklyPricePerShare === undefined ? undefined : compoundAndAnnualizeDelta(
    { time: weeklyTime, pps: result.weeklyPricePerShare },
    { time: block.timestamp, pps: result.pricePerShare }
  )

  result.monthlyNet = result.monthlyPricePerShare === undefined ? undefined : compoundAndAnnualizeDelta(
    { time: monthlyTime, pps: result.monthlyPricePerShare },
    { time: block.timestamp, pps: result.pricePerShare }
  )

  result.inceptionNet = compoundAndAnnualizeDelta(
    { time: inception.blockTime, pps: result.inceptionPricePerShare },
    { time: block.timestamp, pps: result.pricePerShare }
  )

  const candidates: (number | undefined)[] = []
  if(chainId !== mainnet.id) {
    candidates.push(result.weeklyNet, result.monthlyNet, result.inceptionNet)
  } else {
    candidates.push(result.monthlyNet, result.weeklyNet, result.inceptionNet)
  }

  result.net = candidates.find(apy => apy !== undefined) ?? (() => { throw new Error('!candidates') })()

  const isV3 = compare(vault.defaults.apiVersion, '3.0.0', '>=')
  const annualCompoundingPeriods = isV3
    ? await getCompoundingPeriods(chainId, address, blockNumber)
    : 52
  const fees = isV3
    ? await extractFees__v3(chainId, address, strategies, blockNumber)
    : await extractFees__v2(chainId, address, vault.defaults.apiVersion, strategies, blockNumber)

  const netApr = result.net > 0
    ? annualCompoundingPeriods * Math.pow(result.net + 1, 1 / annualCompoundingPeriods) - annualCompoundingPeriods
    : 0

  result.grossApr = fees.performance === 1
    ? netApr + fees.management
    : netApr / (1 - fees.performance) + fees.management

  if(result.net < 0) {
    if(compare(vault.defaults.apiVersion, '0.3.5', '>=')) {
      result.net = 0
    }
  }

  if (options.includeLockedProfit !== false) {
    result.lockedProfit = compare(vault.defaults.apiVersion, '3.0.0', '>=')
      ? await extractLockedProfit__v3(chainId, address, blockNumber)
      : await extractLockedProfit__v2(chainId, address, blockNumber)
  }

  return result
}

async function getInception(vault: Thing, blockNumber: bigint) {
  const { chainId, address } = vault
  const [first, second] = await getFirstTwoHarvests(vault)

  if(!(first && second)) {
    console.warn('🚨', 'harvests < 2', chainId, address)
    return undefined
  }

  if(first.blockNumber > blockNumber) {
    console.warn('🚨', 'first > blockNumber', chainId, address)
    return undefined
  }

  return first
}

export async function extractFees__v2(chainId: number, vault: `0x${string}`, apiVersion: string, strategies: `0x${string}`[], blockNumber: bigint) {
  const contracts = [
    { address: vault, abi: vaultAbi, functionName: 'performanceFee' },
    { address: vault, abi: vaultAbi, functionName: 'managementFee' },
    ...strategies.map(strategy => ({
      address: vault, abi: snapshot__v2.strategiesAbi(apiVersion), functionName: 'strategies', args: [strategy]
    }))
  ]
  const [performance, management, ...strategiesMulticall] = await rpcs.next(chainId, blockNumber)
    .multicall({ contracts, blockNumber })

  const strategistFeesBps = strategiesMulticall.map(strategy => {
    if(strategy.status === 'failure') return 0n
    const { performanceFee, debtRatio } = snapshot__v2.mapStrategyParams(apiVersion, strategy.result as readonly bigint[])
    return (performanceFee * debtRatio) || 0n
  }).reduce((a, b) => a + b, 0n)

  // strategistFeesBps is a sum of performanceFee * debtRatio products, bps²
  return {
    performance: math.div(strategistFeesBps, 100_000_000n) + math.div((performance.result as bigint) ?? 0n, 10_000n),
    management: math.div((management.result as bigint) ?? 0n, 10_000n)
  }
}

async function getFirstTwoHarvests(vault: Thing) {
  return query<EvmLog>(EvmLogSchema, `
  SELECT * FROM evmlog WHERE chain_id = $1 AND address = $2 AND event_name IN ('StrategyReported', 'Reported')
  ORDER BY block_number, log_index LIMIT 2`,
  [vault.chainId, vault.address])
}

function compoundAndAnnualizeDelta(
  before: { time: bigint, pps: bigint },
  after: { time: bigint, pps: bigint }
) {
  const delta = math.div(after.pps - before.pps, before.pps || 1n)
  const period = Number(after.time - before.time) / 86_400
  return Math.pow(1 + delta, 365.2425 / period) - 1
}

export async function extractFees__v3(chainId: number, vault: `0x${string}`, strategies: `0x${string}`[], blockNumber: bigint) {
  const accountant = await extractAccountant(chainId, vault, blockNumber)
  if(!accountant) {
    try {
      const performanceFeeBps = await rpcs.next(chainId, blockNumber).readContract({
        address: vault,
        abi: parseAbi(['function performanceFee() view returns (uint16)']),
        functionName: 'performanceFee'
      })
      return {
        performance: performanceFeeBps / 10_000,
        management: 0
      }
    } catch(error) {
      console.warn('🚨', '!accountant && !performanceFees')
      return {
        performance: 0,
        management: 0
      }
    }
  }

  if(strategies.length === 0) return { performance: 0, management: 0 }

  const strategyMulticalls = strategies.map(s => [
    {
      address: vault,
      abi: parseAbi(['function strategies(address) view returns (uint256, uint256, uint256, uint256)']),
      functionName: 'strategies',
      args: [s as string]
    },
    {
      address: accountant,
      abi: parseAbi(['function useCustomConfig(address, address) view returns (bool)']),
      functionName: 'useCustomConfig',
      args: [vault, s as string]
    },
    {
      address: accountant,
      abi: parseAbi(['function customConfig(address, address) view returns (uint16, uint16, uint16, uint16, uint16, uint16)']),
      functionName: 'customConfig',
      args: [vault, s as string]
    }
  ]).flat()

  const extraMulticalls = [
    {
      address: accountant,
      abi: parseAbi(['function defaultConfig() view returns (uint16, uint16, uint16, uint16, uint16, uint16)']),
      functionName: 'defaultConfig'
    },
    {
      address: vault,
      abi: parseAbi(['function totalDebt() view returns (uint256)']),
      functionName: 'totalDebt'
    }
  ]

  const multicallResult = await rpcs.next(chainId, blockNumber).multicall({ contracts: [
    ...extraMulticalls,
    ...strategyMulticalls
  ], blockNumber})

  const defaultConfig = multicallResult[0]
  const defaultManagementFee = defaultConfig.status === 'success' ?  (defaultConfig.result as readonly [number, number, number, number, number, number])[0] : 0
  const defaultPerformanceFee = defaultConfig.status === 'success' ?  (defaultConfig.result as readonly [number, number, number, number, number, number])[1] : 0
  const totalDebt = multicallResult[1].result as bigint
  const feesBps = { management: 0, performance: 0 }

  for(let i = 0; i < strategies.length; i++) {
    const vaultParameters = multicallResult[i * 3 + 2 + 0]
    const [ activation, lastReport, currentDebt, maxDebt ] = vaultParameters.result as readonly [bigint, bigint, bigint, bigint]
    const debtRatio = math.div(currentDebt, totalDebt)

    const useCustomConfig = multicallResult[i * 3 + 2 + 1]
    if(useCustomConfig.result as boolean) {
      const customConfig = multicallResult[i * 3 + 2 + 2]
      const [ managementFee, performanceFee, refundRatio, maxFee, maxGain, maxLoss ] = customConfig.result as readonly [number, number, number, number, number, number]
      feesBps.management += debtRatio * managementFee
      feesBps.performance += debtRatio * performanceFee
    } else {
      feesBps.management += debtRatio * defaultManagementFee
      feesBps.performance += debtRatio * defaultPerformanceFee
    }
  }

  return {
    management: feesBps.management / 10_000,
    performance: feesBps.performance / 10_000
  }
}

async function extractAccountant(chainId: number, address: `0x${string}`, blockNumber: bigint) {
  try {
    return await rpcs.next(chainId, blockNumber).readContract({
      address,
      abi: parseAbi(['function accountant() view returns (address)']),
      functionName: 'accountant'
    })
  } catch(error) {
    return undefined
  }
}

const SECONDS_PER_YEAR = 31_556_952 // 365.2425 days

async function getCompoundingPeriods(chainId: number, address: `0x${string}`, blockNumber: bigint): Promise<number> {
  try {
    const profitMaxUnlockTime = await rpcs.next(chainId, blockNumber).readContract({
      address,
      abi: parseAbi(['function profitMaxUnlockTime() view returns (uint256)']),
      functionName: 'profitMaxUnlockTime',
      blockNumber
    }) as bigint
    if (profitMaxUnlockTime === 0n) return 365
    return SECONDS_PER_YEAR / Number(profitMaxUnlockTime)
  } catch(error) {
    console.warn('🚨', 'getCompoundingPeriods', 'readContract fail', chainId, address, blockNumber)
    return 365
  }
}

export async function extractLockedProfit__v2(chainId: number, address: `0x${string}`, blockNumber: bigint) {
  const DEGRADATION_COEFFICIENT = 10n ** 18n
  const multicallResult = await rpcs.next(chainId, blockNumber).multicall({ contracts: [
    {
      address, functionName: 'lastReport',
      abi: parseAbi(['function lastReport() view returns (uint256)'])
    },
    {
      address, functionName: 'lockedProfit',
      abi: parseAbi(['function lockedProfit() view returns (uint256)'])
    },
    {
      address, functionName: 'lockedProfitDegradation',
      abi: parseAbi(['function lockedProfitDegradation() view returns (uint256)'])
    }
  ], blockNumber })

  if(multicallResult.some(r => r.status === 'failure')) {
    console.warn('🚨', 'extractLockedProfit__v2', 'multicall fail', chainId, address, blockNumber)
    return undefined
  }

  const lastReport = multicallResult[0].result as bigint
  const lockedProfit = multicallResult[1].result as bigint
  const lockedProfitDegradation = multicallResult[2].result as bigint

  const lockedFundsRatio = (blockNumber - lastReport) * lockedProfitDegradation
  if(lockedFundsRatio < DEGRADATION_COEFFICIENT) {
    return lockedProfit - BigInt(Math.floor(math.div(lockedFundsRatio * lockedProfit, DEGRADATION_COEFFICIENT)))
  } else {
    return 0n
  }
}

export async function extractLockedProfit__v3(chainId: number, address: `0x${string}`, blockNumber: bigint) {
  try {
    const shares = await rpcs.next(chainId, blockNumber).readContract({
      address,
      abi: parseAbi(['function balanceOf(address) view returns (uint256)']),
      functionName: 'balanceOf',
      args: [ address ],
      blockNumber
    })
    return await rpcs.next(chainId, blockNumber).readContract({
      address,
      abi: parseAbi(['function convertToAssets(uint256) view returns (uint256)']),
      functionName: 'convertToAssets',
      args: [ shares ],
      blockNumber
    })
  } catch(error) {
    console.warn('🚨', 'extractLockedProfit__v3', 'readContract fail', chainId, address, blockNumber)
    console.warn(error)
    return undefined
  }
}

export function computeNetApr(grossApr: number, fees: { management: number; performance: number }): number {
  // Accountant invariant: total fees cap at 50% of profit, so netApr cannot be
  // worse than grossApr / 2. For non-positive gross, floor at 0 — a negative
  // "floor" is meaningless and would let netApr stay negative.
  if (grossApr <= 0) return 0
  const net = (grossApr - fees.management) * (1 - fees.performance)
  const floor = grossApr / 2
  if (net < floor) return floor
  return net
}

export function computeApy(apr: number): number {
  const result = (1 + apr / 52) ** 52 - 1
  return Number.isFinite(result) ? result : 0
}
