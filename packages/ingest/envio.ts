import { cache } from 'lib/cache'
import { EvmLog, EvmLogSchema } from 'lib/types'
import { encodeAbiParameters, encodeEventTopics, getAddress } from 'viem'
import { z } from 'zod'

export const ENVIO_ENTITIES: Record<string, { entity: string, address: string, where?: string, fields?: Record<string, string> }> = {
  'yearn/2/registry:NewVault': { entity: 'V2RegistryNewVault', address: 'registryAddress' },
  'yearn/2/registry:NewExperimentalVault': { entity: 'V2RegistryNewExperimentalVault', address: 'registryAddress' },
  'yearn/2/registry2:NewVault': { entity: 'V2Registry2NewVault', address: 'registryAddress' },
  'yearn/2/strategy:Harvested': { entity: 'V2StrategyHarvested', address: 'strategyAddress' },
  'yearn/2/vault:StrategyMigrated': { entity: 'V2StrategyMigrated', address: 'vaultAddress' },
  'yearn/2/vault:StrategyRevoked': { entity: 'V2StrategyRevoked', address: 'vaultAddress' },
  'yearn/2/vault:Transfer': { entity: 'Transfer', address: 'vaultAddress' },
  'yearn/3/debtManagerFactory:NewDebtAllocator': { entity: 'NewDebtAllocator', address: 'factoryAddress' },
  'yearn/3/registry:NewEndorsedVault': { entity: 'V3RegistryNewEndorsedVault', address: 'registryAddress' },
  'yearn/3/registry3:NewEndorsedVault': { entity: 'V3RegistryNewEndorsedVault', address: 'registryAddress' },
  'yearn/3/roleManager:AddedNewVault': { entity: 'V3RoleManagerAddedNewVault', address: 'roleManagerAddress' },
  'yearn/3/roleManagerFactory:NewProject': { entity: 'V3RoleManagerFactoryNewProject', address: 'factoryAddress' },
  'yearn/3/splitter/factory:NewSplitter': { entity: 'V3SplitterNewSplitter', address: 'factoryAddress' },
  'yearn/3/yieldSplitter/factory:NewYieldSplitter': { entity: 'V3YieldSplitterNewYieldSplitter', address: 'factoryAddress' },
  'yearn/3/strategy:Reported': { entity: 'V3StrategyReported', address: 'strategyAddress' },
  'yearn/3/vault:StrategyChanged': { entity: 'StrategyChanged', address: 'vaultAddress' },
  'yearn/3/vault:StrategyReported': { entity: 'StrategyReported', address: 'vaultAddress' },
  'yearn/3/vault:Transfer': { entity: 'Transfer', address: 'vaultAddress' },
  'yearn/3/vault:Deposit': { entity: 'Deposit', address: 'vaultAddress' },
  'yearn/3/vaultFactory:NewVault': { entity: 'V3VaultFactoryNewVault', address: 'factoryAddress' },
  'yearn/governance/votingEscrow:VestingEscrowCreated': { entity: 'VotingEscrowCreated', address: 'factoryAddress' },
  'yearn/staking/registry/juiced:StakingPoolAdded': { entity: 'StakingPoolAdded', address: 'registryAddress' },
  'yearn/staking/registry/opboost:StakingPoolAdded': { entity: 'StakingPoolAdded', address: 'registryAddress' },
  'yearn/staking/registry/v3:StakingPoolAdded': { entity: 'StakingPoolAdded', address: 'registryAddress' },
  'yearn/3/vault:Withdraw': { entity: 'Withdraw', address: 'vaultAddress' },
  'yearn/3/vault:DebtUpdated': { entity: 'DebtUpdated', address: 'vaultAddress' },
  'yearn/3/vault:RoleSet': { entity: 'RoleSet', address: 'vaultAddress' },
  'yearn/3/vault:UpdateRoleManager': { entity: 'UpdateRoleManager', address: 'vaultAddress' },
  'yearn/3/vault:UpdateAccountant': { entity: 'UpdateAccountant', address: 'vaultAddress' },
  'yearn/3/vault:UpdateDepositLimitModule': { entity: 'UpdateDepositLimitModule', address: 'vaultAddress' },
  'yearn/3/vault:UpdateWithdrawLimitModule': { entity: 'UpdateWithdrawLimitModule', address: 'vaultAddress' },
  'yearn/3/vault:UpdateDefaultQueue': { entity: 'UpdateDefaultQueue', address: 'vaultAddress' },
  'yearn/3/vault:UpdateUseDefaultQueue': { entity: 'UpdateUseDefaultQueue', address: 'vaultAddress' },
  'yearn/3/vault:UpdatedMaxDebtForStrategy': { entity: 'UpdatedMaxDebtForStrategy', address: 'vaultAddress' },
  'yearn/3/vault:UpdateDepositLimit': { entity: 'UpdateDepositLimit', address: 'vaultAddress' },
  'yearn/3/vault:UpdateMinimumTotalIdle': { entity: 'UpdateMinimumTotalIdle', address: 'vaultAddress' },
  'yearn/3/vault:UpdateProfitMaxUnlockTime': { entity: 'UpdateProfitMaxUnlockTime', address: 'vaultAddress' },
  'yearn/3/vault:DebtPurchased': { entity: 'DebtPurchased', address: 'vaultAddress' },
  'yearn/3/vault:Shutdown': { entity: 'Shutdown', address: 'vaultAddress' },
  'yearn/3/strategy:NewTokenizedStrategy': { entity: 'V3TokenizedStrategyDeployed', address: 'strategyAddress' },
  'yearn/3/strategy:StrategyShutdown': { entity: 'V3StrategyShutdown', address: 'strategyAddress' },
  'yearn/3/tranche/vault:NewTokenizedStrategy': { entity: 'V3TokenizedStrategyDeployed', address: 'strategyAddress' },
  'yearn/3/tranche/vault:Reported': { entity: 'V3StrategyReported', address: 'strategyAddress' },
  'yearn/3/tranche/vault:StrategyShutdown': { entity: 'V3StrategyShutdown', address: 'strategyAddress' },
  'yearn/3/debtAllocator:GovernanceTransferred': { entity: 'GovernanceTransferred', address: 'allocatorAddress' },
  'yearn/3/debtAllocator:UpdateKeeper': { entity: 'UpdateKeeper', address: 'allocatorAddress' },
  'yearn/3/debtAllocator:UpdateMaxAcceptableBaseFee': { entity: 'UpdateMaxAcceptableBaseFee', address: 'allocatorAddress' },
  'yearn/3/debtAllocator:UpdateMaxDebtUpdateLoss': { entity: 'UpdateMaxDebtUpdateLoss', address: 'allocatorAddress' },
  'yearn/3/debtAllocator:UpdateMinimumChange': { entity: 'UpdateMinimumChange', address: 'allocatorAddress' },
  'yearn/3/debtAllocator:UpdateMinimumWait': { entity: 'UpdateMinimumWait', address: 'allocatorAddress' },
  'yearn/3/debtAllocator:UpdateStrategyDebtRatios': { entity: 'UpdateStrategyDebtRatios', address: 'allocatorAddress' },
  'yearn/3/roleManager:RemovedVault': { entity: 'V3RoleManagerRemovedVault', address: 'roleManagerAddress' },
  'yearn/2/vault:Deposit': { entity: 'V2Deposit', address: 'vaultAddress' },
  'yearn/2/vault:Withdraw': { entity: 'V2Withdraw', address: 'vaultAddress' },
  'yearn/2/vault:Sweep': { entity: 'V2Sweep', address: 'vaultAddress' },
  'yearn/2/vault:LockedProfitDegradationUpdated': { entity: 'V2LockedProfitDegradationUpdated', address: 'vaultAddress' },
  'yearn/2/vault:FeeReport': { entity: 'V2FeeReport', address: 'vaultAddress' },
  'yearn/2/vault:WithdrawFromStrategy': { entity: 'V2WithdrawFromStrategy', address: 'vaultAddress' },
  'yearn/2/vault:UpdateGovernance': { entity: 'V2UpdateGovernance', address: 'vaultAddress' },
  'yearn/2/vault:UpdateManagement': { entity: 'V2UpdateManagement', address: 'vaultAddress' },
  'yearn/2/vault:UpdateRewards': { entity: 'V2UpdateRewards', address: 'vaultAddress' },
  'yearn/2/vault:UpdateDepositLimit': { entity: 'V2UpdateDepositLimit', address: 'vaultAddress' },
  'yearn/2/vault:UpdatePerformanceFee': { entity: 'V2UpdatePerformanceFee', address: 'vaultAddress' },
  'yearn/2/vault:UpdateManagementFee': { entity: 'V2UpdateManagementFee', address: 'vaultAddress' },
  'yearn/2/vault:UpdateGuardian': { entity: 'V2UpdateGuardian', address: 'vaultAddress' },
  'yearn/2/vault:EmergencyShutdown': { entity: 'V2EmergencyShutdown', address: 'vaultAddress' },
  'yearn/2/vault:UpdateWithdrawalQueue': { entity: 'V2UpdateWithdrawalQueue', address: 'vaultAddress' },
  'yearn/2/vault:StrategyUpdateDebtRatio': { entity: 'V2StrategyUpdateDebtRatio', address: 'vaultAddress' },
  'yearn/2/vault:StrategyUpdateMaxDebtPerHarvest': { entity: 'V2StrategyUpdateMaxDebtPerHarvest', address: 'vaultAddress' },
  'yearn/2/vault:StrategyUpdatePerformanceFee': { entity: 'V2StrategyUpdatePerformanceFee', address: 'vaultAddress' },
  'yearn/2/vault:StrategyRemovedFromQueue': { entity: 'V2StrategyRemovedFromQueue', address: 'vaultAddress' },
  'yearn/2/vault:StrategyAddedToQueue': { entity: 'V2StrategyAddedToQueue', address: 'vaultAddress' },
  'yearn/2/vault:NewPendingGovernance': { entity: 'V2NewPendingGovernance', address: 'vaultAddress' },
  'yearn/staking/registry/veyfi:Register': { entity: 'VeyfiGaugeRegistered', address: 'registryAddress' },
  'yearn/2/vault:StrategyAdded(address,uint256,uint256,uint256,uint256)': { entity: 'V2StrategyAdded', address: 'vaultAddress' },
  'yearn/2/vault:StrategyAdded(address,uint256,uint256,uint256)': { entity: 'V2StrategyAddedLegacy', address: 'vaultAddress' },
  'yearn/2/vault:StrategyReported(address,uint256,uint256,uint256,uint256,uint256,uint256,uint256,uint256)': { entity: 'V2StrategyReported', address: 'vaultAddress', where: 'legacy: { _eq: false }' },
  'yearn/2/vault:StrategyReported(address,uint256,uint256,uint256,uint256,uint256,uint256,uint256)': { entity: 'V2StrategyReported', address: 'vaultAddress', where: 'legacy: { _eq: true }' },
  'yearn/3/strategy:Transfer': { entity: 'Transfer', address: 'vaultAddress', fields: { from: 'sender', to: 'receiver' } },
  'yearn/3/strategy:Deposit': { entity: 'Deposit', address: 'vaultAddress', fields: { caller: 'sender' } },
  'yearn/3/strategy:Withdraw': { entity: 'Withdraw', address: 'vaultAddress', fields: { caller: 'sender' } },
  'yearn/3/tranche/vault:Transfer': { entity: 'Transfer', address: 'vaultAddress', fields: { from: 'sender', to: 'receiver' } },
  'yearn/3/tranche/vault:Deposit': { entity: 'Deposit', address: 'vaultAddress', fields: { caller: 'sender' } },
  'yearn/3/tranche/vault:Withdraw': { entity: 'Withdraw', address: 'vaultAddress', fields: { caller: 'sender' } }
}

