import { EvmAddressSchema, zhexstring } from 'lib/types'
import { toEventSelector } from 'viem'
import { z } from 'zod'
import db from '../../../../../db'
import { rpcs } from '../../../../../rpcs'
import roleManagerAbi from '../../roleManager/abi'

export const SnapshotSchema = z.object({
  accountant: EvmAddressSchema.optional(),
  role_manager: EvmAddressSchema.optional()
})

export default async function process(chainId: number, address: `0x${string}`) {
  const projects = await projectProjects(chainId, address)
  return { projects }
}

async function projectProjects(chainId: number, vault: `0x${string}`, blockNumber?: bigint) {
  const topic = toEventSelector('event NewProject(bytes32 indexed projectId, address indexed roleManager)')

  const events = await db.query(`
  SELECT args
  FROM evmlog
  WHERE chain_id = $1 AND address = $2 AND signature = $3 AND (block_number <= $4 OR $4 IS NULL)
  ORDER BY block_number ASC, log_index ASC`,
  [chainId, vault, topic, blockNumber])

  if(events.rows.length === 0) return []

  const projects = events.rows.map(({ args }) => ({
    projectId: zhexstring.parse(args.projectId),
    roleManager: EvmAddressSchema.parse(args.roleManager)
  }))
  const names = await rpcs.next(chainId).multicall({
    contracts: projects.map(({ roleManager }) => ({
      abi: roleManagerAbi, address: roleManager, functionName: 'name'
    } as const)),
    allowFailure: false
  })

  return projects.map((project, index) => ({
    ...project, name: names[index].replace(' Role Manager', '')
  }))
}
