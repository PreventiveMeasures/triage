// A connected repository as its readers ask of it, by the routes under
// /api/admin/repositories/.
import { syncBuiltinESMExports } from 'node:module'
import { setImmediate } from 'node:timers/promises'
import { createSession } from '../server-managed/session.ts'
import { config as sessionConfig } from './_managed-repository.js'
import { ask, connectRepo, openDb, routesOf, signIn } from './_managed-server.js'

// Requests of `route`, by a user of `role` with GitHub `tokens`, whose team's
// grant reaches `path` and sees what `sees` says, to a server given `deps`
// besides. A request's `path` names another route, its `as` another's session,
// its `by` asks another instance: `instance` makes one over the same database,
// or `over` another, by `create` of its own copy of http.ts. `repos` tells the
// team's repositories as a reader's catalog lists them; `settled` waits for
// what was read behind the answers so far, and behind that.
export async function repositoryRoute(t, route, { role = 'admin', tokens = null, path: grant = 'src/allowed', sees, config = sessionConfig, ...deps } = {}) {
  const db = openDb(t)
  const session = await signIn(db, 'reader', { role, tokens, config })
  await connectRepo(db, { path: grant, member: session, sees })
  const tracked = []
  const instance = (create, over = db) => routesOf(over, { create, config, track(work) { tracked.push(work) }, ...deps })
  const handler = instance()
  return Object.assign((query, { method, path = route, as = session, by = handler } = {}) =>
    ask(by, `/api/admin/repositories/${path}?${new URLSearchParams(query)}`, { method, session: as }), {
    db, instance,
    repos: async (as = session) => (await ask(handler, '/api/teams', { session: as })).body.teams[0].repos,
    settled: async () => { while (tracked.length > 0) await Promise.all(tracked.splice(0)) },
  })
}

// The date, `now` as `t` starts, and how long the server waits moved on by
// `t.mock.timers` alone: it imports its waits from node:timers/promises by name.
export function mockWaits(t, now) {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now })
  syncBuiltinESMExports()
  t.after(() => {
    t.mock.timers.reset()
    syncBuiltinESMExports()
  })
}

// What `queries` of `request` answer an admin, `reader`, who may read nothing
// by when what they wait for `ends`.
export async function deniedMeanwhile(request, reader, queries, ends) {
  await request.db.setUserRole(reader.userId, 'admin')
  const waiting = queries.map(query => request(query, { as: reader }))
  for (let turn = 0; turn < 50; turn++) await setImmediate()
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
