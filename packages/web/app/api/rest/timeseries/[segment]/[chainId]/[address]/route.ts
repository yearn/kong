import { NextRequest, NextResponse } from 'next/server'
import { getKeyvClient, lastRefreshHeaders } from '../../../../cache'
import { assembleRows } from '../../../history'
import { labels } from '../../../labels'
import { getTimeseriesHistoryKey, getTimeseriesKey, getTimeseriesLatestKey } from '../../../redis'
import { readHash } from '../../../store'

export const runtime = 'nodejs'

type RouteParams = {
  segment?: string | string[]
  chainId?: string | string[]
  address?: string | string[]
}

const REFRESH_JOB = 'timeseries-refresh'

const corsHeaders = {
  'access-control-allow-origin': '*',
  'access-control-allow-methods': 'GET,OPTIONS',
}

const timeseriesKeyv = getKeyvClient()

export async function GET(
  request: NextRequest,
  context: { params: Promise<RouteParams> },
) {
  const { segment, chainId, address } = (await context.params) ?? {}

  if (
    typeof segment !== 'string' ||
    typeof chainId !== 'string' ||
    typeof address !== 'string'
  ) {
    return new NextResponse('Invalid params', { status: 400, headers: corsHeaders })
  }

  const entry = labels.find((label) => label.segment === segment)

  if (!entry) {
    return new NextResponse('Not found', { status: 404, headers: corsHeaders })
  }

  const searchParams = new URL(request.url).searchParams
  const requestedComponents = searchParams.getAll('components')
  const components = requestedComponents.length
    ? requestedComponents
    : [entry.defaultComponent]

  type TimeseriesEntry = { time: number; component: string; value: number | null }

  const addressLower = address.toLowerCase()
  const chainIdNum = Number(chainId)
  const historyKey = getTimeseriesHistoryKey(entry.label, chainIdNum, addressLower)
  const legacyKey = getTimeseriesKey(entry.label, chainIdNum, addressLower)
  const latestKey = getTimeseriesLatestKey(entry.label, chainIdNum, addressLower)

  let historical: TimeseriesEntry[] = []
  let latest: TimeseriesEntry[] = []
  let refreshHeaders: Record<string, string> = {}
  try {
    const [history, latestCached, headers] = await Promise.all([
      readHash(historyKey),
      timeseriesKeyv.get(latestKey),
      lastRefreshHeaders(REFRESH_JOB),
    ])
    // Until refresh-historical has migrated a series, serve its legacy blob.
    historical = (assembleRows(history) as TimeseriesEntry[] | undefined)
      ?? ((await timeseriesKeyv.get(legacyKey)) as TimeseriesEntry[]) ?? []
    latest = (latestCached as TimeseriesEntry[]) || []
    refreshHeaders = headers
  } catch (err) {
    console.error(`Redis read failed for ${historyKey}:`, err)
    throw err
  }

  // Merge: latest rows override historical rows for the same time+component
  const latestTimes = new Set(latest.map((r) => `${r.time}:${r.component}`))
  const merged = [
    ...historical.filter((r) => !latestTimes.has(`${r.time}:${r.component}`)),
    ...latest,
  ].sort((a, b) => a.time - b.time)

  // a null value is an ingest gap (price service outage), not a real zero: omit the
  // point so consumers see a hole instead of a crash to $0
  const filtered = merged.filter(
    (row) => components.includes(row.component) && row.value !== null,
  )

  return NextResponse.json(filtered, {
    status: 200,
    headers: {
      'cache-control': 'public, max-age=900, s-maxage=900, stale-while-revalidate=600',
      ...corsHeaders,
      ...refreshHeaders,
    },
  })
}

export function OPTIONS() {
  return new NextResponse(null, { status: 204, headers: corsHeaders })
}
