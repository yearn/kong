import { mq, sentry } from 'lib'
import { estimateCreationBlock } from 'lib/blocks'
import { priced } from 'lib/math'
import { snakeToCamelCols } from 'lib/strings'
import { EstimatedAprSchema, EvmAddressSchema, ThingSchema, TokenMetaSchema, VaultMetaSchema, zhexstring } from 'lib/types'
import { parseAbi, toEventSelector, zeroAddress } from 'viem'
import { z } from 'zod'
import db, { getSparkline } from '../../../../../db'
import { resolveSnapshotTvl } from '../../../../../helpers/snapshot-tvl'
import { getLatestApy, getLatestEstimatedAprLabel, getLatestEstimatedAprV3, getLatestOracleApr, promoteEstimatedApr } from '../../../../../helpers/apy-apr'
import { fetchErc20PriceUsd } from '../../../../../prices'
import { rpcs } from '../../../../../rpcs'
import * as things from '../../../../../things'
import { fetchOrExtractErc20 } from '../../../lib'
import { computeApy, computeNetApr } from '../../../lib/apy'
import { getStrategyMeta, getTokenMeta, getVaultMeta } from '../../../lib/meta'
import { getRiskScore } from '../../../lib/risk'
import { Roles } from '../../../lib/types'
import accountantAbi from '../../accountant/abi'
import { registerStrategy } from '../event/StrategyChanged/hook'

export const CompositionSchema = z.object({
  address: zhexstring,
  name: z.string(),
  status: z.enum(['active', 'inactive', 'unallocated']),
  latestReportApr: z.number().nullish(),
  performance: z.object({
    estimated: EstimatedAprSchema.nullish(),
    oracle: z.object({
      netAPR: z.number().nullish(),
      netAPY: z.number().nullish(),
      apr: z.number().nullish(),
      apy: z.number().nullish()
    }).nullish(),
    historical: z.object({
      net: z.number().nullish(),
      weeklyNet: z.number().nullish(),
      monthlyNet: z.number().nullish(),
      inceptionNet: z.number().nullish()
    }).nullish()
  }).nullish(),
  activation: z.bigint(),
  lastReport: z.bigint(),
  currentDebt: z.bigint(),
  currentDebtUsd: z.number(),
  maxDebt: z.bigint(),
  maxDebtUsd: z.number(),
  performanceFee: z.bigint(),
  totalGain: z.bigint(),
  totalGainUsd: z.number(),
  totalLoss: z.bigint(),
  totalLossUsd: z.number(),
  targetDebtRatio: z.number().optional(),
  maxDebtRatio: z.number().optional()
})

export const ResultSchema = z.object({
  strategies: z.array(zhexstring),
  allocator: zhexstring.optional(),
  debts: z.array(z.object({
    strategy: zhexstring,
    activation: z.bigint(),
    lastReport: z.bigint(),
    currentDebt: z.bigint(),
    currentDebtUsd: z.number(),
    maxDebt: z.bigint(),
    maxDebtUsd: z.number(),
    performanceFee: z.bigint(),
    totalGain: z.bigint(),
    totalGainUsd: z.number(),
    totalLoss: z.bigint(),
    totalLossUsd: z.number(),
    targetDebtRatio: z.number().optional(),
    maxDebtRatio: z.number().optional()
  })),
  composition: CompositionSchema.array(),
  fees: z.object({
    managementFee: z.number(),
    performanceFee: z.number()
  }),
  locker: z.object({
    cooldownDuration: z.number(),
    withdrawalWindow: z.number(),
    lockerBonus: z.number(),
  }).optional(),
  meta: VaultMetaSchema.merge(z.object({ token: TokenMetaSchema }))
})

export const SnapshotSchema = z.object({
  accountant: EvmAddressSchema.optional(),
  role_manager: EvmAddressSchema.optional(),
  use_default_queue: z.boolean().optional(),
  get_default_queue: EvmAddressSchema.array().optional(),
  pricePerShare: z.bigint({ coerce: true }).optional()
})

type Snapshot = z.infer<typeof SnapshotSchema>

