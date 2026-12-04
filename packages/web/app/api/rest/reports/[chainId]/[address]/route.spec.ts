import { strict as assert } from 'node:assert'
import { beforeEach, describe, it, vi } from 'vitest'

const get = vi.fn()

vi.mock('@/app/api/rest/cache', () => ({
  getKeyvClient: () => ({ get }),
  lastRefreshHeaders: vi.fn().mockResolvedValue({}),
}))

const ADDRESS = '0x1111111111111111111111111111111111111111'

const report = (blockTime: number, logIndex = 0) => ({
  transactionHash: `0x${blockTime}`,
  blockTime: String(blockTime),
  logIndex,
})

async function call(latest: unknown, historical: unknown) {
  get.mockImplementation(async (key: string) => key.includes('latest') ? latest : historical)
  const { GET } = await import('./route')
  const response = await GET(new Request(`http://localhost/api/rest/reports/1/${ADDRESS}`) as never, {
    params: Promise.resolve({ chainId: '1', address: ADDRESS }),
  })
  return await response.json()
}

describe('rest reports route', () => {
  beforeEach(() => {
    get.mockReset()
  })

  it('returns newest first when the latest entry is older than the historical ones', async () => {
    const rows = await call(
      [report(200)],
      [report(400, 2), report(400, 1), report(300), report(200), report(100)],
    )

    assert.deepEqual(rows, [report(400, 2), report(400, 1), report(300), report(200), report(100)])
  })

  it('keeps the newest 1000 reports when the latest entry is stale', async () => {
    const historical = Array.from({ length: 1000 }, (_, i) => report(2000 - i))

    const rows = await call([report(1)], historical)

    assert.deepEqual(rows, historical)
  })
})
