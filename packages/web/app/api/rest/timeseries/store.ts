import { cacheClient } from '../cache'
import { META_FIELD } from './history'

// The subset of the Redis client the historical store uses. Plain Redis
// commands only (works on Upstash and any Redis-protocol server).
export type HashClient = {
  get(key: string): Promise<string | null>
  hGet(key: string, field: string): Promise<string | null | undefined>
  hmGet(key: string, fields: string[]): Promise<Array<string | null>>
  hGetAll(key: string): Promise<Record<string, string>>
  hSet(key: string, fields: Record<string, string>): Promise<number>
  del(keys: string[]): Promise<number>
  multi(): {
    del(key: string): unknown
    hSet(key: string, fields: Record<string, string>): unknown
    hDel(key: string, fields: string[]): unknown
    exec(): Promise<unknown>
  }
}

const client = async () => await cacheClient() as unknown as HashClient

export async function readMeta(keys: string[], redis?: HashClient): Promise<Array<string | null>> {
  const c = redis ?? await client()
  return await Promise.all(keys.map(async key => await c.hGet(key, META_FIELD) ?? null))
}

export async function readFields(key: string, fields: string[], redis?: HashClient): Promise<Array<string | null>> {
  if (fields.length === 0) return []
  return await (redis ?? await client()).hmGet(key, fields)
}

export async function readHash(key: string, redis?: HashClient): Promise<Record<string, string>> {
  return await (redis ?? await client()).hGetAll(key)
}

export async function readString(key: string, redis?: HashClient): Promise<string | null> {
  return await (redis ?? await client()).get(key)
}

/** Set changed month fields and meta, delete emptied months: one atomic transaction. */
export async function writeFields(key: string, set: Record<string, string>, del: string[], redis?: HashClient) {
  const c = redis ?? await client()
  if (del.length === 0) { await c.hSet(key, set); return }
  const tx = c.multi()
  tx.hSet(key, set)
  tx.hDel(key, del)
  await tx.exec()
}

/** Replace the whole series atomically, so readers never see a partial hash. */
export async function replaceHash(key: string, fields: Record<string, string>, redis?: HashClient) {
  const c = redis ?? await client()
  const tx = c.multi()
  tx.del(key)
  tx.hSet(key, fields)
  await tx.exec()
}

export async function deleteKeys(keys: string[], redis?: HashClient): Promise<number> {
  if (keys.length === 0) return 0
  return await (redis ?? await client()).del(keys)
}
