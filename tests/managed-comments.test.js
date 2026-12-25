import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'
import { openSqliteManagedDb } from '../server-managed/db.ts'
import { createManagedRequestHandler } from '../server-managed/http.ts'
import { createSession } from '../server-managed/session.ts'
import { MAX_COMMENT_TEXT } from '../common/managed/comments.ts'
import { at } from './_managed-annotation-keys.js'

const identity = (githubUserId, login) => ({ githubUserId, login, name: null, avatarUrl: null })
const config = {
  port: 8765, host: '127.0.0.1', dbPath: ':memory:', debug: false,
  githubClientId: 'test', githubClientSecret: 'test', oauthCallbackUrl: 'http://127.0.0.1:8765/api/oauth/github/callback',
  cookieSecure: false, sessionCookieName: 'comments-test', sessionTtlMs: 3_600_000,
  maxReportBytes: 10_485_760, maxBundleBytes: 104_857_600,
}

test('legacy text migrates once without guessing authors; comments survive triage changes and restarts', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'managed-comments-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const path = join(dir, 'managed.sqlite')
  let db = openSqliteManagedDb(path)
  const alice = await db.upsertUser(identity(1, 'alice'), 10)
  await db.setTriage('f', { comment: 'Legacy note', color: 'red' }, alice, 'alice', 20)
  await db.close()
  db = openSqliteManagedDb(path)
  const [legacy] = await db.listComments(['f'])
  assert.equal(legacy.body, 'Legacy note')
  assert.equal(legacy.authorId, null, 'last triage writer is not proof of comment authorship')
  assert.equal(legacy.authorLogin, null)
  assert.equal((await db.listTriage(['f']))[0].comment, null)
  assert.equal((await db.listTriage(['f']))[0].color, 'red')
  assert.equal((await db.listTriageHistory('f', 10))[0].comment, 'Legacy note', 'existing audit history stays intact')
  assert.equal(await db.editComment(legacy.id, alice, 'alice', 'claim ownership', 1, 'r', 30), 'forbidden')
  const added = await db.createComment({ findingId: 'f', body: 'New note', authorId: alice, authorLogin: 'alice' }, 30)
  await db.setTriage('f', null, alice, 'alice', 40)
  assert.equal((await db.listComments(['f'])).length, 2, 'clearing triage does not clear comments')
  await db.close()
  db = openSqliteManagedDb(path)
  assert.deepEqual((await db.listComments(['f'])).map(comment => comment.id), [legacy.id, added.id])
  await db.upsertUser(identity(1, 'renamed'), 50)
  assert.equal((await db.getComment(added.id)).authorLogin, 'renamed')
  await db.close()
  const sql = new DatabaseSync(path)
  sql.exec('PRAGMA foreign_keys=ON')
  sql.prepare('DELETE FROM managed_user WHERE id = ?').run(alice)
  sql.close()
  db = openSqliteManagedDb(path)
  t.after(() => db.close())
  assert.equal((await db.getComment(added.id)).authorId, null)
  assert.equal((await db.getComment(added.id)).authorLogin, 'alice', 'deleted users retain a durable author label')
})

test('a comment tells its author by the name they chose, as it is now, beside their login', async t => {
  const db = openSqliteManagedDb(':memory:')
  t.after(() => db.close())
  const alice = await db.upsertUser({ ...identity(1, 'alice'), name: 'Alice Example' }, 10)
  const bob = await db.upsertUser(identity(2, 'bob'), 10)
  const named = await db.createComment({ findingId: 'f', body: 'Named', authorId: alice, authorLogin: 'alice' }, 20)
  const unnamed = await db.createComment({ findingId: 'f', body: 'Unnamed', authorId: bob, authorLogin: 'bob' }, 21)
  const imported = await db.createComment({ findingId: 'f', body: 'Imported', authorId: null, authorLogin: null }, 22)
  assert.deepEqual([named, unnamed, imported].map(comment => [comment.authorLogin, comment.authorName]), [['alice', 'Alice Example'], ['bob', null], [null, null]])
  assert.deepEqual(await db.listComments(['f']), [named, unnamed, imported])
  assert.deepEqual((await db.getAnnotations(['f'], [])).comments, structuredClone([named, unnamed, imported]), 'a team\'s annotations read them alike')
  await db.upsertUser({ ...identity(1, 'alice'), name: 'Alice Renamed' }, 30)
  assert.equal((await db.getComment(named.id)).authorName, 'Alice Renamed')
  assert.equal((await db.editComment(named.id, alice, 'alice', 'Edited', 1, 'r', 40)).authorName, 'Alice Renamed')
  assert.deepEqual((await db.getAnnotations(['f'], [])).comments.map(comment => comment.authorName), ['Alice Renamed', null, null])
})

