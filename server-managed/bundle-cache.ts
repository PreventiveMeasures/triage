// Metadata is cached as Brotli. Contents use the stored Brotli bytes directly:
// unchanged Stasis uploads or sourcemaps compressed once at upload. A
// .stasis.tgz's are its bundle's JSON, made from it once and cached as Brotli.
import { Buffer } from 'node:buffer'
import { brotliDecompress } from 'node:zlib'
import { promisify } from 'node:util'
import { bundleEdges } from '@preventive/sourcemap/edges.js'
import { BUNDLE_METADATA_VERSION, type BundleDetails, createBundleMetadata, createBundleSummary, parseBundleContents, parseBundleMetadata } from '../common/bundle-metadata.js'
import { bundleReasons, bundleScopes, scopeLabel } from '../common/bundle-reasons.js'
import { sourcemapEdges } from '../common/bundle-sourcemap.js'
import { type BundleAdvisoryInventory, bundleAdvisoryInventory } from './bundle-advisory-inventory.ts'
import { decodeUtf8 } from '../common/utf8.js'
import { isStasisTgzName } from '../common/stasis-files.js'
import { readStasisTgz } from '../common/stasis-tgz.js'
import { type OpenedBlob, readBytes } from './blob-store.ts'
import type { BundleStore } from './bundle-store.ts'
import { encodeBrotli } from './brotli.ts'
import type { ManagedBundle, ManagedDb } from './db.ts'
import { CacheMissError } from './cache-storage.ts'
import { SUMMARY_FILENAME, createBundleSummaryCache, readCachedBytes } from './bundle-summary-cache.ts'

const decompress = promisify(brotliDecompress)
const MAX_DECODED_BYTES = 512 * 1024 * 1024
export const MAX_PACKAGE_INVENTORY_BYTES = 1024 * 1024
export type BundleCachePart = 'metadata' | 'contents'
export type BundleCacheRecord = Pick<ManagedBundle, 'id' | 'integrity' | 'filename' | 'kind' | 'byteSize'>
export interface BundleSummary { files: number; codeFiles: number; lines: number; commit?: string; stasisVersion?: number; versionedPackages?: number }

export async function readBundleDetails(record: BundleCacheRecord, store: BundleStore) {
  return (await readSizedBundleDetails(record, store))?.details ?? null
}

// As readBundleDetails, with the bytes the bundle decoded to: about what
// holding its details takes. A Stasis bundle's name tells a .stasis.tgz's.
export async function readSizedBundleDetails(record: BundleCacheRecord, store: BundleStore) {
  const bytes = await store.get(record.id, record.kind)
  if (!bytes) return null
  if (record.kind === 'stasis' && isStasisTgzName(record.filename)) {
    const { bundle, size } = await readStasisTgz(bytes, { limit: MAX_DECODED_BYTES })
    return { details: { integrity: record.integrity, kind: record.kind, size: record.byteSize, bundle } as BundleDetails, decodedBytes: size, tgz: true }
  }
  const decoded = record.kind === 'stasis' || record.kind === 'sourcemap' ? await decompress(bytes, { maxOutputLength: MAX_DECODED_BYTES }) : bytes
  if (decoded.length > MAX_DECODED_BYTES) throw new Error('Decoded bundle too large')
  return { details: parseBundleContents(decodeUtf8(decoded), { integrity: record.integrity, kind: record.kind, size: record.byteSize }), decodedBytes: decoded.length, tgz: false }
}

export interface BundleCacheStorage {
  exists(id: string, file: string): Promise<boolean>
  put(id: string, file: string, bytes: Buffer): Promise<void>
  open(id: string, file: string): Promise<OpenedBlob>
  // Remove all cached versions for this bundle, including legacy derivatives.
  delete(id: string): Promise<void>
}

const filename = `v${BUNDLE_METADATA_VERSION}-metadata.json.br`
// A .stasis.tgz's bundle as a stasis.code.br holds it: its JSON, as Brotli.
const contentsFilename = 'v1-contents.json.br'
const packagesFilename = 'v8-advisory-inventory.json'

// An entry point's inventory is rows of the bundle's own, a package's versions
// in order and then the skipped: kept as a 0 or 1 for each, since spelled out,
// as a reason's is, many entry points' would not fit the budget.
const rowKeys = ({ packages, skipped }: BundleAdvisoryInventory) => [
  ...packages.flatMap(pkg => pkg.versions.map(version => JSON.stringify([pkg.ecosystem, pkg.ecosystem === 'github' ? pkg.name.toLowerCase() : pkg.name, version]))),
  ...skipped.map(pkg => JSON.stringify([pkg.ecosystem, pkg.name, pkg.version, 'skipped']))]
function keptRows(all: BundleAdvisoryInventory, rows: string): BundleAdvisoryInventory {
  let row = 0
  const kept = () => rows[row++] === '1'
  return { packages: all.packages.map(pkg => ({ ...pkg, versions: pkg.versions.filter(kept) })).filter(pkg => pkg.versions.length > 0), skipped: all.skipped.filter(kept) }
}

