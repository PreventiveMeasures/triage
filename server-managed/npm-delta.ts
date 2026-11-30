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
import { layoutBlankList, prettyExtension } from '../common/pretty-print.js'
import { type KeptStore, VERSION_DELTA_KEPT_MS } from './npm-kept.ts'
import { type Lru, lru } from './lru.ts'
import { NpmPackageError, type NpmPackageFile, npmFileText } from './npm-packages.ts'
import { PRETTY_VERSION, type PrettyCopy } from './pretty-format.js'
import type { KeptCopies } from './pretty-copies.ts'
import { eachOf } from './queue.ts'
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
const DELTA_VERSION = 1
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
const isCopy = (copy: unknown): copy is PrettyCopy => typeof (copy as { text?: unknown } | null)?.text === 'string' && layoutBlankList((copy as { blank?: unknown }).blank) !== null

// What the worker counts of `base` against `other`, each its text files' paths and texts, given the copies kept.
function counted(base: [string, string][], other: [string, string][], copies: SideCopy[], deadline: number): Promise<Counted> {
  return workers.run(new URL('./npm-delta-worker.js', import.meta.url), {
    workerData: { base, other, copies, prettyUntil: deadline - PRETTY_MARGIN_MS }, execArgv: ['--disable-warning=ExperimentalWarning'], resourceLimits: { maxOldGenerationSizeMb: 1536 },
  }, told => (isCounted(told) ? told : null), deadline)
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
// A delta's key: the integrities of the version it is against, or none, and
// of the version.
export const deltaKey = (base: string | null, other: string) => `${COUNTING}\0${base ?? '(empty)'}\0${other}`
// The same of two public versions by their names and versions (`(empty)`
// for none), as npm never gives one other files: its key in
// npmVersionDeltaStore.
export const versionDeltaKey = (name: string, version: string, otherName: string, otherVersion: string) =>
  `${COUNTING}\0${name}@${version}\0${otherVersion === '(empty)' ? '(empty)' : `${otherName}@${otherVersion}`}`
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
// it out.
export function npmDelta(base: Side | null, other: Side, kept: KeptStore<NpmDelta> | null = null): Promise<NpmDelta> {
  const key = deltaKey(base?.integrity ?? null, other.integrity)
  const known = deltas.get(key)
  if (known) return Promise.resolve(known)
  const shared = working.get(key)
  if (shared) return shared
  const work = worked(key, base, other, kept).finally(() => working.delete(key))
  working.set(key, work)
  return work
}

// The deltas of those of `sides` (each the integrities of the version it is
// against, or none, and of the version) held or kept, by their keys
// (npmDelta's), in one read of `kept` for those not held: none worked out.
export async function keptNpmDeltas(sides: [string | null, string][], kept: KeptStore<NpmDelta>): Promise<Map<string, NpmDelta>> {
  const keys = [...new Set(sides.map(([base, other]) => deltaKey(base, other)))]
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
async function worked(key: string, base: Side | null, other: Side, kept: KeptStore<NpmDelta> | null): Promise<NpmDelta> {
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
    const told = await counted(olds.read, news.read, await keptCopies(sides, byPath), Date.now() + DELTA_TIMEOUT_MS)
    const counts: NpmDelta = { additions: told.additions, deletions: told.deletions, best: told.best, binary, ...told.complete ? {} : { partial: true as const } }
    return [counts, told.made, byPath] as const
  })
  deltas.set(key, delta)
  if (!delta.partial) await kept?.write(key, delta, Date.now())
  await eachOf(made.filter(([at, path, copy]) => sides[at]?.copies && files[at]?.has(path) && isCopy(copy)), COPIES_AT_ONCE,
    ([at, path, copy]) => sides[at]!.copies!.keep(path, files[at]!.get(path)!, copy))
  return delta
}