test('migration preserves comments written by a legacy server after an earlier migration', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'managed-comments-rollback-'))
  const path = join(dir, 'managed.sqlite')
  let db = openSqliteManagedDb(path)
  t.after(async () => { await db?.close(); await rm(dir, { recursive: true, force: true }) })
  const alice = await db.upsertUser(identity(1, 'alice'), 10)
  const attributed = await db.createComment({ findingId: 'f', body: 'Attributed note', authorId: alice, authorLogin: 'alice' }, 20)
  await db.setTriage('f', { comment: 'Written after rollback', color: 'red' }, alice, 'alice', 30)
  await db.close()
  db = null
  // Model a DB already migrated by the initial deterministic-ID migration.
  const sql = new DatabaseSync(path)
  sql.prepare(`INSERT INTO managed_finding_comment (id, finding_id, body, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?)`).run('legacy:f', 'f', 'Previously migrated note', 15, 15)
  sql.close()

  db = openSqliteManagedDb(path)
  const first = await db.listComments(['f'])
  assert.deepEqual(first.map(comment => comment.body), ['Previously migrated note', 'Attributed note', 'Written after rollback'])
  assert.equal(first[0].id, 'legacy:f', 'preserve existing migrated records')
  assert.deepEqual(first[1], attributed, 'preserve attributed records')
  assert.equal(first[2].authorId, null)
  assert.equal(first[2].authorLogin, null)
  assert.equal(first[2].createdAt, 30)
  assert.equal((await db.listTriage(['f']))[0].comment, null)
  assert.equal((await db.listTriage(['f']))[0].color, 'red')

  // Another old-server write can even reuse the timestamp of the prior one.
  await db.setTriage('f', { comment: 'Another rollback note' }, alice, 'alice', 30)
  await db.close()
  db = null
  db = openSqliteManagedDb(path)
  const second = await db.listComments(['f'])
  assert.equal(second.length, 4)
  assert.equal(new Set(second.map(comment => comment.id)).size, 4)
  for (const comment of first) assert.deepEqual(await db.getComment(comment.id), comment)
  assert.ok(second.some(comment => comment.body === 'Another rollback note' && comment.authorId === null))
  await db.close()
  db = null
  db = openSqliteManagedDb(path)
  assert.deepEqual(await db.listComments(['f']), second, 'restarts without legacy writes do not duplicate comments')
})

test('runtime imports can record their acting admin independently of comment authorship', async t => {
  const db = openSqliteManagedDb(':memory:')
  t.after(() => db.close())
  const alice = await db.upsertUser(identity(1, 'alice'), 10)
  const imported = await db.createComment({ findingId: 'f', body: 'Imported discussion', authorId: null, authorLogin: null, actor: { id: alice, login: 'alice' } }, 20)
  assert.equal(imported.authorId, null)
  assert.equal(imported.authorLogin, null)
  assert.equal(imported.body, 'Imported discussion')
  assert.deepEqual(await db.listComments(['f']), [imported])
  assert.deepEqual(await db.listTriage(['f']), [], 'unattributed creation does not require a legacy triage row')
  const activity = await db.listActivity({ page: 1, limit: 100, kind: 'triage', query: '', contexts: null })
  assert.equal(activity.history[0].actor, 'alice', 'audit the import action without attributing its text to the admin')
  assert.equal((await db.listUsers()).find(user => user.id === alice).lastActivityAt, 20)
  assert.equal(await db.editComment(imported.id, alice, 'alice', 'Claim imported text', 1, 'r', 30), 'forbidden')
  const authored = await db.createComment({ findingId: 'f', body: 'Alice follows up', authorId: alice, authorLogin: 'alice' }, 40)
  assert.deepEqual(await db.listComments(['f']), [imported, authored])
})

