import { cache } from 'lib/cache'
import { EvmLog, EvmLogSchema } from 'lib/types'
import { encodeAbiParameters, encodeEventTopics, getAddress } from 'viem'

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

// Envio contract whose handlers write an ABI's mapped entities. ABIs without an
// entry (registries, factories, debt allocators) stay on RPC.
export const ENVIO_CONTRACTS: Record<string, string> = {
  'yearn/2/vault': 'YearnV2Vault',
  'yearn/2/strategy': 'YearnV2Strategy',
  'yearn/3/vault': 'YearnV3Vault',
  'yearn/3/strategy': 'YearnV3Strategy',
  'yearn/3/tranche/vault': 'YearnV3Strategy',
  'yearn/3/roleManager': 'YearnV3RoleManager'
}

export const envioCoverage = new Map<number, { at: number, blocks: Promise<Map<string, number>> }>()

async function fetchWatchedContracts(chainId: number) {
  const blocks = new Map<string, number>()
  for (let offset = 0; ; offset += 1000) {
    const response = await gql(`query ($chainId: Int!, $offset: Int!) {
      WatchedContract(where: { chainId: { _eq: $chainId } }, order_by: { id: asc }, limit: 1000, offset: $offset) { id registrationBlock }
    }`, { chainId, offset })
    const rows = response.data?.WatchedContract
    if (!Array.isArray(rows)) throw new Error('Envio response missing entity: WatchedContract')
    for (const row of rows) blocks.set(row.id, Number(row.registrationBlock))
    if (rows.length < 1000) return blocks
  }
}

function watchedContracts(chainId: number) {
  const hit = envioCoverage.get(chainId)
  if (hit && Date.now() - hit.at < 3_600_000) return hit.blocks
  const entry = { at: Date.now(), blocks: fetchWatchedContracts(chainId) }
  envioCoverage.set(chainId, entry)
  entry.blocks.catch(() => { if (envioCoverage.get(chainId) === entry) envioCoverage.delete(chainId) })
  return entry.blocks
}

// Envio watches a discovered contract from its registering event and never
// backfills, so chain progress alone does not prove a contract's history.
export async function envioWatchedFrom(chainId: number, address: `0x${string}`, abiPath: string): Promise<bigint | undefined> {
  const contract = ENVIO_CONTRACTS[abiPath]
  if (!contract || !useEnvio(chainId)) return undefined
  const block = (await watchedContracts(chainId)).get(`${chainId}_${contract}_${getAddress(address)}`)
  return block === undefined ? undefined : BigInt(block)
}

function revocationKey(chainId: number, address: `0x${string}`, abiPath: string) {
  return `envioSourceInvalid:${chainId}:${address.toLowerCase()}:${abiPath}`
}

// Events in the registering block may precede the registration, so trust
// starts on the block after it.
export async function isEnvioSourceTrusted(chainId: number, address: `0x${string}`, abiPath: string, from: bigint) {
  if (!cache.ready) return false
  try {
    const watchedFrom = await envioWatchedFrom(chainId, address, abiPath)
    if (watchedFrom === undefined || watchedFrom >= from) return false
  } catch (error) {
    console.warn('ENVIO_RPC_FALLBACK', { chainId, address, abiPath, from: String(from), phase: 'coverage', error })
    return false
  }
  return !await cache.get(revocationKey(chainId, address, abiPath))
}

export async function invalidateEnvioSource(chainId: number, address: `0x${string}`, abiPath: string) {
  if (!cache.ready) throw new Error('Envio revocation cache unavailable')
  // TTL 0 persists in Redis until the key is deleted.
  await cache.set(revocationKey(chainId, address, abiPath), true, 0)
}

const ENVIO_CONCURRENCY = 8
let envioActive = 0
const envioWaiting: (() => void)[] = []

async function gql(query: string, variables?: Record<string, unknown>): Promise<any> {
  if (envioActive < ENVIO_CONCURRENCY) envioActive++
  else await new Promise<void>(resolve => envioWaiting.push(resolve))
  try {
    for (let attempt = 0; ; attempt++) {
      const response = await fetch(process.env.ENVIO_GRAPHQL_URL || '', {
        method: 'POST',
        signal: AbortSignal.timeout(30_000),
        headers: {
          'content-type': 'application/json',
          ...(process.env.ENVIO_PASSWORD ? { authorization: `Bearer ${process.env.ENVIO_PASSWORD}` } : {})
        },
        body: JSON.stringify({ query, variables })
      })
      if (response.status === 429 && attempt < 8) {
        const reset = Number(response.headers.get('x-ratelimit-reset')) || 2 ** attempt
        await new Promise(resolve => setTimeout(resolve, reset * 1000 + Math.random() * 1000))
        continue
      }
      if (!response.ok) throw new Error(`Envio GraphQL request failed: ${response.status} ${await response.text()}`)
      const result = await response.json()
      if (result.errors?.length) {
        throw new Error(result.errors.map((error: any) => error.message || String(error)).join('; '))
      }
      return result
    }
  } finally {
    const next = envioWaiting.shift()
    if (next) next()
    else envioActive--
  }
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
  let pending = events.map((event, index) => ({ event, alias: `e${index}`, ...mappingFor(abiPath, event), block: Number(from), logIndex: -1 }))
  while (pending.length) {
    const selections = pending.map(({ event, alias, entity, address: addressField, where = '', fields = {}, block, logIndex }) => `
      ${alias}: ${entity}(
        where: {
          chainId: { _eq: $chainId }
          ${addressField}: { _eq: $address }
          ${where}
          blockNumber: { _lte: $to }
          _or: [
            { blockNumber: { _gt: ${block} } }
            { blockNumber: { _eq: ${block} }, logIndex: { _gt: ${logIndex} } }
          ]
        }
        order_by: [{ blockNumber: asc }, { logIndex: asc }]
        limit: ${ENVIO_PAGE_SIZE}
      ) {
        blockNumber blockTimestamp transactionHash transactionIndex logIndex ${event.inputs.map((input: any) => fields[input.name] ? `${input.name}: ${fields[input.name]}` : input.name).join(' ')}
      }`)
    const response = await gql(`query ($chainId: Int!, $address: String!, $to: Int!) {${selections.join('')}\n    }`, { chainId, address: getAddress(address), to: Number(to) })
    pending = pending.filter(selection => {
      const page = response.data?.[selection.alias]
      if (!Array.isArray(page)) throw new Error(`Envio response missing entity: ${selection.entity}`)
      logs.push(...page.map(row => mapEnvioRow(row, selection.event, chainId, address)))
      if (page.length < ENVIO_PAGE_SIZE) return false
      const last = page[page.length - 1]
      selection.block = Number(last.blockNumber)
      selection.logIndex = Number(last.logIndex)
      return true
    })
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
