// The origin's private files, in memory, by name, whichever directory is
// asked for. A file's bytes are those it has as it is opened: `reading(name)`
// may hold them back from their reader, and `writing(name)` a write from
// landing.
export function installFiles({ reading = () => {}, writing = () => {} } = {}) {
  const files = new Map()
  const missing = () => new DOMException('Missing', 'NotFoundError')
  const dir = {
    *entries() { for (const name of files.keys()) yield [name, { kind: 'file' }] },
    getFileHandle(name, { create = false } = {}) {
      if (!files.has(name)) { if (!create) throw missing(); files.set(name, new Uint8Array()) }
      return {
        getFile() {
          const snapshot = files.get(name).slice()
          return { size: snapshot.length, async arrayBuffer() { await reading(name); return snapshot.buffer } }
        },
        createWritable() {
          let pending
          return { write(bytes) { pending = bytes.slice() }, async close() { await writing(name); files.set(name, pending) }, abort() {} }
        },
      }
    },
    removeEntry(name) { if (!files.delete(name)) throw missing() },
  }
  navigator.storage = { getDirectory: () => ({ getDirectoryHandle: () => dir }) }
  return files
}
