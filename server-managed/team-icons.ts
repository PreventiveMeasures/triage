// A team's icon: the avatar of a GitHub organization owning one of the
// team's repositories, chosen on Manage → Teams (POST /api/admin/teams/set-icon),
// or none, the default icon. A user's own account is never offered: only
// owners GitHub tells are organizations. The organization is kept by its
// numeric id, which survives a rename, and its login as it was when chosen.
// The icon stays until it is changed, though the team's repositories change.
// Its avatar is served as `/api/avatar/org-<id>` (http.ts).
import type { ManagedConfig } from './config.ts'
import type { SelectedRepo, TeamIcon } from './db-methods.ts'
import { accountOf } from './github-accounts.ts'
import { repoAccessToken } from './github-app.ts'
import { githubJson } from './github-requests.ts'
import { LOGIN } from './github-values.ts'
import { eachOf } from './queue.ts'
import { currentMetadata } from './repository-browser.ts'

// The organizations a team may show, by login, and the owners of its
// repositories GitHub could not be asked about, by their names' owner.
export interface TeamIconChoices { organizations: TeamIcon[]; unchecked: string[] }

// What `/api/avatar/org-<id>` names: an organization by its id.
export const ORGANIZATION_AVATAR = /^org-([1-9]\d{0,11})$/u
// A GitHub login, as a team's icon is asked for by (no App's `[bot]`).
export const isOrganizationLogin = (value: unknown): value is string => typeof value === 'string' && LOGIN.test(value) && !value.endsWith('[bot]')

const ownerOf = (fullName: string) => fullName.split('/', 1)[0]!.toLowerCase()
const GITHUB_REQUESTS_AT_ONCE = 4

// The organizations owning `repos` (a team's), each once, sorted by login, as
// GitHub tells each repository's owner now, one renamed or transferred since
// included (currentMetadata); and the owners, as the repositories are named,
// of those GitHub could not be asked about, past any it told of.
export async function teamOrganizations(config: ManagedConfig, repos: readonly SelectedRepo[], fetchImpl: typeof fetch): Promise<TeamIconChoices> {
  const told = await eachOf([...repos], GITHUB_REQUESTS_AT_ONCE, async (repo) => {
    try {
      const token = await repoAccessToken(config, repo.installationId, fetchImpl)
      const { owner } = await currentMetadata({ ...repo }, url => githubJson(url, token, fetchImpl), undefined)
      const { id, login } = accountOf(owner as { id?: unknown; login?: unknown } | undefined)
      return { repo, icon: id !== null && (owner as { type?: unknown }).type === 'Organization' ? { id, login: login! } : null }
    } catch (err) {
      console.warn(`managed: team icon owner of ${repo.fullName} unread:`, err instanceof Error ? err.message : err)
      return { repo, icon: undefined }
    }
  })
  const read = new Set(told.flatMap(({ repo, icon }) => icon === undefined ? [] : [ownerOf(repo.fullName)]))
  return {
    organizations: [...new Map(told.flatMap(({ icon }) => icon ? [[icon.id, icon] as const] : [])).values()].toSorted((a, b) => a.login.localeCompare(b.login)),
    unchecked: [...new Set(told.flatMap(({ repo, icon }) => icon === undefined && !read.has(ownerOf(repo.fullName)) ? [ownerOf(repo.fullName)] : []))].toSorted(),
  }
}