// All scopes share one bounded derivative. Never decode full bundle metadata
// on advisory requests, including when selecting a reason. Persist null when
// the combined inventory exceeds the budget, without disabling metadata.
function encodePackageInventory(details: BundleDetails): Buffer {
  const parts: string[] = []
  let size = 0
  function append(part: string) {
    size += Buffer.byteLength(part)
    if (size > MAX_PACKAGE_INVENTORY_BYTES) return false
    parts.push(part)
    return true
  }
  // `items` as `write` writes each, a comma apart, between `open` and
  // `close`: false once past the budget, as `append` is.
  function list<T>(open: string, items: Iterable<T>, write: (item: T) => boolean, close: string) {
    if (!append(open)) return false
    let first = true
    for (const item of items) {
      if (!append(first ? '' : ',') || !write(item)) return false
      first = false
    }
    return append(close)
  }
  const rows = (items: unknown[]) => list('[', items, row => append(JSON.stringify(row)), ']')
  function inventory(paths: Set<string> | null) {
    const { packages, skipped } = bundleAdvisoryInventory(details, paths)
    return append('{"packages":') && rows(packages) && append(',"skipped":') && rows(skipped) && append('}')
  }
  const whole = append('{"all":') && inventory(null)
    && list(',"reasons":{', bundleReasons(details), ([reason, paths]) => append(`${JSON.stringify(reason)}:`) && inventory(paths), '}')
  if (!whole) return Buffer.from('null')
  // Entry points last: where they don't fit, they alone are left out.
  const all = rowKeys(bundleAdvisoryInventory(details)), fit = parts.length, fitSize = size, scopes = bundleScopes(details)
  const entries = list(',"entries":{', scopes.ids.filter(id => id.startsWith('entry:')), id => {
    const kept = new Set(rowKeys(bundleAdvisoryInventory(details, scopes.files(id))))
    return append(`${JSON.stringify(scopeLabel(id))}:"${all.map(key => kept.has(key) ? 1 : 0).join('')}"`)
  }, '}')
  if (!entries) { parts.length = fit; size = fitSize }
  return Buffer.from(append('}') ? parts.join('') : 'null')
}

// What a catalog sends of a bundle before it opens. A Stasis bundle's
// `versionedPackages` counts the name@version pairs its unscoped advisory
// audit covers, audited or skipped: with none, Advisories has nothing to show.
export function bundleSummary(details: BundleDetails, metadata?: Parameters<typeof createBundleSummary>[1]): BundleSummary {
  const summary = createBundleSummary(details, metadata)
  if (details.kind !== 'stasis') return summary
  const { packages, skipped } = bundleAdvisoryInventory(details)
  return { ...summary, versionedPackages: packages.reduce((count, pkg) => count + pkg.versions.length, 0) + skipped.length }
}

// A sourcemap's edges, read with the parser (edges.js) that the client goes
// without: every map's, where the client reads Metro's alone. Without it,
// the metadata keeps what the client would read. A map with no
// sourcesContent has no source to read them from.
function readSourcemapEdges(details: BundleDetails) {
  if (details.kind !== 'sourcemap' || !details.map?.files.some(file => file.content !== null)) return
  try { details.edges = sourcemapEdges(details.map, bundleEdges) }
  catch (err) { console.warn('managed: sourcemap edges failed:', err) }
}

// As readBundleDetails, thrown where the bundle's bytes are gone.
async function storedDetails(record: BundleCacheRecord, store: BundleStore) {
  const read = await readSizedBundleDetails(record, store)
  if (!read) throw new Error('Bundle bytes unavailable')
  return read
}

// A .stasis.tgz's contents (contentsFilename), of its bundle as read.
const encodeContents = (details: BundleDetails) => encodeBrotli((details.bundle as { serializedBytes(): Uint8Array }).serializedBytes())

// What a build wrote is removed where another instance deleted the row
// meanwhile, so its cleanup cannot be undone by us.
async function reconcile(record: BundleCacheRecord, storage: BundleCacheStorage, db: ManagedDb) {
  if (await db.getBundle(record.id)) return
  await storage.delete(record.id)
  throw new Error('Bundle deleted')
}

async function build(record: BundleCacheRecord, storage: BundleCacheStorage, db: ManagedDb, store: BundleStore) {
  const { details, tgz } = await storedDetails(record, store)
  readSourcemapEdges(details)
  const metadata = { ...await createBundleMetadata(details), id: record.id, filename: record.filename }
  const body = await encodeBrotli(Buffer.from(JSON.stringify(metadata)))
  if (!(await db.getBundle(record.id))) throw new Error('Bundle deleted')
  const summary = bundleSummary(details, metadata)
  // Written together, each settled before the row is looked at again: one
  // failing leaves the others, which a later open builds over.
  const written = await Promise.allSettled([
    storage.put(record.id, filename, body),
    ...record.kind === 'stasis' ? [storage.put(record.id, packagesFilename, encodePackageInventory(details))] : [],
    ...tgz ? [encodeContents(details).then(contents => storage.put(record.id, contentsFilename, contents))] : [],
    storage.put(record.id, SUMMARY_FILENAME, Buffer.from(JSON.stringify(summary))),
  ])
  // A different instance may have deleted the row while these writes ran.
  // Reconcile after publishing so its cleanup cannot be undone by us.
  await reconcile(record, storage, db)
  const failed = written.find(result => result.status === 'rejected')
  if (failed) throw failed.reason
  return summary
}

