// A connected repository as its readers ask of it, by the routes under
// /api/admin/repositories/.
import { syncBuiltinESMExports } from 'node:module'
import { createSession } from '../server-managed/session.ts'
import { config as sessionConfig, userTokens } from './_managed-repository.js'
import { turns } from './_managed-repository-graphql.js'
import { ask, connectRepo, openDb, routesOf, signIn } from './_managed-server.js'

export const MINUTE = 60_000

// Requests of `route`, by a user of `role` with GitHub `tokens`, signed in as
// long as tests move on, whose team's grant reaches `path` and sees what `sees`
// says, to a server, `serverless` or not, given `deps` besides. A request's
// `path` names another route, its `as` another's session, its `by` asks another
// instance: `instance` makes one over the same database, or `over` another, by
// `create` of its own copy of http.ts. `another` signs in another admin, with a
// GitHub token of their own. `repos` tells the team's repositories as a reader's
// catalog lists them; `settled` waits for what was read behind the answers so
// far, and behind that; `done` is a request, and that waited for.
export async function repositoryRoute(t, route, { role = 'admin', tokens = null, path: grant = 'src/allowed', sees, serverless = false, ...deps } = {}) {
  const config = { ...sessionConfig, sessionTtlMs: 60 * 24 * 60 * MINUTE, serverless }, db = openDb(t)
  const session = await signIn(db, 'reader', { role, tokens, config })
  await connectRepo(db, { path: grant, member: session, sees })
  const tracked = []
  const instance = (create, over = db) => routesOf(over, { create, config, track(work) { tracked.push(work) }, ...deps })
  const handler = instance()
  const request = (query, { method, path = route, as = session, by = handler } = {}) =>
    ask(by, `/api/admin/repositories/${path}?${new URLSearchParams(query)}`, { method, session: as })
  const settled = async () => { while (tracked.length > 0) await Promise.all(tracked.splice(0)) }
  return Object.assign(request, {
    db, instance, settled,
    done: async (...asking) => { const answer = await request(...asking); await settled(); return answer },
    another: () => signIn(db, 'other', { role: 'admin', tokens: { ...userTokens, accessToken: 'other-token' }, githubUserId: 2, config }),
    repos: async (as = session) => (await ask(handler, '/api/teams', { session: as })).body.teams[0].repos,
  })
}

// The date, `now` till moved on by what this returns, by so many milliseconds:
// it tells the date it then is.
export function mockClock(t, now = Date.now(), apis = ['Date']) {
  t.mock.timers.reset()
  t.mock.timers.enable({ apis, now })
  return ms => { t.mock.timers.setTime(Date.now() + ms); return Date.now() }
}

// The same, and how long the server waits, moved on by `t.mock.timers.tick`
// alone: it imports its waits from node:timers/promises by name.
export function mockWaits(t, now) {
  const later = mockClock(t, now, ['Date', 'setTimeout'])
  syncBuiltinESMExports()
  t.after(() => {
    t.mock.timers.reset()
    syncBuiltinESMExports()
  })
  return later
}

// What one who may not read is told; and what `asks` of `request`, each a query
// and its options, answer another admin, who may read nothing by when what they
// wait for `ends`.
export const FORBIDDEN = { status: 403, body: { error: 'forbidden' } }
export async function deniedMeanwhile(request, asks, ends) {
  const reader = await request.another()
  const waiting = asks.map(([query, options]) => request(query, { ...options, as: reader }))
  await turns()
  await request.db.setUserRole(reader.userId, 'none')
  ends()
  return Promise.all(waiting)
}

// Another user of the app, who reads, by their account on GitHub: their session.
export async function appUser(db, githubUserId, login, name) {
  const session = await createSession(sessionConfig, db, { githubUserId, login, name, avatarUrl: null }, Date.now())
  await db.setUserRole(session.userId, 'view')
  return session
}
