// The npm versions a repository's stasis.config.json files have Stasis reach
// (bundle-build-worker.js buildStasisLockfile), and those of other ecosystems
// for their advisories (`advised`), kept by repository, commit and path.
// A build takes minutes, so none is awaited: one at a time behind answers, by priority.
import { isObject } from '../common/managed/finding-values.js'
import { BundleBuildError, type LockfileInput, type StasisAdvised, type StasisDependency, type StasisLockfile, deferredBuild } from './bundle-build.ts'
import { installsBundle, lockedVersions } from './bundle-dependency-reviews.ts'
import type { CommitLockfiles } from './commit-lockfiles.ts'
import type { LockedPackage } from './locked-packages.ts'
import { isStasisConfig } from './lockfile-scope.ts'
import { type Lru, lru } from './lru.ts'
import type { KeptStore } from './npm-kept.ts'
import { type DirectoryDependencies, type PullDependencies, addedBetween, lockedAs } from './pull-dependencies.ts'
import { directoryOf } from './repo-path.ts'

// Part of every key: a bump builds every config again. Of 3 on, a build's
// versions are kept with those of other ecosystems (`advised`); before, alone.
export const STASIS_DEPENDENCIES_READ = 3
// A transient failure (GitHub's, or an unexpected one) is held less long than
// the commit's or the build's own.
const TRANSIENT_HELD_MS = 60_000
const FAILED_HELD_MS = 60 * 60_000
const TRANSIENT = new Set(['github-rate-limited', 'github-build-failed'])
// How long no build is tried again once one found its slot busy.
const BUSY_MS = 10_000
// Builds follow one another at once only this long after the first began, lest
// they outlast the (serverless) invocation they run behind.
const FOLLOWED_WITHIN_MS = 60_000
// A build not asked for again this long is let go (its page asks every 30
// seconds); past MAX_WAITING, the one asked for longest ago is.
const LAPSED_MS = 2 * 60_000
const MAX_WAITING = 500
// How often a build under way looks whether the server is stopping.
const STOPPING_EVERY_MS = 1000

// `advised`: none where built before a build kept them (an older read's, as last).
export type StasisReady = { dependencies: StasisDependency[]; advised?: StasisAdvised[] }
export type StasisRead = { status: 'ready' } & StasisReady | { status: 'pending' } | { status: 'failed'; error: string; transient: boolean }
// What a file reached as last built at the head of a branch, and of which commit (last).
export type StasisBuilt = { commit: string } & StasisReady
// `headAt`: when the asker read `commit` as `branch`'s head (last).
export interface StasisWant { repo: { repoId: number; fullName: string }; token: string; commit: string; config: string; branch?: string; priority: number; headAt?: number }

export interface StasisDependencyReader {
  read(repoId: number, commit: string, config: string): Promise<StasisRead>
  // Those of `wants` not known built behind the answer asking for them.
  build(wants: StasisWant[]): void
  // What `config` reached at the commit last built at `branch`'s head.
  last(repoId: number, branch: string, config: string): Promise<StasisBuilt | null>
  // One built already, read at the head of `branch` at `headAt` (as a risk
  // scan reads it): the last built there, as one built so is.
  atTip(input: LockfileInput & { branch: string }, headAt: number): Promise<void>
}
interface ReaderOptions {
  store: KeptStore<unknown>
  // Builds one, as the deployment's builds are admitted (http.ts stasisReader).
  build(input: LockfileInput, github: string, token: string, signal: AbortSignal): Promise<StasisLockfile>
  // Work going on behind an answer, handed to its owner (http.ts trackBehind).
  behind(work: Promise<unknown>): void
  stopping(): boolean
}

