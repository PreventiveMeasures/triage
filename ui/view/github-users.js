// GitHub logins as the app shows them: the server says which are the app's
// users or agents (server-managed/github-users.ts), kept here for the session.
import { html, nothing } from 'lit'
import { GITHUB_AGENTS, githubAgent, oneAgent } from '../../common/managed/github-agents.ts'
import { namedAccounts } from '../../common/managed/github-logins.ts'
import { providerIcon } from './provider-icons.js'

// By login, lowercased: a user (`id`, `login`, `name`) or an agent (`agent`).
const known = new Map()
const agentOf = agent => typeof agent === 'string' && Object.hasOwn(GITHUB_AGENTS, agent) ? agent : null
// The account id answers name each login by, lowercased. A login named by
// more than one account (old history may predate a rename) is no one's,
// unless they are all one agent's.
const accounts = new Map()
const ambiguous = new Set()

// GitHub matches logins regardless of case. A login the answer names without
// a user (unlinked, access lost, claimed by another) is forgotten.
export function knowGithubUsers(answer) {
  const { users: told, ...rest } = answer ?? {}
  const users = told ?? {}
  for (const [login, id] of namedAccounts(rest)) {
    const key = login.toLowerCase()
    if (id === 'ambiguous' || (id !== null && accounts.has(key) && accounts.get(key) !== id && !oneAgent(login, [id, accounts.get(key)]))) ambiguous.add(key)
    else if (id !== null) accounts.set(key, id)
    if (!Object.hasOwn(users, login) || ambiguous.has(key)) known.delete(key)
  }
  for (const [login, user] of Object.entries(users)) {
    const key = login.toLowerCase()
    if (ambiguous.has(key)) continue
    if (agentOf(user?.agent)) known.set(key, { agent: user.agent })
    else if (typeof user?.id === 'string' && typeof user.login === 'string') {
      known.set(key, { id: user.id, login: user.login, name: typeof user.name === 'string' && user.name.trim() ? user.name.trim() : null })
    } else known.delete(key)
  }
  return answer
}

let generation = 0
export function forgetGithubUsers() {
  known.clear()
  accounts.clear()
  ambiguous.clear()
  unlinked.clear()
  unlinkedIds.clear()
  generation++
}

// An answer read across forgetGithubUsers was another session's, so it isn't
// kept; a profile change saved while reading is newer than the answer.
export async function knowingGithubUsers(read) {
  const at = generation, changes = profileChanges
  const answer = await read()
  if (at !== generation) return answer
  knowGithubUsers(answer)
  if (changes !== profileChanges) applyProfile(latestProfile.userId, latestProfile.profile)
  return answer
}

// Per user, avatar changes in this page: the image URL changes with each, or
// the page would keep showing the image as first loaded.
const avatarRevisions = new Map()

// Past the browser cache (server-managed/http.ts USER_AVATAR_CACHE), so the
// next page shows the new avatar too.
function refreshAvatar(userId) {
  globalThis.fetch(`/api/avatar/${encodeURIComponent(userId)}`, { cache: 'reload', credentials: 'same-origin' }).catch(() => {})
}

let latestProfile = null
let profileChanges = 0
// The accounts the signed-in user unlinked in this page, by lowercased login
// and by GitHub id.
const unlinked = new Set()
const unlinkedIds = new Set()

// Every login kept as the user's takes the new profile at once, before any
// answer is asked again; `unlinkedAccount` is no longer theirs under any login.
export function knowProfile(userId, profile, avatarChanged = false, unlinkedAccount = null) {
  if (avatarChanged) {
    avatarRevisions.set(userId, (avatarRevisions.get(userId) ?? 0) + 1)
    refreshAvatar(userId)
  }
  if (unlinkedAccount) unlinked.add(unlinkedAccount.login.toLowerCase())
  if (Number.isSafeInteger(unlinkedAccount?.githubId)) unlinkedIds.add(unlinkedAccount.githubId)
  latestProfile = { userId, profile }
  profileChanges++
  applyProfile(userId, profile)
}

// Unlinked by account id where answers named one, else by login: a login
// another of their accounts had before is still theirs.
function applyProfile(userId, profile) {
  for (const [login, user] of known) {
    if (user.id !== userId) continue
    if (accounts.has(login) ? unlinkedIds.has(accounts.get(login)) : unlinked.has(login)) known.delete(login)
    else known.set(login, { ...user, login: profile.login, name: profile.name?.trim() || null })
  }
}

export function appUser(login) {
  const user = typeof login === 'string' ? known.get(login.toLowerCase()) : null
  return user?.id ? user : null
}

const accountAgent = login => known.get(login.toLowerCase())?.agent ?? null

const avatarImage = src => html`<img src=${src} alt="" loading="lazy" decoding="async" @error=${e => e.currentTarget.remove()}>`
const userImage = user => avatarImage(`/api/avatar/${encodeURIComponent(user.id)}${avatarRevisions.has(user.id) ? `?v=${avatarRevisions.get(user.id)}` : ''}`)