const ENVIO_PAGE_SIZE = 1000

function mappingFor(abiPath: string, event: any) {
  return ENVIO_ENTITIES[`${abiPath}:${event.name}(${event.inputs.map((input: any) => input.type).join(',')})`]
    ?? ENVIO_ENTITIES[`${abiPath}:${event.name}`]
}

export function partitionEnvioEvents(abiPath: string, events: readonly any[]) {
  return {
    mapped: events.filter(event => mappingFor(abiPath, event)),
    unmapped: events.filter(event => !mappingFor(abiPath, event))
  }
}

export function useEnvio(chainId: number): boolean {
  if ((process.env.USE_ENVIO || '').trim().toLowerCase() !== 'true') return false
  return (process.env.ENVIO_CHAINS || '')
    .split(',')
    .map(value => Number(value.trim()))
    .includes(chainId)
}

const CoverageSchema = z.object({
  chainId: z.number().int().positive(),
  address: z.string().transform(value => getAddress(value)),
  abiPath: z.string(),
  fromBlock: z.bigint({ coerce: true }).nonnegative(),
  confirmationId: z.string().min(1).default('initial')
}).array()

let coverageConfig: string | undefined
let coverageBySource = new Map<string, { fromBlock: bigint, confirmationId: string }>()

function sourceKey(chainId: number, address: string, abiPath: string) {
  return `${chainId}:${address.toLowerCase()}:${abiPath}`
}