// A build waiting or under way.
type Job = { key: string; input: LockfileInput; github: string; token: string; priority: number; asked: number }
const keyOf = (repoId: number, commit: string, config: string, read = STASIS_DEPENDENCIES_READ) => `${repoId}\0${read}\0${commit}\0${config}`
// The files each version reaches (StasisReached), kept apart in the database
// alone, as no read of the versions needs them.
export const filesKeyOf = (repoId: number, commit: string, config: string) => `${repoId}\0${STASIS_DEPENDENCIES_READ}\0files\0${commit}\0${config}`
// The branch a commit asked for was last read as the head of (StasisWant `headAt`), as of then: kept
// apart from its build, as whoever asks for one put off again, or another instance, may not tell.
const headKeyOf = (repoId: number, commit: string, config: string) => `${repoId}\0head\0${commit}\0${config}`
// The last built at a branch's head with its versions, of any read: told while another is
// built there, though its commit's own lapsed. Kept before as a commit alone, by read (`read`).
const lastKeyOf = (repoId: number, branch: string, config: string, read?: number) => `${repoId}\0${read === undefined ? '' : `${read}\0`}last\0${branch}\0${config}`
const optional = (value: unknown) => value === undefined || typeof value === 'string'
const counts = (value: unknown) => value === undefined || (isObject(value) && Object.values(value).every(Number.isSafeInteger))
const dependenciesOf = (value: unknown) => Array.isArray(value) && value.every(one => isObject(one) && typeof one['name'] === 'string'
  && typeof one['version'] === 'string' && optional(one['integrity']) && optional(one['patch']) && counts(one['reason'])) ? value as StasisDependency[] : null
const ADVISED = new Set(['cargo', 'composer', 'soldeer', 'github'])
const advisedOf = (value: unknown) => Array.isArray(value) && value.every(one => isObject(one) && ADVISED.has(one['ecosystem'] as string) && typeof one['name'] === 'string'
  && typeof one['version'] === 'string' && optional(one['github']) && counts(one['reason'])) ? value as StasisAdvised[] : null
// A build as kept: of read 3 on, its versions with `advised`; before, its versions alone.
function readyOf(value: unknown): StasisReady | null {
  if (!isObject(value)) {
    const dependencies = dependenciesOf(value)
    return dependencies && { dependencies }
  }
  const advised = advisedOf(value['advised']), dependencies = dependenciesOf(value['dependencies'])
  return dependencies && advised && { dependencies, advised }
}

