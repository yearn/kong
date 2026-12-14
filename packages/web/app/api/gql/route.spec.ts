const { KeyvRedis } = vi.hoisted(() => ({ KeyvRedis: vi.fn(function () { return new Map() }) }))
vi.mock('@keyv/redis', () => ({ default: KeyvRedis }))
vi.mock('../request-scope', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../request-scope')>()
  return { ...actual, perRequest: <T extends object>(create: () => T) => { const value = create(); return () => value } }
})

describe('gql cache', () => {
  it('skips the billed CLIENT SETINFO commands on connect', async () => {
    vi.stubEnv('GQL_ENABLE_CACHE', 'true')
    await import('./route')
    expect(KeyvRedis.mock.calls).toEqual([[expect.objectContaining({ disableClientInfo: true })]])
  })
})
