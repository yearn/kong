import { ApolloServer } from '@apollo/server'
import { ApolloServerPluginCacheControl } from '@apollo/server/plugin/cacheControl'
import { ApolloServerPluginLandingPageLocalDefault } from '@apollo/server/plugin/landingPage/default'
import { startServerAndCreateNextHandler } from '@as-integrations/next'
import KeyvRedis from '@keyv/redis'
import Keyv from 'keyv'
import { NextRequest } from 'next/server'
import { withRequestDiagnostics } from '@/lib/request-diagnostics'
import { CORS_HEADERS } from '../headers'
import { delegate, perRequest } from '../request-scope'
import { CustomKeyvAdapter } from './CustomKeyvAdapter'
import { limitQueryWork, maxRequestBytes, readLimitedBody } from './requestLimits'
import resolvers from './resolvers'
import responseCachePlugin from './responseCachePlugin'
import typeDefs from './typeDefs'

const enableCache = process.env.GQL_ENABLE_CACHE === 'true'
const defaultCacheMaxAge = Number(process.env.GQL_DEFAULT_CACHE_MAX_AGE || 60 * 5)
const redisUrl = process.env.GQL_CACHE_REDIS_URL || 'redis://localhost:6379'

const defaultQuery = `query Query {
  vaults(chainId: 1) {
    chainId
    address
    name
  }
}`

const plugins = [
  ApolloServerPluginLandingPageLocalDefault({ document: defaultQuery })
]

if (enableCache) {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const keyv = delegate(perRequest(() => new Keyv<string>({ store: new KeyvRedis(redisUrl) as any })))
  const cache = new CustomKeyvAdapter(keyv)
  plugins.push(ApolloServerPluginCacheControl({ defaultMaxAge: defaultCacheMaxAge }))
  plugins.push(responseCachePlugin({ cache }))
}

const server = new ApolloServer({
  resolvers,
  typeDefs,
  plugins,
  introspection: process.env.NODE_ENV !== 'production' || process.env.GQL_ENABLE_INTROSPECTION === 'true',
  parseOptions: { maxTokens: 5_000 },
  validationRules: [limitQueryWork]
})

const handle = startServerAndCreateNextHandler(server)
const maxActiveRequests = 12
let activeRequests = 0

async function getGraphQLResponse(request: NextRequest): Promise<Response> {
  const tooLarge = () => Response.json({ errors: [{ message: 'GraphQL request too large.' }] }, { status: 413 })
  if (request.nextUrl.search.length > maxRequestBytes || Number(request.headers.get('content-length')) > maxRequestBytes) {
    return tooLarge()
  }
  if (request.method !== 'POST' || !request.body) return handle(request)

  const body = await readLimitedBody(request.body)
  if (body === undefined) return tooLarge()
  return handle(new NextRequest(request.url, { method: request.method, headers: request.headers, body }))
}

async function respondTo(request: NextRequest) {
  if (activeRequests >= maxActiveRequests) {
    return Response.json(
      { errors: [{ message: 'GraphQL is busy. Try again shortly.' }] },
      { status: 503, headers: { ...CORS_HEADERS, 'Retry-After': '1', 'Cache-Control': 'no-store' } }
    )
  }
  activeRequests += 1
  try {
    const response = await withRequestDiagnostics(request, () => getGraphQLResponse(request))
    for (const [key, value] of Object.entries(CORS_HEADERS)) {
      response.headers.set(key, value)
    }
    return response
  } finally {
    activeRequests -= 1
  }
}

async function OPTIONS() {
  const response = new Response('', { headers: CORS_HEADERS })
  return response
}

export { respondTo as GET, OPTIONS, respondTo as POST }

