// GitHub's GraphQL API as the server asks it of a repository, and what it
// keeps of the pull requests read.
import { setImmediate } from 'node:timers/promises'
import { AGENTS_READ_VERSION } from '../server-managed/repository-agents.ts'
import { PULLS_READ_VERSION } from '../server-managed/repository-pulls.ts'
import { PULSE_YEAR_VERSION } from '../server-managed/repository-pulse.ts'
import { mockGithub } from './_managed-repository.js'

// GitHub, its GraphQL API answering a query what `graphql` makes of its body:
// the queries asked, each with whose token (`auth`).
export function mockGraphql(t, graphql) {
  const asked = []
  mockGithub(t, ({ pathname }, options, body) => {
    if (pathname !== '/graphql') return null
    asked.push({ ...body, auth: options.headers?.authorization ?? null })
    return graphql(body)
  })
  return asked
}

// So many turns of the event loop, by default more than the server takes over
// what waits on nothing but itself.
export const turns = async (count = 50) => { for (let turn = 0; turn < count; turn++) await setImmediate() }

// GitHub's answer to a query it stops past its time; and to one of a reader it
// has wait so many `seconds`.
export const TIMED_OUT = { data: null, errors: [{ message: 'Something went wrong while executing your query. This may be the result of a timeout, or it could be a GitHub bug.' }] }
export const rateLimited = seconds => Response.json({ message: 'You have exceeded a secondary rate limit' }, { status: 403, headers: { 'retry-after': String(seconds) } })

// GitHub's answers from now on: to a GraphQL query, the Response `instead` makes
// of its body; where it makes none, once it has, as before (`answer`).
export function answerInstead(t, instead) {
  const answer = globalThis.fetch
  return t.mock.method(globalThis, 'fetch', async (input, options = {}) =>
    (options.body ? await instead(JSON.parse(options.body), () => answer(input, options)) : null) ?? answer(input, options))
}

// GitHub's answers from now on to the queries `picked` by their bodies, held till
// what this returns is called, or `t` ends, for no test after to wait on them;
// `held`, those bodies. holdGraphql's are all but a repository's stamp.
export function holdQueries(t, picked) {
  const { promise, resolve } = Promise.withResolvers(), held = []
  t.after(() => { resolve() })
  answerInstead(t, body => {
    if (!picked(body)) return null
    held.push(body)
    return promise
  })
  return Object.assign(resolve, { held })
}
export const STAMP = 'pushedAt'
export const holdGraphql = t => holdQueries(t, ({ query }) => !query.includes(STAMP))

// A query asks of many things at once, by variables of a letter and a number
// (`o0`, `o1`, …): what those of `letter` name, and `answer` to each, given
// its number too, by `alias` and that number.
const numbered = (variables, letter) => Object.entries(variables).filter(([name]) => name[0] === letter && /^\d+$/u.test(name.slice(1)))
export const askedOf = (variables, letter = 'o') => numbered(variables, letter).map(([, value]) => value)
export const answerEach = (variables, alias, answer, letter = 'o') => Object.fromEntries(numbered(variables, letter).map(([name, value]) => [alias + name.slice(1), answer(value, name.slice(1))]))

// The answer to a repository's change stamp (repository-stamp.ts).
export const stampAnswer = (more = {}) => ({ data: { repository: { pushedAt: '2026-10-19T00:00:00Z', defaultBranchRef: { name: 'main' }, heads: { totalCount: 3 }, tags: { totalCount: 1 },
  pullRequests: { totalCount: 5, nodes: [{ updatedAt: '2026-10-18T00:00:00Z' }] }, issues: { totalCount: 0, nodes: [] }, ...more } } })

// What a query of its branches reads, and what one of its default branch's head
// alone does.
export const BRANCHES = 'branches: refs', HEAD = 'defaultBranchRef { target { oid } }'
// The answer to a read of its branches, all on a page: `main`, its default, at
// `tip`, and `others`, each `[name, tip]`; to one of that head too, and to one of
// its open pull requests, none.
export const headsAnswer = (tip, others = [], committedDate = '2026-10-15T00:00:00Z') => {
  const nodes = [['main', tip], ...others].map(([name, oid]) => ({ name, target: { oid, committedDate } }))
  return { data: { repository: { defaultBranchRef: nodes[0], branches: { pageInfo: { hasNextPage: false, endCursor: null }, nodes }, tags: { nodes: [] }, pullRequests: { nodes: [] } } } }
}

// `pulls`, the most recently updated first, listed as many a page as asked
// from the cursor asked (a position here); any other query `other` answers.
export const PULLS_LISTED = 'pullRequests(first: $first, after: $after'
export const pullPages = (pulls, other) => body => {
  if (!body.query.includes(PULLS_LISTED)) return other(body)
  const [from, size] = [Number(body.variables.after ?? 0), body.variables.first]
  return { data: { repository: { pullRequests: { pageInfo: { hasNextPage: from + size < pulls.length, endCursor: String(from + size) }, nodes: pulls.slice(from, from + size) } } } }
}

// What a query of where a page starts alone reads, asked ahead of that page
// (list-pages.ts).
export const STARTS = 'nodes { number updatedAt }'

// What marks agents' work, none of it but what `more` says.
export const signals = (more = {}) => ({ sessions: [], tasks: [], claude: false, codex: false, agents: [], ...more })

// The key repository 1's pull requests are kept by (pullListStore), for the
// Agents tab and the Pulse; and one of them, merged.
export const PULLS_KEPT = `1\0${PULLS_READ_VERSION}\0${AGENTS_READ_VERSION}\0${PULSE_YEAR_VERSION}`
export const keptPull = (number, updatedAt, more = {}) => ({ number, title: `Pull ${number}`, state: 'merged', draft: false, author: null, authorId: null, createdAt: null, updatedAt,
  head: null, fork: null, additions: 0, deletions: 0, commits: 1, closes: [], signals: signals(), ...more })
