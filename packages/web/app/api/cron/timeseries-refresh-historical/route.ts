import { refreshHistorical } from '../../rest/timeseries/refresh-historical'
import { createCronHandler } from '../handler'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'
export const maxDuration = 800

// Append-only: never a full rebuild (that is refresh-historical.cli.ts --rebuild,
// run by hand). First builds and migrations stop starting after 600s and resume
// on the next run, so a cold cache fills over several runs instead of timing out.
const BUILD_BUDGET_MS = 600_000

export const GET = createCronHandler(
  () => refreshHistorical({ deadline: Date.now() + BUILD_BUDGET_MS }),
  'UPTIME_KUMA_PUSH_URL_TIMESERIES_HISTORICAL',
)