// Validate/checksum once per configuration, then use constant-time source lookups.
export function envioSourceStart(chainId: number, address: `0x${string}`, abiPath: string) {
  if (!useEnvio(chainId)) return undefined
  const config = process.env.ENVIO_CONFIRMED_SOURCES || '[]'
  if (config !== coverageConfig) {
    const coverage = CoverageSchema.parse(JSON.parse(config))
    const next = new Map<string, { fromBlock: bigint, confirmationId: string }>()
    for (const source of coverage) {
      const key = sourceKey(source.chainId, source.address, source.abiPath)
      const previous = next.get(key)
      if (previous && previous.confirmationId !== source.confirmationId) throw new Error(`Conflicting Envio confirmation ids: ${key}`)
      next.set(key, previous === undefined || source.fromBlock > previous.fromBlock ? source : previous)
    }
    coverageBySource = next
    coverageConfig = config
  }
  return coverageBySource.get(sourceKey(chainId, address, abiPath))?.fromBlock
}

// Chain progress alone does not prove a contract's historical coverage.
export function isEnvioSourceCovered(chainId: number, address: `0x${string}`, abiPath: string, from: bigint) {
  const start = envioSourceStart(chainId, address, abiPath)
  return start !== undefined && start <= from
}

function revocationKey(chainId: number, address: `0x${string}`, abiPath: string) {
  envioSourceStart(chainId, address, abiPath)
  const source = coverageBySource.get(sourceKey(chainId, address, abiPath))
  if (!source) throw new Error('Cannot revoke an unconfirmed Envio source')
  return `envioSourceInvalid:${sourceKey(chainId, address, abiPath)}:${source.confirmationId}`
}

