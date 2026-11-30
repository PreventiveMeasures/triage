// The lines a version of a package changes against another, or against none,
// its whole package's (GET /api/npm/delta), as a list of versions wanting
// reviews tells them beside each: added and removed (`additions`,
// `deletions`), as git's --numstat counts them, of their text files, a
// renamed one diffed with what it was; each file's fewest as Compare can
// draw it (`best`); and whether a binary file, which they count none of,
// was added, removed or changed (`binary`), one moved as it was not. Worked
// out in a worker, off the event loop, as many at once per process as
// MAX_ACTIVE, both sides' files read together only once their turn has come,
// those waiting past MAX_WAITING refused, each waiting a minute at most and
// counting in a minute at most; one asked again meanwhile sharing the
// first's; and kept by both sides' integrities, in this instance and beyond
// it (`kept`), what a version holds never changing, but for one whose copies
// weren't all printed in time (`partial`). Its pretty-printed copies are
// Compare's, read and kept as Compare keeps them (`copies`). Access is the
// caller's to check.
import { createHash } from 'node:crypto'
import { isExactVersion } from '@preventive/upstream/semver.js'
import { layoutBlankList, prettyExtension } from '../common/pretty-print.js'
import { isPatchHash, reviewBase } from '../common/managed/npm-packages.js'
import { type KeptStore, VERSION_DELTA_KEPT_MS, npmDeltaStore, npmVersionDeltaStore, npmVersionStore, privateVersionDeltaStore } from './npm-kept.ts'
import { type Lru, lru } from './lru.ts'
import { plainObject } from './npm-manifest.ts'
import { NpmPackageError, type NpmPackageFile, VERSION_KEPT_MS, npmFileText } from './npm-packages.ts'
import { PRETTY_VERSION, type PrettyCopy } from './pretty-format.js'
import type { KeptCopies } from './pretty-copies.ts'
import { eachOf } from './queue.ts'
import type { UpstreamCacheStore } from './upstream-cache.ts'
import { workerTurns } from './worker-turns.ts'

export interface NpmDelta { additions: number; deletions: number; best: { additions: number; deletions: number }; binary: boolean; partial?: true }

const MAX_ACTIVE = 2
const MAX_WAITING = 64
const DELTA_TIMEOUT_MS = 60_000
// No file is begun pretty-printing in this last part of it, as one may take seconds.
const PRETTY_MARGIN_MS = 15_000
// The text the two sides may hold together, past which none is counted.
const MAX_TEXT_LENGTH = 64 * 1024 * 1024
// Bumped when what a delta counts changes; its keys carry it and PRETTY_VERSION, so none counted otherwise is read.
const DELTA_VERSION = 3
const COUNTING = `v${DELTA_VERSION}.${PRETTY_VERSION}`
const COPIES_AT_ONCE = 8

const deltas: Lru<NpmDelta> = lru(20_000)
const working = new Map<string, Promise<NpmDelta>>()
const workers = workerTurns({ what: 'package delta', active: MAX_ACTIVE, waiting: MAX_WAITING, error: NpmPackageError,
  busy: 'delta-busy', timeout: 'delta-timeout', failed: 'delta-failed' })

const lines = (told: unknown): told is { additions: number; deletions: number } => typeof told === 'object' && told !== null
  && Number.isSafeInteger((told as { additions?: unknown }).additions) && Number.isSafeInteger((told as { deletions?: unknown }).deletions)
// A delta as kept, none where it isn't one, or is partial.
function deltaOf(told: unknown): NpmDelta | null {
  if (!lines(told)) return null
  const { best, binary, partial } = told as { best?: unknown; binary?: unknown; partial?: unknown }
  return lines(best) && typeof binary === 'boolean' && partial === undefined
    ? { additions: told.additions, deletions: told.deletions, best: { additions: best.additions, deletions: best.deletions }, binary } : null
}

// A copy by side (0 the base, 1 the other) and path, as the worker reads and makes them.
type SideCopy = [number, string, PrettyCopy]
type Counted = Omit<NpmDelta, 'binary' | 'partial'> & { complete: boolean; made: SideCopy[] }
const isCounted = (told: unknown): told is Counted => lines(told) && lines((told as { best?: unknown }).best)
  && typeof (told as { complete?: unknown }).complete === 'boolean' && Array.isArray((told as { made?: unknown }).made)
// The count a worker told so far, settled for should it be gone before its answer (a proof of what runs may take minutes).
const sofar = (told: unknown): Counted | null => {
  const count = { ...(told as { sofar?: object } | null)?.sofar, made: [] }
  return isCounted(count) ? count : null
}
const isCopy = (copy: unknown): copy is PrettyCopy => typeof (copy as { text?: unknown } | null)?.text === 'string' && layoutBlankList((copy as { blank?: unknown }).blank) !== null

