// A managed server without a socket: its database, those signed in to it, the
// repository they read, its routes, and requests to them.
import { Buffer } from 'node:buffer'
import { once } from 'node:events'
import { Writable } from 'node:stream'
import { openSqliteManagedDb } from '../server-managed/db.ts'
import { createManagedRequestHandler } from '../server-managed/http.ts'
import { createSession } from '../server-managed/session.ts'
import { repo as orgRepo, config as sessionConfig } from './_managed-repository.js'

// A database in memory, closed as the test ends.
export function openDb(t, options) {
  const db = openSqliteManagedDb(':memory:', options)
  t.after(() => db.close())
  return db
}

// A session's Cookie header: its Set-Cookie without the attributes.
export const cookieOf = session => session.setCookie.split(';', 1)[0]

// `login` signed in, by default the first user, with `role` and GitHub
// `tokens` where given: their session.
export async function signIn(db, login, { role = null, tokens = null, githubUserId = 1, config = sessionConfig, now = Date.now() } = {}) {
  const session = await createSession(config, db, { githubUserId, login, name: null, avatarUrl: null }, now)
  if (role) await db.setUserRole(session.userId, role)
  if (tokens) await db.setUserTokens(session.userId, tokens)
  return session
}

// `repo` connected, `path` of it given to the team `team`, which `member`
// (a session, or none) is in, reading what `sees` says besides.
export async function connectRepo(db, { repo = orgRepo, path = '', member = null, sees = { dependencies: true, security: true } } = {}) {
  await db.selectRepo(repo, Date.now())
  await db.createTeam('team', 'Team', Date.now())
  await db.setTeamRepo('team', repo.repoId, path)
  if (member) await db.setTeamMember('team', member.userId, sees)
}

// The routes over `db`, any origin allowed, with `deps` in place of or
// besides what they are given here, made by `create` of another copy of
// http.ts where given.
export const routesOf = (db, { create = createManagedRequestHandler, ...deps } = {}) => create({ config: sessionConfig, db, originGate: { isOriginAllowed: () => true },
  isShuttingDown: () => false, track() {}, ...deps })

class Answer extends Writable {
  status = 0
  headers = {}
  headersSent = false
  chunks = []
  writeHead(status, headers = {}) {
    Object.assign(this, { status, headers, headersSent: true })
    return this
  }
  setTimeout() { return this }
  _write(chunk, _encoding, done) { this.chunks.push(chunk); done() }
}

// What `handler` answers a request with: its status and its `body`, parsed
// where it is JSON, else as text; its `headers` and `bytes` too, though not
// among what a test comparing the answer whole compares. `session` is whose
// it is, its CSRF token sent with any method but GET and HEAD unless `csrf`
// says; a `body` not yet bytes or text is sent as JSON.
export async function ask(handler, url, { method = 'GET', session = null, csrf = ['GET', 'HEAD'].includes(method) ? null : session?.csrfToken, body, headers = {} } = {}) {
  const res = new Answer()
  await handler({ method, url,
    headers: { ...session ? { cookie: cookieOf(session) } : {}, ...csrf ? { 'x-csrf-token': csrf } : {}, ...headers },
    async *[Symbol.asyncIterator]() { if (body !== undefined) yield Buffer.from(typeof body === 'string' || Buffer.isBuffer(body) ? body : JSON.stringify(body)) },
  }, res)
  if (res.writableEnded && !res.writableFinished) await once(res, 'finish')
  const bytes = Buffer.concat(res.chunks)
  const json = res.headers['content-type'] === 'application/json' && !res.headers['content-encoding'] && bytes.length > 0
  return Object.defineProperties({ status: res.status, body: json ? JSON.parse(bytes) : bytes.toString() }, { headers: { value: res.headers }, bytes: { value: bytes } })
}
