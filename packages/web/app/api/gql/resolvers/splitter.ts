import db from '@/app/api/db'
import { snakeToCamelObject } from '@/lib/strings'
import { GraphQLError } from 'graphql'
import { EvmAddressSchema } from 'lib/types'
import { getAddress } from 'viem'
import { z } from 'zod'
import { boundedCollection, collectionReadLimit } from './collectionLimit'

const NewSplitterLogSchema = z.object({
  chainId: z.number(),
  address: EvmAddressSchema,
  splitter: EvmAddressSchema,
  manager: EvmAddressSchema,
  managerRecipient: EvmAddressSchema,
  splitee: EvmAddressSchema
})

export type NewSplitterLog = z.infer<typeof NewSplitterLogSchema>

const newSplitterLogs = async (_: object, args: { chainId?: number, address?: string, splitter?: string, manager?: string, managerRecipient?: string }) => {
  const { chainId, address, splitter, manager, managerRecipient } = args

  try {
    const result = await db.query(`
    SELECT
      chain_id,
      signature,
      address,
      args
    FROM
      evmlog
    WHERE
      (chain_id = $1 OR $1 IS NULL) AND (address = $2 OR $2 IS NULL)
      AND event_name = 'NewSplitter'
      AND ($3::text IS NULL OR lower(args->>$3) = lower($4))
    LIMIT ${collectionReadLimit};`,
    [chainId, address ? getAddress(address) : null,
      splitter ? 'splitter' : manager ? 'manager' : managerRecipient ? 'manager_recipient' : null,
      splitter || manager || managerRecipient || null])

    return NewSplitterLogSchema.array().parse(boundedCollection(result.rows).map(row => ({
      chainId: row.chain_id,
      address: row.address,
      ...snakeToCamelObject(row.args)
    })))

  } catch (error) {
    if (error instanceof GraphQLError) throw error
    console.error(error)
    throw new Error('!things')
  }
}

export default newSplitterLogs
