import type { RefreshHistoricalOptions } from './refresh-historical'

// TIMESERIES_HISTORICAL_FULL_REFRESH=true still means --rebuild.
export function parseArgs(argv: string[], env: Record<string, string | undefined> = process.env) {
  const args = new Map(argv.map(arg => {
    const [name, ...value] = arg.replace(/^--/, '').split('=')
    return [name, value.join('=')] as const
  }))
  const known = ['rebuild', 'since', 'chain', 'address', 'label', 'delete-legacy']
  for (const name of args.keys()) if (!known.includes(name)) throw new Error(`unknown argument --${name}`)
  const options: RefreshHistoricalOptions = {
    rebuild: args.has('rebuild') || env.TIMESERIES_HISTORICAL_FULL_REFRESH === 'true',
  }
  if (args.get('since')) {
    const since = Date.parse(`${args.get('since')}T00:00:00Z`)
    if (!Number.isFinite(since)) throw new Error('--since must be YYYY-MM-DD')
    options.since = since / 1000
  }
  if (args.get('chain')) options.chainId = Number(args.get('chain'))
  if (args.get('address')) options.address = args.get('address')
  if (args.get('label')) options.label = args.get('label')
  return { options, deleteLegacy: args.has('delete-legacy') }
}