// What the worker counts of `base` against `other`, each its files by path (a binary one's by its digest), given the copies
// kept, and whether Compare proves types and prints code (`drawable`).
function counted(base: [string, unknown][], other: [string, unknown][], copies: SideCopy[], drawable: { proves: boolean; prints: boolean }, deadline: number): Promise<Counted> {
  return workers.run(new URL('./npm-delta-worker.js', import.meta.url), {
    workerData: { base, other, copies, ...drawable, prettyUntil: deadline - PRETTY_MARGIN_MS }, execArgv: ['--disable-warning=ExperimentalWarning'], resourceLimits: { maxOldGenerationSizeMb: 1536 },
  }, told => (isCounted(told) ? told : null), deadline, sofar)
}

// A side's text files, by path, how long their texts are, and its other,
// binary, files.
function texts(files: NpmPackageFile[] | null) {
  let length = 0
  const binaries: NpmPackageFile[] = []
  const read = (files ?? []).flatMap(file => {
    const text = file.link === undefined ? npmFileText(file.bytes) : null
    if (text === null) { binaries.push(file); return [] }
    length += text.length
    return [[file.path, text] as [string, string]]
  })
  return { read, length, binaries }
}

const same = (a: Uint8Array, b: Uint8Array) => Buffer.from(a.buffer, a.byteOffset, a.byteLength).equals(b)
const digest = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('base64')

// Whether `news`, a side's binary files, differ from `olds`, the other's:
// one added, removed or changed, one moved where it is the same as one that
// was elsewhere not, matched by their digests, each file looked at once.
function binaryChanged(olds: NpmPackageFile[], news: NpmPackageFile[]): boolean {
  if (olds.length !== news.length) return true
  const left = new Map(olds.map(({ path, bytes }) => [path, bytes]))
  const moved: Uint8Array[] = []
  for (const { path, bytes } of news) {
    const was = left.get(path)
    if (was && same(was, bytes)) left.delete(path)
    else moved.push(bytes)
  }
  // Those not where they were, by their digests, as many of each as there are.
  const unmoved = new Map<string, number>()
  for (const bytes of left.values()) {
    const key = digest(bytes)
    unmoved.set(key, (unmoved.get(key) ?? 0) + 1)
  }
  return moved.some(bytes => {
    const key = digest(bytes)
    const count = unmoved.get(key) ?? 0
    if (count === 0) return true
    unmoved.set(key, count - 1)
    return false
  })
}

type Side = { integrity: string; files: () => Promise<NpmPackageFile[]>; copies?: KeptCopies | null }
// A delta's key: the integrities of the version it is against, or none, and of the version; and, against one, whether
// they are `alike`, two unpatched versions of one package, as Compare proves types and prints code of those alone.
export const deltaKey = (base: string | null, other: string, alike = true) => `${COUNTING}\0${base !== null && !alike ? 'apart\0' : ''}${base ?? '(empty)'}\0${other}`
// The same of two public versions by their names and versions (`(empty)`
// for none), as npm never gives one other files, the first as the pnpm patch
// `patchHash` names changes it where one does, whose hash names its text:
// its key in npmVersionDeltaStore.
export const versionDeltaKey = (name: string, version: string, otherName: string, otherVersion: string, patchHash: string | null = null) =>
  `${COUNTING}\0${name}@${version}\0${otherVersion === '(empty)' ? '(empty)' : `${otherName}@${otherVersion}`}${patchHash === null ? '' : `\0patch:${patchHash}`}`
// Those of `keys` (versionDeltaKey) kept, by key, as of `now`: one kept past
// VERSION_DELTA_KEPT_MS not, though no write has pruned it yet.
export async function keptVersionDeltas(keys: string[], kept: KeptStore<NpmDelta>, now = Date.now()): Promise<Map<string, NpmDelta>> {
  const found = new Map<string, NpmDelta>()
  for (const [key, row] of keys.length > 0 ? await kept.readMany([...new Set(keys)]) : []) {
    const known = now - row.at < VERSION_DELTA_KEPT_MS ? deltaOf(row.value) : null
    if (known) found.set(key, known)
  }
  return found
}

// The delta of `other` (its integrity, and how to read its files) against
// `base`, or none, as held, else shared with one asked before it, else
// looked for where it is kept, else worked out and kept: shared from before
// it is looked for, lest those asked together each look, find none, and work
// it out. `alike` as deltaKey has it.
export function npmDelta(base: Side | null, other: Side, kept: KeptStore<NpmDelta> | null = null, alike = true): Promise<NpmDelta> {
  const key = deltaKey(base?.integrity ?? null, other.integrity, alike)
  const known = deltas.get(key)
  if (known) return Promise.resolve(known)
  const shared = working.get(key)
  if (shared) return shared
  const work = worked(key, base, other, kept, { proves: !base || alike, prints: !!base && alike }).finally(() => working.delete(key))
  working.set(key, work)
  return work
}

