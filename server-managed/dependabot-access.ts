// Dependabot alerts for a repository risk scan, read with the App's installation
// token where the admin's own access lets them see them on GitHub (doc/bundles.md).
import type { ManagedConfig } from './config.ts'
import type { SelectedRepo } from './db.ts'
import { type DependabotAlert, dependabotAlerts, listsAlerts } from './dependabot-alerts.ts'
import { type GithubIdentity, githubRepoPermission, repoAccessToken, repositoryInstallation } from './github-app.ts'
import { GithubApiError } from './github-errors.ts'

// Levels that see Dependabot alerts by default (maintain reads `write`). Others
// may too by a role the level doesn't tell, as a security manager's: GitHub is
// asked of those.
const SEES_ALERTS: ReadonlySet<string> = new Set(['admin', 'write'])
// Failures that are the sign-in's own (no token, another account's, or one GitHub
// no longer takes); others, as GitHub failing to answer, are told as they are.
const UNVERIFIED: ReadonlySet<string> = new Set(['no-repository', 'github-unauthorized'])
const unverified = (error: unknown) => error instanceof GithubApiError && UNVERIFIED.has(error.message) ? new GithubApiError(403, 'dependabot-unverified') : error

// `permission` is the level the reader's access gate already got from GitHub,
// if any; `userToken` is the user's own App user token, null for none.
export interface AlertsReader {
  identity(): Promise<GithubIdentity>
  permission(): string | null
  userToken(): string | null
}

// `recheck` asks GitHub afresh just before the alerts are told, as access may
// be withdrawn meanwhile.
export interface AlertsRead { alerts: DependabotAlert[]; recheck(): Promise<void> }

// Uses the installation GitHub says covers the repository now; access is by
// permission level, else by GitHub listing the alerts to the user's own token.
// repoAccessToken renews the installation token, as the recheck may come later.
export async function appDependabotAlerts(config: ManagedConfig, repo: Pick<SelectedRepo, 'repoId' | 'fullName'>, reader: AlertsReader,
  fetchImpl: typeof fetch = globalThis.fetch): Promise<AlertsRead> {
  const id = await repositoryInstallation(config, repo.repoId, repo.fullName, fetchImpl)
  const tokenNow = async () => {
    const token = await repoAccessToken(config, id, fetchImpl)
    if (token == null) throw new GithubApiError(403, 'dependabot-not-installed')
    return token
  }
  const token = await tokenNow()
  let who
  try { who = await reader.identity() } catch (error) { throw unverified(error) }
  const own = reader.userToken()
  const listed = async (permission: string) => {
    let found = false
    if (own != null) {
      try { found = await listsAlerts(repo.fullName, own, fetchImpl) } catch (error) { throw unverified(error) }
    }
    if (!found) {
      throw new GithubApiError(403, 'dependabot-forbidden', null, `@${who.login}'s access to this repository (${permission}) doesn't let them see its Dependabot alerts on GitHub`)
    }
  }
  // The level they had when access was found by their own token.
  let byOwnToken: string | null = null
  const seen = async (permission: string) => {
    if (SEES_ALERTS.has(permission)) return
    await listed(permission)
    byOwnToken = permission
  }
  await seen(reader.permission() ?? await githubRepoPermission(repo.fullName, token, who, fetchImpl))
  const alerts = await dependabotAlerts(repo.fullName, token, fetchImpl)
  return { alerts, recheck: async () => {
    if (byOwnToken == null) await seen(await githubRepoPermission(repo.fullName, await tokenNow(), who, fetchImpl))
    else await listed(byOwnToken)
  } }
}
