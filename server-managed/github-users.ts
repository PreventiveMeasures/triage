// The app's users and agents for the GitHub accounts a repository answer names,
// by numeric id where named, else by login. Resolved as each answer is sent and
// only for the accounts it names: a reader is never sent a list of users.
import { type GithubAgentId, githubAgent } from '../common/managed/github-agents.ts'
import { namedAccounts } from '../common/managed/github-logins.ts'
import type { ManagedDb } from './db.ts'
import type { AppUser } from './github-links.ts'

// An agent, as the app draws it (GITHUB_AGENTS).
export interface AppAgentUser { agent: GithubAgentId }

// For answers naming accounts by login alone under keys of their own (a
// Dependabot alert's dismisser, repository-risk.ts).
export async function appUsersOf(db: ManagedDb, logins: Iterable<string>): Promise<Record<string, AppUser | AppAgentUser>> {
  const accounts: { login: string; githubId: null }[] = [], agents: Record<string, AppAgentUser> = {}
  for (const login of new Set(logins)) {
    const agent = githubAgent(login, null)
    if (agent) agents[login] = { agent }
    else accounts.push({ login, githubId: null })
  }
  return { ...accounts.length > 0 ? await db.listUsersByAccount(accounts) : {}, ...agents }
}

export async function* withLineUsers<T extends object>(db: ManagedDb, lines: AsyncIterable<T>, loginsOf: (line: T) => string[]): AsyncGenerator<T | (T & { users: Record<string, AppUser | AppAgentUser> })> {
  for await (const line of lines) {
    const logins = loginsOf(line)
    yield logins.length > 0 ? { ...line, users: await appUsersOf(db, logins) } : line
  }
}

// A new object, so a kept answer is left as it was. A login named by more than
// one account is no one's.
export async function withAppUsers<T extends object>(db: ManagedDb, answer: T): Promise<T & { users: Record<string, AppUser | AppAgentUser> }> {
  const agents: Record<string, AppAgentUser> = {}
  const accounts = [...namedAccounts(answer)].flatMap(([login, githubId]) => {
    if (githubId === 'ambiguous') return []
    const agent = githubAgent(login, githubId)
    if (agent) agents[login] = { agent }
    return agent ? [] : [{ login, githubId }]
  })
  return { ...answer, users: { ...await db.listUsersByAccount(accounts), ...agents } }
}
