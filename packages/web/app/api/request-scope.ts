import { AsyncLocalStorage } from 'node:async_hooks'

type CloudflareEnv = { HYPERDRIVE?: { connectionString: string } }
type Scope = { env: CloudflareEnv }

// worker.ts runs each Workers request inside its own scope.
export const requestScope = new AsyncLocalStorage<Scope>()

export function cloudflareEnv(): CloudflareEnv | undefined {
  return requestScope.getStore()?.env
}

// Lazy: Workers reject I/O (a Redis connect) while a module is being evaluated.
export function perRequest<T extends object>(create: () => T): () => T {
  let shared: T | undefined
  const scoped = new WeakMap<Scope, T>()
  return () => {
    const scope = requestScope.getStore()
    if (!scope) return shared ??= create()
    let value = scoped.get(scope)
    if (!value) scoped.set(scope, value = create())
    return value
  }
}

export function delegate<T extends object>(current: () => T): T {
  return new Proxy({} as T, {
    get(_, key) {
      const target = current()
      const value = Reflect.get(target, key)
      return typeof value === 'function' ? value.bind(target) : value
    },
    set: (_, key, value) => Reflect.set(current(), key, value),
    has: (_, key) => Reflect.has(current(), key),
    defineProperty: (_, key, descriptor) => Reflect.defineProperty(current(), key, descriptor),
    deleteProperty: (_, key) => Reflect.deleteProperty(current(), key),
    getOwnPropertyDescriptor: (_, key) => Reflect.getOwnPropertyDescriptor(current(), key),
    getPrototypeOf: () => Reflect.getPrototypeOf(current()),
  })
}
