import { parseAbi, toEventSelector } from 'viem'
import { rpcs } from '../../../../../rpcs'
import { Tradeable, TradeableSchema, zhexstring } from 'lib/types'
import db from '../../../../../db'
import { throwOnMulticallError } from '../../../lib'

type TradePair = Pick<Tradeable, 'strategy' | 'token'>

export default async function process(chainId: number, address: `0x${string}`) {
  const tradeables = await fill(chainId, await project(chainId, address))
  return { tradeables }
}

async function project(chainId: number, tradeHandler: `0x${string}`) {
  const topics = [
    toEventSelector('event TradeEnabled(address indexed seller, address indexed tokenIn, address indexed tokenOut)'),
    toEventSelector('event TradeDisabled(address indexed seller, address indexed tokenIn, address indexed tokenOut)')
  ]

  const events = await db.query(`
  SELECT signature, args->>'seller' AS seller, args->>'tokenIn' AS "tokenIn"
  FROM evmlog
  WHERE chain_id = $1 AND address = $2 AND signature = ANY($3)
  ORDER BY block_number ASC, log_index ASC`,
  [chainId, tradeHandler, topics])
  if(events.rows.length === 0) return []

  const result: TradePair[] = []

  for (const event of events.rows) {
    const index = result.findIndex(r => r.strategy === zhexstring.parse(event.seller) && r.token === zhexstring.parse(event.tokenIn))
    switch (event.signature) {
    case topics[0]:
      if (index > -1) break
      result.push({
        strategy: zhexstring.parse(event.seller),
        token: zhexstring.parse(event.tokenIn)
      })
      break
    case topics[1]:
      if (index !== -1) result.splice(index, 1)
      break
    }
  }

  return result
}

async function fill(chainId: number, tradeables: TradePair[]) {
  if (tradeables.length === 0) return []
  const tokens = [...new Set(tradeables.map(t => t.token))]
  const contracts = tokens.flatMap(address => [
    { address, functionName: 'name', abi: parseAbi(['function name() view returns (string)']) },
    { address, functionName: 'symbol', abi: parseAbi(['function symbol() view returns (string)']) },
    { address, functionName: 'decimals', abi: parseAbi(['function decimals() view returns (uint256)']) },
  ])

  const multicall = await rpcs.next(chainId).multicall({ contracts })
  throwOnMulticallError(multicall)

  const metadata = new Map(tokens.map((token, i) => [token, {
    name: multicall[i * 3].result,
    symbol: multicall[i * 3 + 1].result,
    decimals: multicall[i * 3 + 2].result
  }] as const))
  return tradeables.map(t => TradeableSchema.parse({ ...t, ...metadata.get(t.token) }))
}