test('existing comment tables migrate to nullable dates without changing records or history', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'managed-comment-dates-'))
  const path = join(dir, 'managed.sqlite')
  let db = openSqliteManagedDb(path)
  t.after(async () => { await db?.close(); await rm(dir, { recursive: true, force: true }) })
  const alice = await db.upsertUser(identity(1, 'alice'), 10)
  const original = await db.createComment({ findingId: 'f', body: 'Existing note', authorId: alice, authorLogin: 'alice' }, 20)
  await db.close()
  db = null
  const sql = new DatabaseSync(path)
  sql.exec(`ALTER TABLE managed_finding_comment RENAME TO previous_comments;
    CREATE TABLE managed_finding_comment (
      id TEXT PRIMARY KEY, finding_id TEXT NOT NULL, body TEXT NOT NULL,
      author_id TEXT REFERENCES managed_user(id) ON DELETE SET NULL, author_login TEXT,
      created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, version INTEGER NOT NULL DEFAULT 1
    ) STRICT;
    INSERT INTO managed_finding_comment SELECT * FROM previous_comments;
    DROP TABLE previous_comments;`)
  sql.close()
  db = openSqliteManagedDb(path)
  assert.deepEqual(await db.getComment(original.id), original)
  const undated = await db.createComment({ findingId: 'f', body: 'Undated import', authorId: null, authorLogin: null, createdAt: null, actor: { id: alice, login: 'alice' } }, 30)
  assert.equal(undated.createdAt, null)
  assert.equal(undated.updatedAt, null)
  assert.equal((await db.listUsers()).find(user => user.id === alice).lastActivityAt, 30, 'import action has a date even when its text does not')
  const ownUndated = await db.createComment({ findingId: 'f', body: 'Owned import', authorId: alice, authorLogin: 'alice', createdAt: null, updatedAt: null }, 31)
  const edited = await db.editComment(ownUndated.id, alice, 'alice', 'Edited import', 1, 'r', 40)
  assert.equal(edited.createdAt, null)
  assert.equal(edited.updatedAt, 40)
  await db.close()
  db = null
  db = openSqliteManagedDb(path)
  assert.deepEqual(await db.getComment(original.id), original)
  assert.deepEqual(await db.getComment(undated.id), undated)
  assert.deepEqual(await db.getComment(ownUndated.id), edited)
  assert.equal((await db.listActivity({ page: 1, limit: 100, kind: 'all', query: '', contexts: null })).total, 4)
})

test('own comment deletion checks versions and retains body-free history until annotation purge', async t => {
  const db = openSqliteManagedDb(':memory:')
  t.after(() => db.close())
  const alice = await db.upsertUser(identity(1, 'alice'), 10)
  const comment = await db.createComment({ findingId: 'f', body: 'Delete this body', authorId: alice, authorLogin: 'alice' }, 20)
  assert.equal(await db.deleteComment(comment.id, 'other', 'other', 1, 'r', 21), 'forbidden')
  const edited = await db.editComment(comment.id, alice, 'alice', 'New body', 1, 'r', 30)
  assert.equal(await db.deleteComment(comment.id, alice, 'alice', 1, 'r', 31), 'conflict')
  assert.deepEqual(await db.getComment(comment.id), edited)
  assert.equal(await db.deleteComment(comment.id, alice, 'alice', 2, 'r', 40), 'deleted')
  assert.equal(await db.deleteComment(comment.id, alice, 'alice', 2, 'r', 41), null)
  assert.equal(await db.getComment(comment.id), null)
  assert.deepEqual(await db.listComments(['f']), [])
  const history = await db.listActivity({ page: 1, limit: 100, kind: 'triage', query: '', contexts: null })
  assert.equal(history.total, 3)
  assert.equal(history.history[0].action, 'deleted a comment')
  assert.doesNotMatch(JSON.stringify(history), /Delete this body|New body/u)
  assert.equal((await db.listUsers()).find(user => user.id === alice).lastActivityAt, 40)
  assert.deepEqual(await db.listCommentedFindingIds(['f', 'absent']), ['f'])
  assert.equal(await db.deleteTriage(['f']), 1, 'explicit purge includes a deleted comment’s retained history')
  assert.deepEqual(await db.listCommentedFindingIds(['f']), [])
  assert.equal((await db.listActivity({ page: 1, limit: 100, kind: 'all', query: '', contexts: null })).total, 0)
})

