// What a repository risk scan (repository-risk.ts) told whole of each
// repository, kept for its reader, for a scan to tell first as it opens,
// before it reads each again: all its lines but its Dependabot alerts, which
// are never kept, gzipped (riskKeptStore), by the reader and their role, the
// repository and a team's directories in it; one failing, or archived, kept
// no more.
import { gunzipBytes, gzipText } from '../common/gzip.js'
import { decodeUtf8 } from '../common/utf8.js'
import type { LockedPackage } from './locked-packages.ts'
import type { KeptStore } from './npm-kept.ts'
import type { ActionRef } from './repository-actions.ts'
import { inTurns } from './queue.ts'
import { stasisVersions } from './repository-risk-read.ts'
import type { RepositoryRiskLine, RepositoryRiskRepo } from './repository-risk.ts'

// What a scan told of a repository whole, but its Dependabot alerts: its name
// then, its lines (its own, its lockfiles', their advisories', its Stasis
// configs' and its workflows'), and the references its Actions make, to
// resolve.
export interface KeptRepository { name: string; lines: RepositoryRiskLine[]; refs: ActionRef[] }
// A line of what was kept of a repository, told first, as of when it was read.
export type KeptLine = RepositoryRiskLine & { kept: number }

// Where it is kept, for one reader: read of many repositories at once, kept
// as each is told whole, and no longer.
export interface KeptRepositories {
  read(repos: RepositoryRiskRepo[]): Promise<Map<number, { at: number; value: KeptRepository }>>
  write(repo: RepositoryRiskRepo, value: KeptRepository, at: number): Promise<void>
  remove(repo: RepositoryRiskRepo): Promise<void>
}

// None kept whose gzipped text, in base64, is longer, as a scan of a
// monorepo of many lockfiles may be; none unpacked past KEPT_TEXT_BYTES.
const KEPT_BYTES = 8 * 1024 * 1024
const KEPT_TEXT_BYTES = 128 * 1024 * 1024
const VERSION = 1

// What is kept in `store` for reader `user` (their id and role).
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
      const kept = new Map<number, { at: number; value: KeptRepository }>()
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

// What a scan does with what is kept of a repository told first: asks
// whether its reader may read it now (`readable`), as opening it asks
// GitHub; tells each line; and is given again (`reseed`) the versions its
// Stasis builds made install, its lockfiles' packages and the references
// its Actions make.
interface Telling { signal: AbortSignal; readable(repo: RepositoryRiskRepo): Promise<boolean>; tell(line: KeptLine): void
  reseed(told: { stasis: string[]; packages: LockedPackage[][]; refs: ActionRef[] }): void }

// What is kept of `repos` told by `to`, READ_AT_ONCE read at a time, of
// each that has the name it had then and its reader may read now, asked
// READABLE_AT_ONCE at a time, every line marked when it was read (`kept`):
// none of one whose access is withdrawn since, though their app role is not.
const READ_AT_ONCE = 20
const READABLE_AT_ONCE = 6
export async function tellKept(kept: KeptRepositories, repos: RepositoryRiskRepo[], to: Telling) {
  const asking = inTurns(READABLE_AT_ONCE)
  for (let from = 0; from < repos.length && !to.signal.aborted; from += READ_AT_ONCE) {
    const some = repos.slice(from, from + READ_AT_ONCE)
    const read = await kept.read(some)
    const told = some.map(repo => read.get(repo.repoId)?.value.name === repo.fullName && asking(() => to.readable(repo).catch(() => false)))
    for (const [at, repo] of some.entries()) {
      const hit = read.get(repo.repoId)
      if (!hit || !await told[at] || to.signal.aborted) continue
      const { lines, refs } = hit.value
      for (const line of lines) to.tell({ ...line, kept: hit.at })
      to.reseed({ stasis: stasisVersions(lines.find(line => line.type === 'stasis') ?? null), refs,
        packages: lines.flatMap(line => line.type === 'lockfile' && 'packages' in line ? [line.packages] : []) })
    }
  }
}
