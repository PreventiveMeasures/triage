// The app's users and agents for the GitHub accounts a repository answer names,
// by numeric id where named, else by login. Resolved as each answer is sent and
// only for the accounts it names: a reader is never sent a list of users.
import { type GithubAgentId, githubAgent } from '../common/managed/github-agents.ts'
import { namedAccounts } from '../common/managed/github-logins.ts'
import type { ManagedDb } from './db.ts'
import type { AppUser, GithubAccount } from './github-links.ts'

// An agent, as the app draws it (GITHUB_AGENTS).
export interface AppAgentUser { agent: GithubAgentId }

async function usersOf(db: ManagedDb, named: GithubAccount[]): Promise<Record<string, AppUser | AppAgentUser>> {
  const accounts: GithubAccount[] = [], agents: Record<string, AppAgentUser> = {}
  for (const account of named) {
    const agent = githubAgent(account.login, account.githubId)
    if (agent) agents[account.login] = { agent }
    else accounts.push(account)
  }
  return { ...accounts.length > 0 ? await db.listUsersByAccount(accounts) : {}, ...agents }
}

// For answers naming accounts by login alone under keys of their own (a
// Dependabot alert's dismisser, repository-risk.ts).
export const appUsersOf = (db: ManagedDb, logins: Iterable<string>) => usersOf(db, [...new Set(logins)].map(login => ({ login, githubId: null })))

export async function* withLineUsers<T extends object>(db: ManagedDb, lines: AsyncIterable<T>, loginsOf: (line: T) => string[]): AsyncGenerator<T | (T & { users: Record<string, AppUser | AppAgentUser> })> {
  for await (const line of lines) {
    const logins = loginsOf(line)
    yield logins.length > 0 ? { ...line, users: await appUsersOf(db, logins) } : line
  }
}

// A new object, so a kept answer is left as it was. A login named by more than
// one account is no one's.
export async function withAppUsers<T extends object>(db: ManagedDb, answer: T): Promise<T & { users: Record<string, AppUser | AppAgentUser> }> {
  const named = [...namedAccounts(answer)].flatMap(([login, githubId]) => githubId === 'ambiguous' ? [] : [{ login, githubId }])
  return { ...answer, users: await usersOf(db, named) }
}
