import db from '@/app/api/db'
import { GraphQLError } from 'graphql'
import { boundedCollection, collectionReadLimit } from './collectionLimit'

const tokens = async (_: object, args: { chainId?: number }) => {
  const { chainId } = args

  try {
    const result = await db.query(`
    SELECT defaults FROM thing
    WHERE label = 'erc20' AND (chain_id = $1 OR $1 IS NULL)
    LIMIT ${collectionReadLimit};`, [chainId])

    return boundedCollection(result.rows)
      .map(row => row.defaults)
      .filter(defaults => !chainId || defaults.chainId === chainId)
      .sort((a, b) => {
        if (a.chainId !== b.chainId) return a.chainId - b.chainId
        return (a.name || '').localeCompare(b.name || '')
      })
      .map(defaults => ({
        chainId: defaults.chainId,
        address: defaults.address,
        name: defaults.name,
        symbol: defaults.symbol,
        decimals: defaults.decimals
      }))

  } catch (error) {
    if (error instanceof GraphQLError) throw error
    console.error(error)
    throw new Error('!tokens')
  }
}

export default tokens
