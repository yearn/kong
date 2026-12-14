import db from '@/app/api/db'
import { GraphQLError } from 'graphql'
import { EvmAddressSchema } from 'lib/types'
import { getAddress } from 'viem'
import { z } from 'zod'
import { boundedCollection, collectionReadLimit } from './collectionLimit'

const NewYieldSplitterLogSchema = z.object({
  chainId: z.number(),
  address: EvmAddressSchema,
  splitter: EvmAddressSchema,
  vault: EvmAddressSchema,
  want: EvmAddressSchema
})

export type NewYieldSplitterLog = z.infer<typeof NewYieldSplitterLogSchema>

const newYieldSplitterLogs = async (_: object, args: { chainId?: number, address?: string, splitter?: string, vault?: string, want?: string }) => {
  const { chainId, address, splitter, vault, want } = args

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
      AND event_name = 'NewYieldSplitter'
      AND ($3::text IS NULL OR lower(args->>$3) = lower($4))
    LIMIT ${collectionReadLimit};`,
    [chainId, address ? getAddress(address) : null, splitter ? 'strategy' : vault ? 'vault' : want ? 'want' : null,
      splitter || vault || want || null])

    return NewYieldSplitterLogSchema.array().parse(boundedCollection(result.rows).map(row => ({
      chainId: row.chain_id,
      address: row.address,
      splitter: row.args.strategy,
      vault: row.args.vault,
      want: row.args.want,
    })))

  } catch (error) {
    if (error instanceof GraphQLError) throw error
    console.error(error)
    throw new Error('!things')
  }
}

export default newYieldSplitterLogs
