// Minified files pretty-printed for the Code tab (GET /api/bundles/:id/pretty
// one file at a time, GET /api/npm/pretty all a version's at once), and the
// files that changed between two bundles or versions for Compare (the same
// with `other`, or `otherVersion`), named by path and content hash, formatted
// with oxfmt once, with the copy's blank lines that are its layout alone
// (@preventive/compare layoutBlankLines), which Compare leaves out where one
// side alone has them, and kept Brotli-encoded by that hash: a bundle's in its
// cache directory (so only made from, and read by readers of, that bundle), a
// public npm version's under `cache/npm/`; a private version's are never
// kept. Access is the caller's to check.
import { Buffer } from 'node:buffer'
import { Readable } from 'node:stream'
import { promisify } from 'node:util'
import { brotliDecompress } from 'node:zlib'
import { computeFileHash } from '@preventive/report'
import { FILE_HASH, computeBundleFileHashes } from '../common/bundle-metadata.js'
import { bundleCompareFiles, bundleCompareSideScopes } from '../common/bundle-compare-inputs.js'
import { bundlePackageDirs, bundleSourcesAsMap } from '../common/bundle-sources.js'
import { MAX_PRETTY_BYTES, layoutBlankList, needsPrettyPrint, prettyExtension, runRangeList } from '../common/pretty-print.js'
import { type OpenedBlob, readBytes } from './blob-store.ts'
import { type BundleCacheStorage, readSizedBundleDetails } from './bundle-cache.ts'
import type { BundleStore } from './bundle-store.ts'
import { encodeBrotli } from './brotli.ts'
import { CacheMissError, type CacheStorage } from './cache-storage.ts'
import type { ManagedBundle, ManagedDb } from './db.ts'
import { keptBriefly } from './kept-briefly.ts'
import { loadNpmFiles } from './npm-loads.ts'
import { type NpmVersionDocument, npmFileText, pathOrder } from './npm-packages.ts'
import { inTurns } from './queue.ts'
import { PRETTY_VERSION, type PrettyCopy, copyName, prettyFormat } from './pretty-format.js'

// Formats running at once per process, each holding its file's syntax tree,
// and those waiting their turn past them (a version's files are formatted one
// after another, beside other readers'), any more refused.
const MAX_ACTIVE_FORMATS = 2
const MAX_WAITING_FORMATS = 16
// How long a bundle's details are kept once read, and what the two last read
// may have decoded from between them, the least lately read going first past
// it: Compare's requests for a pair of bundles come one after another, each
// reading both, and the Code tab's for one, each reading it.
const DETAILS_KEPT_MS = 60_000
const MAX_KEPT_DETAILS = 2
const MAX_KEPT_DETAILS_BYTES = 256 * 1024 * 1024
// Files hashed at once: one at a time, each waits its own round trip to the
// thread pool; all at once, every one's job is held together.
const HASHES_AT_ONCE = 32
// Kept copies a stream reads ahead of the line it is sending (readAhead):
// one at a time, each waits its own storage round trip; each read whole, as
// its line will send it.
const KEPT_AHEAD = 8

export class PrettyError extends Error {
  status: number
  constructor(status: number, code: string) { super(code); this.status = status }
}

export interface PrettyRequest { path: string; hash: string; extension: string }

// One of a version's files pretty-printed (npmAll), named by `source`, the
// hash of the file it was formatted from: its copy's text and layout blank
// lines, and a declaration file's its lines that run (prettyCopy), or why it
// has none, as a PrettyError tells it.
export type PrettyLine = { path: string; source: string; text: string; blank: number[]; runs?: [number, number][] } | { path: string; source: string; error: string; status: number }

// Which of a comparison's two its files are of: the bundle or version asked
// about, or the `other`.
type Side = 'base' | 'other'

// One of a comparison's changed files pretty-printed (compared), as a
// version's is, with the side it is of.
export type ComparedLine = PrettyLine & { side: Side }

