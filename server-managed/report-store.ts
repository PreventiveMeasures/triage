// Compress before the object-storage encryption boundary. Separate paths let
// legacy arbitrary report bytes remain readable without format sniffing.
import type { Buffer } from 'node:buffer'
import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { createBrotliDecompress } from 'node:zlib'
import { type BlobStore, type OpenedBlob, readBytes } from './blob-store.ts'
import { encodeBrotli } from './brotli.ts'

// Ids whose original copy is known gone, at most this many.
const COMPRESSED_ONLY_MAX = 16_384
// Decoded this much at a time: each part is a trip to zlib's thread, and a
// report runs to megabytes.
const DECODED_CHUNK_BYTES = 256 * 1024

export function createReportStore(legacy: BlobStore, compressed: BlobStore,
  replaceLegacy: (id: string, bytes: Buffer) => Promise<unknown>): BlobStore {
  // Reports this store wrote, converted, or found with only the compressed copy: nothing writes
  // an original again, so their reads skip asking for one. An original left by a failed
  // conversion is never listed, so the next read finds it and resumes the conversion.
  const compressedOnly = new Set<string>()
  function remember(id: string): void {
    compressedOnly.delete(id)
    if (compressedOnly.size >= COMPRESSED_ONLY_MAX) compressedOnly.delete(compressedOnly.values().next().value!)
    compressedOnly.add(id)
  }
  function decoded(stored: OpenedBlob): OpenedBlob {
    const stream = createBrotliDecompress({ chunkSize: DECODED_CHUNK_BYTES })
    // pipeline carries storage/authentication errors into the decoded stream
    // and closes the stored source when a reader leaves before EOF.
    void pipeline(stored.stream, stream).catch(() => {})
    return { size: null, stream }
  }
  async function open(id: string): Promise<OpenedBlob | null> {
    if (compressedOnly.has(id)) {
      const stored = await compressed.open(id)
      if (stored) return decoded(stored)
      compressedOnly.delete(id)
    }
    // Keep the original until conversion succeeds; concurrent reads may finish an open stream
    // meanwhile. Both copies are asked for at once: one storage round trip for a report not
    // known yet, as on a cold instance.
    const [original, stored] = await Promise.allSettled([legacy.open(id), compressed.open(id)])
    const unused = (copy: PromiseSettledResult<OpenedBlob | null>) => { if (copy.status === 'fulfilled') copy.value?.stream.destroy() }
    if (original.status === 'rejected') { unused(stored); throw original.reason }
    if (original.value) {
      unused(stored)
      const bytes = await readBytes(original.value)
      await replaceLegacy(id, await encodeBrotli(bytes, 9))
      remember(id)
      return { size: bytes.length, stream: Readable.from([bytes]) }
    }
    if (stored.status === 'rejected') throw stored.reason
    // Neither found, another reader may have converted it meanwhile, its compressed copy
    // asked for before it was written and the original once deleted: asked for once more.
    const found = stored.value ?? await compressed.open(id)
    if (!found) return null
    remember(id)
    return decoded(found)
  }
  return {
    async put(id, bytes) {
      const wrapped = await compressed.put(id, await encodeBrotli(bytes, 9))
      remember(id)
      return wrapped
    },
    open,
    async get(id) {
      const stored = await open(id)
      return stored ? readBytes(stored) : null
    },
    async delete(id) {
      compressedOnly.delete(id)
      await Promise.all([compressed.delete(id), legacy.delete(id)])
    },
  }
}
