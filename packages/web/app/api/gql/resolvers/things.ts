import db from '@/app/api/db'
import { snakeToCamelCols } from '@/lib/strings'
import { GraphQLError } from 'graphql'
import { boundedCollection, collectionReadLimit } from './collectionLimit'

const things = async (_: object, args: { chainId?: number, labels: string[] }) => {
  const { chainId, labels } = args

  try {
    const result = await db.query(`
    SELECT
      chain_id,
      address,
      label
    FROM
      thing
    WHERE
      (chain_id = $1 OR $1 IS NULL)
      AND label = ANY($2::text[])
    LIMIT ${collectionReadLimit};`,
    [chainId, labels])

    return snakeToCamelCols(boundedCollection(result.rows))

  } catch (error) {
    if (error instanceof GraphQLError) throw error
    console.error(error)
    throw new Error('!things')
  }
}

export default things