export function createBundleCache(storage: BundleCacheStorage, db: ManagedDb, store: BundleStore) {
  const pending = new Map<string, Promise<void>>()
  // The database deduplicates by integrity, so each hash has one persistent
  // bundle/cache directory, shared across teams and repeated uploads.
  const summaries = createBundleSummaryCache(storage, async record => bundleSummary((await storedDetails(record, store)).details), id => db.getBundle(id))
  let queue = Promise.resolve()
  async function ensure(record: BundleCacheRecord): Promise<void> {
    const existing = pending.get(record.id)
    if (existing) return existing
    const job = (async () => {
      if (await storage.exists(record.id, filename) && (record.kind !== 'stasis' || await storage.exists(record.id, packagesFilename))) return
      const work = queue.then(async () => summaries.remember(record, await build(record, storage, db, store)))
      queue = work.catch(() => {})
      await work
    })()
    pending.set(record.id, job)
    try { await job } finally { if (pending.get(record.id) === job) pending.delete(record.id) }
  }
  // A .stasis.tgz's contents as cached, else made from it, as a build of
  // the rest makes them beside its metadata, each made once at a time.
  async function openContents(record: BundleCacheRecord) {
    try { return await storage.open(record.id, contentsFilename) }
    catch (error) { if (!(error instanceof CacheMissError)) throw error }
    const key = `${record.id}\0contents`
    let job = pending.get(key)
    if (!job) {
      job = (async () => {
        const body = await encodeContents((await storedDetails(record, store)).details)
        if (!(await db.getBundle(record.id))) throw new Error('Bundle deleted')
        await storage.put(record.id, contentsFilename, body)
        await reconcile(record, storage, db)
      })()
      pending.set(key, job)
      job.finally(() => { if (pending.get(key) === job) pending.delete(key) }).catch(() => {})
    }
    await job
    return storage.open(record.id, contentsFilename)
  }
  async function openCached(record: BundleCacheRecord, file: string) {
    try { return await storage.open(record.id, file) }
    catch (error) { if (!(error instanceof CacheMissError)) throw error }
    await ensure(record)
    return storage.open(record.id, file)
  }
  return {
    prebuild: ensure,
    summary: summaries.summary,
    summaryStatus: summaries.summaryStatus,
    backfillSummaries: summaries.backfill,
    async open(record: ManagedBundle, part: BundleCachePart) {
      if (part === 'contents') {
        if (record.kind !== 'stasis' && record.kind !== 'sourcemap') throw new Error('Unsupported bundle')
        // A .stasis.tgz's: its bundle's JSON in its place.
        if (record.kind === 'stasis' && isStasisTgzName(record.filename)) return openContents(record)
        const stored = await store.open(record.id, record.kind)
        if (!stored) throw new Error('Bundle bytes unavailable')
        return stored
      }
      return openCached(record, filename)
    },
    // A sourcemap's edges as its metadata keeps them, read with the parser
    // once, for a derivative that reads the bundle itself (report previews).
    async sourcemapEdges(record: ManagedBundle): Promise<BundleDetails['edges']> {
      const decoded = await decompress(await readBytes(await openCached(record, filename)), { maxOutputLength: MAX_DECODED_BYTES })
      return parseBundleMetadata(JSON.parse(decodeUtf8(decoded)), record.integrity).edges
    },
    // The whole bundle's, one `reason`'s, or one `entry` point's instead: undefined for one it has none of.
    async advisoryInventory(record: ManagedBundle, reason = '', entry = ''): Promise<BundleAdvisoryInventory | null | undefined> {
      if (record.kind !== 'stasis') return { packages: [], skipped: [] }
      const cached = await openCached(record, packagesFilename)
      if (cached.size != null && cached.size > MAX_PACKAGE_INVENTORY_BYTES) { cached.stream.destroy(); return null }
      const bytes = await readCachedBytes(cached, MAX_PACKAGE_INVENTORY_BYTES)
      if (!bytes) return null
      const inventory = JSON.parse(decodeUtf8(bytes))
      if (inventory === null || (entry && !inventory.entries)) return null
      if (entry) return Object.hasOwn(inventory.entries, entry) ? keptRows(inventory.all, inventory.entries[entry]) : undefined
      return reason ? (Object.hasOwn(inventory.reasons, reason) ? inventory.reasons[reason] : undefined) : inventory.all
    },
    async delete(id: string) {
      // Call after deleting the row. Waiting prevents an in-flight builder
      // from recreating its files after deletion has completed.
      await Promise.all([id, `${id}\0contents`].map(key => pending.get(key)?.catch(() => {})))
      await summaries.forget(id)
      await storage.delete(id)
    },
  }
}
export type BundleCache = ReturnType<typeof createBundleCache>