test('unattributed deletion checks current admin role and version and audits the acting user', async t => {
  const db = openSqliteManagedDb(':memory:')
  t.after(() => db.close())
  const admin = await db.upsertUser(identity(1, 'admin'), 10)
  const manager = await db.upsertUser(identity(2, 'manager'), 10)
  await db.setUserRole(admin, 'admin')
  await db.setUserRole(manager, 'manage')
  const anonymous = await db.createComment({ findingId: 'f', body: 'Imported body', authorId: null, authorLogin: 'former-user' }, 20)
  const authored = await db.createComment({ findingId: 'f', body: 'Owned body', authorId: manager, authorLogin: 'manager' }, 21)
  assert.equal(await db.deleteComment(anonymous.id, manager, 'manager', 1, 'r', 30), 'forbidden')
  assert.equal(await db.deleteComment(authored.id, admin, 'admin', 1, 'r', 30), 'forbidden')
  assert.equal(await db.editComment(anonymous.id, admin, 'admin', 'Claim text', 1, 'r', 30), 'forbidden')
  assert.equal(await db.deleteComment(anonymous.id, admin, 'admin', 2, 'r', 30), 'conflict')
  await db.setUserRole(admin, 'manage')
  assert.equal(await db.deleteComment(anonymous.id, admin, 'admin', 1, 'r', 30), 'forbidden')
  assert.deepEqual(await db.getComment(anonymous.id), anonymous)
  await db.setUserRole(admin, 'admin')
  assert.equal(await db.deleteComment(anonymous.id, admin, 'admin', 1, 'r', 40), 'deleted')
  assert.deepEqual(await db.listComments(['f']), [authored])
  const history = await db.listActivity({ page: 1, limit: 100, kind: 'triage', query: '', contexts: null })
  assert.equal(history.total, 3, 'failed deletions do not add audit events')
  assert.equal(history.history[0].action, 'deleted a comment')
  assert.equal(history.history[0].actor, 'admin')
  assert.doesNotMatch(JSON.stringify(history), /Imported body|Owned body/u)
  assert.equal((await db.listUsers()).find(user => user.id === admin).lastActivityAt, 40)
})

test('comments have independent IDs, ownership, conflict detection, and body-free activity', async (t) => {
  const db = openSqliteManagedDb(':memory:')
  t.after(() => db.close())
  const alice = await db.upsertUser(identity(1, 'alice'), 10)
  const bob = await db.upsertUser(identity(2, 'bob'), 10)
  const a = await db.createComment({ findingId: 'f', body: 'Private note A', authorId: alice, authorLogin: 'alice' }, 20)
  const b = await db.createComment({ findingId: 'f', body: 'Private note B', authorId: bob, authorLogin: 'bob' }, 21)
  assert.notEqual(a.id, b.id)
  assert.equal(await db.editComment(a.id, bob, 'bob', 'overwrite', 1, 'r', 22), 'forbidden')
  const [updated, conflict] = await Promise.all([
    db.editComment(a.id, alice, 'alice', 'Edited A', 1, 'r', 30),
    db.editComment(a.id, alice, 'alice', 'Stale A', 1, 'r', 31),
  ])
  assert.equal(updated.body, 'Edited A')
  assert.equal(updated.version, 2)
  assert.equal(updated.createdAt, 20)
  assert.equal(conflict, 'conflict')
  assert.equal((await db.getComment(b.id)).body, 'Private note B')
  assert.deepEqual(await db.editComment(a.id, alice, 'alice', 'Edited A', 2, 'r', 40), updated, 'no-op edits do not restamp the record')
  const history = await db.listActivity({ page: 1, limit: 100, kind: 'triage', query: '', contexts: null })
  assert.equal(history.total, 3)
  assert.equal(history.history[0].action, 'edited a comment')
  assert.doesNotMatch(JSON.stringify(history), /Private note|Edited A|Stale A/u)
  assert.equal((await db.listUsers()).find(user => user.id === alice).lastActivityAt, 30)
  assert.equal((await db.listUsers()).find(user => user.id === bob).lastActivityAt, 21)
  await db.deleteTriage(['f'])
  assert.deepEqual(await db.listComments(['f']), [])
  assert.equal((await db.listActivity({ page: 1, limit: 100, kind: 'all', query: '', contexts: null })).total, 0)
})

