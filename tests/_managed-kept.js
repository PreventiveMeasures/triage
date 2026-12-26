// Stores in memory of what is read of GitHub, answering as those kept in the
// database do (server-managed/npm-kept.ts); `kept` what one holds, by key.
const read = kept => keys => Promise.resolve(new Map(keys.flatMap(key => kept.has(key) ? [[key, kept.get(key)]] : [])))

// Read many at once, those kept alone answered, and written one or many.
export function keptPages() {
  const kept = new Map()
  return { kept, read: read(kept), write(key, value) { kept.set(key, value); return Promise.resolve() },
    writeMany(entries) { for (const [key, value] of entries) kept.set(key, value); return Promise.resolve() } }
}

// Each value kept with when it was, one or many read.
export function keptRows() {
  const kept = new Map()
  return { kept, read: key => Promise.resolve(kept.get(key) ?? null), readMany: read(kept), write(key, value, at) { kept.set(key, { at, value }); return Promise.resolve() } }
}