export async function isEnvioSourceTrusted(chainId: number, address: `0x${string}`, abiPath: string, from: bigint) {
  if (!isEnvioSourceCovered(chainId, address, abiPath, from) || !cache.ready) return false
  return !await cache.get(revocationKey(chainId, address, abiPath))
}

export async function invalidateEnvioSource(chainId: number, address: `0x${string}`, abiPath: string) {
  if (!cache.ready) throw new Error('Envio revocation cache unavailable')
  // TTL 0 persists in Redis until independently reconfirmed with a new id.
  await cache.set(revocationKey(chainId, address, abiPath), true, 0)
}

async function gql(query: string, variables?: Record<string, unknown>): Promise<any> {
  const response = await fetch(process.env.ENVIO_GRAPHQL_URL || '', {
    method: 'POST',
    signal: AbortSignal.timeout(30_000),
    headers: {
      'content-type': 'application/json',
      'x-hasura-admin-secret': process.env.ENVIO_HASURA_ADMIN_SECRET || ''
    },
    body: JSON.stringify({ query, variables })
  })
  if (!response.ok) throw new Error(`Envio GraphQL request failed: ${response.status} ${await response.text()}`)
  const result = await response.json()
  if (result.errors?.length) {
    throw new Error(result.errors.map((error: any) => error.message || String(error)).join('; '))
  }
  return result
}

export async function envioProgressBlock(chainId: number): Promise<bigint> {
  const result = await cache.wrap(`envioProgressBlock:${chainId}`, async () => {
    const response = await gql('query ($chainId: Int!) { chain_metadata(where: { chain_id: { _eq: $chainId } }) { chain_id latest_processed_block } }', { chainId })
    const entries = response.data?.chain_metadata
    if (!Array.isArray(entries)) throw new Error('Envio response missing chain_metadata')
    const entry = entries.find((value: any) => Number(value?.chain_id) === chainId)
    if (!entry || entry.latest_processed_block === undefined || entry.latest_processed_block === null) {
      throw new Error(`Envio progress block missing for chain ${chainId}`)
    }
    return String(entry.latest_processed_block)
  }, 30_000)
  return BigInt(result)
}

export class EnvioLagError extends Error {
  constructor(readonly chainId: number, readonly to: bigint, readonly progress: bigint) {
    super(`Envio behind for chain ${chainId}: to ${to} > progress ${progress}`)
    this.name = 'EnvioLagError'
  }
}

