import { AsyncLocalStorage } from 'node:async_hooks'

type CloudflareEnv = { HYPERDRIVE?: { connectionString: string } }
type Scope = { env: CloudflareEnv }

// worker.ts runs each Workers request inside its own scope.
export const requestScope = new AsyncLocalStorage<Scope>()

export function cloudflareEnv(): CloudflareEnv | undefined {
  return requestScope.getStore()?.env
}

export function perRequest<T extends object>(create: () => T): () => T {
  const shared = create()
  const scoped = new WeakMap<Scope, T>()
  return () => {
    const scope = requestScope.getStore()
    if (!scope) return shared
    let value = scoped.get(scope)
    if (!value) scoped.set(scope, value = create())
    return value
  }
}

export function delegate<T extends object>(current: () => T): T {
  return new Proxy(current(), {
    get(_, key) {
      const target = current()
      const value = Reflect.get(target, key)
      return typeof value === 'function' ? value.bind(target) : value
    },
  })
}
