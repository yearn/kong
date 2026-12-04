import db from '@/app/api/db'
import { snakeToCamelObject } from '@/lib/strings'
import { GraphQLError } from 'graphql'
import { Erc20Schema, EvmAddressSchema } from 'lib/types'
import { z } from 'zod'
import { boundedCollection, collectionReadLimit } from './collectionLimit'

const VestingEscrowCreatedLogSchema = z.object({
  chainId: z.number(),
  funder: EvmAddressSchema,
  token: Erc20Schema,
  recipient: EvmAddressSchema,
  escrow: EvmAddressSchema,
  amount: z.coerce.bigint(),
  vestingStart: z.coerce.bigint(),
  vestingDuration: z.coerce.bigint(),
  cliffLength: z.coerce.bigint(),
  openClaim: z.boolean()
})

export type VestingEscrowCreatedLogSchema = z.infer<typeof VestingEscrowCreatedLogSchema>

const vestingEscrowCreatedLogs = async (_: object, args: { recipient?: string }) => {
  const { recipient } = args

  try {
    const result = await db.query(`
    SELECT
      chain_id,
      args,
      hook
    FROM
      evmlog
    WHERE
      chain_id = 1 AND event_name = 'VestingEscrowCreated'
      AND ($1::text IS NULL OR lower(args->>'recipient') = lower($1))
    LIMIT ${collectionReadLimit};`,
    [recipient || null])

    const results = VestingEscrowCreatedLogSchema.array().parse(boundedCollection(result.rows).map(row => ({
      chainId: row.chain_id,
      ...snakeToCamelObject(row.args),
      token: row.hook.token
    })))

    return results.sort((a, b) => {
      return Number(b.vestingStart) - Number(a.vestingStart)
    })

  } catch (error) {
    if (error instanceof GraphQLError) throw error
    console.error(error)
    throw new Error('!things')
  }
}

export default vestingEscrowCreatedLogs
