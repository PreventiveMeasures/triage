// A workspace's repositories by the names its issues and pull requests are
// linked by (github-pulls.ts, github-issue-links.ts, managed-issues.ts).
import { isGithubRepoName } from '../common/github-pr.ts'
import type { ManagedDb, TeamReportAccessSnapshot } from './db.ts'
import type { RepositoryAlias } from './repository-aliases.ts'

type Repository = TeamReportAccessSnapshot['repositories'][number]

// The workspace's repositories GitHub can name, by their lowercased names:
// each as connected, and as an alias of the whole of it names it, as GitHub
// named it before renaming or transferring it (renameRepository), its issues
// and pull requests the same under either name. An alias of a directory, or
// into one, names another repository's, never followed.
export function allowedRepositories(snapshot: TeamReportAccessSnapshot, aliases: readonly RepositoryAlias[] = []): Map<string, Repository> {
  const repos = snapshot.repositories.filter(repo => isGithubRepoName(repo.github))
  const byId = new Map(repos.map(repo => [repo.repoId, repo]))
  const renamed = aliases.flatMap(alias => {
    const repo = alias.oldPath === '' && alias.newPath === '' && isGithubRepoName(alias.oldRepo) ? byId.get(alias.repoId) : undefined
    return repo ? [[alias.oldRepo.toLowerCase(), repo] as const] : []
  })
  return new Map([...renamed, ...repos.map(repo => [repo.github.toLowerCase(), repo] as const)])
}

// allowedRepositories, with the aliases there are now.
export async function workspaceRepositories(db: ManagedDb, snapshot: TeamReportAccessSnapshot): Promise<Map<string, Repository>> {
  return allowedRepositories(snapshot, await db.listRepositoryAliases())
}
