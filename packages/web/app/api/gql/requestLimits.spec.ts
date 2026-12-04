import { buildSchema, parse, specifiedRules, validate } from 'graphql'
import { describe, expect, it } from 'vitest'
import { limitQueryWork, maxRequestBytes, readLimitedBody } from './requestLimits'

const schema = buildSchema('type Query { vault: Vault } type Vault { name: String, parent: Vault }')
const check = (query: string) => validate(schema, parse(query), [...specifiedRules, limitQueryWork])

describe('GraphQL request limits', () => {
  it('accepts ordinary queries with fragments', () => {
    expect(check('{ vault { ...VaultDetails } } fragment VaultDetails on Vault { name parent { name } }')).toEqual([])
  })

  it('counts root fields referenced through fragments', () => {
    const fields = Array.from({ length: 17 }, (_, index) => `vault${index}: vault { name }`).join(' ')
    expect(check(`{ ...Details } fragment Details on Query { ${fields} }`))
      .toContainEqual(expect.objectContaining({ message: 'GraphQL operation exceeds the query budget.' }))
  })

  it('allows a body at the limit and rejects a larger streamed body', async () => {
    const payload = ' '.repeat(maxRequestBytes)
    await expect(readLimitedBody(new Response(payload).body!)).resolves.toBe(payload)
    await expect(readLimitedBody(new Response(payload + ' ').body!)).resolves.toBeUndefined()
  })
})
