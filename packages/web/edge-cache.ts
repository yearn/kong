type Ctx = { waitUntil(promise: Promise<unknown>): void }

export async function edgeCached(request: Request, ctx: Ctx, fetch: (request: Request) => Promise<Response>) {
  if (request.method !== 'GET' || !new URL(request.url).pathname.startsWith('/api/rest/')) return fetch(request)
  const cache = (caches as unknown as { default: Cache }).default
  const hit = await cache.match(request)
  if (hit) return hit
  const response = await fetch(request)
  if (response.ok) ctx.waitUntil(cache.put(request, response.clone()))
  return response
}