// A side of a comparison: its files that can be formatted, with their texts,
// and every one of its files' hashes, by path; its packages' directories by
// path, as a bundle records them (bundlePackageDirs), or null where it
// records none; the copy kept for one, or null; and one made, kept where the
// side keeps copies.
export interface ComparedSide {
  side: Side
  files: Array<PrettyRequest & { text: string }>
  hashes: Map<string, string>
  packageDirs: Map<string, string> | null
  kept(request: PrettyRequest): Promise<OpenedBlob | null>
  made(request: PrettyRequest, text: string): Promise<OpenedBlob>
}

// The file a request's `path` and `hash` name, or null for one that can't be
// formatted.
export function prettyRequest(params: URLSearchParams): PrettyRequest | null {
  const path = params.get('path') ?? ''
  const extension = prettyExtension(path), hash = params.get('hash') ?? ''
  return extension !== null && FILE_HASH.test(hash) ? { path, hash, extension } : null
}

// A copy's name: its file's hash in hex, with the extension it was parsed by,
// or a declaration file's name (copyName).
export const prettyFile = ({ path, hash, extension }: PrettyRequest) =>
  `pretty-v${PRETTY_VERSION}/${Buffer.from(hash.slice('sha512-'.length), 'base64').toString('hex')}.${copyName(path, extension)}.br`

let activeFormats = 0
const waitingFormats: Array<() => void> = []

// The text formatted, where @preventive/compare's checks find formatting
// changed only its layout, its copy `{ text, blank, runs? }` (its layout blank
// lines' numbers, and a declaration file's lines that run) as JSON, Brotli-encoded:
// refused as `unsupported` where it has no check for the kind of file,
// `unformattable` or `pretty-mismatch`. Its blank lines are read in the
// same turn, as they parse and check the copy again.
export async function prettyBody(text: string, extension: string, path = ''): Promise<Buffer> {
  if (Buffer.byteLength(text) > MAX_PRETTY_BYTES) throw new PrettyError(413, 'file-too-large')
  if (activeFormats < MAX_ACTIVE_FORMATS) activeFormats++
  else if (waitingFormats.length >= MAX_WAITING_FORMATS) throw new PrettyError(429, 'pretty-busy')
  else await new Promise<void>(resolve => { waitingFormats.push(resolve) })
  let result
  try { result = await prettyFormat(text, extension, path) }
  finally {
    const next = waitingFormats.shift()
    if (next) next()
    else activeFormats--
  }
  if ('error' in result) {
    if (result.error === 'pretty-mismatch') console.warn(`managed: pretty-printing a .${extension} file changed more than its layout; not served`)
    throw new PrettyError(422, result.error)
  }
  return encodeBrotli(Buffer.from(JSON.stringify(result)))
}

export const opened = (body: Buffer): OpenedBlob => ({ size: body.byteLength, stream: Readable.from([body]) })

// A version's file's hash, by its bytes: those of a version's files loaded
// a little while since are the same bytes (npm-loads.ts), hashed once.
const fileHashes = new WeakMap<Uint8Array, Promise<string>>()
export function npmFileHash(bytes: Uint8Array): Promise<string> {
  let hash = fileHashes.get(bytes)
  if (!hash) {
    fileHashes.set(bytes, hash = computeFileHash(bytes))
    hash.catch(() => { fileHashes.delete(bytes) })
  }
  return hash
}

const decompress = promisify(brotliDecompress)

// A pretty-printed copy's text and layout blank lines, from its Brotli-encoded
// bytes (prettyBody).
export async function prettyCopy(copy: OpenedBlob): Promise<PrettyCopy> {
  const { text, blank, runs } = JSON.parse((await decompress(await readBytes(copy))).toString()) as { text: unknown; blank: unknown; runs: unknown }
  const numbers = layoutBlankList(blank), ranges = runRangeList(runs)
  if (typeof text !== 'string' || !numbers) throw new Error('managed: a kept pretty-printed copy is not one')
  return { text, blank: numbers, ...ranges ? { runs: ranges } : {} }
}

