// The versions a commit's npm-ecosystem lockfiles lock, read as a pull request's
// are (pull-dependencies.ts readLockfile). Lockfiles the reader refuses or past
// MAX_LOCKFILES are `unread`; GitHub lacking one it lists fails the whole.
import { createClient } from '@preventive/upstream/github.js'
import { GithubApiError, upstreamGithub } from './github-errors.ts'
import { USER_AGENT } from './github-requests.ts'
import { type LockedPackage, patchedIn } from './locked-packages.ts'
import { type Lru, lru } from './lru.ts'
import { eachOf } from './queue.ts'
import { type GithubAsked, type ListedLockfile, type LockfileStore, lockedWith, lockfileFormat, readLockfile } from './pull-dependencies.ts'

const MAX_LOCKFILES = 100
const READ_AT_ONCE = 4

export interface CommitLockfiles { lockfiles: { path: string; packages: LockedPackage[] }[]; unread: string[] }

// Listings are kept by commit, in this instance and beyond it (`kept`).
const listings: Lru<ListedLockfile[]> = lru(20_000, listed => listed.length + 1)
export async function lockfilesAt(fullName: string, token: string, sha: string, kept: LockfileStore | null, asked?: GithubAsked) {
  const key = `${fullName}\0${sha}`
  const known = listings.get(key)
  if (known) return known
  const stored = await kept?.listings.read(sha)
  if (stored) { listings.set(key, stored); return stored }
  if (asked) asked.github = true
  const { lockfiles } = await upstreamGithub(() => createClient({ token, userAgent: USER_AGENT }).findRepoLockfiles({ repo: fullName, sha }))
  const listed = lockfiles.flatMap(({ path, sha: blob }) => { const format = lockfileFormat(path); return format ? [{ path, format, sha: blob }] : [] })
  listings.set(key, listed)
  await kept?.listings.write(sha, listed)
  return listed
}

export async function lockedAt(fullName: string, token: string, sha: string, kept: LockfileStore | null, held: (path: string) => boolean = () => true,
  asked?: GithubAsked): Promise<CommitLockfiles> {
  const listed = (await lockfilesAt(fullName, token, sha, kept, asked)).filter(({ path }) => held(path))
  const unread = listed.slice(MAX_LOCKFILES).map(({ path }) => path)
  const lockfiles: CommitLockfiles['lockfiles'] = []
  const reading = listed.slice(0, MAX_LOCKFILES)
  const reads = await eachOf(reading, READ_AT_ONCE, lockfile => readLockfile(fullName, token, sha, lockfile, kept, asked))
  for (const [at, lockfile] of reading.entries()) {
    const read = reads[at]!
    if ('error' in read && read.error === 'github-not-found') throw new GithubApiError(404, 'github-not-found')
    if ('error' in read) unread.push(lockfile.path)
    else lockfiles.push({ path: lockfile.path, packages: read.packages })
  }
  return { lockfiles, unread: unread.toSorted() }
}

// Each version once (by lockedWith), with the first patch file found for it,
// and dev only where it is dev wherever it is locked.
export function lockedIn(read: CommitLockfiles, held: (path: string) => boolean = () => true) {
  const packages = new Map<string, LockedPackage>()
  const paths: string[] = []
  for (const lockfile of read.lockfiles.filter(({ path }) => held(path))) {
    paths.push(lockfile.path)
    for (const pkg of lockfile.packages) {
      const found = patchedIn(lockfile.path, { ...pkg })
      const key = lockedWith(pkg)
      const kept = packages.get(key)
      if (!kept) { packages.set(key, found); continue }
      if (kept.dev && !pkg.dev) delete kept.dev
      if (kept.patchPath === undefined && found.patchPath !== undefined) kept.patchPath = found.patchPath
    }
  }
  return { packages: [...packages.values()], paths }
}