export function stasisDependencyReader({ store, build, behind, stopping }: ReaderOptions): StasisDependencyReader {
  const known: Lru<{ read: StasisRead; until: number }> = lru(500_000, ({ read }) => read.status === 'ready' ? read.dependencies.length + (read.advised?.length ?? 0) + 1 : 1)
  const hold = (key: string, read: StasisRead, until = Infinity) => { known.set(key, { read, until }); return read }
  const kept = async (key: string) => {
    const ready = readyOf((await store.read(key))?.value)
    return ready && hold(key, { status: 'ready', ...ready })
  }
  // Those waiting, the one asked for longest ago first; the one being built here; and till when none is tried after one found its slot busy.
  const waiting = new Map<string, Job>()
  let building: Job | null = null, busyTill = 0

  // The one to build next: of the highest priority, then asked for last; those not asked for since LAPSED_MS let go.
  function next(): Job | null {
    let best: Job | null = null
    for (const job of waiting.values()) {
      if (Date.now() - job.asked >= LAPSED_MS) waiting.delete(job.key)
      else if (!best || job.priority >= best.priority) best = job
    }
    if (best) waiting.delete(best.key)
    return best
  }

  async function built(job: Job) {
    // Another instance may have built it since it was asked for.
    if (await kept(job.key)) { await lasts.built(job.input); return }
    const stop = new AbortController()
    const watching = setInterval(() => { if (stopping()) stop.abort() }, STOPPING_EVERY_MS)
    watching.unref()
    try {
      const { dependencies: reached, advised } = await build(job.input, job.github, job.token, stop.signal)
      const at = Date.now()
      const ready = { dependencies: reached.map(({ files: _files, ...one }) => one), advised }
      // Its files first: where its versions are kept, so are they.
      await store.write(filesKeyOf(job.input.repoId, job.input.commit, job.input.config), reached, at)
      await store.write(job.key, ready, at)
      hold(job.key, { status: 'ready', ...ready })
      await lasts.built(job.input, ready)
    } catch (err) {
      if (stop.signal.aborted) return
      const refused = err instanceof BundleBuildError
      const code = refused ? err.code : 'build-failed'
      // Its slot another's, or given up to a build asked for: built when asked for again.
      if (deferredBuild(err)) { busyTill = Date.now() + BUSY_MS; return }
      if (!refused) console.warn('managed: stasis dependencies build failed:', err)
      const transient = !refused || TRANSIENT.has(code)
      hold(job.key, { status: 'failed', error: code, transient }, Date.now() + (transient ? TRANSIENT_HELD_MS : FAILED_HELD_MS))
    } finally { clearInterval(watching) }
  }

  // Those waiting built, each the next (next), while the first of them began FOLLOWED_WITHIN_MS ago or less.
  async function run() {
    const began = Date.now()
    try {
      for (let job = next(); job; job = Date.now() - began < FOLLOWED_WITHIN_MS && Date.now() >= busyTill && !stopping() ? next() : null) {
        building = job
        await built(job)
      }
    } finally { building = null }
  }

  const read = async (repoId: number, commit: string, config: string): Promise<StasisRead> => {
    const key = keyOf(repoId, commit, config)
    const held = known.get(key)
    if (held && Date.now() < held.until) return held.read
    return await kept(key) ?? { status: 'pending' }
  }
  const lasts = lastBuilds(store, read)

  return {
    read,
    build(wants) {
      for (const { repo, token, commit, config, branch, priority, headAt } of wants) {
        const key = keyOf(repo.repoId, commit, config)
        if (branch && headAt !== undefined) behind(store.write(headKeyOf(repo.repoId, commit, config), branch, headAt))
        if (key === building?.key) continue
        // Asked for again: last in line, at the higher of its priorities, with
        // its latest asker's token and branch.
        const had = waiting.get(key)
        waiting.delete(key)
        waiting.set(key, { key, input: { repoId: repo.repoId, commit, config, ...branch === undefined ? had?.input.branch === undefined ? {} : { branch: had.input.branch } : { branch } },
          github: repo.fullName, token, priority: Math.max(priority, had?.priority ?? priority), asked: Date.now() })
        if (waiting.size > MAX_WAITING) waiting.delete(waiting.keys().next().value!)
      }
      if (building === null && waiting.size > 0 && Date.now() >= busyTill && !stopping()) behind(run())
    },
    last: lasts.last,
    atTip: lasts.keep,
  }
}

// Kept as of when read as the head (`headAt`), so a head read earlier never
// replaces one read later, whichever instance kept it.
function lastBuilds(store: KeptStore<unknown>, read: (repoId: number, commit: string, config: string) => Promise<StasisRead>) {
  // `ready`, else as built of `commit`.
  async function keep({ repoId, commit, config, branch }: LockfileInput, headAt: number, ready?: StasisReady) {
    if (!branch) return
    const built = ready ?? await read(repoId, commit, config).then(({ status, ...one }) => status === 'ready' ? one as StasisReady : null)
    if (built) await store.write(lastKeyOf(repoId, branch, config), { commit, ...built }, headAt)
  }
  return {
    keep,
    // One built, `ready` as above: kept where its commit was read as a branch's head.
    async built(input: LockfileInput, ready?: StasisReady) {
      const head = await store.read(headKeyOf(input.repoId, input.commit, input.config))
      if (typeof head?.value === 'string') await keep({ ...input, branch: head.value }, head.at, ready)
    },
    async last(repoId: number, branch: string, config: string): Promise<StasisBuilt | null> {
      const kept = (await store.read(lastKeyOf(repoId, branch, config)))?.value
      if (isObject(kept) && typeof kept['commit'] === 'string') {
        // Kept before `advised` was: its versions alone.
        const ready = readyOf(kept['advised'] === undefined ? kept['dependencies'] : { dependencies: kept['dependencies'], advised: kept['advised'] })
        if (ready) return { commit: kept['commit'], ...ready }
      }
      // As kept before, till those lapse: the latest read's still built.
      for (let at = STASIS_DEPENDENCIES_READ; at > 0; at--) {
        const commit = (await store.read(lastKeyOf(repoId, branch, config, at)))?.value
        const ready = typeof commit === 'string' ? readyOf((await store.read(keyOf(repoId, commit, config, at)))?.value) : null
        if (ready) return { commit: commit as string, ...ready }
      }
      return null
    },
  }
}