// A pretty-printed copy's text alone, as a rename diff reads it.
export async function prettyText(copy: OpenedBlob): Promise<string> {
  return (await prettyCopy(copy)).text
}

// Every file of a version that needs pretty-printing (needsPrettyPrint), read
// in one load of its files, in path order.
async function npmPrintable(doc: NpmVersionDocument): Promise<Array<PrettyRequest & { text: string }>> {
  const load = loadNpmFiles(doc)
  const files: Array<PrettyRequest & { text: string }> = []
  try {
    for (const { path, bytes } of await load.result) {
      const extension = prettyExtension(path)
      if (extension === null || bytes.byteLength > MAX_PRETTY_BYTES) continue
      const text = npmFileText(bytes)
      if (text !== null && needsPrettyPrint(path, text)) files.push({ path, hash: await npmFileHash(bytes), extension, text })
    }
  } finally { load.release() }
  return files.toSorted((a, b) => pathOrder(a.path, b.path))
}

// A file's line (PrettyLine): the text of its copy and its layout blank lines,
// as `copy` has them, or why it has none.
async function prettyLine({ path, hash }: PrettyRequest, copy: () => Promise<OpenedBlob>): Promise<PrettyLine> {
  try { return { path, source: hash, ...await prettyCopy(await copy()) } }
  catch (err) {
    if (!(err instanceof PrettyError)) throw err
    return { path, source: hash, error: err.message, status: err.status }
  }
}

// A file's line from its kept copy, `open` opening it, or null where none is
// kept.
async function keptLine(request: PrettyRequest, open: () => Promise<OpenedBlob | null>): Promise<PrettyLine | null> {
  const copy = await open()
  return copy && prettyLine(request, () => Promise.resolve(copy))
}

// Each of `items` with what `read` reads of it, in their order, up to
// KEPT_AHEAD of them read at once ahead of the one iterated, each answered
// (or failing) in its turn. One iterated no further starts no more; those
// under way settle unread.
async function* readAhead<T, R>(items: readonly T[], read: (item: T) => Promise<R>): AsyncGenerator<[T, R]> {
  const reads: Promise<R>[] = []
  for (const [i, item] of items.entries()) {
    while (reads.length < Math.min(items.length, i + KEPT_AHEAD)) {
      const reading = read(items[reads.length]!)
      reading.catch(() => {})
      reads.push(reading)
    }
    yield [item, await reads[i]!]
  }
}

// The files that changed between two sides, pretty-printed: each side's
// formattable files the other has another text at the path of, or, where it
// has none there, none of their text at a path of its own (a file renamed, or
// moved with its tree, unchanged, has it there; a copy at a path both have is
// not one), by the paths each side has them at. Those are both of the pairs
// the viewer diffs but where it pairs files otherwise (among copies of one
// text, across packages), whose copies it asks for alone. As they are
// iterated, in path order, the base's first where both have one: those kept,
// at once, a few read ahead (readAhead); then the rest, formatted one after
// another, the minified before the others (needsPrettyPrint), as the viewer
// prints those unasked.
export function compared(sides: readonly [ComparedSide, ComparedSide]): AsyncGenerator<ComparedLine> {
  // Each side's texts at the paths the other hasn't: where a file moved has its own.
  const moved = sides.map((own, i) => new Set([...own.hashes].filter(([path]) => !sides[1 - i]!.hashes.has(path)).map(([, hash]) => hash)))
  const changed = sides.flatMap((own, i) => {
    const other = sides[1 - i]!.hashes
    return own.files.filter(({ path, hash }) => (other.has(path) ? other.get(path) !== hash : !moved[1 - i]!.has(hash))).map(file => ({ own, file }))
  }).toSorted((a, b) => pathOrder(a.file.path, b.file.path))
  return (async function* () {
    const unkept: typeof changed = []
    for await (const [{ own, file }, line] of readAhead(changed, item => keptLine(item.file, () => item.own.kept(item.file)))) {
      if (line) yield { side: own.side, ...line }
      else unkept.push({ own, file })
    }
    const minified = new Map(unkept.map(({ file }) => [file, needsPrettyPrint(file.path, file.text)]))
    for (const { own, file } of unkept.toSorted((a, b) => Number(minified.get(b.file)) - Number(minified.get(a.file)))) {
      yield { side: own.side, ...await prettyLine(file, () => own.made(file, file.text)) }
    }
  })()
}

