// `cache`'s value for `key`, made by `make` the first time it is asked for.
export const keep = (cache, key, make) => {
  if (!cache.has(key)) cache.set(key, make())
  return cache.get(key)
}

// A small LRU over a Map: each entry can hold a large read (a version's or a
// commit's files), so the least recently read go once past `max`, except those
// still wanted (`held`: one still coming, or one a view shows).

// `key`'s entry, moved last as the most recently read.
export function readKept(map, key) {
  if (!map.has(key)) return undefined
  const value = map.get(key)
  map.delete(key)
  map.set(key, value)
  return value
}

// Drops the least recently read past `max` (deleting each by default), skipping those `held`.
export function trimKept(map, max, held = () => false, drop = key => { map.delete(key) }) {
  if (map.size <= max) return
  for (const [key, value] of [...map]) {
    if (map.size <= max) break
    if (!held(value, key)) drop(key, value)
  }
}