test('same-timestamp comment and triage activity uses numeric ordering across admin and manager pages', async t => {
  const db = openSqliteManagedDb(':memory:')
  t.after(() => db.close())
  const alice = await db.upsertUser(identity(1, 'alice'), 10)
  const imported = { findingId: 'f', authorId: null, authorLogin: null, actor: { id: alice, login: 'alice' } }
  for (let i = 1; i <= 12; i++) {
    await db.createComment({ ...imported, body: `Imported note ${i}` }, 100)
    await db.setTriage('f', { fix: `PR-${i}` }, alice, 'alice', 100)
  }
  await db.createComment({ ...imported, body: 'Earlier timestamp' }, 90)
  await db.createComment({ ...imported, body: 'Later timestamp' }, 110)
  const expected = ['comment:14', ...Array.from({ length: 12 }, (_, i) =>
    [`triage:${12 - i}`, `comment:${12 - i}`]).flat(), 'comment:13']
  for (const contexts of [null, [{ finding: 'f', reportId: 'r', report: 'r.json', repo: 'o/r' }]]) {
    const ids = []
    for (let page = 1; page <= 4; page++) {
      const result = await db.listActivity({ page, limit: 7, kind: 'triage', query: '', contexts, userId: alice })
      assert.equal(result.total, 26)
      assert.equal(result.page, page)
      ids.push(...result.history.map(event => event.id))
    }
    assert.deepEqual(ids, expected, contexts === null ? 'admin ordering' : 'manager ordering')
  }
})

async function fixture(t) {
  const db = openSqliteManagedDb(':memory:')
  t.after(() => db.close())
  const sessions = {}
  for (const [index, [name, role]] of [['admin', 'admin'], ['alice', 'triage'], ['bob', 'manage'], ['reader', 'view'], ['outside', 'triage']].entries()) {
    const session = await createSession(config, db, identity(index + 1, name), Date.now())
    await db.setUserRole(session.userId, role)
    sessions[name] = session
  }
  await db.selectRepo({ repoId: 1, fullName: 'o/r', private: false, installationId: null, defaultBranch: 'main', htmlUrl: 'https://github.com/o/r', addedBy: sessions.admin.userId }, 10)
  await db.createTeam('team', 'Team', 10)
  await db.setTeamRepo('team', 1, 'src')
  for (const name of ['alice', 'bob', 'reader']) await db.setTeamMember('team', sessions[name].userId, { dependencies: false, security: false })
  const reportStore = new Map()
  for (const [id, directory] of [['r', 'src'], ['rescan', 'src'], ['outside', 'private']]) {
    const bytes = Buffer.from(JSON.stringify({ findings: [{ id: 'own', file: 'a.js' }, { id: 'dep', file: 'node_modules/pkg/a.js' }, { id: 'secret', file: 'secret.js', security: true }] }))
    reportStore.set(id, bytes)
    await db.insertReport({ id, filename: `${id}.json`, repoId: 1, repoDirectory: directory, contentType: 'application/json', byteSize: bytes.length, sha256: id, uploadedBy: sessions.admin.userId, bundleId: null, bundleIntegrity: null, visible: true }, 10)
  }
  let pending
  const blobs = { get: id => Promise.resolve(reportStore.get(id) ?? null) }
  const handler = createManagedRequestHandler({
    config, db, reportStore: blobs, bundleStore: {}, avatarStore: {},
    originGate: { trustProxy: false, isOriginAllowed: () => true }, isShuttingDown: () => false, track: promise => { pending = promise },
  })
  async function request(method, path, name, body, csrf = true) {
    const session = sessions[name]
    const req = new Readable({ read() {} })
    req.method = method; req.url = ['alice', 'reader', 'outside'].includes(name) ? `${path}?team=team` : path
    req.headers = { 'content-type': 'application/json' }
    if (session) req.headers.cookie = session.setCookie.split(';', 1)[0]
    if (session && csrf) req.headers['x-csrf-token'] = session.csrfToken
    const res = { statusCode: 0, body: '', headersSent: false,
      writeHead(status) { this.statusCode = status },
      end(data) { this.body = data?.toString() ?? ''; this.headersSent = true },
    }
    handler(req, res)
    if (body !== undefined) req.push(JSON.stringify(body))
    req.push(null)
    await pending
    return { status: res.statusCode, ...(res.body ? JSON.parse(res.body) : {}) }
  }
  return { db, sessions, request, blobs }
}

