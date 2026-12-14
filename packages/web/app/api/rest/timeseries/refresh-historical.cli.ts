import { runCli } from '../run-cli'
import { parseArgs } from './refresh-historical-args'
import { deleteLegacyHistory, refreshHistorical } from './refresh-historical'

// Manual entry point for the historical timeseries cache. The daily cron only
// appends; everything that rewrites old history is requested here, by hand.
//
//   refresh-historical.cli.ts                         append, migrate, build missing (same as the cron, no time limit)
//   refresh-historical.cli.ts --rebuild               re-read full history and replace every series
//   refresh-historical.cli.ts --since=2026-11-01      re-read every series from a date (after a replay or backfill)
//   ... --chain=1 --address=0x... --label=tvl-c       narrow any of the above to matching series
//   refresh-historical.cli.ts --delete-legacy         delete legacy blobs of series already stored as hashes
//
// TIMESERIES_HISTORICAL_FULL_REFRESH=true still means --rebuild.

const { options, deleteLegacy } = parseArgs(process.argv.slice(2))
runCli(deleteLegacy
  ? async function deleteLegacyTimeseries() { await deleteLegacyHistory() }
  : async function refreshHistoricalTimeseries() { await refreshHistorical(options) })
