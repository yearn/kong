import { strict as assert } from 'node:assert'
import { readdirSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { CRON_JOBS, runCronJobs } from './cron-triggers'

describe('runCronJobs', () => {
  it('calls every job of the cron with the cron secret', async () => {
    const fetch = vi.fn<(request: Request) => Promise<Response>>(async () => new Response('{}'))

    await runCronJobs('*/30 * * * *', 'secret', fetch)

    assert.deepEqual(
      fetch.mock.calls.map(([request]) => [new URL(request.url).pathname, request.headers.get('authorization')]),
      [['/api/cron/refresh-cache', 'Bearer secret'], ['/api/cron/tvl-refresh', 'Bearer secret']],
    )
  })

  it('runs nothing for an unknown cron', async () => {
    const fetch = vi.fn<(request: Request) => Promise<Response>>(async () => new Response('{}'))

    await runCronJobs('1 1 1 1 1', 'secret', fetch)

    assert.equal(fetch.mock.calls.length, 0)
  })

  it('schedules every cron expression in wrangler.jsonc and every cron route', () => {
    const wrangler = JSON.parse(readFileSync(path.join(__dirname, 'wrangler.jsonc'), 'utf8')) as {
      triggers: { crons: string[] }
    }
    const routes = readdirSync(path.join(__dirname, 'app/api/cron'), { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name)

    assert.deepEqual(Object.keys(CRON_JOBS).sort(), [...wrangler.triggers.crons].sort())
    assert.deepEqual(Object.values(CRON_JOBS).flat().sort(), routes.sort())
  })
})