// Composition needs the publisher label even when the vault's own emission is
// strategy-scoped (dual vault/strategy address, issue #409) and the scoped
// lookup returns nothing.
export async function resolveEstimatedApr(chainId: number, address: `0x${string}`) {
  const estimatedApr = await getLatestEstimatedAprV3(chainId, address)
  const estimatedAprLabel = estimatedApr?.type ?? await getLatestEstimatedAprLabel(chainId, address)
  return { estimatedApr, estimatedAprLabel }
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export default async function process(chainId: number, address: `0x${string}`, data: any) {
  const snapshot = SnapshotSchema.parse(data)
  const strategies = await projectStrategies(chainId, address, undefined, snapshot)
  const roles = await projectRoles(chainId, address)
  if (snapshot.role_manager) appendRoleManagerPseudoRole(roles, snapshot.role_manager)

  const allocator = await projectDebtAllocator(chainId, address)

  const debts = await extractDebts(chainId, address, strategies, allocator)
  const { estimatedApr, estimatedAprLabel } = await resolveEstimatedApr(chainId, address)
  const composition = await extractComposition(chainId, address, strategies, debts, estimatedAprLabel)
  const fees = await extractFeesBps(chainId, address, snapshot)
  const locker = snapshot.accountant && snapshot.accountant !== zeroAddress
    && await things.exist(chainId, snapshot.accountant, 'vault')
    ? await extractLockerMeta(chainId, snapshot.accountant)
    : undefined
  const risk = await getRiskScore(chainId, address)
  const meta = await getVaultMeta(chainId, address)
  const token = await getTokenMeta(chainId, data.asset)
  const asset = await fetchOrExtractErc20(chainId, data.asset)

  if (snapshot.accountant) {
    if (snapshot.accountant !== zeroAddress && ! await things.exist(chainId, snapshot.accountant, 'accountant')) {
      const incept = await estimateCreationBlock(chainId, snapshot.accountant)
      await mq.add(mq.job.load.thing, ThingSchema.parse({
        chainId,
        address: snapshot.accountant,
        label: 'accountant',
        defaults: {
          inceptBlock: incept.number,
          inceptTime: incept.timestamp
        }
      }))
    }
  }

  await registerMissingStrategies(chainId, strategies)

  const sparklines = {
    tvl: await getSparkline(chainId, address, 'tvl-c', 'tvl'),
    apy: await getSparkline(chainId, address, 'apy-bwd-delta-pps', 'net')
  }

  const apy = await getLatestApy(chainId, address)
  const [oracleApr, oracleApy] = await getLatestOracleApr(chainId, address)

  // Query DB for staking pool associated with this vault
  const stakingPool = await db.query(`
    SELECT s.hook FROM snapshot s
    JOIN thing t ON s.chain_id = t.chain_id AND s.address = t.address
    WHERE t.label = 'stakingPool'
      AND t.chain_id = $1
      AND t.defaults->>'vault' = $2
    ORDER BY (t.defaults->>'inceptBlock')::bigint ASC
    LIMIT 1
  `, [chainId, address])

  const oracleNetApr = oracleApr != null
    ? computeNetApr(oracleApr, { management: fees.managementFee / 10_000, performance: fees.performanceFee / 10_000 })
    : undefined

  return {
    asset, strategies, allocator, roles, debts, composition, fees, locker,
    risk, meta: { ...meta, token },
    sparklines,
    tvl: resolveSnapshotTvl(sparklines.tvl),
    apy,
    // echo contract state so stale hook.pricePerShare from the erc4626 hook
    // (written before a vault turned yearn: true) gets overwritten on merge
    pricePerShare: snapshot.pricePerShare,
    performance: {
      estimated: estimatedApr ?? undefined,
      oracle: {
        apr: oracleApr,
        netAPR: oracleNetApr,
        apy: oracleApy,
        netAPY: oracleNetApr != null ? computeApy(oracleNetApr) : undefined,
      },
      historical: apy ? {
        net: apy.net,
        weeklyNet: apy.weeklyNet,
        monthlyNet: apy.monthlyNet,
        inceptionNet: apy.inceptionNet
      } : undefined
    },
    staking: stakingPool?.rows[0]?.hook ?? { available: false, rewards: [] }
  }
}

export async function projectStrategies(chainId: number, vault: `0x${string}`, blockNumber?: bigint, snapshot?: Snapshot) {
  const changeType = { [2 ** 0]: 'add', [2 ** 1]: 'revoke' }
  const topic = toEventSelector('event StrategyChanged(address indexed strategy, uint256 change_type)')
  const events = await db.query(`
  SELECT
    args->>'strategy' AS strategy,
    args->>'change_type' AS change_type
  FROM evmlog
  WHERE chain_id = $1 AND address = $2 AND signature = $3 AND (block_number <= $4 OR $4 IS NULL)
  ORDER BY block_number ASC, log_index ASC`,
  [chainId, vault, topic, blockNumber])
  const result: `0x${string}`[] = []
  for (const event of events.rows) {
    if (changeType[event.change_type] === 'add') {
      result.push(zhexstring.parse(event.strategy))
    } else {
      result.splice(result.indexOf(zhexstring.parse(event.strategy)), 1)
    }
  }

  for (const strategy of snapshot?.get_default_queue ?? []) {
    if (!result.includes(strategy)) { result.push(strategy) }
  }

  return result
}

// StrategyChanged is not read for vaults under EVENTS_MIN_TVL_USD, so a strategy
// can reach the vault's default queue without ever becoming a thing.
export async function registerMissingStrategies(chainId: number, strategies: `0x${string}`[]) {
  for (const strategy of strategies) {
    if (await things.exist(chainId, strategy, 'vault')) continue
    try {
      await registerStrategy(chainId, strategy)
    } catch (error) {
      console.error('🤬', '!registerStrategy', chainId, strategy, error)
      sentry.captureException(error, { tags: { component: 'ingest', hook: 'vault.snapshot.registerStrategy' }, extra: { chainId, strategy } })
    }
  }
}

export async function projectDebtAllocator(chainId: number, vault: `0x${string}`) {
  const topic = toEventSelector('event NewDebtAllocator(address indexed allocator, address indexed vault)')
  const events = await db.query(`
  SELECT args->>'allocator' AS allocator
  FROM evmlog
  WHERE chain_id = $1 AND signature = $2 AND args ? 'vault' AND args->>'vault' = $3
  ORDER BY block_number DESC, log_index DESC
  LIMIT 1`,
  [chainId, topic, vault])
  if(events.rows.length === 0) return undefined
  return zhexstring.parse(events.rows[0].allocator)
}

export async function projectRoles(chainId: number, vault: `0x${string}`) {
  const topic = toEventSelector('event RoleSet(address indexed account, uint256 indexed role)')
  const roles = await db.query(`
  WITH ranked AS (
    SELECT
      args->>'account' as account,
      (args->>'role')::bigint as role_mask,
      ROW_NUMBER() OVER(PARTITION BY args->'account' ORDER BY block_number DESC, log_index DESC) AS rn
    FROM evmlog
    WHERE
      chain_id = $1
      AND address = $2
      AND signature = $3
    ORDER BY block_number DESC, log_index DESC
  )

  SELECT account, role_mask FROM ranked WHERE rn = 1;`,
  [chainId, vault, topic])

  return z.object({
    account: zhexstring,
    roleMask: z.bigint({ coerce: true })
  }).array().parse(snakeToCamelCols(roles.rows))
}

function appendRoleManagerPseudoRole(
  roles: { account: `0x${string}`, roleMask: bigint }[],
  roleManager: `0x${string}`
) {
  const account = roles.find(r => r.account === roleManager)
  if (account) {
    account.roleMask |= BigInt(Roles.ROLE_MANAGER)
  } else {
    roles.push({ account: roleManager, roleMask: BigInt(Roles.ROLE_MANAGER) })
  }
}

export async function extractDebts(chainId: number, vault: `0x${string}`, strategies: `0x${string}`[], allocator: `0x${string}` | undefined) {
  const results: {
    strategy: `0x${string}`,
    activation: bigint,
    lastReport: bigint,
    currentDebt: bigint,
    currentDebtUsd: number,
    maxDebt: bigint,
    maxDebtUsd: number,
    performanceFee: bigint,
    totalGain: bigint,
    totalGainUsd: number,
    totalLoss: bigint,
    totalLossUsd: number,
    targetDebtRatio: number | undefined,
    maxDebtRatio: number | undefined
  }[] = []

  const snapshot = await db.query(
    `SELECT
      snapshot->'asset' AS asset,
      snapshot->'decimals' AS decimals
    FROM snapshot
    WHERE chain_id = $1 AND address = $2`,
    [chainId, vault]
  )

  const { asset, decimals } = z.object({
    asset: zhexstring.nullish(),
    decimals: z.number({ coerce: true }).nullish()
  }).parse(snapshot.rows[0] || {})

  if (asset && decimals && strategies.length > 0) {
    const contracts = strategies.flatMap(strategy => [
      {
        address: vault, functionName: 'strategies', args: [strategy],
        abi: parseAbi(['function strategies(address) view returns (uint256, uint256, uint256, uint256)'])
      },
      {
        address: strategy, functionName: 'performanceFee',
        abi: parseAbi(['function performanceFee() view returns (uint16)'])
      },
      ...(allocator ? [
        {
          address: allocator, functionName: 'getStrategyTargetRatio', args: [strategy],
          abi: parseAbi(['function getStrategyTargetRatio(address) view returns (uint256)'])
        },
        {
          address: allocator, functionName: 'getStrategyMaxRatio', args: [strategy],
          abi: parseAbi(['function getStrategyMaxRatio(address) view returns (uint256)'])
        }
      ] : [])
    ])

    const reads = await rpcs.next(chainId).multicall({ contracts })
    const price = await fetchErc20PriceUsd(chainId, asset)
    const width = allocator ? 4 : 2
    for (const [index, strategy] of strategies.entries()) {
      // Keep failed fields in their original slots, including across viem chunks.
      const [params, fee, target, max] = reads.slice(index * width, (index + 1) * width)
      const [activation, lastReport, currentDebt, maxDebt] = params.result
        ? params.result as readonly [bigint, bigint, bigint, bigint]
        : [0n, 0n, 0n, 0n]
      const performanceFee = fee.result ? BigInt(fee.result as number) : 0n
      const targetDebtRatio = target?.result ? Number(target.result) : undefined
      const maxDebtRatio = max?.result ? Number(max.result) : undefined

      // V3 contracts don't track totalGain and totalLoss at the strategy level
      const totalGain = 0n
      const totalLoss = 0n

      results.push({
        strategy,
        activation,
        lastReport,
        currentDebt,
        currentDebtUsd: priced(currentDebt, decimals, price.priceUsd),
        maxDebt,
        maxDebtUsd: priced(maxDebt, decimals, price.priceUsd),
        performanceFee,
        totalGain,
        totalGainUsd: 0,
        totalLoss,
        totalLossUsd: 0,
        targetDebtRatio,
        maxDebtRatio
      })
    }
  }

  return results
}

async function fetchStrategySnapshots(chainId: number, strategies: `0x${string}`[]) {
  if (strategies.length === 0) return []

  const result = await db.query(`
    SELECT
      address,
      snapshot->>'name' as name,
      hook->'performance' as performance,
      hook->'lastReportDetail'->'apr'->>'net' as "latestReportApr"
    FROM snapshot
    WHERE chain_id = $1 AND address = ANY($2)
  `, [chainId, strategies])

  return z.object({
    address: zhexstring,
    name: z.string().nullish(),
    performance: z.object({
      estimated: EstimatedAprSchema.nullish(),
      oracle: z.object({
        apr: z.number().nullish(),
        apy: z.number().nullish()
      }).nullish(),
      historical: z.object({
        net: z.number().nullish(),
        weeklyNet: z.number().nullish(),
        monthlyNet: z.number().nullish(),
        inceptionNet: z.number().nullish()
      }).nullish()
    }).nullish(),
    latestReportApr: z.string().nullish()
  }).array().parse(result.rows)
}

async function fetchStrategyPerformance(
  chainId: number,
  strategies: `0x${string}`[],
  estimatedAprLabel?: string
) {
  if (strategies.length === 0) return new Map<string, any>()

  const labels = ['apr-oracle', 'apy-bwd-delta-pps']
  if (estimatedAprLabel) labels.push(estimatedAprLabel)

  // series_time predicate enables hypertable chunk exclusion; without it
  // every chunk of `output` is scanned. 30d window comfortably covers any
  // active strategy — stale labels just won't show up, which is the
  // intent for "latest performance".
  const result = await db.query(`
    SELECT address, label, component, value
    FROM (
      SELECT address, label, component, value, series_time,
        MAX(series_time) OVER (PARTITION BY address, label) AS latest
      FROM output
      WHERE chain_id = $1
        AND address = ANY($2)
        AND label = ANY($3)
        AND series_time >= now() - interval '30 days'
    ) o
    WHERE series_time = latest
  `, [chainId, strategies, labels])

  const map = new Map<string, any>()
  const estimatedComponents = new Map<string, Record<string, number>>()

  for (const row of result.rows) {
    const addr = row.address.toLowerCase()
    if (!map.has(addr)) map.set(addr, { oracle: {}, historical: {} })
    const perf = map.get(addr)

    if (row.label === 'apr-oracle') {
      if (row.component === 'apr') perf.oracle.apr = row.value ?? 0
      if (row.component === 'apy') perf.oracle.apy = row.value ?? 0
    } else if (row.label === 'apy-bwd-delta-pps') {
      if (row.component === 'net') perf.historical.net = row.value ?? null
      if (row.component === 'weeklyNet') perf.historical.weeklyNet = row.value ?? null
      if (row.component === 'monthlyNet') perf.historical.monthlyNet = row.value ?? null
      if (row.component === 'inceptionNet') perf.historical.inceptionNet = row.value ?? null
    } else if (estimatedAprLabel && row.label === estimatedAprLabel) {
      if (!estimatedComponents.has(addr)) estimatedComponents.set(addr, {})
      if (row.value != null && row.component != null) estimatedComponents.get(addr)![row.component] = row.value
    }
  }

  for (const [addr, components] of estimatedComponents) {
    map.get(addr).estimated = promoteEstimatedApr(estimatedAprLabel!, components)
  }

  return map
}

export async function extractComposition(
  chainId: number,
  vault: `0x${string}`,
  strategies: `0x${string}`[],
  debts: Awaited<ReturnType<typeof extractDebts>>,
  estimatedAprLabel?: string
) {
  // Fetch vault snapshot data for queue context
  const vaultSnapshot = await db.query(`
    SELECT
      hook->'strategies' as strategies,
      snapshot->'get_default_queue' as "defaultQueue",
      snapshot->'use_default_queue' as "useDefaultQueue"
    FROM snapshot
    WHERE chain_id = $1 AND address = $2
  `, [chainId, vault])

  const { defaultQueue } = z.object({
    strategies: z.array(zhexstring).nullish(),
    defaultQueue: z.array(zhexstring).nullish()
  }).parse(vaultSnapshot.rows[0] || {})

  // Batch-fetch strategy snapshots for name and APR
  const strategySnapshots = await fetchStrategySnapshots(chainId, strategies)
  const strategyPerformanceMap = await fetchStrategyPerformance(chainId, strategies, estimatedAprLabel)

  const composition: z.infer<typeof CompositionSchema>[] = []

  for (const strategy of strategies) {
    const debt = debts.find(d => d.strategy === strategy)
    const snapshot = strategySnapshots.find(s => s.address.toLowerCase() === strategy.toLowerCase())

    // Fetch strategy metadata (try vault meta first for dual-role addresses)
    const vaultMeta = await getVaultMeta(chainId, strategy)
    const meta = vaultMeta?.displayName ? vaultMeta : await getStrategyMeta(chainId, strategy)

    // Coalesce name: snapshot.name → meta.name → "Unknown"
    const name = snapshot?.name || meta?.displayName || 'Unknown'

    // Parse latestReportApr
    const latestReportApr = snapshot?.latestReportApr ? parseFloat(snapshot.latestReportApr) : null

    const strategyPerformance = strategyPerformanceMap.get(strategy.toLowerCase())
    const performance = (snapshot?.performance || strategyPerformance)
      ? {
        ...(snapshot?.performance ?? {}),
        ...(strategyPerformance ?? {})
      }
      : undefined

    // Compute status based on debt and queue membership
    let status: 'active' | 'inactive' | 'unallocated'
    if (debt && debt.currentDebt > 0n) {
      status = 'active'
    } else if (defaultQueue?.includes(strategy)) {
      status = 'inactive'
    } else {
      status = 'unallocated'
    }

    composition.push({
      address: strategy,
      name,
      status,
      performance,
      latestReportApr,
      activation: debt?.activation ?? 0n,
      lastReport: debt?.lastReport ?? 0n,
      currentDebt: debt?.currentDebt ?? 0n,
      currentDebtUsd: debt?.currentDebtUsd ?? 0,
      maxDebt: debt?.maxDebt ?? 0n,
      maxDebtUsd: debt?.maxDebtUsd ?? 0,
      performanceFee: debt?.performanceFee ?? 0n,
      totalGain: debt?.totalGain ?? 0n,
      totalGainUsd: debt?.totalGainUsd ?? 0,
      totalLoss: debt?.totalLoss ?? 0n,
      totalLossUsd: debt?.totalLossUsd ?? 0,
      targetDebtRatio: debt?.targetDebtRatio,
      maxDebtRatio: debt?.maxDebtRatio
    })
  }

  try {
    return CompositionSchema.array().parse(composition)
  } catch(err) {
    console.error('🤬', '!extractComposition', err)
    sentry.captureException(err, { tags: { component: 'ingest', hook: 'vault.snapshot.extractComposition' }, extra: { chainId, vault } })
    throw err
  }
}

async function extractLockerMeta(chainId: number, accountant: `0x${string}`) {
  try {
    const [cooldownDuration, withdrawalWindow, feeConfig] = await rpcs.next(chainId).multicall({
      contracts: [
        {
          address: accountant,
          abi: parseAbi(['function cooldownDuration() view returns (uint256)']),
          functionName: 'cooldownDuration',
        },
        {
          address: accountant,
          abi: parseAbi(['function withdrawalWindow() view returns (uint256)']),
          functionName: 'withdrawalWindow',
        },
        {
          address: accountant,
          abi: parseAbi(['function feeConfig() view returns (uint16, uint16, uint16)']),
          functionName: 'feeConfig',
        },
      ],
      allowFailure: true,
    })
    if (cooldownDuration.status === 'failure' || withdrawalWindow.status === 'failure') return undefined

    return {
      cooldownDuration: Number(cooldownDuration.result),
      withdrawalWindow: Number(withdrawalWindow.result),
      lockerBonus: feeConfig.status === 'success' ? feeConfig.result[2] : 0,
    }
  } catch {
    return undefined
  }
}

export async function extractFeesBps(chainId: number, address: `0x${string}`, snapshot: Snapshot) {
  try {
    if (snapshot.accountant && snapshot.accountant !== zeroAddress) {
      try {
        const feeConfig = await rpcs.next(chainId).readContract({
          address: snapshot.accountant,
          abi: accountantAbi,
          functionName: 'getVaultConfig',
          args: [address]
        })

        return {
          managementFee: feeConfig?.[0] ?? 0,
          performanceFee: feeConfig?.[1] ?? 0
        }
      } catch {
        try {
          const feeConfig = await rpcs.next(chainId).readContract({
            address: snapshot.accountant,
            abi: accountantAbi,
            functionName: 'defaultConfig',
          })

          return {
            managementFee: feeConfig[0],
            performanceFee: feeConfig[1]
          }
        } catch {
          // Try feeConfig() — LockedYvUSD non-standard accountant interface
          const feeConfig = await rpcs.next(chainId).readContract({
            address: snapshot.accountant!,
            abi: parseAbi(['function feeConfig() view returns (uint16, uint16, uint16)']),
            functionName: 'feeConfig',
          })

          return {
            managementFee: feeConfig[0],
            performanceFee: feeConfig[1]
          }
        }
      }
    } else {
      // No accountant, try to call performanceFee directly on vault
      try {
        const performanceFee = await rpcs.next(chainId).readContract({
          address,
          abi: parseAbi(['function performanceFee() view returns (uint16)']),
          functionName: 'performanceFee'
        })

        return {
          managementFee: 0,
          performanceFee: performanceFee
        }

      } catch {
        return {
          managementFee: 0,
          performanceFee: 0
        }
      }
    }

  } catch(err) {
    console.error('🤬', '!extractFeesBps', err)
    sentry.captureException(err, { tags: { component: 'ingest', hook: 'vault.snapshot.extractFeesBps' } })
    return {
      managementFee: 0,
      performanceFee: 0
    }
  }
}
