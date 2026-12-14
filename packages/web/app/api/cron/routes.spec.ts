import { strict as assert } from 'node:assert'

const refresh = vi.fn().mockResolvedValue(undefined)
const refreshLatest = vi.fn().mockResolvedValue(undefined)
const refreshHistorical = vi.fn().mockResolvedValue(undefined)
const refreshTvl = vi.fn().mockResolvedValue(undefined)
const refreshReportsLatest = vi.fn().mockResolvedValue(undefined)
const refreshReportsHistorical = vi.fn().mockResolvedValue(undefined)
const refreshTranches = vi.fn().mockResolvedValue(undefined)

vi.mock('../rest/cache', () => ({ setLastRefresh: vi.fn().mockResolvedValue(undefined) }))
vi.mock('../rest/refresh-vaults', () => ({ refresh }))
vi.mock('../rest/tranche/refresh', () => ({ refreshTranches }))
vi.mock('../rest/timeseries/refresh', () => ({ refreshLatest }))
vi.mock('../rest/timeseries/refresh-historical', () => ({ refreshHistorical }))
vi.mock('../rest/tvl/refresh', () => ({ refresh: refreshTvl }))
vi.mock('../rest/reports/refresh', () => ({ refreshLatest: refreshReportsLatest }))
vi.mock('../rest/reports/refresh-historical', () => ({ refreshHistorical: refreshReportsHistorical }))

const ROUTES = [
  {
    path: '/api/cron/refresh-cache',
    module: () => import('./refresh-cache/route'),
    job: refresh,
    also: refreshTranches,
    kumaEnvVar: 'UPTIME_KUMA_PUSH_URL_REFRESH_VAULTS',
    maxDuration: 300,
    scheduled: true,
  },
  {
    path: '/api/cron/timeseries-refresh',
    module: () => import('./timeseries-refresh/route'),
    job: refreshLatest,
    kumaEnvVar: 'UPTIME_KUMA_PUSH_URL_TIMESERIES_REFRESH',
    maxDuration: 300,
    scheduled: true,
  },
  {
    path: '/api/cron/tvl-refresh',
    module: () => import('./tvl-refresh/route'),
    job: refreshTvl,
    kumaEnvVar: 'UPTIME_KUMA_PUSH_URL_TVL_REFRESH',
    maxDuration: 300,
    scheduled: true,
  },
  {
    path: '/api/cron/timeseries-refresh-historical',
    module: () => import('./timeseries-refresh-historical/route'),
    job: refreshHistorical,
    kumaEnvVar: 'UPTIME_KUMA_PUSH_URL_TIMESERIES_HISTORICAL',
    maxDuration: 800,
    scheduled: true,
  },
  {
    path: '/api/cron/reports-refresh',
    module: () => import('./reports-refresh/route'),
    job: refreshReportsLatest,
    kumaEnvVar: 'UPTIME_KUMA_PUSH_URL_REPORTS_REFRESH',
    maxDuration: 300,
    scheduled: true,
  },
  {
    path: '/api/cron/reports-refresh-historical',
    module: () => import('./reports-refresh-historical/route'),
    job: refreshReportsHistorical,
    kumaEnvVar: 'UPTIME_KUMA_PUSH_URL_REPORTS_HISTORICAL',
    maxDuration: 800,
    scheduled: true,
  },
]

describe('cron routes', () => {
  const originalFetch = global.fetch

  afterEach(() => {
    vi.unstubAllEnvs()
    vi.clearAllMocks()
    global.fetch = originalFetch
  })

  it('schedules exactly the routes meant to run on a timer, at the documented cadence', async () => {
    const { CRON_JOBS } = await import('../../../cron-triggers')
    const crons = Object.entries(CRON_JOBS).flatMap(([schedule, jobs]) => jobs.map((job) => ({ path: `/api/cron/${job}`, schedule })))
    assert.deepEqual(crons, [
      { path: '/api/cron/refresh-cache', schedule: '*/30 * * * *' },
      { path: '/api/cron/tvl-refresh', schedule: '*/30 * * * *' },
      { path: '/api/cron/timeseries-refresh', schedule: '0 * * * *' },
      { path: '/api/cron/timeseries-refresh-historical', schedule: '15 2 * * *' },
      { path: '/api/cron/reports-refresh', schedule: '45 * * * *' },
      { path: '/api/cron/reports-refresh-historical', schedule: '10 3 * * *' },
    ])
  })

  for (const route of ROUTES) {
    it(`${route.path} runs its own job and pushes to its own uptime kuma url`, async () => {
      vi.stubEnv('CRON_SECRET', 'secret')
      vi.stubEnv(route.kumaEnvVar, `https://kuma.example/push/${route.kumaEnvVar}`)
      const fetchMock = vi.fn().mockResolvedValue(new Response(null))
      global.fetch = fetchMock as unknown as typeof fetch

      const { GET, runtime, dynamic, maxDuration } = await route.module()

      assert.equal(runtime, 'nodejs')
      assert.equal(dynamic, 'force-dynamic')
      assert.equal(maxDuration, route.maxDuration)

      const response = await GET(new Request(`http://localhost${route.path}`, {
        headers: { authorization: 'Bearer secret' },
      }))

      assert.equal(response.status, 200)
      assert.equal(route.job.mock.calls.length, 1)
      assert.equal(refreshTranches.mock.calls.length, route.also ? 1 : 0)
      for (const other of ROUTES.filter((candidate) => candidate !== route)) {
        assert.equal(other.job.mock.calls.length, 0)
      }
      assert.equal(fetchMock.mock.calls.length, 1)
      assert.match(fetchMock.mock.calls[0][0] as string, new RegExp(route.kumaEnvVar))
    })
  }

  it('the historical timeseries cron only appends, within a build budget, whatever the env says', async () => {
    vi.stubEnv('CRON_SECRET', 'secret')
    vi.stubEnv('TIMESERIES_HISTORICAL_FULL_REFRESH', 'true')
    const { GET } = await import('./timeseries-refresh-historical/route')
    const before = Date.now()
    await GET(new Request('http://localhost/api/cron/timeseries-refresh-historical', { headers: { authorization: 'Bearer secret' } }))
    const [options] = refreshHistorical.mock.calls[0] as unknown as [{ deadline: number, rebuild?: boolean, since?: number }]
    assert.deepEqual(Object.keys(options), ['deadline'])
    assert.ok(options.deadline >= before + 600_000 && options.deadline <= Date.now() + 600_000)
  })
})
