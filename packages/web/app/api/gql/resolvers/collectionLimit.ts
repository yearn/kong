import { GraphQLError } from 'graphql'

const maxRows = 10_000
export const collectionReadLimit = maxRows + 1

export function boundedCollection<T>(rows: T[]): T[] {
  if (rows.length > maxRows) {
    throw new GraphQLError('Results exceed the collection limit. Narrow the query using filters.')
  }
  return rows
}
