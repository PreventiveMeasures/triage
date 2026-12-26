// A Storage of its own, in memory, without the `storage` event other tabs
// would hear: what client modules read as localStorage. `seed` is what it
// holds to begin with.
export function createLocalStorage(seed = {}) {
  const store = new Map(Object.entries(seed))
  return {
    getItem: (k) => (store.has(k) ? store.get(k) : null),
    setItem: (k, v) => { store.set(k, String(v)) },
    removeItem: (k) => { store.delete(k) },
    clear: () => { store.clear() },
    get length() { return store.size },
    key: (i) => Array.from(store.keys())[i] ?? null,
  }
}
