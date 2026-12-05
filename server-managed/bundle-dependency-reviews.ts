// Review of a bundle's npm dependencies, judged as a pull request's are, each
// version as the nearest lockfile in its directory or above (as an install reads
// one) locks it. One no lockfile locks (`unlocked`) can't be reviewed: it fails.
import { type CommitLockfiles, lockedIn } from './commit-lockfiles.ts'
import type { LockedPackage } from './locked-packages.ts'
import { MAX_LOCKED, type PullDependencies, lockedWith, lockfileFormat } from './pull-dependencies.ts'
import { MAX_UNREVIEWED, hashesOf } from './pull-dependency-reviews.ts'

// `integrity` and `patch` (pnpm's patch hash) tell how it was installed, where
// a Stasis lockfile tells it (stasis-dependencies.ts).
export interface BundledVersion { name: string; version: string; integrity?: string; patch?: string }

// The directory a file at `path` is in, '' for the repository's root.
export const directoryOf = (path: string) => path.includes('/') ? path.slice(0, path.lastIndexOf('/')) : ''
const bundleDirectory = (directory: string) => directory.replaceAll(/^\/+|\/+$/gu, '')
const depth = (dir: string) => dir === '' ? 0 : dir.split('/').length

// Whether the lockfile at `path` may install the bundle in `directory`: one
// in it, or in a directory above it.
export function installsBundle(path: string, directory: string): boolean {
  const at = bundleDirectory(directory), dir = directoryOf(path)
  return dir === '' || at === dir || at.startsWith(`${dir}/`)
}

// Locked with the installed tarball's integrity and the same patch, or none.
const lockedAsInstalled = (one: BundledVersion, pkg: LockedPackage) => one.integrity !== undefined
  && hashesOf(pkg).includes(one.integrity) && (pkg.patchHash ?? '') === (one.patch ?? '')

// Prefers the locks matching how a version was installed. One with no integrity
// may be a project directory pnpm locks by no version: then its name's `file`
// locks match (as Stasis recorded those before `npm:directory`).
export function lockedVersions(bundled: BundledVersion[], read: CommitLockfiles) {
  const byDirectory = Map.groupBy(read.lockfiles.map(({ path }) => path), directoryOf)
  // The nearest first.
  const nearest = [...byDirectory].toSorted(([a], [b]) => depth(b) - depth(a)).map(([dir, paths]) =>
    ({ paths, locked: Map.groupBy(lockedIn(read, path => directoryOf(path) === dir).packages, pkg => `${pkg.name}@${pkg.version ?? ''}`) }))
  const found = new Map<string, LockedPackage>()
  const unlocked = new Map<string, BundledVersion>()
  for (const one of bundled) {
    const key = `${one.name}@${one.version}`
    const directory = (locked: Map<string, LockedPackage[]>) => one.integrity === undefined ? locked.get(`${one.name}@`)?.filter(pkg => pkg.source === 'file') : undefined
    const locking = nearest.flatMap(({ locked }) => { const locks = locked.get(key) ?? directory(locked); return locks?.length ? [locks] : [] })
    const variants = locking.map(locks => locks.filter(pkg => lockedAsInstalled(one, pkg))).find(locks => locks.length > 0) ?? locking[0]
    if (!variants) { unlocked.set(key, { name: one.name, version: one.version }); continue }
    for (const pkg of variants) if (!found.has(lockedWith(pkg))) found.set(lockedWith(pkg), pkg)
  }
  return { locked: [...found.values()], unlocked: [...unlocked.values()], versions: new Set(bundled.map(one => `${one.name}@${one.version}`)).size,
    paths: nearest.flatMap(({ paths }) => paths) }
}

// Told as one directory of a pull request's lockfiles (pull-dependencies.ts)
// adding none, each unread lockfile a directory of its own failing the review.
export function bundleDependencies(bundled: BundledVersion[], read: CommitLockfiles, commit: string) {
  const { locked, unlocked, versions, paths } = lockedVersions(bundled, read)
  const told: PullDependencies = { base: commit, head: commit, cut: false, lockfiles: [
    { paths, added: [], more: 0, locked: locked.slice(0, MAX_LOCKED), moreLocked: Math.max(0, locked.length - MAX_LOCKED) },
    ...read.unread.map(path => ({ paths: [path], error: lockfileFormat(path) === 'bun' ? 'lockfile-unsupported' : 'lockfile-unreadable' })),
  ] }
  return { told, versions, unlocked: unlocked.slice(0, MAX_UNREVIEWED), moreUnlocked: Math.max(0, unlocked.length - MAX_UNREVIEWED) }
}