// Jobs by key, readers asking for one while it runs sharing it.
function sharing<T>(): (key: string, make: () => Promise<T>) => Promise<T> {
  const pending = new Map<string, Promise<T>>()
  return (key, make) => {
    let job = pending.get(key)
    if (!job) pending.set(key, job = make().finally(() => pending.delete(key)))
    return job
  }
}

export async function keep(put: () => Promise<void>) {
  try { await put() } catch (err) { console.warn('managed: pretty-print cache write failed:', err) }
}

// A copy kept, or null where none is.
export async function kept(open: () => Promise<OpenedBlob>): Promise<OpenedBlob | null> {
  try { return await open() }
  catch (err) { if (err instanceof CacheMissError) return null; throw err }
}

// A side's files that can be formatted, with their texts, and every one of
// its files' hashes by path, from their paths and contents: texts, or bytes,
// read as text where they are; hashed by `hashOf`, a few at once.
async function sideFiles<T extends string | Uint8Array>(entries: Array<[string, T]>, hashOf: (file: string, content: T) => Promise<string>): Promise<Pick<ComparedSide, 'files' | 'hashes'>> {
  const files: ComparedSide['files'] = [], hashes = new Map<string, string>()
  for (let i = 0; i < entries.length; i += HASHES_AT_ONCE) {
    const chunk = entries.slice(i, i + HASHES_AT_ONCE)
    const hashed = await Promise.all(chunk.map(async ([path, content]) => [path, await hashOf(path, content)] as const))
    for (const [path, hash] of hashed) hashes.set(path, hash)
  }
  for (const [path, content] of entries) {
    const extension = prettyExtension(path)
    if (extension === null || (typeof content === 'string' ? Buffer.byteLength(content) : content.byteLength) > MAX_PRETTY_BYTES) continue
    const text = typeof content === 'string' ? content : npmFileText(content)
    if (text !== null) files.push({ path, hash: hashes.get(path)!, extension, text })
  }
  return { files, hashes }
}

// A bundle's side, from its details: its files, as sideFiles reads them,
// within a reason `scope` as Compare reads them there (bundleCompareFiles),
// and its packages' directories; hashed once for its details, as long as
// they are kept (computeBundleFileHashes).
async function bundleSide(details: Parameters<typeof bundlePackageDirs>[0], scope: string): Promise<Pick<ComparedSide, 'files' | 'hashes' | 'packageDirs'>> {
  const scoped = scope ? new Set(bundleCompareFiles(details, scope).keys()) : null, sources = bundleSourcesAsMap(details)
  const hashed: Map<string, string> = await computeBundleFileHashes(details)
  return { ...await sideFiles(scoped ? [...sources].filter(([path]) => scoped.has(path)) : [...sources], (path, content) => {
    const hash = hashed.get(path)
    return hash === undefined ? computeFileHash(content) : Promise.resolve(hash)
  }),
    packageDirs: bundlePackageDirs(details) }
}

// A base side of no files, which a version is compared against where it has
// none: none to print, nor to keep.
const noFiles = (): ComparedSide => ({ side: 'base', files: [], hashes: new Map(), packageDirs: null, kept: () => Promise.resolve(null),
  made: () => Promise.reject(new PrettyError(404, 'no-file')) })

// A version's files by path, from one load of them.
async function npmFiles(doc: NpmVersionDocument): Promise<Array<[string, Uint8Array]>> {
  const load = loadNpmFiles(doc)
  try { return (await load.result).map(({ path, bytes }) => [path, bytes]) }
  finally { load.release() }
}