// The deltas of those of `sides` (each the integrities of the version it is
// against, or none, and of the version) held or kept, by their keys
// (npmDelta's), in one read of `kept` for those not held: none worked out.
export async function keptNpmDeltas(sides: [string | null, string, boolean][], kept: KeptStore<NpmDelta>): Promise<Map<string, NpmDelta>> {
  const keys = [...new Set(sides.map(([base, other, alike]) => deltaKey(base, other, alike)))]
  const found = new Map(keys.flatMap(key => { const known = deltas.get(key); return known ? [[key, known] as const] : [] }))
  const unheld = keys.filter(key => !found.has(key))
  for (const [key, row] of unheld.length > 0 ? await kept.readMany(unheld) : []) {
    const known = deltaOf(row.value)
    if (!known) continue
    deltas.set(key, known)
    found.set(key, known)
  }
  return found
}

// Those kept of the printable files both sides have, changed, by side and path.
async function keptCopies(sides: (Side | null)[], files: Map<string, Uint8Array>[]): Promise<SideCopy[]> {
  const changed = [...files[1]!].filter(([path, bytes]) => prettyExtension(path) !== null && files[0]!.has(path) && !same(files[0]!.get(path)!, bytes))
  const asked = changed.flatMap(([path]) => [0, 1].map(at => [at, path] as const)).filter(([at]) => sides[at]?.copies)
  const found = await eachOf(asked, COPIES_AT_ONCE, async ([at, path]) => [at, path, await sides[at]!.copies!.kept(path, files[at]!.get(path)!).catch(() => null)] as const)
  return found.filter((copy): copy is SideCopy => copy[2] !== null)
}

// As kept, else its turn awaited, then both sides' files read, counted and
// kept, the copies it printed kept for Compare.
async function worked(key: string, base: Side | null, other: Side, kept: KeptStore<NpmDelta> | null, drawable: { proves: boolean; prints: boolean }): Promise<NpmDelta> {
  const known = deltaOf((await kept?.read(key))?.value)
  if (known) { deltas.set(key, known); return known }
  const sides = [base, other]
  const [delta, made, files] = await workers.inTurn(Date.now() + DELTA_TIMEOUT_MS, async () => {
    // Its turn held till both sides are read, or have failed.
    const [baseRead, otherRead] = await Promise.allSettled([base ? base.files() : Promise.resolve(null), other.files()])
    if (baseRead.status === 'rejected') throw baseRead.reason
    if (otherRead.status === 'rejected') throw otherRead.reason
    const [olds, news] = [texts(baseRead.value), texts(otherRead.value)]
    if (olds.length + news.length > MAX_TEXT_LENGTH) throw new NpmPackageError(413, 'package-too-large')
    const binary = binaryChanged(olds.binaries, news.binaries)
    const byPath = [baseRead.value ?? [], otherRead.value].map(side => new Map(side.filter(file => file.link === undefined).map(file => [file.path, file.bytes])))
    const withBinaries = (side: typeof olds) => [...side.read, ...side.binaries.map(file => [file.path, { format: 'digest', digest: digest(file.bytes) }] as [string, unknown])]
    const told = await counted(withBinaries(olds), withBinaries(news), await keptCopies(sides, byPath), drawable, Date.now() + DELTA_TIMEOUT_MS)
    const counts: NpmDelta = { additions: told.additions, deletions: told.deletions, best: told.best, binary, ...told.complete ? {} : { partial: true as const } }
    return [counts, told.made, byPath] as const
  })
  deltas.set(key, delta)
  if (!delta.partial) await kept?.write(key, delta, Date.now())
  await eachOf(made.filter(([at, path, copy]) => sides[at]?.copies && files[at]?.has(path) && isCopy(copy)), COPIES_AT_ONCE,
    ([at, path, copy]) => sides[at]!.copies!.keep(path, files[at]!.get(path)!, copy))
  return delta
}

