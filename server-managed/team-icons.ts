// A team's icon: the avatar of a GitHub organization owning one of the
// team's repositories, chosen on Manage → Teams (POST /api/admin/teams/set-icon),
// or none, the default icon. A user's own account is never offered: only
// owners GitHub tells are organizations. The organization is kept by its
// numeric id, which survives a rename, and its login as it was when chosen.
// The icon stays until it is changed, though the team's repositories change.
//
// Its avatar is served as `/api/avatar/org-<id>` (http.ts), kept as the
// agents' are, under a key no user's, a v4 UUID, can be: `…-0002-<id>`.
import type { AvatarStore } from './avatar-store.ts'
import type { ManagedConfig } from './config.ts'
import type { TeamIcon } from './db-methods.ts'
import { repoAccessToken } from './github-app.ts'
import { cacheAvatar } from './github-oauth.ts'
import { githubJson, repoApi } from './github-requests.ts'
import { LOGIN, isId } from './github-values.ts'
import { eachOf } from './queue.ts'

// A team's repository, as GitHub is asked of it: by its name, with the
// installation that reads it, null for a public one read without the App.
export interface TeamIconRepo { fullName: string; installationId: number | null }

// The organizations a team may show, by login, and the owners of its
// repositories GitHub could not be asked about, by their names' owner.
export interface TeamIconChoices { organizations: TeamIcon[]; unchecked: string[] }

// What `/api/avatar/org-<id>` names: an organization by its id.
export const ORGANIZATION_AVATAR = /^org-([1-9]\d{0,11})$/u
// A GitHub login, as a team's icon is asked for by (no App's `[bot]`).
export const isOrganizationLogin = (value: unknown): value is string => typeof value === 'string' && LOGIN.test(value) && !value.endsWith('[bot]')

export const organizationAvatarKey = (id: number) => `00000000-0000-0000-0002-${String(id).padStart(12, '0')}`

// Keep organization `id`'s avatar as GitHub has it now, replacing what was kept.
export function cacheOrganizationAvatar(store: AvatarStore, id: number, fetchImpl: typeof fetch): Promise<void> {
  return cacheAvatar(store, organizationAvatarKey(id), `https://avatars.githubusercontent.com/u/${id}`, fetchImpl)
}

const ownerOf = (fullName: string) => fullName.slice(0, Math.max(0, fullName.indexOf('/')))
const GITHUB_REQUESTS_AT_ONCE = 4

// The organizations owning `repos`, as GitHub tells each repository's owner
// now, sorted by login; with `only`, of that owner alone (any case). An owner
// is asked about through its repositories in turn, those the App reads first,
// till one answers: none answering leaves it unchecked. A repository renamed
// or transferred since it was connected answers as none.
export async function teamOrganizations(config: ManagedConfig, repos: readonly TeamIconRepo[], fetchImpl: typeof fetch,
  only: string | null = null): Promise<TeamIconChoices> {
  const owners = Map.groupBy(repos.filter(repo => ownerOf(repo.fullName) !== ''), repo => ownerOf(repo.fullName).toLowerCase())
  if (only !== null) for (const owner of owners.keys()) if (owner !== only.toLowerCase()) owners.delete(owner)
  const told = await eachOf([...owners], GITHUB_REQUESTS_AT_ONCE, async ([owner, owned]) => {
    for (const repo of owned.toSorted((a, b) => Number(a.installationId == null) - Number(b.installationId == null))) {
      try {
        const token = await repoAccessToken(config, repo.installationId, fetchImpl)
        const account = (await githubJson(repoApi(repo.fullName), token, fetchImpl) as { owner?: { id?: unknown; login?: unknown; type?: unknown } } | null)?.owner
        if (!isId(account?.id) || typeof account.login !== 'string' || account.login.toLowerCase() !== owner) continue
        return { owner, icon: account.type === 'Organization' ? { id: account.id, login: account.login } : null }
      } catch (err) {
        console.warn(`managed: team icon owner ${owner} unread:`, err instanceof Error ? err.message : err)
      }
    }
    return { owner: ownerOf(owned[0]!.fullName), icon: undefined }
  })
  return {
    organizations: told.flatMap(({ icon }) => icon ?? []).toSorted((a, b) => a.login.localeCompare(b.login)),
    unchecked: told.flatMap(({ owner, icon }) => icon === undefined ? [owner] : []).toSorted(),
  }
}
