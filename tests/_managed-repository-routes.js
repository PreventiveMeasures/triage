// A connected repository as its readers ask of it, by the routes under
// /api/admin/repositories/.
import { createSession } from '../server-managed/session.ts'
import { config as sessionConfig } from './_managed-repository.js'
import { ask, connectRepo, openDb, routesOf, signIn } from './_managed-server.js'

// Requests of `route`, by a user of `role` with GitHub `tokens`, whose team's
// grant reaches `path` and sees what `sees` says, to a server given `deps`
// besides. A request's `path` names another route, its `as` another's session.
// `repos` tells the team's repositories as a reader's catalog lists them;
// `settled` waits for what was read behind the answers so far.
export async function repositoryRoute(t, route, { role = 'admin', tokens = null, path: grant = 'src/allowed', sees, config = sessionConfig, ...deps } = {}) {
  const db = openDb(t)
  const session = await signIn(db, 'reader', { role, tokens, config })
  await connectRepo(db, { path: grant, member: session, sees })
  const tracked = []
  const handler = routesOf(db, { config, track(work) { tracked.push(work) }, ...deps })
  return Object.assign((query, { method, path = route, as = session } = {}) =>
    ask(handler, `/api/admin/repositories/${path}?${new URLSearchParams(query)}`, { method, session: as }), {
    db,
    repos: async (as = session) => (await ask(handler, '/api/teams', { session: as })).body.teams[0].repos,
    settled: () => Promise.all(tracked.splice(0)),
  })
}

// Another user of the app, who reads, by their account on GitHub: their session.
export async function appUser(db, githubUserId, login, name) {
  const session = await createSession(sessionConfig, db, { githubUserId, login, name, avatarUrl: null }, Date.now())
  await db.setUserRole(session.userId, 'view')
  return session
}
