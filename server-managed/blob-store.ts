// Logical upload-store interfaces shared by disk and Vercel storage.
import { Buffer } from 'node:buffer'
import type { Readable } from 'node:stream'

export interface OpenedBlob {
  // Remote streams may omit their size; callers then omit Content-Length.
  size: number | null
  stream: Readable
}

export interface BlobStore {
  // Encrypted upload stores return the wrapped data key for the SQL insert.
  put(id: string, bytes: Buffer): Promise<string | null>
  get(id: string): Promise<Buffer | null>
  open(id: string): Promise<OpenedBlob | null>
  delete(id: string): Promise<void>
}

// Null past `max` bytes.
export async function readCachedBytes(stored: OpenedBlob, max: number): Promise<Buffer | null> {
  try {
    if (stored.size != null && stored.size > max) return null
    const parts: Buffer[] = []
    let size = 0
    for await (const part of stored.stream) {
      size += part.length
      if (size > max) return null
      parts.push(Buffer.isBuffer(part) ? part : Buffer.from(part))
    }
    return Buffer.concat(parts)
  } finally { stored.stream.destroy() }
}

export const readBytes = async (stored: OpenedBlob): Promise<Buffer> => (await readCachedBytes(stored, Infinity))!
