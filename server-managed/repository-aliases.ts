import { randomUUID } from 'node:crypto'
import { reportRepoGithub } from '@preventive/report'
import { type RepositoryAliasInput, matchRepositoryAlias, repositoryAliasNeedsFilePrefix } from '../common/managed/repository-alias.ts'
import type { ManagedDb } from './db.ts'
import { isId } from './github-values.ts'
import { ManagedMutationError, sessionUser } from './management.ts'
import { normalizeTeamPath } from './repo-path.ts'
import type { ManagedSql } from './sql.ts'

export const REPOSITORY_ALIAS_SCHEMA = `
CREATE TABLE IF NOT EXISTS managed_repository_alias (
  id TEXT PRIMARY KEY,
  old_repo TEXT NOT NULL,
  old_path TEXT NOT NULL DEFAULT '',
  repo_id INTEGER NOT NULL REFERENCES managed_selected_repo(repo_id) ON DELETE CASCADE,
  new_path TEXT NOT NULL DEFAULT '',
  UNIQUE(old_repo, old_path)
) STRICT;
`
export interface RepositoryAlias extends RepositoryAliasInput { id: string }
export interface RepositoryAliasStore {
  listRepositoryAliases(): Promise<RepositoryAlias[]>
  saveRepositoryAlias(sessionId: string, id: string | null, input: unknown): Promise<RepositoryAlias>
  deleteRepositoryAlias(sessionId: string, id: string): Promise<void>
  getRepositoryImportLocation(github: string, directory: string, filePrefix?: string): Promise<{ repoId: number | null; directory: string }>
  // Renames connected repository `repo.repoId` from `from` as GitHub names it now, adding `from`
  // as a whole-repository alias where GitHub still redirects it and nothing here has that name.
  // Another's such alias of its new name goes (takeRepositoryName).
  // False where it is no longer named `from` (another request renamed it first).
  renameRepository(repo: { repoId: number; fullName: string; htmlUrl: string }, from: string, redirected: boolean): Promise<boolean>
}

// Keep expensive inventory reads outside database transactions and skip them
// unless a currently connected alias can use the bundle's existing paths.
export async function resolveRepositoryImportLocation(db: ManagedDb, github: string, directory: string, loadFilePrefix: () => Promise<string>) {
  const aliases = await db.listRepositoryAliases()
  let filePrefix = ''
  if (repositoryAliasNeedsFilePrefix(github, directory, aliases)) {
    const active = new Set((await db.listSelectedRepos()).map(repo => repo.repoId))
    if (repositoryAliasNeedsFilePrefix(github, directory, aliases.filter(alias => active.has(alias.repoId)))) filePrefix = await loadFilePrefix()
  }
  return db.getRepositoryImportLocation(github, directory, filePrefix)
}

// The names our repositories go by: each active one's as connected, and each of its aliases',
// as reports from before a rename name it. For a finding's `repo` to tell ours by.
export async function ourRepositoryNames(db: Pick<ManagedDb, 'listSelectedRepos' | 'listRepositoryAliases'>): Promise<string[]> {
  const [repos, aliases] = await Promise.all([db.listSelectedRepos(), db.listRepositoryAliases()])
  const active = new Set(repos.map(repo => repo.repoId))
  return [...repos.map(repo => repo.fullName), ...aliases.filter(alias => active.has(alias.repoId)).map(alias => alias.oldRepo)]
}

function parseAlias(input: unknown): RepositoryAliasInput {
  if (!input || typeof input !== 'object') throw new ManagedMutationError(400, 'bad-alias')
  const { oldRepo, oldPath, repoId, newPath } = input as RepositoryAliasInput
  const github = typeof oldRepo === 'string' ? reportRepoGithub({ repo: { github: oldRepo.trim() } }) : null
  if (!github) throw new ManagedMutationError(400, 'bad-old-repo')
  if (typeof oldPath !== 'string' || typeof newPath !== 'string') throw new ManagedMutationError(400, 'bad-directory')
  const old = normalizeTeamPath(oldPath), target = normalizeTeamPath(newPath)
  if (!old.ok || !target.ok) throw new ManagedMutationError(400, 'bad-directory')
  if (!isId(repoId)) throw new ManagedMutationError(400, 'bad-repo')
  return { oldRepo: github.toLowerCase(), oldPath: old.path ?? '', repoId, newPath: target.path ?? '' }
}