export async function fetchEnvioLogs(
  chainId: number,
  address: `0x${string}`,
  from: bigint,
  to: bigint,
  events: readonly any[],
  abiPath: string
): Promise<EvmLog[]> {
  const { unmapped } = partitionEnvioEvents(abiPath, events)
  if (unmapped.length) throw new Error(`Unmapped Envio events: ${abiPath} ${unmapped.map(event => event.name).join(', ')}`)
  if (!events.length) return []
  const progress = await envioProgressBlock(chainId)
  if (to > progress) throw new EnvioLagError(chainId, to, progress)

  const logs: EvmLog[] = []
  for (const event of events) {
    const { entity, address: addressField, where = '', fields = {} } = mappingFor(abiPath, event)

    const query = `query ($chainId: Int!, $address: String!, $to: Int!, $block: Int!, $logIndex: Int!) {
      ${entity}(
        where: {
          chainId: { _eq: $chainId }
          ${addressField}: { _eq: $address }
          ${where}
          blockNumber: { _lte: $to }
          _or: [
            { blockNumber: { _gt: $block } }
            { blockNumber: { _eq: $block }, logIndex: { _gt: $logIndex } }
          ]
        }
        order_by: [{ blockNumber: asc }, { logIndex: asc }]
        limit: ${ENVIO_PAGE_SIZE}
      ) {
        blockNumber blockTimestamp transactionHash transactionIndex logIndex ${event.inputs.map((input: any) => fields[input.name] ? `${input.name}: ${fields[input.name]}` : input.name).join(' ')}
      }
    }`
    let cursor = { block: Number(from), logIndex: -1 }
    for (;;) {
      const response = await gql(query, { chainId, address: getAddress(address), to: Number(to), ...cursor })
      const page = response.data?.[entity]
      if (!Array.isArray(page)) throw new Error(`Envio response missing entity: ${entity}`)
      logs.push(...page.map(row => mapEnvioRow(row, event, chainId, address)))
      if (page.length < ENVIO_PAGE_SIZE) break
      const last = page[page.length - 1]
      cursor = { block: Number(last.blockNumber), logIndex: Number(last.logIndex) }
    }
  }
  return logs.sort((a, b) => Number(a.blockNumber - b.blockNumber) || a.logIndex - b.logIndex)
}

export function mapEnvioRow(row: any, event: any, chainId: number, address: `0x${string}`): EvmLog {
  if (row.blockNumber == null || row.blockTimestamp == null) {
    throw new Error(`Envio row missing block fields: ${event.name} ${chainId} ${address}`)
  }
  if (!row.transactionHash || row.transactionIndex === undefined || row.transactionIndex === null) {
    throw new Error(`Envio row missing tx fields: ${event.name} ${chainId} ${address} ${row.blockNumber}:${row.logIndex}`)
  }
  const args = Object.fromEntries(event.inputs.map((input: any) => [input.name, coerceValue(row[input.name], input.type)]))
  const indexed = event.inputs.filter((input: any) => input.indexed)
  const indexedArgs = Object.fromEntries(indexed.map((input: any) => [input.name, args[input.name]]))
  const topics = encodeEventTopics({ abi: [event], eventName: event.name, args: indexedArgs } as any)
    .map((topic, i) => topic ?? encodeAbiParameters([indexed[i - 1]], [args[indexed[i - 1].name]]))

  return EvmLogSchema.parse({
    chainId,
    address: getAddress(address),
    eventName: event.name,
    signature: topics[0],
    topics,
    args,
    hook: {},
    blockNumber: BigInt(row.blockNumber),
    blockTime: BigInt(row.blockTimestamp),
    logIndex: row.logIndex,
    transactionHash: row.transactionHash,
    transactionIndex: row.transactionIndex
  })
}

function coerceValue(value: any, type: string): any {
  if (value === null || value === undefined) throw new Error(`Envio row missing ${type} argument`)
  const array = type.endsWith(']')
  const elementType = array ? type.slice(0, type.lastIndexOf('[')) : type
  if (array) return value.map((item: any) => coerceValue(item, elementType))
  const integer = /^u?int(\d*)$/.exec(type)
  if (integer) return Number(integer[1] || 256) <= 48 ? Number(value) : BigInt(value)
  if (type === 'address') return getAddress(value)
  return value
}