// Removes the public npm copies of every version before PRETTY_VERSION, which
// nothing reads any more, for maintenance: once a process, again where
// removing them failed. A bundle's earlier copies go with the bundle.
export function stalePrettyRemover(npm: CacheStorage): (signal?: AbortSignal) => Promise<void> {
  let removed = false
  return async signal => {
    if (removed) return
    for (let version = 1; version < PRETTY_VERSION; version++) {
      if (signal?.aborted) return
      await npm.delete(`pretty-v${version}`)
    }
    removed = true
  }
}

// A bundle's details, from its bytes in `store`: bundles are read one at a
// time, as reading one decodes all of it, readers asking for one waiting its
// turn or being read sharing it; and kept a little while once read
// (DETAILS_KEPT_MS), each reader's access to the bundle the caller's to check
// as ever.
function detailsReader(store: BundleStore) {
  type Details = NonNullable<Awaited<ReturnType<typeof readSizedBundleDetails>>>['details']
  const enqueue = inTurns(1), share = sharing<Details>()
  const held = keptBriefly<Details>({ keptMs: DETAILS_KEPT_MS, maxBytes: MAX_KEPT_DETAILS_BYTES, maxEntries: MAX_KEPT_DETAILS })
  return (record: ManagedBundle): Promise<Details> => {
    const key = `${record.id} ${record.integrity}`
    const hit = held.get(key)
    if (hit) return Promise.resolve(hit)
    return share(key, () => enqueue(async () => {
      const read = await readSizedBundleDetails(record, store)
      if (!read) throw new PrettyError(422, 'bundle-unavailable')
      held.keep(key, read.details, read.decodedBytes)
      return read.details
    }))
  }
}

