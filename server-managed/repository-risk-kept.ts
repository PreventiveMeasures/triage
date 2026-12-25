// A risk scan's lines per repository (except Dependabot alerts), kept gzipped
// per reader so the next scan can tell them first as it opens; a repository that
// fails or is archived is no longer kept.
import { createHash } from 'node:crypto'
import { gunzipBytes, gzipText } from '../common/gzip.js'
import { decodeUtf8 } from '../common/utf8.js'
import type { LockedPackage } from './locked-packages.ts'
import type { Lru } from './lru.ts'
import type { KeptStore } from './npm-kept.ts'
import type { ActionRef } from './repository-actions.ts'
import { inTurns } from './queue.ts'
import { type LockfileRead, stasisVersions } from './repository-risk-read.ts'
import type { RepositoryRiskLine, RepositoryRiskRepo } from './repository-risk-lines.ts'

// What a scan told of a repository: its name then, its lines, and its Actions'
// references; `locked`, by their paths, what its lockfiles are read and kept by
// (repository-risk-read.ts readLockfile), of those that could be.
export interface KeptRepository { name: string; lines: RepositoryRiskLine[]; refs: ActionRef[]; locked?: Record<string, string> }
interface KeptAt { at: number; value: KeptRepository }
// A line of what was kept of a repository, told first, as of when it was read.
export type KeptLine = RepositoryRiskLine & { kept: number }

// Where it is kept, for one reader: read of many repositories at once, kept
// as each is told whole, and no longer.
export interface KeptRepositories {
  read(repos: RepositoryRiskRepo[]): Promise<Map<number, KeptAt>>
  write(repo: RepositoryRiskRepo, value: KeptRepository, at: number): Promise<void>
  remove(repo: RepositoryRiskRepo): Promise<void>
}

// None kept whose gzipped text, in base64, is longer, as a scan of a
// monorepo of many lockfiles may be; none unpacked past KEPT_TEXT_BYTES.
const KEPT_BYTES = 8 * 1024 * 1024
const KEPT_TEXT_BYTES = 128 * 1024 * 1024
const VERSION = 1

export function keptRepositories(store: KeptStore<string>, user: { id: string; role: string }): KeptRepositories {
  const keyOf = (repo: RepositoryRiskRepo) => JSON.stringify([VERSION, user.id, user.role, repo.repoId, repo.paths ?? null])
  const valueOf = async (packed: unknown): Promise<KeptRepository | null> => {
    if (typeof packed !== 'string') return null
    try {
      const value = JSON.parse(decodeUtf8(await gunzipBytes(Buffer.from(packed, 'base64'), { maxBytes: KEPT_TEXT_BYTES }))) as Partial<KeptRepository> | null
      return typeof value?.name === 'string' && Array.isArray(value.lines) && Array.isArray(value.refs) ? value as KeptRepository : null
    } catch { return null }
  }
  return {
    async read(repos) {
      const keys = repos.map(keyOf)
      const hits = await store.readMany(keys)
      const kept = new Map<number, KeptAt>()
      await Promise.all(repos.map(async (repo, at) => {
        const hit = hits.get(keys[at]!)
        const value = hit && await valueOf(hit.value)
        if (value) kept.set(repo.repoId, { at: hit.at, value })
      }))
      return kept
    },
    async write(repo, value, at) {
      const packed = Buffer.from(await gzipText(JSON.stringify(value))).toString('base64')
      await (packed.length > KEPT_BYTES ? store.remove(keyOf(repo)) : store.write(keyOf(repo), packed, at))
    },
    remove: repo => store.remove(keyOf(repo)),
  }
}

// What was told of a repository as kept, in brief: when it was, and a hash of its
// lines, their lockfiles' packages by what those are read by (`locked`).
export interface ToldAsKept { at: number; hash: string }
const hashOf = ({ name, lines, refs, locked }: KeptRepository) => createHash('sha256')
  .update(JSON.stringify([name, refs, locked ?? null, lines.map(line => ('packages' in line ? { ...line, packages: null } : line))])).digest('base64')
// Whether it is told anew just as it was kept, under a day ago: then left as kept, for a week.
const KEPT_AGAIN_MS = 24 * 60 * 60_000
export const keptAlready = (was: ToldAsKept | null | undefined, value: KeptRepository) => Boolean(was && Date.now() - was.at < KEPT_AGAIN_MS && was.hash === hashOf(value))

// Whether its reader may read a repository now, as opening it asks GitHub;
// each line to tell; the lockfiles held in memory; and what the scan is given again (repository-risk.ts reseed).
interface Telling { signal: AbortSignal; readable(repo: RepositoryRiskRepo): Promise<boolean>; tell(line: KeptLine): void; lockfiles: Lru<LockfileRead>
  reseed(told: { stasis: string[]; packages: LockedPackage[][]; refs: ActionRef[] }): void }

// Read READ_AT_ONCE at a time, READS_AT_ONCE such reads under way, as each is
// unpacked; asked of GitHub READABLE_AT_ONCE at a time.
const READ_AT_ONCE = 20
const READS_AT_ONCE = 2
const READABLE_AT_ONCE = 12
// Only repositories still named as when kept, and still readable by the reader,
// are told, each as soon as it may be, its lines marked with when it was kept.
// A lockfile's packages are held in memory by what it is read by, so one unchanged
// isn't read again. By repository: what was told of it (ToldAsKept), null where nothing is.
export function tellKept(kept: KeptRepositories, repos: RepositoryRiskRepo[], to: Telling): Map<number, Promise<ToldAsKept | null>> {
  const asking = inTurns(READABLE_AT_ONCE), reading = inTurns(READS_AT_ONCE), telling = new Map<number, Promise<ToldAsKept | null>>()
  const held = (line: RepositoryRiskLine, locked: KeptRepository['locked']) => {
    const key = line.type === 'lockfile' && 'packages' in line ? locked?.[line.path] : undefined
    if (key === undefined || !('packages' in line)) return line
    const read = to.lockfiles.get(key)
    if (read && 'packages' in read) return { ...line, packages: read.packages }
    to.lockfiles.set(key, { packages: line.packages })
    return line
  }
  const tell = async (repo: RepositoryRiskRepo, read: ReturnType<KeptRepositories['read']>) => {
    const hit = (await read).get(repo.repoId)
    if (hit?.value.name !== repo.fullName || !await asking(() => (to.signal.aborted ? Promise.resolve(false) : to.readable(repo).catch(() => false))) || to.signal.aborted) return null
    const { refs, locked } = hit.value, lines = hit.value.lines.map(line => held(line, locked))
    for (const line of lines) to.tell({ ...line, kept: hit.at })
    to.reseed({ stasis: stasisVersions(lines.find(line => line.type === 'stasis') ?? null), refs,
      packages: lines.flatMap(line => line.type === 'lockfile' && 'packages' in line ? [line.packages] : []) })
    return { at: hit.at, hash: hashOf(hit.value) }
  }
  for (let from = 0; from < repos.length; from += READ_AT_ONCE) {
    const some = repos.slice(from, from + READ_AT_ONCE)
    const read = reading(() => (to.signal.aborted ? Promise.resolve(new Map<number, KeptAt>()) : kept.read(some)))
    for (const repo of some) {
      const told = tell(repo, read)
      // One no longer waited on, as the scan stopped, fails alone.
      told.catch(() => {})
      telling.set(repo.repoId, told)
    }
  }
  return telling
}
