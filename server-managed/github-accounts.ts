import { githubGraphql, notFound } from './github-graphql.ts'
import { LOGIN, isId } from './github-values.ts'

export interface NamedAccount { login: string | null; id: number | null }
export function accountOf(account: { login?: unknown; id?: unknown } | null | undefined): NamedAccount {
  const login = typeof account?.login === 'string' && LOGIN.test(account.login) ? account.login : null
  const id = account?.id
  return { login, id: login && isId(id) ? id : null }
}

// A GraphQL actor's login and numeric id, a user's or a GitHub App bot's.
export const ACTOR = 'login ... on User { databaseId } ... on Bot { databaseId }'
export type GraphAccount = { login?: unknown; databaseId?: unknown } | null | undefined
export const actorOf = (actor: GraphAccount) => accountOf({ login: actor?.login, id: actor?.databaseId })

// The user GitHub knows the author's address for; else, as GitHub's REST API
// does, the account of a `<id>+<login>@users.noreply.github.com` address, as a
// GitHub App bot's is (GraphQL's `user` is never a bot).
const NOREPLY = /^([1-9]\d{0,11})\+([^@]+)@users\.noreply\.github\.com$/iu
export type GraphActor = { email?: unknown; user?: GraphAccount | null }
export function commitAccount(author: GraphActor | null | undefined): NamedAccount {
  const user = actorOf(author?.user)
  const noreply = user.id === null && typeof author?.email === 'string' ? NOREPLY.exec(author.email) : null
  return noreply ? accountOf({ login: noreply[2], id: Number(noreply[1]) }) : user
}

// GitHub's older no-reply address names no id: GitHub links its commits to the
// account of its login, but its GraphQL API names no user for it.
const NOREPLY_LOGIN = /^([A-Za-z\d][A-Za-z\d-]{0,38})@users\.noreply\.github\.com$/iu
const MAX_NOREPLY_LOGINS = 100

// Sets `user` on actors with such an address, looking up to MAX_NOREPLY_LOGINS
// logins in one query.
export async function linkNoreplyUsers(actors: (GraphActor | null | undefined)[], token: string, fetchImpl: typeof fetch): Promise<void> {
  const unnamed = actors.flatMap(actor => {
    const login = actor && !actor.user && typeof actor.email === 'string' ? NOREPLY_LOGIN.exec(actor.email)?.[1]?.toLowerCase() : undefined
    return login ? [{ actor: actor!, login }] : []
  })
  const logins = [...new Set(unnamed.map(({ login }) => login))].slice(0, MAX_NOREPLY_LOGINS)
  if (logins.length === 0) return
  const query = `query(${logins.map((_, at) => `$l${at}: String!`).join(', ')}) { ${logins.map((_, at) => `u${at}: user(login: $l${at}) { login databaseId }`).join(' ')} }`
  const data = await githubGraphql(query, Object.fromEntries(logins.map((login, at) => [`l${at}`, login])), token, fetchImpl,
    notFound) as Record<string, GraphAccount> | null
  const users = new Map(logins.map((login, at) => [login, data?.[`u${at}`] ?? null]))
  for (const { actor, login } of unnamed) actor.user = users.get(login) ?? null
}
