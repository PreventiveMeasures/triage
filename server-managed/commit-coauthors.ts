// Who made a commit beside its author: its co-authors and the agents its
// message marks.
import { agentSignals, trailerBlock } from '../common/managed/agent-tasks.ts'
import { GITHUB_AGENTS, type GithubAgentId, emailAgent, githubAgent } from '../common/managed/github-agents.ts'
import { APP_AGENTS } from './app-agents.ts'
import { type NamedAccount, commitAccount } from './github-accounts.ts'
import { nameOf } from './github-values.ts'

export const MAX_COAUTHORS = 3
// Bump when coauthorFacts' rules change, so kept history pages and squashed pull
// requests are read again. Agents' accounts, addresses and names aren't among
// them: they are applied when answered (coauthorsOf).
export const COAUTHORS_READ = 5

interface Coauthor { name: string | null; login: string | null; id: number | null; agent?: string }

// GitHub matches the trailer key regardless of case.
const COAUTHOR_TRAILER = /^co-authored-by:[ \t]*([^<\n]*?)[ \t]*<([^<>\s]+)>[ \t]*$/gimu
const CURSOR_AGENT = /https:\/\/cursor\.com\/(?:agents\?id=|background-agent\?bcId=)bc-/u
const FINGERPRINTED = APP_AGENTS.filter(agent => agent.fingerprint)

export type Maker = { name: unknown; email?: unknown; account: NamedAccount }

export const coauthorTrailers = (message: unknown) => typeof message === 'string'
  ? [...trailerBlock(message.replaceAll('\r\n', '\n')).matchAll(COAUTHOR_TRAILER)].map(([, name, email]) => ({ name: name!, email: email! })) : []

// By account, else address; by name only where GitHub names no account.
const makerAgent = ({ name, email, account }: Maker): GithubAgentId | null => githubAgent(account.login, account.id) ?? emailAgent(email)
  ?? (account.login ? null : githubAgent(null, null, typeof name === 'string' ? name : null))

// What history keeps of a commit, its message never kept: its co-authors as
// GitHub lists them (`listed`), else by its trailers, and the agents its message
// marks. Which are agents is told when answered (coauthorsOf), not kept.
export interface Named { name: string | null; email: string | null; login: string | null; id: number | null }
export const MAX_NAMED = 10
export function coauthorFacts(message: unknown, listed: Maker[] | null = null): { named: Named[]; markedBy: string[] } {
  const text = typeof message === 'string' ? message.replaceAll('\r\n', '\n') : ''
  const makers = listed ?? coauthorTrailers(text).map(({ name, email }) => ({ name, email, account: commitAccount({ email }) }))
  const signals = agentSignals([text], FINGERPRINTED)
  return {
    named: makers.slice(0, MAX_NAMED).map(({ name, email, account }) => ({ name: nameOf(name), email: nameOf(email), login: account.login, id: account.id })),
    markedBy: [...signals.claude || signals.sessions.length > 0 ? ['claude'] : [], ...signals.tasks.length > 0 || signals.codex ? ['codex'] : [],
      ...CURSOR_AGENT.test(text) ? ['cursor'] : [], ...signals.agents],
  }
}

// `named` and `markedBy` (coauthorFacts) are absent from pages kept before.
export interface CommitFacts { authorName: string | null; authorEmail?: string | null; authorLogin: string | null; authorId?: number | null; named?: Named[]
  markedBy?: string[] }

// Co-authors, then marking agents, each once and none the author: two are one
// by the first of agent, login, address and name both have, so two people of
// one name with accounts or addresses of their own are two.
export function coauthorsOf({ authorName, authorEmail = null, authorLogin, authorId = null, named = [], markedBy = [] }: CommitFacts): Coauthor[] {
  type Identity = { agent: string | null; login: string | null; email: string | null; name: string | null }
  const identity = (agent: string | null, login: string | null, name: string | null, email: unknown = null): Identity => ({ agent, login: login?.toLowerCase() ?? null,
    email: typeof email === 'string' && email.trim() ? email.trim().toLowerCase() : null, name: name?.toLowerCase() ?? null })
  const same = (a: Identity, b: Identity) => a.agent && b.agent ? a.agent === b.agent : a.login && b.login ? a.login === b.login
    : a.email && b.email ? a.email === b.email : a.name !== null && a.name === b.name
  const author: Maker = { name: authorName, email: authorEmail, account: { login: authorLogin, id: authorId } }
  const seen = [identity(makerAgent(author), authorLogin, nameOf(authorName), authorEmail)]
  const coauthors: Coauthor[] = []
  const add = (coauthor: Coauthor, email: unknown = null) => {
    const who = identity(coauthor.agent ?? null, coauthor.login, coauthor.name, email)
    if (seen.some(other => same(other, who)) || coauthors.length >= MAX_COAUTHORS || (!coauthor.login && !coauthor.name && !coauthor.agent)) return
    seen.push(who)
    coauthors.push(coauthor)
  }
  for (const { name, email, ...account } of named) {
    const agent = makerAgent({ name, email, account })
    // An agent known by its address where GitHub names someone else's
    // account for it (Codex's), as itself, not that account.
    const { login, id } = agent && account.login && githubAgent(account.login, account.id) !== agent ? { login: null, id: null } : account
    add({ name, login, id, ...agent ? { agent } : {} }, email)
  }
  for (const agent of markedBy) if (Object.hasOwn(GITHUB_AGENTS, agent)) add({ name: GITHUB_AGENTS[agent as GithubAgentId].name, login: null, id: null, agent })
  return coauthors
}
