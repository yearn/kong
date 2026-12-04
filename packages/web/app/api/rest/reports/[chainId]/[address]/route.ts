import { NextRequest, NextResponse } from 'next/server'
import { getKeyvClient, lastRefreshHeaders } from '../../../cache'
import { VaultReport } from '../../db'
import { getReportKey, getReportLatestKey } from '../../redis'

const keyv = getKeyvClient()

const REFRESH_JOB = 'reports-refresh'

const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, OPTIONS',
}

export async function GET(
  request: NextRequest,
  { params }: { params: Promise<{ chainId: string; address: string }> }
) {
  const { chainId: chainIdStr, address: addressStr } = await params
  const chainId = parseInt(chainIdStr)
  const address = addressStr.toLowerCase()

  if (isNaN(chainId)) {
    return NextResponse.json(
      { error: 'Invalid chainId' },
      { status: 400 }
    )
  }

  const historicalKey = getReportKey(chainId, address)
  const latestKey = getReportLatestKey(chainId, address)

  const [historical, latest, refreshHeaders] = await Promise.all([
    keyv.get(historicalKey) as Promise<VaultReport[] | undefined>,
    keyv.get(latestKey) as Promise<VaultReport[] | undefined>,
    lastRefreshHeaders(REFRESH_JOB),
  ])

  if (!historical && !latest) {
    return NextResponse.json(
      { error: 'Not found' },
      { status: 404 }
    )
  }

  // Merge: dedupe by txHash+logIndex, latest wins, newest first, cap at 1000.
  // Sort because a vault with no recent reports keeps an old latest entry.
  const latestTxKeys = new Set(
    (latest || []).map((r) => `${r.transactionHash}:${r.logIndex}`)
  )
  const merged = [
    ...(latest || []),
    ...(historical || []).filter((r) => !latestTxKeys.has(`${r.transactionHash}:${r.logIndex}`)),
  ]
    .sort((a, b) => Number(b.blockTime) - Number(a.blockTime) || b.logIndex - a.logIndex)
    .slice(0, 1000)

  return NextResponse.json(merged, {
    headers: {
      'Cache-Control': 'public, max-age=900, s-maxage=900, stale-while-revalidate=600',
      ...corsHeaders,
      ...refreshHeaders,
    }
  })
}

export async function OPTIONS() {
  return new NextResponse(null, {
    headers: {
      ...corsHeaders,
      'Access-Control-Allow-Headers': 'Content-Type, Authorization',
    },
  })
}