// `fullName`, taken here by `repoId`, no longer stands for another repository that had
// it before: its alias of the whole, as a rename leaves one, would hide this one.
export async function takeRepositoryName(db: ManagedSql, repoId: number, fullName: string): Promise<void> {
  await db.prepare(`DELETE FROM managed_repository_alias WHERE old_repo = ? AND old_path = '' AND new_path = '' AND repo_id <> ?`).run(fullName.toLowerCase(), repoId)
}

export function repositoryAliasMethods(db: ManagedSql): RepositoryAliasStore {
  async function listRepositoryAliases() {
    return await db.prepare(`SELECT id, old_repo AS oldRepo, old_path AS oldPath, repo_id AS repoId, new_path AS newPath
      FROM managed_repository_alias ORDER BY old_repo, old_path, id`).all() as RepositoryAlias[]
  }
  return {
    listRepositoryAliases,
    async saveRepositoryAlias(sessionId, id, input) {
      await sessionUser(db, sessionId, 'admin')
      const alias = parseAlias(input)
      if (!await db.prepare('SELECT repo_id FROM managed_selected_repo WHERE repo_id = ? AND active = 1').get(alias.repoId)) throw new ManagedMutationError(400, 'bad-repo')
      if (id && !await db.prepare('SELECT id FROM managed_repository_alias WHERE id = ?').get(id)) throw new ManagedMutationError(404, 'no-alias')
      const duplicate = await db.prepare('SELECT id FROM managed_repository_alias WHERE old_repo = ? AND old_path = ?').get(alias.oldRepo, alias.oldPath) as { id: string } | undefined
      if (duplicate && duplicate.id !== id) throw new ManagedMutationError(409, 'alias-exists')
      const key = id ?? randomUUID()
      await db.prepare(`INSERT INTO managed_repository_alias (id, old_repo, old_path, repo_id, new_path) VALUES (?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET old_repo = excluded.old_repo, old_path = excluded.old_path, repo_id = excluded.repo_id, new_path = excluded.new_path`)
        .run(key, alias.oldRepo, alias.oldPath, alias.repoId, alias.newPath)
      return { id: key, ...alias }
    },
    async deleteRepositoryAlias(sessionId, id) {
      await sessionUser(db, sessionId, 'admin')
      if (!(await db.prepare('DELETE FROM managed_repository_alias WHERE id = ?').run(id)).changes) throw new ManagedMutationError(404, 'no-alias')
    },
    async renameRepository(repo, from, redirected) {
      if (!Number((await db.prepare('UPDATE managed_selected_repo SET full_name = ?, html_url = ?, updated_at = ? WHERE repo_id = ? AND full_name = ?')
        .run(repo.fullName, repo.htmlUrl, Date.now(), repo.repoId, from)).changes)) return false
      if (from.toLowerCase() !== repo.fullName.toLowerCase()) await takeRepositoryName(db, repo.repoId, repo.fullName)
      // Normalized as an administrator's is (parseAlias); none where only the
      // name's case changed, which aliases never tell apart.
      const old = reportRepoGithub({ repo: { github: from } })?.toLowerCase()
      if (!redirected || !old || old === repo.fullName.toLowerCase()) return true
      const taken = await db.prepare(`SELECT 1 AS taken FROM managed_selected_repo WHERE LOWER(full_name) = ?
        UNION ALL SELECT 1 AS taken FROM managed_repository_alias WHERE old_repo = ? AND old_path = ''`).get(old, old)
      if (!taken) {
        await db.prepare(`INSERT INTO managed_repository_alias (id, old_repo, old_path, repo_id, new_path) VALUES (?, ?, '', ?, '')`)
          .run(randomUUID(), old, repo.repoId)
      }
      return true
    },
    async getRepositoryImportLocation(github, directory, filePrefix = '') {
      const alias = matchRepositoryAlias(github, directory, await listRepositoryAliases(), filePrefix)
      const normalized = normalizeTeamPath(alias?.directory ?? directory)
      if (!normalized.ok) throw new ManagedMutationError(400, 'bad-directory')
      const repo = await (alias
        ? db.prepare('SELECT repo_id AS repoId FROM managed_selected_repo WHERE active = 1 AND repo_id = ?').get(alias.repoId)
        : db.prepare('SELECT repo_id AS repoId FROM managed_selected_repo WHERE active = 1 AND LOWER(full_name) = ?').get(github.toLowerCase())) as { repoId: number } | undefined
      return { repoId: repo?.repoId ?? null, directory: normalized.path ?? '' }
    },
  }
}
