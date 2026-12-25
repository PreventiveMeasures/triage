// The upstream cache as a request asking much of it (a repository risk scan) uses it. A request's
// statements take turns on its connection (db-neon.ts withRequest), so what is read while one is under
// way is read together in the next, and what is written is written behind its writer, many at once,
// and read meanwhile as it will be kept.
import { setImmediate as turn } from 'node:timers/promises'
import type { UpstreamCacheStore } from './upstream-cache.ts'

const READ_KEYS = 1000
// Rows are gathered this long to be written together, at most so many a write, of so many characters
// between them (one longer alone). Past what may wait, their writer waits too.
const WRITE_AFTER_MS = 100
const WRITE_ROWS = 200
const WRITE_LENGTH = 4 * 1024 * 1024
const WAITING_LENGTH = 16 * 1024 * 1024

export interface BatchedCache extends UpstreamCacheStore {
  // Once all written before is in the database, or couldn't be: at once, or where not `now`, as it
  // comes to be, gathered with what is written meanwhile.
  flush(now?: boolean): Promise<void>
}

// The database a cache writes to, which what is known of one (its last prune) is kept by.
const databases = new WeakMap<UpstreamCacheStore, UpstreamCacheStore>()
export const databaseOf = (db: UpstreamCacheStore): UpstreamCacheStore => databases.get(db) ?? db

// Those read together fail together.
type Read = { keys: string[]; told(rows: Map<string, string>): void; failed(error: unknown): void }
function batchedReads(db: UpstreamCacheStore) {
  const reads: Read[] = []
  let reading = false
  const readAll = async () => {
    // Its turn given up first: those who ask as the last are told ask together.
    for (await turn(); reads.length > 0; await turn()) {
      const together = [reads.shift()!]
      for (let keys = together[0]!.keys.length; reads.length > 0 && (keys += reads[0]!.keys.length) <= READ_KEYS;) together.push(reads.shift()!)
      try {
        const rows = await db.getUpstreamCacheEntries([...new Set(together.flatMap(({ keys }) => keys))])
        for (const read of together) read.told(rows)
      } catch (error) { for (const read of together) read.failed(error) }
    }
    reading = false
  }
  return (keys: string[]) => new Promise<Map<string, string>>((told, failed) => {
    reads.push({ keys, told, failed })
    if (!reading) { reading = true; void readAll() }
  })
}

// A write that fails is told `failed` alone: its writer is gone on. Rows are written in the `order` given.
type Row = { value: string; at: number; order: number }
function batchedWrites(db: UpstreamCacheStore, failed: (error: unknown) => void) {
  // By key, those waiting to be written and those a statement is writing.
  const waiting = new Map<string, Row>()
  let batch: Promise<void> | null = null, hurry = () => {}, last = 0, length = 0, written = new Map<string, Row>()
  const drop = (key: string) => {
    length -= waiting.get(key)?.value.length ?? 0
    waiting.delete(key)
  }
  const gathered = () => new Promise<void>(resolve => {
    const timer = setTimeout(resolve, WRITE_AFTER_MS)
    hurry = () => { clearTimeout(timer); resolve() }
  })
  const writeBatch = async () => {
    await gathered()
    let long = 0
    for (const [key, row] of waiting) {
      long += row.value.length
      if (written.size === WRITE_ROWS || (written.size > 0 && long > WRITE_LENGTH)) break
      written.set(key, row)
    }
    for (const key of written.keys()) drop(key)
    try { await db.setUpstreamCacheEntries([...written].map(([key, { value, at }]) => [key, value, at]), 0) } catch (error) { failed(error) }
    written = new Map()
  }
  const writeAll = async () => {
    while (waiting.size > 0) await (batch = writeBatch())
    batch = null
  }
  // Those given meanwhile not waited for.
  const flush = async (now = true) => {
    const until = last
    while ([...written.values(), ...waiting.values()].some(({ order }) => order <= until)) {
      if (now) hurry()
      await batch
    }
  }
  return {
    flush, drop,
    waits: (key: string) => waiting.get(key) ?? written.get(key),
    async write(entries: [key: string, value: string, at?: number][], cachedAt: number) {
      for (const [key, value, at = cachedAt] of entries) {
        // As the database keeps the newer of two.
        if ((waiting.get(key)?.at ?? -Infinity) > at) continue
        drop(key)
        waiting.set(key, { value, at, order: ++last })
        length += value.length
      }
      if (waiting.size > 0 && !batch) void writeAll()
      if (waiting.size >= WRITE_ROWS || length > WRITE_LENGTH) hurry()
      if (length > WAITING_LENGTH) await flush()
    },
  }
}

export function batchedCache(db: UpstreamCacheStore, failed: (error: unknown) => void = () => {}): BatchedCache {
  const ask = batchedReads(db), { waits, write, drop, flush } = batchedWrites(db, failed)
  const read = async (keys: string[]) => {
    const found = new Map<string, string>(), left: string[] = []
    for (const key of keys) {
      const row = waits(key)
      if (row) found.set(key, row.value)
      else left.push(key)
    }
    const rows = left.length > 0 ? await ask(left) : null
    for (const key of left) if (rows!.has(key)) found.set(key, rows!.get(key)!)
    return found
  }
  const cache: BatchedCache = {
    getUpstreamCacheEntry: async key => (await read([key])).get(key) ?? null,
    getUpstreamCacheEntries: read,
    async getFirstUpstreamCacheEntries(first, then) {
      const entries = await read(first)
      return entries.size > 0 ? { first: true, entries } : { first: false, entries: await read(then) }
    },
    setUpstreamCacheEntry: (key, value, cachedAt) => write([[key, value]], cachedAt),
    setUpstreamCacheEntries: write,
    async deleteUpstreamCacheEntry(key) {
      drop(key)
      if (waits(key)) await flush()
      await db.deleteUpstreamCacheEntry(key)
    },
    async deleteUpstreamCacheEntries(prefix, before) {
      await flush()
      return await db.deleteUpstreamCacheEntries(prefix, before)
    },
    flush,
  }
  databases.set(cache, databaseOf(db))
  return cache
}
