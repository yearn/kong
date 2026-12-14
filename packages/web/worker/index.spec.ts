import { strict as assert } from 'node:assert'

const seen = vi.hoisted(() => [] as { env: unknown, clients: object[] }[])
vi.mock('vinext/server/fetch-handler', async () => {
  const { cloudflareEnv, perRequest } = await import('../app/api/request-scope')
  const client = perRequest(() => ({}))
  return {
    default: {
      fetch: async () => {
        seen.push({ env: cloudflareEnv(), clients: [client(), client()] })
        return new Response('ok')
      },
    },
  }
})
import worker from './index'

describe('worker', () => {
  it('runs each app request in its own scope that carries the Workers env', async () => {
    const env = { HYPERDRIVE: { connectionString: 'postgres://hyperdrive' } }
    const ctx = { waitUntil: () => {} }
    const request = () => new Request('https://kong.yearn.fi/api/gql', { method: 'POST', body: '{}' })

    await worker.fetch(request(), env, ctx)
    await worker.fetch(request(), env, ctx)

    assert.equal(seen[0].env, env)
    assert.equal(seen[0].clients[0], seen[0].clients[1])
    assert.notEqual(seen[0].clients[0], seen[1].clients[0])
  })
})
