import { strict as assert } from 'node:assert'
import { edgeCached } from './edge-cache'

const store = new Map<string, Response>()
const ctx = { waitUntil: (promise: Promise<unknown>) => void promise }

beforeEach(() => {
  store.clear()
  Object.assign(globalThis, {
    caches: {
      default: {
        match: async (request: Request) => store.get(request.url)?.clone(),
        put: async (request: Request, response: Response) => void store.set(request.url, response),
      },
    },
  })
})

describe('edgeCached', () => {
  it('serves a repeated REST GET from the cache', async () => {
    const origin = vi.fn<(request: Request) => Promise<Response>>(async () => new Response('fresh'))

    await edgeCached(new Request('https://kong.yearn.fi/api/rest/tvl'), ctx, origin)
    await new Promise((resolve) => setTimeout(resolve))
    const second = await edgeCached(new Request('https://kong.yearn.fi/api/rest/tvl'), ctx, origin)

    assert.equal(await second.text(), 'fresh')
    assert.equal(origin.mock.calls.length, 1)
  })

  it('does not cache errors, POSTs or non-REST paths', async () => {
    const origin = vi.fn<(request: Request) => Promise<Response>>(async (request) =>
      new Response('x', { status: request.url.endsWith('/missing') ? 500 : 200 }))
    const requests = () => [
      new Request('https://kong.yearn.fi/api/rest/missing'),
      new Request('https://kong.yearn.fi/api/gql', { method: 'POST', body: '{}' }),
      new Request('https://kong.yearn.fi/api/gql'),
    ]

    for (const request of [...requests(), ...requests()]) await edgeCached(request, ctx, origin)

    assert.equal(origin.mock.calls.length, 6)
    assert.equal(store.size, 0)
  })
})
