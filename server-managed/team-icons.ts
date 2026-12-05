// A team's icon: the avatar of an organization owning one of its repositories
// (never a user account), kept by numeric id, which survives a rename, and
// served as `/api/avatar/org-<id>` (http.ts).
import type { ManagedConfig } from './config.ts'
import type { SelectedRepo, TeamIcon } from './db-methods.ts'
import { accountOf } from './github-accounts.ts'
import { repoAccessToken } from './github-app.ts'
import { githubJson } from './github-requests.ts'
import { LOGIN } from './github-values.ts'
import { eachOf } from './queue.ts'
import { currentMetadata } from './repository-browser.ts'

// `unchecked`: owners of the team's repositories GitHub could not be asked about.
export interface TeamIconChoices { organizations: TeamIcon[]; unchecked: string[] }

export const ORGANIZATION_AVATAR = /^org-([1-9]\d{0,11})$/u
export const isOrganizationLogin = (value: unknown): value is string => typeof value === 'string' && LOGIN.test(value) && !value.endsWith('[bot]')

const ownerOf = (fullName: string) => fullName.split('/', 1)[0]!.toLowerCase()
const GITHUB_REQUESTS_AT_ONCE = 4

// Owners are read as GitHub tells them now, so renamed or transferred
// repositories count under their current owner (currentMetadata).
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