// As the Agents tab draws it; one with neither mark nor avatar by its initial.
function agentBadge(agent, tooltip) {
  const { name, mark, avatar } = GITHUB_AGENTS[agent]
  return html`<span class="app-user" data-tooltip=${tooltip}>${mark || avatar ? html`<span class=${`app-user-mark is-${agent}`} aria-hidden="true">${mark
    ? providerIcon(mark) : avatarImage(`/api/avatar/${avatar}`)}</span>` : html`<span class="app-user-avatar" aria-hidden="true">${name[0]}</span>`}<span
    class="app-user-name">${name}</span></span>`
}

export function githubUserName(login) {
  const agent = typeof login === 'string' ? accountAgent(login) : null
  if (agent) return GITHUB_AGENTS[agent].name
  const user = appUser(login)
  return user ? user.name ?? user.login : login
}

export function githubUser(login, fallback = login) {
  const agent = typeof login === 'string' ? accountAgent(login) : null
  if (agent) return agentBadge(agent, `@${login} on GitHub`)
  const user = appUser(login)
  return user ? appUserBadge(user, login) : fallback
}

export function appUserBadge(user, login = user.login) {
  return html`<span class="app-user" data-tooltip=${`@${login} on GitHub`}><span class="app-user-avatar" aria-hidden="true">${(user.name ?? user.login)[0].toUpperCase()}${
    userImage(user)}</span><span class="app-user-name">${user.name ?? user.login}</span></span>`
}

// Each user or agent once, in order, however many of their accounts appear.
export function githubUsers(logins) {
  const seen = new Map()
  for (const login of logins) {
    const agent = accountAgent(login)
    const key = agent ? `agent:${agent}` : appUser(login)?.id ?? `login:${login.toLowerCase()}`
    if (!seen.has(key)) seen.set(key, login)
  }
  return [...seen.values()]
}

// By the author's account, else, where GitHub names none, by the author name.
export function commitAgent(login, name = null) {
  return typeof login === 'string' ? accountAgent(login) : githubAgent(null, null, name)
}

export function commitAuthor(login, name = null, fallback = name ?? login ?? '') {
  if (typeof login === 'string') return githubUser(login, fallback)
  const agent = commitAgent(null, name)
  return agent ? agentBadge(agent, name) : fallback
}

export function commitAuthorName(login, name = null) {
  if (typeof login === 'string') return githubUserName(login)
  const agent = commitAgent(null, name)
  return agent ? GITHUB_AGENTS[agent].name : name
}

const MAX_COAUTHORS = 3
const listed = names => names.length > 1 ? `${names.slice(0, -1).join(', ')} and ${names.at(-1)}` : names[0] ?? ''

// A disc in Commits' stack: an agent's mark or avatar, else a user's avatar
// over their initial, else the initial alone.
function commitAvatar({ login = null, name = null, agent = null }) {
  const drawn = agentOf(agent) ?? commitAgent(login, name)
  if (drawn) {
    const { name: called, mark, avatar: image } = GITHUB_AGENTS[drawn]
    return html`<span class=${`commit-avatar is-${drawn}`}>${mark ? providerIcon(mark) : image ? avatarImage(`/api/avatar/${image}`) : called[0]}</span>`
  }
  const user = appUser(login)
  const letter = (user?.name ?? user?.login ?? name ?? login ?? '').trim()[0]?.toUpperCase() ?? '?'
  return html`<span class="commit-avatar">${letter}${user ? userImage(user) : nothing}</span>`
}

// An agent the commit names by the name it gives it; a known account as the
// app shows it; anyone else by their commit name, else login.
function makerName(login, name, agent = null) {
  if (agentOf(agent) && name) return name
  if (typeof login === 'string' && (appUser(login) || accountAgent(login))) return githubUserName(login)
  return name ?? commitAuthorName(login, name) ?? login ?? ''
}

// As GitHub shows them: the avatars stacked, the author's name, and everyone
// named in the tooltip.
export function commitAuthors(login, name = null, coauthors = []) {
  const others = (Array.isArray(coauthors) ? coauthors : []).filter(other => typeof other?.name === 'string' || typeof other?.login === 'string')
    .slice(0, MAX_COAUTHORS)
  if (others.length === 0) return commitAuthor(login, name)
  const author = makerName(login, name)
  const names = others.map(other => makerName(other.login ?? null, other.name ?? null, other.agent))
  return html`<span class="app-user commit-authors" data-tooltip=${listed([author, ...names])}><span class="commit-avatars" aria-hidden="true">${[{ login, name },
    ...others].map(commitAvatar)}</span><span class="app-user-name">${author}</span><span class="sr-only"> with ${listed(names)}</span></span>`
}