test('comment API enforces author identity, team paths, visibility, CSRF, versions and read-only roles', async (t) => {
  const { db, sessions, request } = await fixture(t)
  const path = '/api/reports/r/comments'
  const payload = { findingId: 'own', body: '  Alice note  ', authorId: sessions.bob.userId, authorLogin: 'spoofed', authorName: 'Spoofed', createdAt: null, updatedAt: null }
  assert.equal((await request('POST', path, null, payload)).status, 401)
  assert.equal((await request('POST', path, 'alice', payload, false)).status, 403)
  for (const user of ['reader', 'outside']) assert.equal((await request('POST', path, user, payload)).status, 404)
  for (const body of ['', '  ', 123, 'a'.repeat(MAX_COMMENT_TEXT + 1)]) assert.equal((await request('POST', path, 'alice', { ...payload, body })).status, 400)
  for (const findingId of ['dep', 'secret', 'absent']) assert.equal((await request('POST', path, 'alice', { ...payload, findingId })).status, 404)
  assert.equal((await request('POST', '/api/reports/outside/comments', 'bob', payload)).status, 404, 'manager still obeys team paths')
  const first = await request('POST', path, 'alice', payload)
  assert.equal(first.status, 201)
  assert.equal(first.comment.body, 'Alice note')
  assert.equal(first.comment.authorId, sessions.alice.userId)
  assert.equal(first.comment.authorLogin, 'alice')
  assert.equal(first.comment.authorName, null, 'a name is the author\'s own, never the request\'s')
  assert.equal(typeof first.comment.createdAt, 'number', 'ordinary posts cannot remove their timestamp')
  await db.upsertUser({ ...identity(3, 'bob'), name: 'Bob Example' }, Date.now())
  const second = await request('POST', path, 'bob', { findingId: 'own', body: 'Bob note' })
  assert.equal(second.status, 201)
  assert.equal(second.comment.authorName, 'Bob Example')
  await db.createComment({ findingId: at(1, 'own', 'src'), body: 'Legacy note', authorId: null, authorLogin: null }, 20)
  const hidden = await request('POST', path, 'admin', { findingId: 'dep', body: 'Dependency note' })
  assert.equal(hidden.status, 201)
  const read = await request('GET', path, 'reader')
  assert.equal(read.comments.length, 3)
  assert.ok(read.comments.some(comment => comment.authorId === null))
  assert.deepEqual(read.comments.map(comment => comment.authorName).toSorted(), ['Bob Example', null, null])
  assert.equal((await request('GET', path, 'admin')).comments.length, 4)
  assert.equal((await request('GET', '/api/reports/rescan/comments', 'alice')).comments.length, 3, 'same finding shares its discussion across reports')
  const edit = `${path}/${first.comment.id}`
  for (const user of ['bob', 'admin']) assert.equal((await request('PATCH', edit, user, { body: 'Overwrite Alice', version: 1 })).status, 403)
  assert.equal((await request('PATCH', `${path}/${hidden.comment.id}`, 'alice', { body: 'Hidden', version: 1 })).status, 404)
  assert.equal((await request('PATCH', edit, 'alice', { body: 'Edited', version: 1 }, false)).status, 403)
  assert.equal((await request('PATCH', edit, 'alice', { body: 'Edited' })).status, 400)
  const updated = await request('PATCH', edit, 'alice', { body: 'Edited', version: 1 })
  assert.equal(updated.status, 200)
  assert.equal(updated.comment.version, 2)
  assert.equal((await request('PATCH', edit, 'alice', { body: 'Stale', version: 1 })).status, 409)
  assert.equal((await request('PATCH', edit, 'alice', { body: '', version: 2 })).status, 400)
  const legacy = read.comments.find(comment => comment.authorId === null)
  assert.equal((await request('PATCH', `${path}/${legacy.id}`, 'admin', { body: 'Claim legacy', version: 1 })).status, 403)
  assert.equal((await request('POST', '/api/reports/r/triage', 'alice', { entries: { own: { comment: 'Shared overwrite' } } })).status, 400)
  assert.equal((await request('POST', '/api/reports/r/triage', 'alice', { entries: { own: null } })).status, 200)
  assert.equal((await request('GET', path, 'alice')).comments.length, 3)
  const managerHistory = await request('GET', '/api/admin/history?kind=triage', 'bob')
  assert.ok(managerHistory.history.some(event => event.action === 'edited a comment'))
  assert.equal(managerHistory.history.some(event => event.finding === 'dep'), true, 'managers oversee all finding types inside their team content')
  await db.removeTeamRepo('team', 1)
  assert.equal((await request('GET', path, 'alice')).status, 404)
  assert.equal((await request('PATCH', edit, 'alice', { body: 'After revocation', version: 2 })).status, 404)
  assert.equal((await request('GET', '/api/admin/history?kind=triage', 'bob')).history.length, 0)
})

