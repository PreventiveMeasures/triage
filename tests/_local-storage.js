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

// A root directory as `navigator.storage.getDirectory()` gives it, in memory.
// `dirs` holds its directories by name, each a Map of file names to bytes.
export function createOpfsRoot(dirs) {
  const missing = () => new DOMException('Missing', 'NotFoundError')
  const directory = (files) => ({
    getFileHandle(name, { create = false } = {}) {
      if (!files.has(name) && !create) throw missing()
      if (!files.has(name)) files.set(name, new Uint8Array())
      return {
        kind: 'file',
        getFile: () => new Blob([files.get(name)]),
        createWritable() {
          let pending
          return { write(bytes) { pending = bytes.slice() }, close() { files.set(name, pending) }, abort() {} }
        },
      }
    },
    removeEntry(name) { if (!files.delete(name)) throw missing() },
    *entries() { for (const name of [...files.keys()]) yield [name, { kind: 'file' }] },
  })
  return {
    getDirectoryHandle(name, { create = false } = {}) {
      if (!dirs.has(name) && !create) throw missing()
      if (!dirs.has(name)) dirs.set(name, new Map())
      return directory(dirs.get(name))
    },
  }
}
