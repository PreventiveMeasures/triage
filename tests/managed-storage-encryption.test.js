import assert from 'node:assert/strict'
import { test } from 'node:test'
import { Buffer } from 'node:buffer'
import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { Readable } from 'node:stream'
import { buffer } from 'node:stream/consumers'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { mkdir, open as openFile, readFile, stat, symlink, utimes, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { brotliCompressSync, brotliDecompressSync } from 'node:zlib'
import { openSqliteManagedDb } from '../server-managed/db.ts'
import { createDiskObjectStorage } from '../server-managed/object-storage-disk.ts'
import { openVercelObjectStorage } from '../server-managed/object-storage-vercel.ts'
import { STORAGE_DISABLED_TTL_MS, STORAGE_UPLOAD_TTL_MS, createEncryptedObjectStorage } from '../server-managed/storage-encryption.ts'
import { migrateStorage, reapStorageUploads } from '../server-managed/storage-maintenance.ts'
import { createManagedStores } from '../server-managed/storage-stores.ts'
import { openManagedStorage } from '../server-managed/storage.ts'
import { unwrapDataKey } from '../server-managed/storage-db.ts'
import { verifiedStoragePayload, verifyStoragePayload } from '../server-managed/storage-payload.ts'
import { identity } from './_managed-accounts.js'
import { ask, routesOf, signIn } from './_managed-server.js'
import { listByOffset, sdkFixture, untilAborted } from './_managed-vercel.js'
import { checkStorageDb, checkStorageMigrationOrder, insertBundle, insertReport, storageTestKey as key, storageTestKeyText as keyText } from './_managed-storage-db.js'
import { tempDir } from './_temp-dir.js'

const backends = [['disk', false], ['Vercel', true]]
const legacyCache = 'cache/bundles/11111111-1111-4111-8111-111111111111/value'

async function fixture(t, remote = false, blobOptions) {
  const dir = await tempDir(t)
  const dbPath = join(dir, 'managed.db')
  const db = openSqliteManagedDb(dbPath, { storageEncryptionKey: key })
  const sdk = sdkFixture(blobOptions)
  t.after(() => db.close())
  const raw = remote ? await openVercelObjectStorage('token', sdk.sdk) : createDiskObjectStorage(dir)
  const objects = await createEncryptedObjectStorage(raw, db, key), stores = createManagedStores(objects, !remote)
  // These tests isolate encryption, streaming and legacy migration. Report
  // compression and conversion on open use the production stores in their own tests.
  stores.reportStore = {
    put: (id, body) => objects.put(`reports/${id}`, body),
    get: id => objects.get(`reports/${id}`),
    open: id => objects.open(`reports/${id}`),
    delete: id => objects.delete(`reports/${id}`),
  }
  // Leaves what is stored at `path` as if written long ago.
  async function age(path) {
    if (remote) sdk.objects.get(`.managed/${path}`).uploadedAt = new Date(0)
    else await utimes(join(dir, path), new Date(0), new Date(0))
  }
  return { dir, dbPath, db, raw, stores, storage: objects, age, ...sdk }
}
// Storage as the server opens it, with the key unless `more` says otherwise.
async function openStorage(t, f, more) {
  const storage = await openManagedStorage({ dbPath: f.dbPath, storageEncryptionKey: keyText, ...more })
  t.after(() => storage.db.close())
  return storage
}
// The database as plain SQLite, its secrets as stored.
function plainSql(t, f) {
  const sql = new DatabaseSync(f.dbPath)
  t.after(() => sql.close())
  return sql
}
async function bytes(raw, path) { const opened = await raw.open(path); return opened ? buffer(opened.stream) : null }
const assertSealed = data => assert.equal(data.subarray(0, 16).toString(), 'DeepView.storage')
async function finish(f, options) {
  for (let i = 0; i < 100; i++) {
    const status = await migrateStorage(f.raw, f.db, key, options ?? { maxObjects: 2 })
    if (status.complete && status.cleanupComplete) return status
  }
  throw new Error('Migration did not finish')
}
async function report(f, body = Buffer.from('private report'), id = randomUUID()) {
  // Seed the legacy representation for encryption/migration tests. Production
  // startup cases without a raw storage adapter use the compressed report store.
  const dataKey = f.storage ? await f.storage.put(`reports/${id}`, body) : await f.stores.reportStore.put(id, body)
  await insertReport(f.db, id, body, { dataKey })
  return id
}
async function bundle(f, body = Buffer.from('bundle sources'), kind = null) {
  const id = randomUUID()
  const dataKey = await f.stores.bundleStore.put(id, body, kind)
  await insertBundle(f.db, id, body, { kind, dataKey })
  return id
}
// Runs `change` just before `path` is first opened.
function beforeOpen(t, f, path, change) {
  const open = f.raw.open.bind(f.raw)
  let first = true
  t.mock.method(f.raw, 'open', async (...args) => {
    if (first && args[0] === path) { first = false; await change() }
    return open(...args)
  })
}
// Opening `stalled` never answers.
function stallOpen(t, f, stalled) {
  const open = f.raw.open.bind(f.raw)
  return t.mock.method(f.raw, 'open', (path, signal) => path === stalled ? untilAborted(signal, 'opening was not aborted') : open(path, signal))
}

test('SQLite per-row keys, activation, and migration state', async t => {
  const f = await fixture(t)
  await checkStorageDb(f.db)
})

test('SQLite migration orders reports before bundles, smallest first, and resumes old cursors', async t => {
  const f = await fixture(t)
  await checkStorageMigrationOrder(f.db)
})

test('startup with a key encrypts new writes before legacy migration and requires the same key on restart', async t => {
  const f = await fixture(t)
  const stale = await openStorage(t, f, { storageEncryptionKey: undefined })
  assert.equal(await stale.db.getStorageEncryption(), null)
  const legacy = await report({ db: stale.db, stores: stale })
  const enabled = await openStorage(t, f)
  const state = await enabled.db.getStorageEncryption()
  assert.equal(state.complete, 0)
  assert.equal(state.migrated, 0)
  assert.equal(brotliDecompressSync(await bytes(f.raw, `reports/${legacy}.br`)).toString(), 'private report', 'startup does not migrate legacy bytes')

  const current = { db: enabled.db, stores: enabled }
  const b = await bundle(current), r = await report(current, Buffer.from('new report'))
  for (const [type, id] of [['report', r], ['bundle', b]]) {
    const row = await enabled.db.getStorageRow(type, id)
    assert.equal(row.encrypted, 1)
    assert.ok(row.dataKey)
    assertSealed(await bytes(f.raw, `${type}s/${id}${type === 'report' ? '.br' : ''}`))
  }
  const user = await enabled.db.upsertUser(identity(1, 'admin'), Date.now())
  const tokens = { accessToken: 'access-secret', refreshToken: 'refresh-secret', expiresAt: null }
  await enabled.db.setUserTokens(user, tokens)
  const row = plainSql(t, f).prepare('SELECT gh_access_token, gh_refresh_token, gh_tokens_encrypted FROM managed_user WHERE id = ?').get(user)
  assert.equal(row.gh_tokens_encrypted, 1)
  assert.notEqual(row.gh_access_token, tokens.accessToken)
  assert.notEqual(row.gh_refresh_token, tokens.refreshToken)

  const reopened = await openStorage(t, f)
  assert.deepEqual(await reopened.db.getStorageEncryption(), state, 'restarts preserve activation and migration progress')
  assert.equal((await reopened.reportStore.get(r)).toString(), 'new report')
  assert.equal((await reopened.bundleStore.get(b, null)).toString(), 'bundle sources')
  assert.deepEqual(await reopened.db.getUserTokens(user), tokens)
  const now = Date.now()
  const clock = t.mock.method(Date, 'now', () => now + STORAGE_DISABLED_TTL_MS)
  await assert.rejects(stale.reportStore.get(legacy), /encryption key/u)
  clock.mock.restore()
  await assert.rejects(stale.reportStore.put(randomUUID(), Buffer.from('plain')), /encryption key/u)
  await assert.rejects(stale.db.setUserTokens(user, tokens), /encryption key/u)
  for (const storageEncryptionKey of [null, randomBytes(32).toString('base64')]) {
    await assert.rejects(openStorage(t, f, { storageEncryptionKey }), /encryption key/u)
  }
  await enabled.reapStorage()
  assert.equal((await enabled.db.getStorageEncryption()).migrated, 0, 'maintenance leaves legacy data alone without the migration switch')
  await (await openStorage(t, f, { storageEncryptionMigrate: true })).reapStorage()
  assert.equal((await enabled.db.getStorageEncryption()).complete, 1)
  assert.equal((await enabled.db.getStorageEncryption()).migrated, 1, 'maintenance only migrates the legacy upload')
  assertSealed(await bytes(f.raw, `reports/${legacy}.br`))
  assert.equal((await enabled.reportStore.get(legacy)).toString(), 'private report')
})

for (const [backend, remote] of backends) {
  test(`${backend}: migration downloads plaintext once and verifies the stored ciphertext`, async t => {
    const body = Buffer.alloc(9 * 1024 * 1024, 42), f = await fixture(t, remote)
    const sourcemap = body.subarray(0, 128 * 1024)
    const b = await bundle(f, body), r = await report(f, Buffer.alloc(0)), s = await bundle(f, sourcemap, 'sourcemap')
    await f.db.enableStorageEncryption()
    const opened = t.mock.method(f.raw, 'open')
    const result = await migrateStorage(f.raw, f.db, key)
    assert.equal(result.complete, 1)
    for (const path of [`reports/${r}`, `bundles/${b}`, `bundles/${s}.map.br`]) {
      assert.equal(opened.mock.calls.filter(call => call.arguments[0] === path).length, 2, path)
    }
    assert.deepEqual(await f.stores.reportStore.get(r), Buffer.alloc(0))
    assert.deepEqual(await f.stores.bundleStore.get(b, null), body)
    assert.deepEqual(brotliDecompressSync(await f.stores.bundleStore.get(s, 'sourcemap')), sourcemap)
  })

  test(`${backend}: a streaming hash failure preserves the original object and leaves the row pending`, async t => {
    const f = await fixture(t, remote), original = Buffer.alloc(9 * 1024 * 1024, 42)
    const changed = Buffer.from(original)
    changed[changed.length - 1] ^= 1
    const b = await bundle(f, original), r = await report(f), s = await bundle(f, Buffer.from('original'), 'sourcemap')
    const corrupt = new Map([
      [`reports/${r}`, Buffer.from('wrong report')],
      [`bundles/${b}`, changed],
      [`bundles/${s}.map.br`, brotliCompressSync(Buffer.from('wrong sourcemap'))],
    ])
    for (const [path, data] of corrupt) await f.raw.put(path, data)
    await f.db.enableStorageEncryption()
    const result = await migrateStorage(f.raw, f.db, key)
    assert.equal(result.complete, 0)
    assert.equal(result.failures.length, 3)
    assert.ok(result.failures.every(failure => failure.message === 'Stored payload does not match its upload hash'))
    for (const [path, data] of corrupt) assert.deepEqual(await bytes(f.raw, path), data)
    for (const [type, id] of [['report', r], ['bundle', b], ['bundle', s]]) {
      assert.equal((await f.db.getStorageRow(type, id)).encrypted, 0)
    }
  })

  test(`${backend}: aborting a streaming replacement preserves the original object`, async t => {
    const body = Buffer.alloc(256 * 1024, 42), f = await fixture(t, remote), id = await bundle(f, body)
    await f.db.enableStorageEncryption()
    const controller = new AbortController(), open = f.raw.open.bind(f.raw)
    let input, streamed = 0
    t.mock.method(f.raw, 'open', async (...args) => {
      const stored = await open(...args)
      if (args[0] !== `bundles/${id}`) return stored
      stored.stream.destroy()
      let started = false
      input = new Readable({ read() { if (!started) { started = true; this.push(body.subarray(0, 128 * 1024)) } } })
      return { ...stored, stream: input }
    })
    const put = f.raw.put.bind(f.raw)
    t.mock.method(f.raw, 'put', async (path, data, ...args) => {
      const observed = Readable.from((async function* () {
        for await (const chunk of data) {
          streamed += chunk.length
          yield chunk
          controller.abort()
        }
      })(), { objectMode: false })
      try { return await put(path, observed, ...args) }
      finally { observed.destroy(); data.destroy() }
    })
    const result = await migrateStorage(f.raw, f.db, key, { signal: controller.signal })
    assert.equal(result.complete, 0)
    assert.equal((await f.db.getStorageRow('bundle', id)).encrypted, 0)
    assert.equal(input.destroyed, true)
    assert.ok(streamed > 0, 'cancellation happens after upload streaming starts')
    t.mock.restoreAll()
    assert.deepEqual(await bytes(f.raw, `bundles/${id}`), body)
    assert.equal((await finish(f)).complete, 1)
  })

  test(`${backend}: migrates reports and compressed bundles in place, invalidates caches, and resumes across instances`, async t => {
    const f = await fixture(t, remote)
    const body = randomBytes(90_000)
    const r = await report(f, body)
    const b = await bundle(f, body, 'sourcemap')
    await f.stores.cacheStorage.put(b, 'metadata.br', Buffer.from('legacy metadata'))
    await f.stores.reportSourcesStorage.put(`${b}/sources.gz`, Buffer.from('legacy sources'))
    await f.stores.avatarStore.put(r, 'image/png', Buffer.from('public avatar'))
    const orphan = `reports/${randomUUID()}`
    await f.raw.put(orphan, Buffer.from('orphan plaintext'))
    await f.db.enableStorageEncryption()
    assert.equal(await f.stores.cacheStorage.exists(b, 'metadata.br'), false)
    assert.equal(await f.stores.reportSourcesStorage.exists(`${b}/sources.gz`), false)
    assert.deepEqual(await f.stores.reportStore.get(r), body)
    assert.deepEqual(brotliDecompressSync(await f.stores.bundleStore.get(b, 'sourcemap')), body)
    // A cache can be built even before its bundle's payload has migrated.
    await f.stores.cacheStorage.put(b, 'metadata.br', Buffer.from('fresh metadata'))
    assert.ok((await f.db.getStorageRow('bundle', b)).dataKey)
    assert.equal((await f.db.getStorageRow('bundle', b)).encrypted, 0)
    const status = await finish(f)
    assert.equal(status.migrated, 2)
    assert.equal(await f.raw.head(orphan), null)
    assert.equal((await f.raw.list('cache/', null, 100)).objects.length, 0)
    for (const path of [`reports/${r}`, `bundles/${b}.map.br`, `cache-encrypted-v1/bundles/${b}/metadata.br`]) {
      const data = await bytes(f.raw, path)
      assertSealed(data)
      assert.equal(data.includes(body.subarray(0, 32)), false)
    }
    const other = openSqliteManagedDb(f.dbPath, { storageEncryptionKey: key })
    try {
      const reopened = createManagedStores(await createEncryptedObjectStorage(f.raw, other, key), !remote)
      assert.deepEqual(await reopened.reportStore.get(r), body)
      assert.deepEqual(brotliDecompressSync(await reopened.bundleStore.get(b, 'sourcemap')), body)
      assert.equal((await buffer((await reopened.cacheStorage.open(b, 'metadata.br')).stream)).toString(), 'fresh metadata')
      assert.equal((await reopened.avatarStore.get(r)).bytes.toString(), 'public avatar')
    } finally { await other.close() }
    if (remote) assert.ok(f.calls.some(call => call.op === 'put' && call.options.ifMatch), 'migration uses conditional PUT')
  })

  test(`${backend}: each upload owns a distinct key; deletion removes access even if physical cleanup fails`, async t => {
    const f = await fixture(t, remote)
    await f.db.enableStorageEncryption()
    const a = await report(f, Buffer.from('a')), b = await report(f, Buffer.from('b')), dep = await bundle(f)
    const aRow = await f.db.getStorageRow('report', a), bRow = await f.db.getStorageRow('report', b)
    assert.notDeepEqual(unwrapDataKey(key, 'report', aRow), unwrapDataKey(key, 'report', bRow))
    assert.equal(aRow.encrypted, 1)
    assert.equal((await f.db.getReport(a)).dataKey, undefined)
    await assert.rejects(f.stores.reportStore.put(a, Buffer.from('overwrite')), /immutable/u)
    const original = await bytes(f.raw, `reports/${a}`)
    await f.raw.put(`reports/${a}`, await bytes(f.raw, `reports/${b}`))
    await assert.rejects(f.stores.reportStore.get(a), /authenticat/u)
    await f.raw.put(`reports/${a}`, original)
    await f.stores.cacheStorage.put(dep, 'metadata.json', Buffer.from('cached'))
    await f.stores.reportSourcesStorage.put(`${dep}/sources.json`, Buffer.from('sources'))
    await f.db.deleteReport(a)
    await f.db.deleteBundle(dep)
    assert.equal(await f.stores.reportStore.get(a), null)
    assert.equal(await f.stores.bundleStore.get(dep, null), null)
    assert.equal(await f.stores.cacheStorage.exists(dep, 'metadata.json'), false)
    assert.equal(await f.stores.reportSourcesStorage.exists(`${dep}/sources.json`), false)
    assert.notEqual(await f.raw.head(`reports/${a}`), null, 'test deliberately leaves ciphertext behind')
    assert.equal((await f.stores.reportStore.get(b)).toString(), 'b')
  })

  test(`${backend}: plaintext fallback is restricted to pending rows and validates the original hash`, async t => {
    const f = await fixture(t, remote), id = await report(f), pending = await report(f, Buffer.from('other legacy report'))
    await f.db.enableStorageEncryption()
    await f.db.ensureStorageDataKey('report', id)
    assert.equal((await f.stores.reportStore.get(id)).toString(), 'private report')
    await f.raw.put(`reports/${id}`, Buffer.from('replacement'))
    await assert.rejects(f.stores.reportStore.get(id), /upload hash/u)
    await f.raw.put(`reports/${id}`, Buffer.from('private report'))
    await migrateStorage(f.raw, f.db, key, { maxObjects: 1 })
    // Migrate one row while leaving another pending.
    const migrated = (await f.db.getStorageRow('report', id)).encrypted ? id : pending
    await f.raw.put(`reports/${migrated}`, Buffer.from(migrated === id ? 'private report' : 'other legacy report'))
    assert.equal((await f.db.getStorageEncryption()).complete, 0)
    await assert.rejects(f.stores.reportStore.get(migrated), /encrypted storage envelope/u)
  })

  test(`${backend}: interrupted PUT and lost SQL acknowledgement resume with the same persisted key`, async t => {
    const f = await fixture(t, remote), id = await report(f)
    await f.db.enableStorageEncryption()
    const put = f.raw.put.bind(f.raw)
    t.mock.method(f.raw, 'put', async (...args) => { await put(...args); throw new Error('lost PUT acknowledgement') })
    await assert.rejects(migrateStorage(f.raw, f.db, key), /pending failures/u)
    const pending = await f.db.getStorageRow('report', id)
    assert.ok(pending.dataKey); assert.equal(pending.encrypted, 0)
    assert.equal((await f.stores.reportStore.get(id)).toString(), 'private report')
    t.mock.restoreAll()
    const mark = f.db.markStorageEncrypted.bind(f.db)
    t.mock.method(f.db, 'markStorageEncrypted', async (...args) => { await mark(...args); throw new Error('lost COMMIT acknowledgement') })
    await assert.rejects(migrateStorage(f.raw, f.db, key), /pending failures/u)
    t.mock.restoreAll()
    await finish(f)
    assert.equal((await f.db.getStorageRow('report', id)).dataKey, pending.dataKey)
    assert.equal((await f.stores.reportStore.get(id)).toString(), 'private report')
  })

  test(`${backend}: failed rows do not lose progress or allow premature completion`, async t => {
    const f = await fixture(t, remote)
    const ids = ['11111111-1111-4111-8111-111111111111', '22222222-2222-4222-8222-222222222222']
    for (const id of ids) await report(f, Buffer.from(id), id)
    await f.db.enableStorageEncryption()
    await f.raw.delete(`reports/${ids[0]}`)
    const result = await migrateStorage(f.raw, f.db, key)
    assert.deepEqual(result.failures, [{ type: 'report', id: ids[0], message: 'Migration payload unavailable' }])
    assert.equal((await f.db.getStorageRow('report', ids[1])).encrypted, 1)
    assert.equal((await f.db.getStorageEncryption()).complete, 0)
    await f.raw.put(`reports/${ids[0]}`, Buffer.from(ids[0]))
    await finish(f)
    assert.equal((await f.db.getStorageEncryption()).migrated, 2)
  })

  test(`${backend}: concurrent migration and deletion cannot publish a key for a deleted row`, async t => {
    const f = await fixture(t, remote), id = await report(f)
    await f.db.enableStorageEncryption()
    const put = f.raw.put.bind(f.raw)
    t.mock.method(f.raw, 'put', async (...args) => {
      await f.db.deleteReport(id)
      await f.raw.delete(`reports/${id}`)
      return put(...args)
    })
    await finish(f)
    assert.equal(await f.raw.head(`reports/${id}`), null)
    assert.equal(await f.stores.reportStore.get(id), null)
    assert.equal(await f.db.getStorageRow('report', id), null)
  })

  test(`${backend}: upload parts use fresh ciphertext on retry and expire with legacy parts`, async t => {
    const f = await fixture(t, remote), legacy = randomUUID(), recent = randomUUID()
    await f.stores.uploadStore.put(legacy, Buffer.from('legacy part'))
    await f.age(`uploads/${legacy}`)
    await f.db.enableStorageEncryption()
    assert.equal((await f.stores.uploadStore.get(legacy)).toString(), 'legacy part')
    await f.stores.uploadStore.put(recent, Buffer.from('new part'))
    const first = await bytes(f.raw, `uploads/${recent}`)
    await f.stores.uploadStore.put(recent, Buffer.from('new part'))
    assert.notDeepEqual(await bytes(f.raw, `uploads/${recent}`), first)
    assert.equal((await f.stores.uploadStore.get(recent)).toString(), 'new part')
    await reapStorageUploads(f.raw, f.db)
    assert.equal(await f.stores.uploadStore.get(legacy), null)
    assert.equal((await f.stores.uploadStore.get(recent)).toString(), 'new part')
    await reapStorageUploads(f.raw, f.db, Date.now() + STORAGE_UPLOAD_TTL_MS + 1000)
    assert.equal(await f.stores.uploadStore.get(recent), null)
  })
}

test('OAuth tokens migrate and remain transparent to refresh; plaintext writes are fenced after activation', async t => {
  const f = await fixture(t)
  const admin = await f.db.upsertUser(identity(1, 'admin'), Date.now())
  const tokens = { accessToken: 'github-access-secret', refreshToken: 'github-refresh-secret', expiresAt: 1234 }
  await f.db.setUserTokens(admin, tokens)
  await f.db.enableStorageEncryption()
  assert.deepEqual(await f.db.getUserTokens(admin), tokens)
  await finish(f)
  const sql = plainSql(t, f)
  const row = sql.prepare('SELECT gh_access_token AS access, gh_refresh_token AS refresh, gh_tokens_encrypted AS encrypted FROM managed_user WHERE id = ?').get(admin)
  assert.equal(row.encrypted, 1)
  assert.notEqual(row.access, tokens.accessToken)
  assert.notEqual(row.refresh, tokens.refreshToken)
  assert.deepEqual(await f.db.getUserTokens(admin), tokens)
  const renewed = { accessToken: 'renewed-access', refreshToken: null, expiresAt: null }
  await f.db.setUserTokens(admin, renewed)
  await f.db.migrateStorageUserTokens(admin)
  assert.deepEqual(await f.db.getUserTokens(admin), renewed)
  sql.prepare('UPDATE managed_user SET gh_refresh_token = gh_access_token WHERE id = ?').run(admin)
  await assert.rejects(f.db.getUserTokens(admin), /authenticat/u)
})

test('legacy cache cleanup survives offset pagination and ignores unrelated namespaces', async t => {
  const f = await fixture(t, true)
  for (let i = 0; i < 7; i++) await f.raw.put(`cache/bundles/11111111-1111-4111-8111-111111111111/${i}`, Buffer.from('private cache'))
  f.objects.set('.e2e/keep', { bytes: Buffer.from('other mode') })
  t.mock.method(f.sdk, 'list', listByOffset(f.objects))
  await f.db.enableStorageEncryption()
  await finish(f)
  assert.deepEqual([...f.objects.keys()], ['.e2e/keep'])
})

for (const [backend, remote] of backends) {
  test(`${backend}: migration cleanup recognizes managed paths and expires ciphertext temp files`, async t => {
    const f = await fixture(t, remote), id = randomUUID()
    const unrelated = ['cache/webpack/build.json', 'reports/q3-summary.pdf', 'bundles/readme.txt',
      `reports/${id}.map.br`, `reports/${id}.backup.tmp`, `bundles/${id}.zip`,
      `cache/other/${id}/metadata.json`, 'cache/bundles/not-a-uuid/metadata.json',
      'reports/111111111111111111111111111111111111', `reports/nested/${id}`,
      `cache-encrypted-v1/webpack/build.json.${randomUUID()}.tmp`]
    const legacy = [`reports/${randomUUID()}`, `bundles/${randomUUID()}`, `bundles/${randomUUID()}.map.br`,
      `cache/bundles/${id}/old/metadata.json`, `cache/report-sources/${id}/v1-hash/sources.json.gz`, `cache/repository-code/1/${'a'.repeat(40)}/v1-hash.json.br`]
    for (const path of [...unrelated, ...legacy]) await f.raw.put(path, Buffer.from(path))
    await f.db.enableStorageEncryption()
    const b = await bundle(f), live = await report(f)
    await f.stores.cacheStorage.put(b, 'metadata.json', Buffer.from('live cache'))
    await f.stores.repositoryCodeStorage.put(`1/${'a'.repeat(40)}/v1-hash.json.br`, Buffer.from('live code'))
    const ciphertext = await bytes(f.raw, `reports/${live}`)
    const stale = [`reports/${live}.${randomUUID()}.tmp`, `bundles/${b}.map.br.${randomUUID()}.tmp`,
      `cache/bundles/${b}/metadata.json.${randomUUID()}.tmp`,
      `cache-encrypted-v1/bundles/${b}/metadata.json.${randomUUID()}.tmp`,
      `cache-encrypted-v1/report-sources/${b}/v1-hash/sources.gz.${randomUUID()}.tmp`,
      `cache-encrypted-v1/repository-code/1/${'a'.repeat(40)}/v1-hash.json.br.${randomUUID()}.tmp`]
    for (const path of stale) { await f.raw.put(path, ciphertext); await f.age(path) }
    const recent = `reports/${live}.${randomUUID()}.tmp`
    await f.raw.put(recent, ciphertext)
    const progress = await migrateStorage(f.raw, f.db, key, { maxObjects: 100 })
    assert.equal(progress.cleanupComplete, 0)
    assert.ok(progress.retryAt > Date.now(), 'recent ciphertext temps retain the staging grace period')
    assert.deepEqual(await bytes(f.raw, recent), ciphertext)
    await f.age(recent)
    await finish(f)
    for (const path of [...legacy, ...stale, recent]) assert.equal(await f.raw.head(path), null, path)
    for (const path of unrelated) assert.equal((await bytes(f.raw, path)).toString(), path)
    assert.equal((await f.stores.reportStore.get(live)).toString(), 'private report')
    assert.equal((await buffer((await f.stores.cacheStorage.open(b, 'metadata.json')).stream)).toString(), 'live cache')
    assert.equal((await buffer((await f.stores.repositoryCodeStorage.open(`1/${'a'.repeat(40)}/v1-hash.json.br`)).stream)).toString(), 'live code')
  })
}

for (const [backend, remote] of backends) {
  test(`${backend}: kept repository code, which no row owns, is plaintext until activation, then kept apart, encrypted with the master key bound to its path`, async t => {
    const f = await fixture(t, remote), [a, b] = ['a', 'b'].map(c => c.repeat(40))
    const code = f.stores.repositoryCodeStorage, read = async path => (await buffer((await code.open(path)).stream)).toString()
    await code.put(`1/${a}/v1-old.json.br`, Buffer.from('old code'))
    assert.equal((await bytes(f.raw, `cache/repository-code/1/${a}/v1-old.json.br`)).toString(), 'old code', 'as other caches are')
    await f.db.enableStorageEncryption()
    await assert.rejects(code.open(`1/${a}/v1-old.json.br`), /Managed cache unavailable/u, 'what was kept before is never read')
    assert.equal(await code.exists(`1/${a}/v1-old.json.br`), false)
    for (const [commit, name] of [[a, 'one'], [a, 'two'], [b, 'one']]) await code.put(`1/${commit}/v1-${name}.json.br`, Buffer.from(`${commit[0]} ${name}`))
    await code.put(`2/${a}/v1-one.json.br`, Buffer.from('another repository'))
    const at = `cache-encrypted-v1/repository-code/1/${a}/v1-one.json.br`, stored = await bytes(f.raw, at)
    assertSealed(stored)
    assert.equal(stored.indexOf(Buffer.from('a one')), -1)
    assert.equal(await code.exists(`1/${a}/v1-one.json.br`), true)
    assert.equal(await read(`1/${a}/v1-one.json.br`), 'a one')
    // Another path's ciphertext in its place fails to authenticate.
    await f.raw.put(at, await bytes(f.raw, `cache-encrypted-v1/repository-code/1/${a}/v1-two.json.br`))
    await assert.rejects(read(`1/${a}/v1-one.json.br`), /authenticate|unsupported state/u)
    // A repository's code goes by its prefix, but for the commit kept, in both generations.
    await code.delete('1', b)
    const left = async prefix => (await f.raw.list(prefix, null, 100)).objects.map(object => object.key).toSorted()
    assert.deepEqual(await left('cache/'), [])
    assert.deepEqual(await left('cache-encrypted-v1/'), [`cache-encrypted-v1/repository-code/1/${b}/v1-one.json.br`, `cache-encrypted-v1/repository-code/2/${a}/v1-one.json.br`])
    await code.delete('1')
    assert.deepEqual(await left('cache-encrypted-v1/'), [`cache-encrypted-v1/repository-code/2/${a}/v1-one.json.br`])
    assert.equal(await read(`2/${a}/v1-one.json.br`), 'another repository')
  })
}

// Hundreds of whole chunks, past the multipart threshold; no path depends on the
// size beyond that, so a larger payload only costs time.
test('encryption streams a generated 16 MiB payload with bounded input read-ahead', async t => {
  const f = await fixture(t), id = randomUUID()
  const block = randomBytes(65_536), size = 16 * 1024 * 1024
  const hash = createHash('sha256')
  async function* input() { for (let i = 0; i < size / block.length; i++) { hash.update(block); yield block } }
  await f.raw.put(`reports/${id}`, Readable.from(input(), { objectMode: false }))
  await f.db.insertReport({ id, filename: 'large', contentType: 'application/octet-stream', byteSize: size,
    sha256: hash.digest('base64url'), uploadedBy: null, repoId: null }, Date.now())
  await f.db.enableStorageEncryption()
  await finish(f, { maxObjects: 64 })
  let length = 0
  const opened = await f.stores.reportStore.open(id)
  for await (const chunk of opened.stream) length += chunk.length
  assert.equal(length, size)
  assert.equal(opened.size, size)
})

test('CLI reports status while environment-enabled maintenance resumes deferred cleanup', async t => {
  const f = await fixture(t), id = await report(f)
  const abandoned = `reports/${id}.${randomUUID()}.tmp`
  await f.raw.put(abandoned, Buffer.from('unfinished plaintext write'))
  const run = async (flag, storageEncryptionKey = keyText, mode = 'managed', extra = {}) => {
    const { stdout } = await promisify(execFile)(process.execPath, [join(process.cwd(), 'server-managed/cli.js'), flag, ...(mode ? [mode] : [])], {
      cwd: f.dir, timeout: 10_000, env: { ...process.env, MANAGED_DB_PATH: f.dbPath, MANAGED_STORAGE_ENCRYPTION_KEY: storageEncryptionKey,
        MANAGED_STORAGE_ENCRYPTION_MIGRATE: '', VERCEL_ENV: '',
        DATABASE_URL: '', MANAGED_DATABASE_URL: '', E2E_DATABASE_URL: '', VERCEL: '',
        GITHUB_CLIENT_ID: 'client', GITHUB_CLIENT_SECRET: 'secret', OAUTH_CALLBACK_URL: 'https://app.example/api/oauth/github/callback', ...extra },
    })
    return JSON.parse(stdout.trim().split('\n').at(-1))
  }
  assert.deepEqual(await run('--storage-encryption-status', ''), { encryption: 'disabled' })
  await assert.rejects(run('--migrate-storage'), /Unknown command/u)
  await assert.rejects(run('--unsupported'), /Unknown command/u)
  await assert.rejects(run('--storage-encryption-status', '', null), /requires a deployment mode/u)
  assert.deepEqual(await run('--storage-encryption-status'), { encryption: 'disabled' })
  assert.equal(await f.db.getStorageEncryption(), null, 'status never activates encryption')
  // The combined deployment default must not inspect or initialize DB_PATH.
  const e2ePath = join(f.dir, 'e2e.db')
  await writeFile(e2ePath, 'not a managed database')
  assert.deepEqual(await run('--storage-encryption-status', keyText, 'managed-e2e', { DB_PATH: e2ePath, MANAGED_DB_PATH: undefined }), { encryption: 'disabled' })
  assert.equal(await readFile(e2ePath, 'utf8'), 'not a managed database')
  await f.db.enableStorageEncryption()
  assert.equal((await run('--storage-encryption-status')).complete, false)
  await assert.rejects(run('--storage-encryption-status', ''), /encryption key/u)
  const logs = []
  t.mock.method(console, 'info', (_label, result) => logs.push(JSON.parse(result)))
  const storage = await openStorage(t, f, { storageEncryptionMigrate: true })
  await storage.reapStorage()
  const paused = logs.at(-1)
  assert.equal(paused.complete, true)
  assert.equal(paused.cleanupComplete, false)
  assert.ok(paused.retryAt > Date.now(), 'deferred cleanup exits with a retry time instead of busy-looping')
  await f.age(abandoned)
  await storage.reapStorage()
  const final = logs.at(-1)
  assert.equal(final.complete, true); assert.equal(final.cleanupComplete, true)
  assert.equal(await f.raw.head(abandoned), null)
  assertSealed(await readFile(join(f.dir, 'reports', id)))
})

test('a reader that loaded a legacy row retries if migration replaces its file before open', async t => {
  const f = await fixture(t, true), id = await report(f)
  await f.db.enableStorageEncryption()
  beforeOpen(t, f, `reports/${id}`, () => finish(f))
  assert.equal((await f.stores.reportStore.get(id)).toString(), 'private report')
})

test('pre-activation writes finishing after enable cannot leave new plaintext behind', async t => {
  const f = await fixture(t, true), id = randomUUID()
  const put = f.raw.put.bind(f.raw)
  t.mock.method(f.raw, 'put', async (...args) => { const result = await put(...args); await f.db.enableStorageEncryption(); return result })
  await assert.rejects(f.storage.put(`reports/${id}`, Buffer.from('racing plaintext')), /enabled during upload/u)
  assert.equal(await f.raw.head(`reports/${id}`), null)
})

for (const [backend, remote] of backends) {
  test(`${backend} concurrent migration workers retain one key and resume safely`, async t => {
    const f = await fixture(t, remote), id = await report(f)
    await f.db.enableStorageEncryption()
    await Promise.all([migrateStorage(f.raw, f.db, key), migrateStorage(f.raw, f.db, key)])
    await finish(f)
    assert.equal((await f.stores.reportStore.get(id)).toString(), 'private report')
    assert.equal((await f.db.getStorageEncryption()).migrated, 1)
  })
}

test('a legacy arbitrary bundle beginning with encryption magic still migrates using its original hash', async t => {
  const f = await fixture(t), original = Buffer.from('DeepView.storagelegacy bundle bytes')
  const id = await bundle(f, original)
  await f.db.enableStorageEncryption()
  await f.db.ensureStorageDataKey('bundle', id)
  assert.deepEqual(await f.stores.bundleStore.get(id, null), original)
  await finish(f)
  assert.deepEqual(await f.stores.bundleStore.get(id, null), original)
})

test('activation racing an unencrypted read does not expose the new ciphertext as plaintext', async t => {
  const f = await fixture(t, true), id = await report(f)
  beforeOpen(t, f, `reports/${id}`, async () => { await f.db.enableStorageEncryption(); await finish(f) })
  assert.equal((await f.stores.reportStore.get(id)).toString(), 'private report')
})

test('resuming a disk replacement persists the rename before marking the row encrypted', async t => {
  const f = await fixture(t), id = await report(f)
  await f.db.enableStorageEncryption()
  t.mock.method(f.raw, 'sync', () => { throw new Error('directory sync failed') })
  await assert.rejects(migrateStorage(f.raw, f.db, key), /pending failures/u)
  assert.equal((await f.db.getStorageRow('report', id)).encrypted, 0)
  assertSealed(await bytes(f.raw, `reports/${id}`))
  // The retry observes existing ciphertext: it must sync on this path too.
  await assert.rejects(migrateStorage(f.raw, f.db, key), /pending failures/u)
  assert.equal((await f.db.getStorageRow('report', id)).encrypted, 0)
  t.mock.restoreAll()
  await finish(f)
  assert.equal((await f.db.getStorageRow('report', id)).encrypted, 1)
})

for (const [backend, remote] of backends) {
  test(`${backend}: failed writes clean up only their own plaintext after activation`, async t => {
    const f = await fixture(t, remote), id = randomUUID()
    const body = Buffer.from('DeepView.storage is also a valid plaintext prefix')
    const put = f.raw.put.bind(f.raw)
    t.mock.method(f.raw, 'put', async (...args) => {
      await put(...args)
      await f.db.enableStorageEncryption()
      throw new Error('lost plaintext PUT acknowledgement')
    })
    await assert.rejects(f.storage.put(`reports/${id}`, body), /lost plaintext PUT acknowledgement/u)
    assert.equal(await f.raw.head(`reports/${id}`), null)
  })

  test(`${backend}: legacy cleanup does not mistake orphan plaintext for ciphertext`, async t => {
    const f = await fixture(t, remote), path = `reports/${randomUUID()}`
    await f.raw.put(path, Buffer.from('DeepView.storage orphan plaintext'))
    await f.age(path)
    await f.db.enableStorageEncryption()
    await finish(f)
    assert.equal(await f.raw.head(path), null)
  })
}

test('failed plaintext cleanup preserves a concurrent encrypted replacement', async t => {
  const f = await fixture(t, true)
  const body = Buffer.from('private report'), id = randomUUID()
  const put = f.raw.put.bind(f.raw)
  t.mock.method(f.raw, 'put', async (...args) => {
    await put(...args)
    await insertReport(f.db, id, body)
    t.mock.restoreAll()
    await f.db.enableStorageEncryption()
    await finish(f)
    throw new Error('lost acknowledgement after migration')
  })
  await assert.rejects(f.storage.put(`reports/${id}`, body), /lost acknowledgement/u)
  assert.deepEqual(await f.stores.reportStore.get(id), body)
})

test('an encrypted row with a missing key fails without allocating a replacement key', async t => {
  const f = await fixture(t)
  await f.db.enableStorageEncryption()
  const id = await bundle(f)
  const sql = plainSql(t, f)
  sql.prepare('UPDATE managed_bundle SET data_key = NULL WHERE id = ?').run(id)
  await assert.rejects(f.db.ensureStorageDataKey('bundle', id), /data key/u)
  assert.equal(sql.prepare('SELECT data_key FROM managed_bundle WHERE id = ?').get(id).data_key, null)
})

test('migration deadline aborts a stalled Vercel inventory request without completing cleanup', async t => {
  const f = await fixture(t, true)
  await f.db.enableStorageEncryption()
  t.mock.method(f.sdk, 'list', ({ abortSignal }) => {
    assert.ok(abortSignal, 'inventory must receive the migration signal')
    return untilAborted(abortSignal, 'inventory was not aborted')
  })
  assert.equal((await migrateStorage(f.raw, f.db, key, { maxMs: 100 })).cleanupComplete, 0)
  assert.equal((await f.db.getStorageEncryption()).cleanupComplete, 0)
})

test('payload verification cancels decompression and its input when aborted', async () => {
  const controller = new AbortController()
  // A blocked input also exercises cancellation independently of raw adapters.
  const source = new Readable({ read() {} })
  const job = verifyStoragePayload('bundle', { kind: 'sourcemap', hash: 'unused' }, source, controller.signal)
  controller.abort()
  await assert.rejects(job, { name: 'AbortError' })
  assert.equal(source.destroyed, true)
})

test('streaming verification cancels a stalled input when decompression fails', { timeout: 2000 }, async () => {
  let started = false
  const source = new Readable({ read() { if (!started) { started = true; this.push(Buffer.alloc(64 * 1024, 255)) } } })
  const checked = verifiedStoragePayload('bundle', { kind: 'sourcemap', hash: 'unused' }, source)
  await assert.rejects(buffer(checked), /cannot be decompressed/u)
  assert.equal(source.destroyed, true)
})

test('migration logs its phase at the deadline even while a provider is still unwinding', async t => {
  const f = await fixture(t), id = await report(f)
  await f.db.enableStorageEncryption()
  const aborted = Promise.withResolvers(), blocked = Promise.withResolvers(), logs = []
  t.mock.method(console, 'info', (...args) => logs.push(args))
  t.mock.method(f.raw, 'open', (_path, signal) => {
    signal.addEventListener('abort', () => aborted.resolve(), { once: true })
    return blocked.promise
  })
  const running = migrateStorage(f.raw, f.db, key, { maxMs: 25 })
  try {
    await aborted.promise
    const phases = logs.filter(([label]) => label === 'managed-storage-migration-row-phase:').map(([, value]) => JSON.parse(value))
    const last = phases.at(-1)
    assert.deepEqual(last, { type: 'report', id, phase: 'open-payload', elapsedMs: last.elapsedMs, aborted: true })
    assert.ok(last.elapsedMs >= 0)
    assert.equal((await f.db.getStorageEncryption()).cursor, null, 'diagnostic does not require a finished operation or checkpoint')
    assert.doesNotMatch(JSON.stringify(logs), /private-|reports\/|dataKey|sha512-|test_value/u)
  } finally {
    blocked.reject(new Error('private-provider-details'))
    await running
  }
})

test('corrupt sourcemaps remain pending without turning format errors into cleanup failures', async t => {
  const f = await fixture(t)
  const ids = [await bundle(f, Buffer.from('first'), 'sourcemap'), await bundle(f, Buffer.from('second'), 'sourcemap')]
  await f.raw.put(`bundles/${ids[0]}.map.br`, Buffer.from('broken'))
  await f.raw.put(`bundles/${ids[1]}.map.br`, Buffer.alloc(0))
  await f.db.enableStorageEncryption()
  const result = await migrateStorage(f.raw, f.db, key)
  assert.equal(result.complete, 0)
  assert.deepEqual(result.failures.map(failure => failure.id).toSorted(), ids.toSorted())
  assert.ok(result.failures.every(failure => failure.message === 'Stored sourcemap cannot be decompressed'))
})

test('shutdown cancels a Vercel response body after the request has returned headers', async t => {
  const controller = new AbortController(), f = await fixture(t, true)
  let cancelled = false
  t.mock.method(f.sdk, 'get', () => Promise.resolve({
    statusCode: 200, blob: { size: 100, etag: 'body-version' },
    stream: new ReadableStream({ cancel() { cancelled = true } }),
  }))
  const opened = await f.raw.open(`reports/${randomUUID()}`, controller.signal)
  const reading = buffer(opened.stream)
  controller.abort()
  await assert.rejects(reading, { name: 'AbortError' })
  assert.equal(cancelled, true)
  assert.equal(opened.stream.destroyed, true)
})

test('migration deadline aborts Vercel cleanup deletion without completing the inventory', async t => {
  const f = await fixture(t, true)
  await f.raw.put(legacyCache, Buffer.from('private legacy cache'))
  await f.db.enableStorageEncryption()
  t.mock.method(f.sdk, 'del', (_path, { abortSignal }) => {
    assert.ok(abortSignal, 'deletion must receive the migration signal')
    return untilAborted(abortSignal, 'deletion was not aborted')
  })
  assert.equal((await migrateStorage(f.raw, f.db, key, { maxMs: 100 })).cleanupComplete, 0)
  assert.equal((await f.db.getStorageEncryption()).cleanupComplete, 0)
  t.mock.restoreAll()
  await finish(f)
  assert.equal(await f.raw.head(legacyCache), null)
})

test('Vercel cleanup preserves an encrypted upload awaiting SQL despite rounded Last-Modified', async t => {
  const f = await fixture(t, true), id = randomUUID()
  const state = await f.db.enableStorageEncryption()
  const body = Buffer.from('new upload'), dataKey = await f.stores.reportStore.put(id, body)
  f.objects.get(`.managed/reports/${id}`).uploadedAt = new Date(Math.floor(state.enabledAt / 1000) * 1000)
  await finish(f)
  assert.notEqual(await f.raw.head(`reports/${id}`), null)
  await insertReport(f.db, id, body, { dataKey })
  assert.deepEqual(await f.stores.reportStore.get(id), body)
})

test('Vercel open cancels a response rejected for a missing object version', async t => {
  const f = await fixture(t, true)
  let cancelled = false
  t.mock.method(f.sdk, 'get', () => Promise.resolve({ statusCode: 200, blob: { size: 1 },
    stream: new ReadableStream({ cancel() { cancelled = true } }),
  }))
  await assert.rejects(f.raw.open(`reports/${randomUUID()}`), /missing object version/u)
  assert.equal(cancelled, true)
})

test('disk cleanup skips stray names and symlinks while removing supported plaintext', async t => {
  const f = await fixture(t)
  const warnings = []
  t.mock.method(console, 'warn', (...args) => warnings.push(args.join(' ')))
  await f.raw.put(legacyCache, Buffer.from('legacy source code'))
  await mkdir(join(f.dir, 'cache', '.hidden'))
  await writeFile(join(f.dir, 'cache', '.DS_Store'), 'stray metadata')
  await writeFile(join(f.dir, 'outside'), 'must survive')
  await symlink(join(f.dir, 'outside'), join(f.dir, 'cache', 'linked-source'))
  const id = await report(f)
  await f.db.enableStorageEncryption()
  const result = await finish(f)
  assert.equal(result.complete, 1)
  assert.equal(result.cleanupComplete, 1)
  assert.equal(await f.raw.head(legacyCache), null)
  assert.equal((await f.stores.reportStore.get(id)).toString(), 'private report')
  assert.equal(await readFile(join(f.dir, 'outside'), 'utf8'), 'must survive')
  for (const name of ['.DS_Store', '.hidden', 'linked-source']) assert.ok(warnings.some(line => line.includes(name)))
})

test('unsupported directory fsync permits disk writes, cleanup and migration; real I/O failures still fail', async t => {
  const f = await fixture(t)
  const directory = await openFile(f.dir, 'r'), prototype = Object.getPrototypeOf(directory)
  await directory.close()
  const sync = prototype.sync
  let code = 'EINVAL'
  t.mock.method(prototype, 'sync', async function () {
    if ((await this.stat()).isDirectory()) throw Object.assign(new Error('directory fsync failed'), { code })
    return sync.call(this)
  })
  const id = await report(f)
  await f.raw.put(legacyCache, Buffer.from('source'))
  await f.db.enableStorageEncryption()
  assert.equal((await finish(f)).cleanupComplete, 1)
  assert.equal((await f.stores.reportStore.get(id)).toString(), 'private report')
  await f.stores.reportStore.delete(id)
  code = 'EIO'
  await assert.rejects(f.raw.put(`reports/${randomUUID()}`, Buffer.from('new')), { code: 'EIO' })
})

test('encrypted reads reuse the enabled policy and cache existence/deletion use HEAD without downloading contents', async t => {
  const f = await fixture(t, true)
  await f.db.enableStorageEncryption()
  const b = await bundle(f), r = await report(f)
  await f.stores.cacheStorage.put(b, 'metadata.json', Buffer.from('cached sources'))
  const policy = t.mock.method(f.db, 'getStorageEncryption')
  assert.equal((await f.stores.reportStore.get(r)).toString(), 'private report')
  assert.equal(policy.mock.callCount(), 0)
  f.calls.length = 0
  assert.equal(await f.stores.cacheStorage.exists(b, 'metadata.json'), true)
  await f.stores.cacheStorage.delete(b)
  assert.equal(f.calls.some(call => call.op === 'get'), false)
  assert.ok(f.calls.some(call => call.op === 'head'))
  assert.equal(policy.mock.callCount(), 0)
  await f.db.deleteBundle(b)
  assert.equal(await f.stores.cacheStorage.exists(b, 'metadata.json'), false)
})

test('disk cache prefix deletion prunes empty folders without deleting other bundles', async t => {
  const f = await fixture(t)
  const a = await bundle(f, Buffer.from('a')), b = await bundle(f, Buffer.from('b'))
  await f.stores.cacheStorage.put(a, 'nested/value', Buffer.from('a'))
  await f.stores.cacheStorage.put(b, 'metadata.json', Buffer.from('b'))
  await f.stores.cacheStorage.delete(a)
  await assert.rejects(stat(join(f.dir, 'cache', 'bundles', a)), { code: 'ENOENT' })
  assert.equal(await f.stores.cacheStorage.exists(b, 'metadata.json'), true)
})

test('Vercel migration requests stored representations when compressed downloads have weak ETags', async t => {
  const f = await fixture(t, true, { compressDownloads: true })
  const bundleBody = Buffer.alloc(6 * 1024 * 1024, 42), reportBody = Buffer.from('{"private":"report"}')
  const b = await bundle(f, bundleBody), r = await report(f, reportBody), s = await bundle(f, reportBody, 'sourcemap')
  const paths = [`reports/${r}`, `bundles/${b}`, `bundles/${s}.map.br`]
  const versions = new Map(await Promise.all(paths.map(async path => [`.managed/${path}`, (await f.raw.head(path)).version])))
  const original = await f.sdk.get(`.managed/reports/${r}`, { access: 'private' })
  assert.equal(original.blob.etag, `W/${versions.get(`.managed/reports/${r}`)}`, 'reproduce the weak download/strong metadata mismatch')
  await original.stream.cancel()
  await assert.rejects(f.sdk.put(`.managed/reports/${r}`, reportBody, { ifMatch: original.blob.etag }), f.sdk.BlobPreconditionFailedError)
  f.calls.length = 0
  await f.db.enableStorageEncryption()
  const result = await migrateStorage(f.raw, f.db, key)
  assert.equal(result.complete, 1)
  assert.equal(result.migrated, 3)
  assert.deepEqual(await f.stores.reportStore.get(r), reportBody)
  assert.deepEqual(await f.stores.bundleStore.get(b, null), bundleBody)
  assert.deepEqual(brotliDecompressSync(await f.stores.bundleStore.get(s, 'sourcemap')), reportBody)
  const writes = f.calls.filter(call => call.op === 'put' && call.options.ifMatch)
  assert.equal(writes.length, 3)
  for (const { path, options } of writes) assert.equal(options.ifMatch, versions.get(path), 'use the exact stored version')
  assert.equal(writes.find(call => call.path === `.managed/reports/${r}`).options.multipart, false)
  assert.equal(writes.find(call => call.path === `.managed/bundles/${b}`).options.multipart, true)
  for (const path of paths) assertSealed(await bytes(f.raw, path))
})

test('Vercel migration still preserves a concurrent replacement when requesting strong ETags', async t => {
  const f = await fixture(t, true, { compressDownloads: true }), id = await report(f)
  const path = `.managed/reports/${id}`, replacement = Buffer.from('concurrent replacement')
  const originalVersion = (await f.raw.head(`reports/${id}`)).version
  const put = f.sdk.put
  t.mock.method(f.sdk, 'put', (name, body, options) => {
    if (name === path && options.ifMatch) {
      assert.equal(options.ifMatch, originalVersion)
      f.objects.set(path, { bytes: replacement, uploadedAt: new Date() })
    }
    return put(name, body, options)
  })
  await f.db.enableStorageEncryption()
  const result = await migrateStorage(f.raw, f.db, key)
  assert.equal(result.complete, 0)
  assert.equal((await f.db.getStorageRow('report', id)).encrypted, 0)
  assert.deepEqual(f.objects.get(path).bytes, replacement)
  assert.equal(result.failures.length, 1)
  assert.match(result.failures[0].message, /comparison=different/u)
})

test('Vercel uses single PUTs for small encrypted writes and multipart for large writes', async t => {
  const f = await fixture(t, true)
  await f.db.enableStorageEncryption()
  await report(f, Buffer.from('small'))
  assert.equal(f.calls.findLast(call => call.op === 'put').options.multipart, false)
  await report(f, Buffer.alloc(6 * 1024 * 1024, 42))
  assert.equal(f.calls.findLast(call => call.op === 'put').options.multipart, true)
})

test('an oversized first report advances the cursor so bundles and GitHub tokens can migrate', async t => {
  const f = await fixture(t), id = await report(f, Buffer.alloc(1024 * 1024, 1))
  const bundles = await Promise.all([bundle(f, Buffer.from('one')), bundle(f, Buffer.from('two')), bundle(f, Buffer.from('three'))])
  const user = await f.db.upsertUser(identity(1, 'admin'), Date.now())
  await f.db.setUserTokens(user, { accessToken: 'secret', refreshToken: null, expiresAt: null })
  await f.db.enableStorageEncryption()
  const [first] = await f.db.listStorageMigrationRows(null, 1)
  const stalled = stallOpen(t, f, `reports/${id}`)
  const interrupted = await migrateStorage(f.raw, f.db, key, { maxMs: 25 })
  assert.equal(interrupted.failures.length, 1)
  assert.match(interrupted.failures[0].message, new RegExp(`report ${id}.*MANAGED_STORAGE_ENCRYPTION_MIGRATE_MAX_MS=25`, 'u'))
  assert.equal((await f.db.getStorageEncryption()).cursor, first.position)
  const next = await migrateStorage(f.raw, f.db, key)
  assert.equal(next.complete, 0, 'the skipped report still prevents completion')
  assert.equal(next.migrated, 4, 'three bundles and tokens advance past the large report')
  for (const bundleId of bundles) assert.equal((await f.db.getStorageRow('bundle', bundleId)).encrypted, 1)
  assert.equal(plainSql(t, f).prepare('SELECT gh_tokens_encrypted FROM managed_user WHERE id = ?').get(user).gh_tokens_encrypted, 1)
  stalled.mock.restore()
  assert.equal((await finish(f)).complete, 1)
  assert.equal((await f.stores.reportStore.get(id)).length, 1024 * 1024)
})

test('Vercel previews cannot activate encryption but can validate an already enabled database', async t => {
  const f = await fixture(t)
  await assert.rejects(openStorage(t, f, { vercelPreview: true }), /outside a Vercel preview/u)
  assert.equal(await f.db.getStorageEncryption(), null)
  await openStorage(t, f)
  const preview = await openStorage(t, f, { vercelPreview: true })
  assert.ok(await preview.db.getStorageEncryption())
  await assert.rejects(openStorage(t, f, { vercelPreview: true, storageEncryptionKey: randomBytes(32).toString('base64') }), /encryption key/u)
})

test('keyless reads cache disabled policy briefly; ciphertext and writes force a fresh activation check', async t => {
  const f = await fixture(t, true)
  const keyless = await createEncryptedObjectStorage(f.raw, f.db, null)
  const path = `reports/${await report(f)}`
  const policy = t.mock.method(f.db, 'getStorageEncryption')
  for (let i = 0; i < 3; i++) {
    assert.equal((await keyless.get(path)).toString(), 'private report')
    assert.equal(await keyless.exists(path), true)
    await keyless.delete(`reports/${randomUUID()}`)
  }
  assert.equal(policy.mock.callCount(), 0)
  const now = Date.now()
  const clock = t.mock.method(Date, 'now', () => now + STORAGE_DISABLED_TTL_MS)
  await keyless.exists(path)
  assert.equal(policy.mock.callCount(), 1)
  clock.mock.restore()
  await f.db.enableStorageEncryption()
  const encrypted = await report(f, Buffer.from('new secret'))
  await assert.rejects(keyless.get(`reports/${encrypted}`), /encryption key/u)
  const stale = await createEncryptedObjectStorage(f.raw, f.db, key)
  assert.equal((await stale.get(`reports/${encrypted}`)).toString(), 'new secret')
})

for (const [backend, remote] of backends) {
  test(`${backend} deletion removes both generations of caches without migration`, async t => {
    const f = await fixture(t, remote), id = await bundle(f)
    await f.stores.cacheStorage.put(id, 'metadata.br', Buffer.from('old metadata'))
    await f.stores.reportSourcesStorage.put(`${id}/sources.gz`, Buffer.from('old source'))
    await f.db.enableStorageEncryption()
    await f.stores.cacheStorage.put(id, 'metadata.br', Buffer.from('new metadata'))
    await f.stores.reportSourcesStorage.put(`${id}/sources.gz`, Buffer.from('new source'))
    await f.db.deleteBundle(id)
    await f.stores.cacheStorage.delete(id)
    await f.stores.reportSourcesStorage.delete(id)
    assert.deepEqual((await f.raw.list('cache/', null, 100)).objects, [])
    assert.deepEqual((await f.raw.list('cache-encrypted-v1/', null, 100)).objects, [])
  })
  test(`${backend} missing encrypted payloads return null while storage errors propagate`, async t => {
    const f = await fixture(t, remote)
    await f.db.enableStorageEncryption()
    const b = await bundle(f), r = await report(f)
    await f.raw.delete(`reports/${r}`)
    await f.raw.delete(`bundles/${b}`)
    assert.equal(await f.stores.reportStore.get(r), null)
    assert.equal(await f.stores.bundleStore.open(b, null), null)
    const routes = routesOf(f.db, f.stores), session = await signIn(f.db, 'admin', { role: 'admin' })
    for (const path of [`/api/admin/reports/${r}`, `/api/admin/bundles/${b}`]) {
      assert.deepEqual(await ask(routes, path, { session }), { status: 503, body: { error: 'unavailable' } })
    }
    t.mock.method(f.raw, 'open', () => { throw new Error('storage unavailable') })
    await assert.rejects(f.stores.reportStore.get(r), /storage unavailable/u)
  })
}

test('prefix deletion finishes past stale listings and preserves concurrent replacements', async t => {
  const f = await fixture(t, true), id = randomUUID(), prefix = `cache/bundles/${id}/`
  const changed = `${prefix}changed`, gone = `${prefix}gone`, live = `${prefix}live`
  for (const path of [changed, live]) await f.raw.put(path, Buffer.from('old'))
  const list = t.mock.method(f.raw, 'list', (path, cursor) => Promise.resolve(path === prefix
    ? cursor ? { objects: [{ key: live }], cursor: null } : { objects: [{ key: gone }, { key: changed }], cursor: 'next' }
    : { objects: [], cursor: null }))
  const remove = f.raw.delete.bind(f.raw)
  t.mock.method(f.raw, 'delete', async (path, version, signal) => {
    if (path === changed) await f.raw.put(path, Buffer.from('replacement'))
    return remove(path, version, signal)
  })
  await f.storage.deletePrefix(prefix)
  assert.equal(list.mock.callCount(), 3, 'one traversal of each cache generation')
  assert.equal(await f.raw.head(live), null)
  assert.equal((await bytes(f.raw, changed)).toString(), 'replacement')
})

test('a row interrupted after earlier progress gets one full-budget retry before being skipped', async t => {
  const f = await fixture(t)
  const first = await report(f, Buffer.from('first'), '00000000-0000-0000-0000-000000000001')
  const second = await report(f, Buffer.from('second'), '00000000-0000-0000-0000-000000000002')
  await f.db.enableStorageEncryption()
  const pending = await f.db.listStorageMigrationRows(null, 2)
  stallOpen(t, f, `reports/${second}`)
  const result = await migrateStorage(f.raw, f.db, key, { maxMs: 100 })
  assert.equal(result.cursor, pending[0].position)
  assert.equal(pending[0].id, first)
  assert.equal(result.complete, 0)
  const retry = await migrateStorage(f.raw, f.db, key, { maxMs: 25 })
  assert.equal(retry.failures[0].id, second)
  assert.equal((await f.db.getStorageEncryption()).cursor, pending[1].position)
})

test('a delayed disabled policy response cannot undo a concurrently observed activation', async t => {
  const f = await fixture(t), id = await report(f)
  await f.db.enableStorageEncryption()
  const state = await f.db.getStorageEncryption(), waiting = Promise.withResolvers()
  let calls = 0
  t.mock.method(f.db, 'getStorageEncryption', () => ++calls === 1 ? waiting.promise : Promise.resolve(state))
  const first = f.storage.exists(`reports/${id}`)
  assert.equal(await f.storage.exists(`reports/${id}`), true)
  waiting.resolve(null)
  assert.equal(await first, true)
  assert.equal(await f.storage.exists(`reports/${id}`), true)
  assert.equal(calls, 2)
})