test('comment DELETE requires current ownership, access, CSRF and version', async t => {
  const { db, sessions, request } = await fixture(t)
  const path = '/api/reports/r/comments'
  const first = await request('POST', path, 'alice', { findingId: 'own', body: 'Alice note' })
  const second = await request('POST', path, 'bob', { findingId: 'own', body: 'Bob note' })
  const url = `${path}/${first.comment.id}`
  assert.equal((await request('DELETE', url, null, { version: 1 })).status, 401)
  assert.equal((await request('DELETE', url, 'alice', { version: 1 }, false)).status, 403)
  for (const user of ['bob', 'admin']) assert.equal((await request('DELETE', url, user, { version: 1 })).status, 403)
  for (const user of ['reader', 'outside']) assert.equal((await request('DELETE', url, user, { version: 1 })).status, 404)
  assert.equal((await request('DELETE', url, 'alice', {})).status, 400)
  assert.equal((await request('DELETE', url, 'alice', { version: 2 })).status, 409)
  const anonymous = await db.createComment({ findingId: at(1, 'own', 'src'), body: 'Undated anonymous', authorId: null, authorLogin: null, createdAt: null }, 20)
  assert.equal((await request('DELETE', `${path}/${anonymous.id}`, 'bob', { version: 1 })).status, 403)
  const hidden = await db.createComment({ findingId: at(1, 'secret', 'src'), body: 'Hidden note', authorId: sessions.alice.userId, authorLogin: 'alice' }, 20)
  assert.equal((await request('DELETE', `${path}/${hidden.id}`, 'alice', { version: 1 })).status, 404)
  assert.equal((await request('DELETE', url, 'alice', { version: 1 })).status, 204)
  assert.equal((await request('DELETE', url, 'alice', { version: 1 })).status, 404)
  const remaining = (await request('GET', path, 'reader')).comments
  assert.deepEqual(new Set(remaining.map(comment => comment.id)), new Set([second.comment.id, anonymous.id]))
  assert.equal(remaining.find(comment => comment.id === anonymous.id).createdAt, null)
  assert.equal((await request('GET', '/api/admin/history?kind=triage', 'bob')).history[0].action, 'deleted a comment')
})