// How many versions the lockfiles beside `config` add that want reviews
// (pull-dependency-reviews.ts reviewedDependencies `wantedIn`).
export function wantingBeside(wantedIn: Map<string[], number>, config: string): number {
  let count = 0
  for (const [paths, wanted] of wantedIn) if (!paths.some(isStasisConfig) && paths.some(path => directoryOf(path) === directoryOf(config))) count += wanted
  return count
}

// `config` as a review directory (pull-dependencies.ts): versions its entries
// reach at `head` but not at `base`, as lockfiles there lock them. A base that
// failed on its own (not GitHub's fault) or isn't read (`baseless`) reaches nothing.
export async function stasisDirectory(config: string, base: string | null, head: string, read: (commit: string) => Promise<StasisRead>,
  locked: (commit: string, held: (path: string) => boolean) => Promise<CommitLockfiles>, baseless = false): Promise<DirectoryDependencies> {
  const paths = [config]
  const [after, before] = await Promise.all([read(head), baseless || base === null || base === head ? null : read(base)])
  const builds = [{ commit: head, built: after.status !== 'pending' }, ...before ? [{ commit: base!, built: before.status !== 'pending' }] : []]
  if (after.status === 'failed') return { paths, builds, error: 'stasis-failed', detail: after.error }
  if (before?.status === 'failed' && before.transient) return { paths, builds, error: 'stasis-failed', detail: before.error }
  if (after.status === 'pending' || before?.status === 'pending') return { paths, builds, error: 'stasis-pending' }
  const lockedAt = async (commit: string, dependencies: StasisDependency[]): Promise<LockedPackage[]> => {
    const found = lockedVersions(dependencies, await locked(commit, path => installsBundle(path, directoryOf(config))))
    return [...found.locked, ...found.unlocked.map(({ name, version }): LockedPackage => ({ name, version, source: 'registry', unlocked: true }))]
  }
  const [now, was] = await Promise.all([lockedAt(head, after.dependencies), before?.status === 'ready' ? lockedAt(base!, before.dependencies) : []])
  return { ...addedBetween(paths, baseless ? [] : before === null ? now : was, now), builds }
}

// Marks `unreached` a version only lockfiles beside a stasis.config.json lock
// and no told reach includes: its package manager alone asks its review.
// `lockfiles`, where `answer`'s directories don't tell them apart (a default branch's).
const isStasis = (dir: DirectoryDependencies) => dir.paths.length > 0 && isStasisConfig(dir.paths[0]!)
export function withReach<T extends PullDependencies>(answer: T, lockfiles?: { path: string; packages: LockedPackage[] }[]): T {
  const beside = new Set<string>(), reached = new Set<string>()
  for (const dir of answer.lockfiles) {
    if (!isStasis(dir) || 'error' in dir || dir.moreLocked > 0) continue
    beside.add(directoryOf(dir.paths[0]!))
    for (const pkg of dir.locked) reached.add(lockedAs(pkg))
  }
  if (beside.size === 0) return answer
  const locking = lockfiles ?? answer.lockfiles.flatMap(dir => isStasis(dir) || 'error' in dir || dir.paths.length === 0 ? [] : [{ path: dir.paths[0]!, packages: dir.locked }])
  // Those a lockfile beside such a file locks, and those any other does.
  const alone = new Set<string>(), asked = new Set<string>()
  for (const { path, packages } of locking) {
    const keys = beside.has(directoryOf(path)) ? alone : asked
    for (const pkg of packages) keys.add(lockedAs(pkg))
  }
  const marked = <P extends LockedPackage>(pkg: P): P => {
    const key = lockedAs(pkg)
    return alone.has(key) && !asked.has(key) && !reached.has(key) ? { ...pkg, unreached: true } : pkg
  }
  return { ...answer, lockfiles: answer.lockfiles.map(dir => isStasis(dir) || 'error' in dir ? dir : { ...dir, added: dir.added.map(marked), locked: dir.locked.map(marked) }) }
}