export function createPrettyCache(bundles: BundleCacheStorage, npm: CacheStorage, db: Pick<ManagedDb, 'getBundle'>, store: BundleStore) {
  // Copies being made; readers asking for one meanwhile share it.
  const shared = sharing<Buffer>()
  const bundleDetails = detailsReader(store)
  // A bundle's file pretty-printed from the text `read` reads, and kept in
  // its cache.
  function bundleCopy(record: ManagedBundle, request: PrettyRequest, read: () => Promise<string>): Promise<Buffer> {
    const file = prettyFile(request)
    return shared(`bundle ${record.id} ${file}`, async () => {
      const body = await prettyBody(await read(), request.extension, request.path)
      // As for its metadata (bundle-cache.ts): a bundle deleted meanwhile
      // keeps no copy, nor does one deleted while it was written.
      if (!await db.getBundle(record.id)) throw new PrettyError(404, 'no-bundle')
      await keep(() => bundles.put(record.id, file, body))
      if (!await db.getBundle(record.id)) {
        await bundles.delete(record.id)
        throw new PrettyError(404, 'no-bundle')
      }
      return body
    })
  }
  // The copy kept for a public version's file, or null where none is (and
  // for a private version's, which none is kept for).
  const npmKept = (doc: NpmVersionDocument, request: PrettyRequest) => (doc.private ? Promise.resolve(null) : kept(() => npm.open(prettyFile(request))))
  // A version's file pretty-printed, `read` reading its text (and checking
  // it is the file named): from the copy kept for a public version, else
  // made, and kept for a public one.
  async function npmCopy(doc: NpmVersionDocument, request: PrettyRequest, read: () => Promise<string>): Promise<OpenedBlob> {
    return await npmKept(doc, request) ?? npmMade(doc, request, read)
  }
  // The file pretty-printed from the text `read` reads, kept for a public version.
  async function npmMade(doc: NpmVersionDocument, request: PrettyRequest, read: () => Promise<string>): Promise<OpenedBlob> {
    const file = prettyFile(request)
    return opened(await shared(doc.private ? `npm ${doc.dist.integrity} ${file}` : `npm ${file}`, async () => {
      const body = await prettyBody(await read(), request.extension, request.path)
      if (!doc.private) await keep(() => npm.put(file, body))
      return body
    }))
  }
  return {
    async bundle(record: ManagedBundle, request: PrettyRequest): Promise<OpenedBlob> {
      const copy = await kept(() => bundles.open(record.id, prettyFile(request)))
      if (copy) return copy
      return opened(await bundleCopy(record, request, async () => {
        const text = bundleSourcesAsMap(await bundleDetails(record)).get(request.path)
        if (text === undefined) throw new PrettyError(404, 'no-file')
        if (await computeFileHash(text) !== request.hash) throw new PrettyError(409, 'hash-mismatch')
        return text
      }))
    },
    // The version's file, from its files loaded as the viewer's are (and
    // held to the same few loads at once).
    npm(doc: NpmVersionDocument, request: PrettyRequest): Promise<OpenedBlob> {
      return npmCopy(doc, request, async () => {
        const load = loadNpmFiles(doc)
        let text: string | null
        try {
          const bytes = (await load.result).find(entry => entry.path === request.path)?.bytes
          if (!bytes) throw new PrettyError(404, 'no-file')
          if (await npmFileHash(bytes) !== request.hash) throw new PrettyError(409, 'hash-mismatch')
          text = npmFileText(bytes)
        } finally { load.release() }
        if (text === null) throw new PrettyError(422, 'unformattable')
        return text
      })
    },
    // Every file of the version that needs pretty-printing (npmPrintable),
    // read before this resolves; then, as they are iterated, each
    // pretty-printed as `npm` has it, one after another, those kept a few
    // read ahead (readAhead).
    async npmAll(doc: NpmVersionDocument): Promise<AsyncGenerator<PrettyLine>> {
      const files = await npmPrintable(doc)
      return (async function* () {
        for await (const [file, line] of readAhead(files, request => keptLine(request, () => npmKept(doc, request)))) {
          yield line ?? await prettyLine(file, () => npmMade(doc, file, () => Promise.resolve(file.text)))
        }
      })()
    },
    // Two bundles' sides, or two versions', as a comparison reads them, read
    // before this resolves: for the files that changed between them
    // pretty-printed (compared), and their diffs with renamed names hidden
    // (rename-diff.ts renamedPairs); a bundle's within a reason `scope`
    // where one is asked for, as Compare reads it then (bundleCompareSideScopes).
    async bundleSides(base: ManagedBundle, other: ManagedBundle, scope = ''): Promise<[ComparedSide, ComparedSide]> {
      const [baseDetails, otherDetails] = await Promise.all([bundleDetails(base), bundleDetails(other)])
      const [baseScope, otherScope] = bundleCompareSideScopes(baseDetails, otherDetails, scope)
      const sideOf = async (record: ManagedBundle, details: typeof baseDetails, side: Side, within: string): Promise<ComparedSide> => ({ side, ...await bundleSide(details, within),
        kept: request => kept(() => bundles.open(record.id, prettyFile(request))),
        made: async (request, text) => opened(await bundleCopy(record, request, () => Promise.resolve(text))) })
      return Promise.all([sideOf(base, baseDetails, 'base', baseScope), sideOf(other, otherDetails, 'other', otherScope)])
    },
    // A bundle's details, read in its turn, as Compare pairs them (comparison.ts).
    bundleDetails,
    // Or a version's against no files, `base` null, each of its files added,
    // as Review reads a version with no base.
    npmSides(base: NpmVersionDocument | null, other: NpmVersionDocument): Promise<[ComparedSide, ComparedSide]> {
      const sideOf = async (doc: NpmVersionDocument, side: Side): Promise<ComparedSide> => ({ side, ...await sideFiles(await npmFiles(doc), (_, bytes) => npmFileHash(bytes)),
        packageDirs: null,
        kept: request => npmKept(doc, request),
        made: (request, text) => npmCopy(doc, request, () => Promise.resolve(text)) })
      return Promise.all([base ? sideOf(base, 'base') : noFiles(), sideOf(other, 'other')])
    },
  }
}
export type PrettyCache = ReturnType<typeof createPrettyCache>