test('admins can DELETE unattributed comments with CSRF, finding access and a current version', async t => {
  const { db, sessions, request } = await fixture(t)
  const comment = await db.createComment({ findingId: at(1, 'own', 'src'), body: 'Imported note', authorId: null, authorLogin: null, createdAt: null }, 20)
  const path = `/api/reports/r/comments/${comment.id}`
  assert.equal((await request('DELETE', path, null, { version: 1 })).status, 401)
  assert.equal((await request('DELETE', path, 'admin', { version: 1 }, false)).status, 403)
  for (const user of ['alice', 'bob']) assert.equal((await request('DELETE', path, user, { version: 1 })).status, 403)
  for (const user of ['reader', 'outside']) assert.equal((await request('DELETE', path, user, { version: 1 })).status, 404)
  assert.equal((await request('DELETE', path, 'admin', {})).status, 400)
  assert.equal((await request('DELETE', path, 'admin', { version: 2 })).status, 409)
  assert.equal((await request('PATCH', path, 'admin', { body: 'Claim note', version: 1 })).status, 403)
  assert.deepEqual(await db.getComment(comment.id), comment)
  const unrelated = await db.createComment({ findingId: at(1, 'not-in-report', 'src'), body: 'Unrelated note', authorId: null, authorLogin: null }, 20)
  assert.equal((await request('DELETE', `/api/reports/r/comments/${unrelated.id}`, 'admin', { version: 1 })).status, 404)
  assert.equal((await request('DELETE', path, 'admin', { version: 1 })).status, 204)
  assert.equal((await request('DELETE', path, 'admin', { version: 1 })).status, 404)
  assert.equal(await db.getComment(comment.id), null)
  const history = await request('GET', '/api/admin/history?kind=triage', 'admin')
  assert.equal(history.history[0].action, 'deleted a comment')
  assert.equal(history.history[0].actor, 'admin')
  const former = await db.createComment({ findingId: at(1, 'own', 'src'), body: 'Former user note', authorId: null, authorLogin: 'former-user' }, 20)
  const formerPath = `/api/reports/r/comments/${former.id}`
  await db.setUserRole(sessions.admin.userId, 'none')
  assert.equal((await request('DELETE', formerPath, 'admin', { version: 1 })).status, 403)
  assert.deepEqual(await db.getComment(former.id), former)
  await db.setUserRole(sessions.admin.userId, 'admin')
  assert.equal((await request('DELETE', formerPath, 'admin', { version: 1 })).status, 204)
})

for (const method of ['GET', 'POST', 'PATCH', 'DELETE']) {
  for (const revoke of ['team', 'role', 'security']) {
    test(`comments ${method} rechecks ${revoke} access after a cold report read`, async t => {
      const { db, sessions, request, blobs } = await fixture(t)
      const userId = sessions.alice.userId
      await db.setTeamMember('team', userId, { dependencies: false, security: true })
      const comment = await db.createComment({ findingId: at(1, 'secret', 'src'), body: 'Original', authorId: userId, authorLogin: 'alice' }, 20)
      const gate = Promise.withResolvers(), started = Promise.withResolvers()
      const get = blobs.get
      let reads = 0
      blobs.get = async id => {
        if (reads++ === 0) { started.resolve(); await gate.promise }
        return get(id)
      }
      const path = `/api/reports/r/comments${method === 'PATCH' || method === 'DELETE' ? `/${comment.id}` : ''}`
      const pending = request(method, path, 'alice', method === 'GET' ? undefined : { findingId: 'secret', body: 'Changed', version: 1 })
      await started.promise
      if (revoke === 'team') await db.removeTeamRepo('team', 1)
      if (revoke === 'role') await db.setUserRole(userId, 'none')
      if (revoke === 'security') await db.setTeamMember('team', userId, { dependencies: false, security: false })
      gate.resolve()
      const result = await pending
      assert.equal(result.status, 404)
      assert.deepEqual(await db.listComments([at(1, 'secret', 'src')]), [comment], 'revoked access cannot modify or add comments')
    })
  }
}
