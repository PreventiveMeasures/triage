// Agents by their GitHub accounts (ids where known: a login can be several
// accounts', as Copilot's is), the names their commits carry where GitHub names
// no account, and the addresses they co-author by (Codex and Cursor commit as their user).
// `prefix` and `fingerprint` tell an app agent's branches and pull requests.
export interface GithubAgentAccount { id?: number; logins: readonly string[] }
export interface GithubAgent { name: string; mark?: 'anthropic' | 'openai' | 'github-copilot'; avatar?: string; accounts: readonly GithubAgentAccount[]; names: readonly string[]
  emails?: readonly string[]; prefix?: string; fingerprint?: string }

export const GITHUB_AGENTS = {
  claude: { name: 'Claude', mark: 'anthropic', accounts: [{ id: 81847, logins: ['claude'] }, { logins: ['claude[bot]'] }], names: ['Claude'], emails: ['noreply@anthropic.com'] },
  codex: { name: 'Codex', mark: 'openai', accounts: [{ id: 199175422, logins: ['chatgpt-codex-connector', 'chatgpt-codex-connector[bot]'] }], names: ['Codex'],
    emails: ['codex@openai.com'] },
  neo: { name: 'Neo', avatar: 'app-3115942', accounts: [{ id: 274065190, logins: [] }, { id: 268952163, logins: [] }], names: [], prefix: 'neo/',
    fingerprint: '🤖 Generated with [Neo](' },
  copilot: { name: 'Copilot', mark: 'github-copilot', accounts: [{ id: 198982749, logins: ['Copilot', 'copilot-swe-agent'] },
    { id: 175728472, logins: ['Copilot', 'copilot-pull-request-reviewer', 'copilot-pull-request-reviewer[bot]'] }], names: ['Copilot'], prefix: 'copilot/' },
  dependabot: { name: 'Dependabot', avatar: 'app-29110', accounts: [{ id: 49699333, logins: ['dependabot', 'dependabot[bot]'] }], names: ['dependabot[bot]'],
    prefix: 'dependabot/' },
  actions: { name: 'GitHub Actions', avatar: 'app-15368', accounts: [{ id: 41898282, logins: ['github-actions', 'github-actions[bot]'] }],
    names: ['github-actions[bot]', 'github-actions', 'GitHub Action'] },
  cursor: { name: 'Cursor', accounts: [], names: ['Cursor Agent'], emails: ['cursoragent@cursor.com'] },
} as const satisfies Record<string, GithubAgent>
export type GithubAgentId = keyof typeof GITHUB_AGENTS

const agents = Object.entries(GITHUB_AGENTS) as [GithubAgentId, GithubAgent][]
// Each login's agent, and the ids of the accounts it names, undefined for
// one whose id the app doesn't know.
const byLogin = new Map<string, { agent: GithubAgentId; ids: (number | undefined)[] }>()
for (const [agent, { accounts }] of agents) {
  for (const { id, logins } of accounts) {
    for (const login of logins) byLogin.set(login.toLowerCase(), { agent, ids: [...byLogin.get(login.toLowerCase())?.ids ?? [], id] })
  }
}
// The accounts known by their ids alone, no login of theirs: each its agent.
const byId = new Map(agents.flatMap(([agent, { accounts }]) => accounts.flatMap(({ id, logins }) => id !== undefined && logins.length === 0 ? [[id, agent] as const] : [])))
const byName = new Map(agents.flatMap(([agent, { names }]) => names.map(name => [name.toLowerCase(), agent] as const)))
const byEmail = new Map(agents.flatMap(([agent, { emails = [] }]) => emails.map(email => [email, agent] as const)))

// The agent whose address `email` is, GitHub matching addresses regardless of
// case; null for anyone else's.
export const emailAgent = (email: unknown): GithubAgentId | null => typeof email === 'string' ? byEmail.get(email.trim().toLowerCase()) ?? null : null

// The agent an author is: by login (case aside), its id the agent's where both
// are known, as another account can share the login; by id alone where that is
// how it is known; else by the name their commits carry. Null for anyone else.
export function githubAgent(login: string | null, account: number | null = null, name: string | null = null): GithubAgentId | null {
  if (typeof login !== 'string') return typeof name === 'string' ? byName.get(name.trim().toLowerCase()) ?? null : null
  const known = byLogin.get(login.toLowerCase())
  if (known && (account === null || known.ids.includes(undefined) || known.ids.includes(account))) return known.agent
  return account === null ? null : byId.get(account) ?? null
}

// Whether the accounts `ids` a login is named by are all one agent's, as
// Copilot's coding agent's and its code review's, both named Copilot, are:
// the login is that agent's whichever it is, rather than no one's.
export function oneAgent(login: string, ids: Iterable<number>): boolean {
  const theirs = new Set([...ids].map(id => githubAgent(login, id)))
  return theirs.size === 1 && !theirs.has(null)
}

// Persons' accounts agents work as: the pull requests they open and commits they
// push directly count as agents', the rest of what they do as theirs.
export const AGENT_OPERATED = [{ id: 188797125, logins: ['ChristopherTuring'] }] as const satisfies readonly GithubAgentAccount[]

// By id where GitHub gives it, whatever it is renamed to, else by login.
export const agentOperated = (login: string | null, id: number | null = null): boolean => AGENT_OPERATED.some(account => id === null
  ? typeof login === 'string' && account.logins.some(name => name.toLowerCase() === login.toLowerCase()) : account.id === id)
