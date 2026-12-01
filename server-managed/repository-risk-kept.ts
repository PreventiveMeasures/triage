// What a repository risk scan (repository-risk.ts) told whole of each
// repository, kept for its reader, for a scan to tell first as it opens,
// before it reads each again: all its lines but its Dependabot alerts, which
// are never kept, gzipped (riskKeptStore), by the reader and their role, the
// repository and a team's directories in it; one failing, or archived, kept
// no more.
import { promisify } from 'node:util'
import { gunzip, gzip } from 'node:zlib'
import type { LockedPackage } from './locked-packages.ts'
import type { KeptStore } from './npm-kept.ts'
import type { ActionRef } from './repository-actions.ts'
import type { RepositoryRiskLine, RepositoryRiskRepo } from './repository-risk.ts'

// What a scan told of a repository whole, but its Dependabot alerts: its name
// then, its lines (its own, its lockfiles', their advisories', its Stasis
// configs' and its workflows'), the references its Actions make, to
// resolve, and the versions its Stasis builds made install (versionKey).
export interface KeptRepository { name: string; lines: RepositoryRiskLine[]; refs: ActionRef[]; stasis: string[] }
// A line of what was kept of a repository, told first, as of when it was read.
export type KeptLine = RepositoryRiskLine & { kept: number }

// Where it is kept, for one reader: read of many repositories at once, kept
// as each is told whole, and no longer.
export interface KeptRepositories<R extends RepositoryRiskRepo> {
  read(repos: R[]): Promise<Map<number, { at: number; value: KeptRepository }>>
  write(repo: R, value: KeptRepository, at: number): Promise<void>
  remove(repo: R): Promise<void>
}

// None kept whose gzipped text is longer, as a scan of a monorepo of many
// lockfiles may be.
const KEPT_BYTES = 8 * 1024 * 1024
const VERSION = 1
const gunzipped = promisify(gunzip), gzipped = promisify(gzip)

// What is kept in `store` for reader `user` (their id and role).
export function keptRepositories<R extends RepositoryRiskRepo>(store: KeptStore<string>, user: { id: string; role: string }): KeptRepositories<R> {
  const keyOf = (repo: R) => JSON.stringify([VERSION, user.id, user.role, repo.repoId, repo.paths ?? null])
  const valueOf = async (packed: unknown): Promise<KeptRepository | null> => {
    if (typeof packed !== 'string') return null
    try {
      const value = JSON.parse((await gunzipped(Buffer.from(packed, 'base64'))).toString()) as Partial<KeptRepository> | null
      return typeof value?.name === 'string' && Array.isArray(value.lines) && Array.isArray(value.refs) && Array.isArray(value.stasis) ? value as KeptRepository : null
    } catch { return null }
  }
  return {
    async read(repos) {
      const keys = repos.map(keyOf)
      const hits = await store.readMany(keys)
      const kept = new Map<number, { at: number; value: KeptRepository }>()
      await Promise.all(repos.map(async (repo, at) => {
        const hit = hits.get(keys[at]!)
        const value = hit && await valueOf(hit.value)
        if (value) kept.set(repo.repoId, { at: hit.at, value })
      }))
      return kept
    },
    async write(repo, value, at) {
      const packed = (await gzipped(JSON.stringify(value))).toString('base64')
      await (packed.length > KEPT_BYTES ? store.remove(keyOf(repo)) : store.write(keyOf(repo), packed, at))
    },
    remove: repo => store.remove(keyOf(repo)),
  }
}

// What a scan does with what is kept of a repository told first: tells each
// line, gives its packages to be looked up and assessed, the versions its
// Stasis builds made install to be first, and its references to resolve.
interface Telling { signal: AbortSignal; tell(line: KeptLine): void; packages(packages: LockedPackage[]): void; reach(versions: string[]): void; refs(refs: ActionRef[]): void }

// How many repositories' are read, and unpacked, at once: a scan of every
// repository may have hundreds kept, each of thousands of packages.
const READ_AT_ONCE = 20

// What is kept of `repos` told by `to`, READ_AT_ONCE read at a time, each
// that has the name it had then, marked when it was read (`kept`).
export async function tellKept<R extends RepositoryRiskRepo>(kept: KeptRepositories<R>, repos: R[], to: Telling) {
  for (let from = 0; from < repos.length && !to.signal.aborted; from += READ_AT_ONCE) {
    const some = repos.slice(from, from + READ_AT_ONCE)
    const read = await kept.read(some)
    for (const repo of some) {
      const hit = read.get(repo.repoId)
      if (!hit || hit.value.name !== repo.fullName || to.signal.aborted) continue
      to.reach(hit.value.stasis)
      for (const line of hit.value.lines) {
        to.tell({ ...line, kept: hit.at })
        if (line.type === 'lockfile' && 'packages' in line) to.packages(line.packages)
      }
      to.refs(hit.value.refs)
    }
  }
}
