import { Buffer } from 'node:buffer'
import { randomUUID } from 'node:crypto'
import { sidOf } from './_managed-reviewers.js'
import { ask, routesOf, signIn } from './_managed-server.js'
import { insertReport } from './_managed-storage-db.js'

export const config = { sessionCookieName: 'sid', cookieSecure: false, sessionTtlMs: 600_000,
  githubClientId: 'client', githubClientSecret: 'secret', oauthCallbackUrl: 'http://localhost/api/oauth/github/callback',
  maxReportBytes: 1_000_000, maxBundleBytes: 1_000_000 }
export function memoryStore() {
  const blobs = new Map()
  return { blobs, put(id, bytes) { blobs.set(id, bytes); return Promise.resolve() },
    get(id) { return Promise.resolve(blobs.get(id) ?? null) }, delete(id) { blobs.delete(id); return Promise.resolve() } }
}
// An in-memory AvatarStore, its avatars in `map` by key.
export function avatarStore() {
  const map = new Map()
  return { map,
    put(id, contentType, bytes) { map.set(id, { contentType, bytes }); return Promise.resolve() },
    get(id) { return Promise.resolve(map.get(id) ?? null) },
    delete(id) { map.delete(id); return Promise.resolve() } }
}

// The managed server's routes, avatars kept in `avatars`: a request by
// `method` and `url`, with a `cookie`, a CSRF token and a JSON `body` where
// given; its answer's status, headers, body bytes and JSON.
export function routes(db, avatars) {
  const handler = routesOf(db, { config, avatarStore: avatars, reportStore: memoryStore(), bundleStore: memoryStore() })
  return async (method, url, { cookie, csrf, body } = {}) => {
    const { status, headers, bytes } = await ask(handler, url, { method, csrf, body, headers: cookie ? { cookie } : {} })
    return { status, headers, body: bytes, json: () => JSON.parse(bytes.toString()) }
  }
}

// The same for a `session`'s requests, its CSRF token sent with each and
// their answers' bodies as text; `beforeBody` runs once the route has begun,
// as it reads the request's body.
export function harness(db, reports = memoryStore(), bundles = memoryStore(), uploads = memoryStore()) {
  const handler = routesOf(db, { config, reportStore: reports, bundleStore: bundles, uploadStore: uploads })
  return async (path, { session, body, method = 'POST', beforeBody, headers }) => {
    const { status, headers: answered, bytes } = await ask((req, res) => handler({ ...req, async *[Symbol.asyncIterator]() { await beforeBody?.(); yield* req } }, res),
      path, { method, session, csrf: session.csrfToken, body, headers })
    return { status, headers: answered, body: bytes.toString() }
  }
}

// The first user signed in as an admin, repositories 1 and 2 connected.
export async function setup(db) {
  const session = await signIn(db, 'admin', { role: 'admin', config })
  for (const repoId of [1, 2]) {
    await db.selectRepo({ repoId, fullName: `org/repo${repoId}`, private: true,
      installationId: null, defaultBranch: 'main', htmlUrl: `https://github.com/org/repo${repoId}`, addedBy: session.userId }, Date.now())
  }
  return session
}
// The session of each login in `roles`, signed in as its role, the GitHub
// users from `first` on; its id beside it, `sid`, as the database keeps it.
export async function signInUsers(db, roles, { first = 1, tokens = null } = {}) {
  const users = {}
  for (const [n, [login, role]] of Object.entries(roles).entries()) {
    const session = await signIn(db, login, { role, tokens, githubUserId: first + n })
    users[login] = { ...session, sid: sidOf(session) }
  }
  return users
}
// User `n`, of `role`, and their session `session`, for a test that counts
// time itself, from 1: their id.
export async function enroll(db, role = null, { n = 1, expiresAt = 1000 } = {}) {
  const userId = await db.upsertUser({ githubUserId: n, login: `user${n}`, name: null, avatarUrl: null }, 1)
  if (role) await db.setUserRole(userId, role)
  await db.createSession({ id: 'session', userId, csrfToken: 'csrf', expiresAt }, 1)
  return userId
}
// The team `team` over `path` of repository 1, the session's user in it
// reading everything.
export async function joinTeam(db, { userId }, path = '') {
  await db.createTeam('team', 'Team', 1)
  await db.setTeamRepo('team', 1, path)
  await db.setTeamMember('team', userId, { dependencies: true, security: true })
}
export async function seedReport(db, store, userId, repoId = 1) {
  const id = randomUUID()
  const bytes = Buffer.from(JSON.stringify({ source: 'deepview', findings: [{ id: 'shared-finding', title: 'Finding', file: 'a.js' }] }))
  await store.put(id, bytes)
  // Read as an upload reads it (server-managed/report-opening.ts): nothing to offer.
  await insertReport(db, id, bytes, { filename: 'scan.json', uploadedBy: userId, repoId, visible: false, confirmedOffered: false })
  return id
}
export async function seedBundle(db, store, userId, repoId = 1) {
  const id = randomUUID()
  const bytes = Buffer.from('bundle contents')
  await store.put(id, bytes)
  await db.insertBundle({ id, filename: 'bundle.bin', integrity: id, kind: null, byteSize: bytes.length, uploadedBy: userId, repoId }, Date.now())
  return id
}
export const removal = { repoId: 1, fullName: 'org/repo1', acknowledge: true, deleteTriage: false }
