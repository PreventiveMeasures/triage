// A public version's pretty-printed copies as Compare keeps them (pretty-print.ts), by its files'
// paths and bytes, for a delta to read and keep (npm-delta.ts); none for a private version.
import { prettyExtension } from '../common/pretty-print.js'
import { encodeBrotli } from './brotli.ts'
import type { CacheStorage } from './cache-storage.ts'
import type { NpmVersionDocument } from './npm-packages.ts'
import type { PrettyCopy } from './pretty-format.js'
import { keep, kept, npmFileHash, prettyCopy, prettyFile } from './pretty-print.ts'

export interface KeptCopies { kept(path: string, bytes: Uint8Array): Promise<PrettyCopy | null>; keep(path: string, bytes: Uint8Array, copy: PrettyCopy): Promise<void> }

export function npmCopies(npm: CacheStorage, doc: NpmVersionDocument): KeptCopies | null {
  if (doc.private) return null
  const file = async (path: string, bytes: Uint8Array) => prettyFile({ path, hash: await npmFileHash(bytes), extension: prettyExtension(path) ?? '' })
  return {
    async kept(path, bytes) {
      const copy = await kept(async () => npm.open(await file(path, bytes)))
      return copy && prettyCopy(copy)
    },
    keep: (path, bytes, copy) => keep(async () => npm.put(await file(path, bytes), await encodeBrotli(Buffer.from(JSON.stringify(copy))))),
  }
}