// The lines the versions wanting reviews of `answers` (dependencies'
// answers: pull requests', default branches', bundles') change, as their rows
// show them (reviewBase), against a version of their package or another's,
// a patched one's as its patch changes it, where they are counted already:
// kept by their names (npmVersionDeltaStore, and privateVersionDeltaStore of
// private ones, as their readers read what the repository locks), else, of
// public versions npm answered for in a day (npmVersionStore), by their
// integrities, as npmDelta keys them, then kept by their names too. Only
// those `answers` list are told, of repositories their reader reads whole,
// whose lockfiles name them. `[name, version,
// base, delta]` each, or, of one patched or against another package's
// version, `[name, version, base, patchHash, baseName, delta]`
// (npm-delta.js seedNpmDeltas); none counted here, nor npm asked.
type DeltaAsked = { name: string; version: string; base: string; baseName: string; patch: string | null }
export async function countedDeltas(db: UpstreamCacheStore, answers: object[], debug = false): Promise<unknown[][]> {
  const asked = new Map<string, DeltaAsked>()
  const keyOf = ({ name, version, base, baseName, patch }: DeltaAsked) => versionDeltaKey(name, version, baseName, base, patch)
  for (const answer of answers as { lockfiles?: { added?: unknown; unreviewed?: unknown }[]; review?: { required?: number; reviewedBases?: true } }[]) {
    const required = answer.review?.required
    if (!Number.isSafeInteger(required)) continue
    for (const pkg of (answer.lockfiles ?? []).flatMap(dir => [...Array.isArray(dir.added) ? dir.added : [], ...Array.isArray(dir.unreviewed) ? dir.unreviewed : []]) as
      { name?: unknown; version?: unknown; source?: unknown; was?: string[]; base?: { name: string; version: string }; reviews?: unknown; rejected?: unknown; baseline?: unknown
        reviewed?: unknown; unsupported?: unknown; patch?: { hash?: unknown } }[]) {
      if (pkg.source !== 'registry' || typeof pkg.name !== 'string' || typeof pkg.version !== 'string' || !isExactVersion(pkg.version)) continue
      if (pkg.patch !== undefined && !isPatchHash(pkg.patch?.hash)) continue
      if (pkg.unsupported || pkg.baseline || pkg.reviewed || typeof pkg.reviews !== 'number' || (pkg.reviews >= required! && !pkg.rejected)) continue
      const base = reviewBase({ ...pkg, name: pkg.name, version: pkg.version, ...Array.isArray(pkg.was) ? { was: pkg.was.filter(prior => typeof prior === 'string') } : {} },
        answer.review)
      if (base && (typeof base.name !== 'string' || typeof base.version !== 'string')) continue
      const one = { name: pkg.name, version: pkg.version, base: base?.version ?? '(empty)', baseName: base?.name ?? pkg.name, patch: (pkg.patch?.hash as string | undefined) ?? null }
      asked.set(keyOf(one), one)
    }
  }
  if (asked.size === 0) return []
  // As the rows' key them: a version alike unpatched and against its own package's as ever.
  const told = (one: DeltaAsked, delta: NpmDelta) => one.patch === null && one.baseName === one.name ? [one.name, one.version, one.base, delta]
    : [one.name, one.version, one.base, one.patch, one.baseName, delta]
  const byVersions = npmVersionDeltaStore<NpmDelta>(db, debug)
  const [publicly, privately] = await Promise.all([byVersions, privateVersionDeltaStore<NpmDelta>(db, debug)].map(store => keptVersionDeltas([...asked.keys()], store)))
  const named = new Map([...privately!, ...publicly!])
  const byName = [...asked].flatMap(([key, one]) => named.has(key) ? [told(one, named.get(key)!)] : [])
  for (const key of named.keys()) asked.delete(key)
  if (asked.size === 0) return byName
  const versions = [...asked.values()].flatMap(({ name, version, base, baseName }) => [{ name, version }, ...base === '(empty)' || !isExactVersion(base) ? [] : [{ name: baseName, version: base }]])
  const kept = await npmVersionStore(db, debug).readMany!(versions)
  const integrity = (name: string, version: string) => {
    const hit = kept.get(`${name}@${version}`)
    const dist = hit && Date.now() - hit.at < VERSION_KEPT_MS ? hit.json['dist'] : null
    return plainObject(dist) && typeof dist['integrity'] === 'string' ? dist['integrity'] : null
  }
  // A patched one by its integrity as its patch changes it, as GET deltas keeps it.
  const sides = [...asked].flatMap(([key, one]) => {
    const against = one.base === '(empty)' ? null : integrity(one.baseName, one.base), other = integrity(one.name, one.version)
    const alike = one.patch === null && one.baseName === one.name
    return other && (one.base === '(empty)' || against) ? [{ key, one, sides: [against, one.patch === null ? other : `${other} patch:${one.patch}`, alike] as [string | null, string, boolean] }] : []
  })
  if (sides.length === 0) return byName
  const found = await keptNpmDeltas(sides.map(({ sides: pair }) => pair), npmDeltaStore<NpmDelta>(db, debug))
  const byIntegrity = sides.flatMap(({ key, one, sides: [against, other, alike] }) => {
    const delta = found.get(deltaKey(against, other, alike))
    return delta ? [{ key, one, delta }] : []
  })
  // Kept by their names too, as those npm told of are public, for a later read past the day.
  await Promise.all(byIntegrity.map(({ key, delta }) => byVersions.write(key, delta, Date.now())))
  return [...byName, ...byIntegrity.map(({ one, delta }) => told(one, delta))]
}
