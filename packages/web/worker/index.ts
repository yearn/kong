import handler from 'vinext/server/fetch-handler'
import { requestScope } from '../app/api/request-scope'
import { runCronJobs } from '../cron-triggers'
import { edgeCached } from '../edge-cache'

type Env = { CRON_SECRET?: string, HYPERDRIVE?: { connectionString: string } }
type Ctx = { waitUntil(promise: Promise<unknown>): void }

function app(env: Env, ctx: Ctx) {
  return (request: Request) => requestScope.run({ env }, () => handler.fetch(request, env, ctx))
}

export default {
  fetch(request: Request, env: Env, ctx: Ctx) {
    return edgeCached(request, ctx, app(env, ctx))
  },
  scheduled(event: { cron: string }, env: Env, ctx: Ctx) {
    ctx.waitUntil(runCronJobs(event.cron, env.CRON_SECRET, app(env, ctx)))
  },
}
