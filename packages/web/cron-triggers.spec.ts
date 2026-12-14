import { strict as assert } from 'node:assert'
import { readdirSync } from 'node:fs'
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

  it('schedules every cron expression in cloudflare.config.ts and every cron route', async () => {
    const { default: config } = await import('./cloudflare.config')
    const worker = typeof config.worker === 'function' ? await config.worker({ mode: 'production' } as never) : config.worker
    const routes = readdirSync(path.join(__dirname, 'app/api/cron'), { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name)

    assert.deepEqual(worker.triggers?.map((trigger) => 'schedule' in trigger && trigger.schedule).sort(), Object.keys(CRON_JOBS).sort())
    assert.deepEqual(Object.values(CRON_JOBS).flat().sort(), routes.sort())
  })
})
