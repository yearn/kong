import { z } from 'zod'
import { zeroAddress } from 'viem'
import { rpcs } from '../../../../../rpcs'
import { zhexstring } from 'lib/types'
import { fetchOrExtractErc20 } from '../../../lib'
import { fetchErc20PriceUsd } from '../../../../../prices'
import db from '../../../../../db'
import abi from '../abi'

export const ResultSchema = z.object({
  address: zhexstring,
  available: z.boolean(),
  source: z.string(),
  rewards: z.array(z.object({
    address: zhexstring,
    name: z.string(),
    symbol: z.string(),
    decimals: z.number(),
    price: z.number(),
    isFinished: z.boolean(),
    finishedAt: z.bigint(),
    apr: z.number(),
    perWeek: z.number()
  }))
})

export const SnapshotSchema = z.object({
  totalSupply: z.bigint({ coerce: true }),
  stakingToken: zhexstring.optional(),
  asset: zhexstring.optional(),
  REWARD_TOKEN: zhexstring.optional(),
  periodFinish: z.bigint({ coerce: true }).optional(),
  rewardRate: z.bigint({ coerce: true }).optional()
})

const SECONDS_PER_YEAR = 31_556_952
const SECONDS_PER_WEEK = 604_800

// The previous sequential scan included indices 0 through 20.
const REWARD_TOKEN_SLOTS = 21

async function readRewards(chainId: number, address: `0x${string}`, source: string, snapshot: z.infer<typeof SnapshotSchema>) {
  const rpc = rpcs.next(chainId)
  if (source === 'VeYFI') {
    // SnapshotExtractor already reads all three gauge fields. Retry only missing fields.
    const rewardToken = snapshot.REWARD_TOKEN ?? await rpc.readContract({
      address, abi, functionName: 'REWARD_TOKEN'
    }).catch(() => undefined)
    if (!rewardToken || rewardToken === zeroAddress) return []

    const periodFinish = snapshot.periodFinish ?? await rpc.readContract({ address, abi, functionName: 'periodFinish' })
    const rate = snapshot.rewardRate ?? await rpc.readContract({ address, abi, functionName: 'rewardRate' })
    const now = BigInt(Math.floor(Date.now() / 1000))
    return [{ rewardToken, periodFinish, rate, duration: periodFinish > now ? periodFinish - now : 0n }]
  }

  const slots = await rpc.multicall({
    contracts: Array.from({ length: REWARD_TOKEN_SLOTS }, (_, index) => ({
      address, abi, functionName: 'rewardTokens', args: [BigInt(index)]
    } as const))
  })
  const tokens: `0x${string}`[] = []
  for (const slot of slots) {
    if (slot.status === 'failure' || slot.result === zeroAddress) break
    tokens.push(slot.result)
  }
  if (!tokens.length) return []

  const data = await rpc.multicall({
    contracts: tokens.map(token => ({ address, abi, functionName: 'rewardData', args: [token] } as const)),
    allowFailure: false
  })
  return data.map(([periodFinish, rate, duration], index) => ({
    rewardToken: tokens[index], periodFinish, rate, duration
  }))
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export default async function process(chainId: number, address: `0x${string}`, data: any) {
  const snapshot = SnapshotSchema.parse(data)

  // Get thing defaults to retrieve source and vault
  const thingResult = await db.query(
    'SELECT defaults FROM thing WHERE chain_id = $1 AND address = $2 AND label = \'stakingPool\'',
    [chainId, address]
  )

  if (thingResult.rows.length === 0) {
    return {
      address,
      available: false,
      source: 'Unknown',
      rewards: []
    }
  }

  const defaults = thingResult.rows[0].defaults
  const source = defaults.source || 'Unknown'
  const vaultAddress = defaults.vault as `0x${string}`

  // Fetch vault price and decimals
  const vaultToken = await fetchOrExtractErc20(chainId, vaultAddress)
  const { priceUsd: vaultPrice } = await fetchErc20PriceUsd(chainId, vaultAddress)

  const rewardData = await readRewards(chainId, address, source, snapshot)
  const rewards = await Promise.all(rewardData.map(async ({ rewardToken, periodFinish, rate, duration }) => {
    // Fetch reward token metadata
    const rewardTokenData = await fetchOrExtractErc20(chainId, rewardToken)
    const { priceUsd: rewardPrice } = await fetchErc20PriceUsd(chainId, rewardToken)

    // Calculate APR
    const now = BigInt(Math.floor(Date.now() / 1000))
    const isFinished = periodFinish < now

    let apr = 0
    let perWeek = 0

    if (!isFinished && snapshot.totalSupply > 0n) {
      // Calculate reward per duration
      const rewardPerDuration = rate * duration

      // Normalize total supply
      const normalizedTotalSupply = Number(snapshot.totalSupply) / (10 ** Number(vaultToken.decimals))

      // Calculate APR
      const rewardPerDurationNormalized = Number(rewardPerDuration) / (10 ** Number(rewardTokenData.decimals))
      apr = (rewardPerDurationNormalized * rewardPrice) / (vaultPrice * normalizedTotalSupply)
      apr = (apr / Number(duration)) * SECONDS_PER_YEAR

      // Calculate per week
      perWeek = (Number(rate) / (10 ** Number(rewardTokenData.decimals))) * SECONDS_PER_WEEK
    }

    return {
      address: rewardToken,
      name: rewardTokenData.name,
      symbol: rewardTokenData.symbol,
      decimals: rewardTokenData.decimals,
      price: rewardPrice,
      isFinished,
      finishedAt: periodFinish,
      apr,
      perWeek
    }
  }))

  return {
    address,
    available: rewards.length > 0,
    source,
    rewards
  }
}
