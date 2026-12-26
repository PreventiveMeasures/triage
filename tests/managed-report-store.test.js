import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createHash, randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import { buffer } from 'node:stream/consumers'
import { setImmediate } from 'node:timers/promises'
import { brotliCompressSync, brotliDecompressSync, constants } from 'node:zlib'
import { STORAGE_MAGIC, decryptStorageStream } from '../server-common/storage-crypto.ts'
import { loadManagedConfig } from '../server-managed/config.ts'
import { openSqliteManagedDb } from '../server-managed/db.ts'
import { createDiskObjectStorage } from '../server-managed/object-storage-disk.ts'
import { openVercelObjectStorage } from '../server-managed/object-storage-vercel.ts'
import { createReportStore } from '../server-managed/report-store.ts'
import { unwrapDataKey } from '../server-managed/storage-db.ts'
import { createEncryptedObjectStorage } from '../server-managed/storage-encryption.ts'
import { migrateStorage } from '../server-managed/storage-maintenance.ts'
import { createManagedStores } from '../server-managed/storage-stores.ts'
import { UPLOAD_CHUNK_BYTES } from '../server-managed/uploads.ts'
import { onlyEnv } from './_env.js'
import { routesOf, signIn } from './_managed-server.js'
import { overSocket } from './_managed-socket.js'
import { insertReport, storageTestKey as key } from './_managed-storage-db.js'
import { managedStores } from './_managed-storage.js'
import { sdkFixture } from './_managed-vercel.js'
import { tempDir } from './_temp-dir.js'

const MiB = 1024 * 1024
const reportBody = Buffer.from(JSON.stringify({ findings: Array.from({ length: 500 }, (_, i) => ({
  id: `finding-${i}`, file: `src/file-${i}.js`, line: i + 1, severity: 'high',
  description: 'Validate the input before storing this record. Private report €😀.\n'.repeat(10),
})) }))

async function fixture(t, remote, encrypted = false) {
  t.mock.method(console, 'info', () => {})
  const dir = await tempDir(t)
  const db = openSqliteManagedDb(join(dir, 'db'), { storageEncryptionKey: key })
  t.after(() => db.close())
  if (encrypted) await db.enableStorageEncryption()
  const blobs = sdkFixture()
  const raw = remote ? await openVercelObjectStorage('token', blobs.sdk) : createDiskObjectStorage(dir)
  const storage = await createEncryptedObjectStorage(raw, db, key)
  const stores = createManagedStores(storage, !remote)
  // Another instance's stores over the same backend and database.
  const instance = (withKey = key) => managedStores(t, raw, { db, key: withKey, disk: !remote })
  return { db, raw, storage, stores, instance, ...blobs }
}

// A report as stored before they were compressed.
async function legacyReport(f, body = reportBody) {
  const id = randomUUID()
  const dataKey = await f.storage.put(`reports/${id}`, body)
  await insertReport(f.db, id, body, { dataKey })
  return { id, dataKey }
}

// Runs `then` once the first compressed copy of the report is stored.
function onceCompressed(t, f, id, then) {
  const put = f.raw.put.bind(f.raw)
  let first = true
  t.mock.method(f.raw, 'put', async (...args) => {
    const result = await put(...args)
    if (first && args[0] === `reports/${id}.br`) { first = false; await then() }
    return result
  })
}

async function decodedStorage(f, id) {
  const identity = `reports/${id}.br`, stored = await f.raw.open(identity)
  const row = await f.db.getStorageRow('report', id)
  if (!row.encrypted) return buffer(stored.stream)
  const dataKey = unwrapDataKey(key, 'report', row)
  try { return buffer((await decryptStorageStream(stored.stream, dataKey, identity)).stream) }
  finally { dataKey.fill(0) }
}

for (const [backend, remote] of [['disk', false], ['Vercel', true]]) {
  for (const encrypted of [false, true]) {
    test(`${backend}: reports compress before encryption=${encrypted} and retain original bytes across instances`, async t => {
      const f = await fixture(t, remote, encrypted), id = randomUUID()
      const dataKey = await f.stores.reportStore.put(id, reportBody)
      await insertReport(f.db, id, reportBody, { dataKey })
      const path = `reports/${id}.br`
      const physical = await buffer((await f.raw.open(path)).stream)
      const encoded = await decodedStorage(f, id)
      assert.deepEqual(encoded, brotliCompressSync(reportBody, { params: { [constants.BROTLI_PARAM_QUALITY]: 9 } }))
      assert.ok(encoded.length < reportBody.length / 5, 'representative report storage is at least 5x smaller')
      assert.deepEqual(brotliDecompressSync(encoded), reportBody, 'decryption yields Brotli bytes, then decompression yields the upload')
      if (encrypted) {
        assert.ok(physical.subarray(0, STORAGE_MAGIC.length).equals(STORAGE_MAGIC))
        assert.notDeepEqual(physical, encoded)
        assert.equal(physical.includes(Buffer.from('Private report')), false)
      } else assert.deepEqual(physical, encoded)
      assert.equal(await f.raw.head(`reports/${id}`), null)
      const row = await f.db.getReport(id)
      assert.equal(row.byteSize, reportBody.length)
      assert.equal(row.sha256, createHash('sha256').update(reportBody).digest('base64url'))
      const cold = await f.instance()
      assert.deepEqual(await cold.reportStore.get(id), reportBody)
      assert.deepEqual(await buffer((await cold.reportStore.open(id)).stream), reportBody)
      await cold.reportStore.delete(id)
      assert.equal(await f.stores.reportStore.get(id), null)
      assert.equal(await f.raw.head(path), null)
    })

    test(`${backend}: the first legacy read compresses encrypted=${encrypted} reports in place using the same key`, async t => {
      const f = await fixture(t, remote, encrypted), { id } = await legacyReport(f)
      const before = await f.db.getStorageRow('report', id)
      assert.equal(await f.raw.head(`reports/${id}.br`), null)
      assert.deepEqual(await f.stores.reportStore.get(id), reportBody)
      assert.equal(await f.raw.head(`reports/${id}`), null)
      const encoded = await decodedStorage(f, id)
      assert.ok(encoded.length < reportBody.length / 5)
      assert.deepEqual(brotliDecompressSync(encoded), reportBody)
      const after = await f.db.getStorageRow('report', id)
      assert.equal(after.dataKey, before.dataKey)
      assert.equal(after.hash, before.hash)
      assert.equal(after.encrypted, before.encrypted)
      const cold = await f.instance()
      assert.deepEqual(await cold.reportStore.get(id), reportBody)
    })
  }

  test(`${backend}: opening a pre-encryption legacy report compresses and encrypts it without running maintenance`, async t => {
    const body = brotliCompressSync(Buffer.from('legacy arbitrary bytes are preserved, including Brotli input'))
    const f = await fixture(t, remote), { id } = await legacyReport(f, body)
    await f.db.enableStorageEncryption()
    assert.deepEqual(await f.stores.reportStore.get(id), body)
    assert.equal(await f.raw.head(`reports/${id}`), null)
    assert.equal((await f.db.getStorageRow('report', id)).encrypted, 1)
    const encoded = await decodedStorage(f, id)
    assert.deepEqual(brotliDecompressSync(encoded), body)
    assert.equal((await f.db.getStorageEncryption()).migrated, 1)
  })

  test(`${backend}: concurrent first reads retain the report's identity and encryption key`, async t => {
    const f = await fixture(t, remote, true), { id, dataKey } = await legacyReport(f)
    const results = await Promise.all([f.stores.reportStore.get(id), f.stores.reportStore.get(id)])
    assert.deepEqual(results, [reportBody, reportBody])
    assert.equal((await f.db.getStorageRow('report', id)).dataKey, dataKey)
    assert.equal(await f.raw.head(`reports/${id}`), null)
    assert.deepEqual(brotliDecompressSync(await decodedStorage(f, id)), reportBody)
  })

  test(`${backend}: a conversion started before activation preserves another reader's completed encrypted copy`, async t => {
    const f = await fixture(t, remote), { id } = await legacyReport(f), stale = await f.instance(null)
    const put = f.raw.put.bind(f.raw)
    let first = true
    t.mock.method(f.raw, 'put', async (...args) => {
      if (first && args[0] === `reports/${id}.br`) {
        first = false
        await f.db.enableStorageEncryption()
        assert.deepEqual(await (await f.instance()).reportStore.get(id), reportBody)
        assert.equal(await f.raw.head(`reports/${id}`), null)
      }
      return put(...args)
    })
    await assert.rejects(stale.reportStore.get(id), /requires its configured encryption key/u)
    assert.deepEqual(await f.stores.reportStore.get(id), reportBody)
    assert.deepEqual(brotliDecompressSync(await decodedStorage(f, id)), reportBody)
  })

  test(`${backend}: encryption activated during a plaintext conversion upgrades the compressed copy before removing the original`, async t => {
    const f = await fixture(t, remote), { id } = await legacyReport(f)
    onceCompressed(t, f, id, () => f.db.enableStorageEncryption())
    assert.deepEqual(await f.stores.reportStore.get(id), reportBody)
    assert.equal((await f.db.getStorageRow('report', id)).encrypted, 1)
    assert.equal(await f.raw.head(`reports/${id}`), null)
    assert.deepEqual(brotliDecompressSync(await decodedStorage(f, id)), reportBody)
  })

  for (const encrypted of [false, true]) {
    test(`${backend}: a lost compression-write acknowledgement retains the original and retries safely (encrypted=${encrypted})`, async t => {
      const f = await fixture(t, remote, encrypted), { id, dataKey } = await legacyReport(f)
      onceCompressed(t, f, id, () => { throw new Error('lost compression write acknowledgement') })
      await assert.rejects(f.stores.reportStore.get(id), /lost compression write acknowledgement/u)
      assert.notEqual(await f.raw.head(`reports/${id}`), null)
      assert.deepEqual(await f.stores.reportStore.get(id), reportBody)
      assert.equal(await f.raw.head(`reports/${id}`), null)
      assert.equal((await f.db.getStorageRow('report', id)).dataKey, dataKey)
    })
  }

  test(`${backend}: deleting a report during conversion cannot leave an accessible compressed copy`, async t => {
    const f = await fixture(t, remote, true), { id } = await legacyReport(f)
    onceCompressed(t, f, id, () => f.db.deleteReport(id))
    await assert.rejects(f.stores.reportStore.get(id), /deleted during compression/u)
    assert.equal(await f.raw.head(`reports/${id}.br`), null)
    assert.equal(await f.stores.reportStore.get(id), null)
  })

  test(`${backend}: migration verifies original report hashes for compressed and legacy representations before marking encrypted`, async t => {
    const f = await fixture(t, remote), id = randomUUID()
    await f.stores.reportStore.put(id, reportBody)
    await insertReport(f.db, id, reportBody)
    const before = await decodedStorage(f, id)
    // Both formats can coexist without allowing migration completion to leave
    // a referenced plaintext representation behind.
    await f.storage.put(`reports/${id}`, reportBody)
    const legacyBody = brotliCompressSync(Buffer.from('legacy bytes that happen to be Brotli'))
    const { id: legacy } = await legacyReport(f, legacyBody)
    await f.db.enableStorageEncryption()
    assert.deepEqual(brotliDecompressSync(await buffer((await f.storage.open(`reports/${id}.br`)).stream)), reportBody)
    assert.deepEqual(await buffer((await f.storage.open(`reports/${legacy}`)).stream), legacyBody)
    let result
    for (let i = 0; i < 20; i++) {
      result = await migrateStorage(f.raw, f.db, key)
      if (result.complete && result.cleanupComplete) break
    }
    assert.equal(result.complete, 1)
    assert.equal(result.cleanupComplete, 1)
    assert.equal(result.migrated, 2)
    for (const path of [`reports/${id}.br`, `reports/${id}`, `reports/${legacy}`]) {
      const physical = await buffer((await f.raw.open(path)).stream)
      assert.ok(physical.subarray(0, STORAGE_MAGIC.length).equals(STORAGE_MAGIC))
    }
    assert.deepEqual(await decodedStorage(f, id), before)
    assert.deepEqual(await f.stores.reportStore.get(id), reportBody)
    assert.deepEqual(await f.stores.reportStore.get(legacy), legacyBody)
    await f.stores.reportStore.delete(id)
    assert.equal(await f.raw.head(`reports/${id}.br`), null)
    assert.equal(await f.raw.head(`reports/${id}`), null)
  })

  test(`${backend}: damaged compressed reports fail without falling back or committing an encryption migration`, async t => {
    for (const [label, encoded] of [['invalid Brotli', Buffer.from('not Brotli')], ['wrong report hash', brotliCompressSync(Buffer.from('wrong report'))]]) {
      await t.test(label, async st => {
        const f = await fixture(st, remote), id = randomUUID(), path = `reports/${id}.br`
        await f.raw.put(path, encoded)
        await insertReport(f.db, id, reportBody)
        await f.db.enableStorageEncryption()
        await assert.rejects(f.stores.reportStore.get(id))
        st.mock.method(console, 'warn', () => {})
        const result = await migrateStorage(f.raw, f.db, key)
        assert.equal(result.complete, 0)
        assert.equal(result.failures.length, 1)
        assert.equal((await f.db.getStorageRow('report', id)).encrypted, 0)
        assert.deepEqual(await buffer((await f.raw.open(path)).stream), encoded)
      })
    }
  })
}

test('closing a compressed report reader also closes its stored source without an unhandled rejection', async () => {
  const source = new Readable({ read() {} })
  const store = createReportStore({ open: () => null }, { open: () => ({ stream: source }) }, () => { throw new Error('no legacy conversion') })
  const opened = await store.open('report')
  opened.stream.destroy()
  await setImmediate()
  assert.equal(source.destroyed, true)
})

test('reports known to have only a compressed copy are read without asking for an original', async () => {
  const asked = [], stored = new Map()
  const blobs = (suffix) => ({
    put(id, bytes) { stored.set(id + suffix, bytes); return Promise.resolve(null) },
    get(id) { return Promise.resolve(stored.get(id + suffix) ?? null) },
    open(id) {
      asked.push(id + suffix)
      const bytes = stored.get(id + suffix)
      return Promise.resolve(bytes ? { size: bytes.length, stream: Readable.from([bytes]) } : null)
    },
    delete(id) { stored.delete(id + suffix); return Promise.resolve() },
  })
  const compressed = blobs('.br'), legacy = blobs('')
  const store = createReportStore(legacy, compressed, (id, bytes) => { stored.set(`${id}.br`, bytes); stored.delete(id); return Promise.resolve() })
  await store.put('uploaded', reportBody)
  assert.deepEqual(await store.get('uploaded'), reportBody)
  assert.deepEqual(asked, ['uploaded.br'], 'an upload has no original to ask for')
  stored.set('old', reportBody)
  asked.length = 0
  assert.deepEqual(await store.get('old'), reportBody)
  assert.deepEqual(await store.get('old'), reportBody)
  assert.deepEqual(asked, ['old', 'old.br', 'old.br'], 'once converted, its original is not asked for again')
  stored.set('elsewhere.br', brotliCompressSync(reportBody))
  asked.length = 0
  assert.deepEqual(await store.get('elsewhere'), reportBody)
  assert.deepEqual(await store.get('elsewhere'), reportBody)
  assert.deepEqual(asked, ['elsewhere', 'elsewhere.br', 'elsewhere.br'])
  stored.delete('elsewhere.br')
  stored.set('elsewhere', reportBody)
  asked.length = 0
  assert.deepEqual(await store.get('elsewhere'), reportBody, 'a compressed copy gone asks for the original after all')
  assert.deepEqual(asked, ['elsewhere.br', 'elsewhere', 'elsewhere.br'])
  await store.delete('uploaded')
  asked.length = 0
  assert.equal(await store.get('uploaded'), null)
  assert.deepEqual(asked, ['uploaded', 'uploaded.br', 'uploaded.br'], 'one gone has its compressed copy asked for again, as a conversion may have written it meanwhile')
})

test('a report not known yet asks for both its copies at once, the original answering where it is still there', async () => {
  let most = 0, pending = 0
  const answer = bytes => new Promise(resolve => {
    pending++; most = Math.max(most, pending)
    setTimeout(() => { pending--; resolve(bytes ? { size: bytes.length, stream: Readable.from([bytes]) } : null) }, 5)
  })
  const copies = new Map([['both', reportBody], ['both.br', brotliCompressSync(Buffer.from('{"stale":true}'))], ['new.br', brotliCompressSync(reportBody)]])
  const converted = []
  const store = createReportStore({ open: id => answer(copies.get(id)) }, { open: id => answer(copies.get(`${id}.br`)) },
    id => { converted.push(id); return Promise.resolve() })
  assert.deepEqual(await store.get('new'), reportBody)
  assert.equal(most, 2, 'one round trip of storage, not two')
  assert.deepEqual(await store.get('both'), reportBody, 'an original left by a conversion that failed is read, and converted again')
  assert.deepEqual(converted, ['both'])
  assert.equal(await store.get('none'), null)
})

test('a report another reader converts while its copies are asked for is read, its compressed copy missed before it was written and its original once deleted', async () => {
  const asked = [], body = '{"findings":[]}', compressed = new Map()
  const opened = bytes => (bytes ? { size: bytes.length, stream: Readable.from([bytes]) } : null)
  const store = createReportStore({ async open() {
    // Its compressed copy asked for by now: it is written, and the original deleted.
    await setImmediate()
    compressed.set('converted', brotliCompressSync(Buffer.from(body)))
    return null
  } }, { open(id) { asked.push(id); return Promise.resolve(opened(compressed.get(id))) } }, () => assert.fail('converted elsewhere'))
  assert.equal((await store.get('converted'))?.toString(), body)
  assert.deepEqual(asked, ['converted', 'converted'])
})

test('the 25 MiB default accepts an 11 MiB report and preserves downloads and deduplication after encrypted compression', async t => {
  onlyEnv(t, {
    GITHUB_CLIENT_ID: 'client', GITHUB_CLIENT_SECRET: 'secret', SESSION_COOKIE_NAME: 'sid',
    OAUTH_CALLBACK_URL: 'http://localhost/api/oauth/github/callback',
  })
  const config = { ...loadManagedConfig(), serverless: true }
  const f = await fixture(t, true, true)
  const send = await overSocket(t, routesOf(f.db, { config, ...f.stores }), await signIn(f.db, 'admin', { role: 'admin', config }))
  const advertised = JSON.parse((await send('/api/config')).bytes)
  assert.equal(advertised.managed.uploadMaxBytes.reports, 25 * MiB)
  const body = Buffer.from(JSON.stringify({ findings: [], padding: 'report content '.repeat(Math.ceil(11 * MiB / 15)) }))
  const count = Math.ceil(body.length / UPLOAD_CHUNK_BYTES), uploadId = randomUUID()
  for (let i = 0; i < count; i++) {
    assert.equal((await send(`/api/admin/uploads/reports/${uploadId}/${i}`, 'POST', body.subarray(i * UPLOAD_CHUNK_BYTES, (i + 1) * UPLOAD_CHUNK_BYTES))).status, 200)
  }
  const upload = await send('/api/admin/reports', 'POST', '', {
    'content-type': 'application/json', 'x-report-filename': 'large.json',
    'x-upload-id': uploadId, 'x-upload-parts': String(count), 'x-upload-size': String(body.length),
  })
  assert.equal(upload.status, 201)
  const record = JSON.parse(upload.bytes)
  assert.equal(record.byteSize, body.length)
  assert.equal(record.sha256, createHash('sha256').update(body).digest('base64url'))
  const encoded = await decodedStorage(f, record.id)
  assert.ok(encoded.length < body.length / 5)
  const download = await send(`/api/admin/reports/${record.id}`)
  assert.equal(download.status, 200)
  assert.equal(Number(download.headers['content-length']), body.length)
  assert.deepEqual(download.bytes, body)
  const duplicate = await send('/api/admin/reports', 'POST', body, { 'x-report-filename': 'renamed.json' })
  assert.equal(duplicate.status, 200)
  assert.equal(JSON.parse(duplicate.bytes).id, record.id)
  assert.equal(JSON.parse(duplicate.bytes).deduped, true)
  const oversizedBytes = 26 * MiB, oversizedId = randomUUID()
  assert.equal((await send(`/api/admin/uploads/reports/${oversizedId}/0`, 'POST', Buffer.alloc(UPLOAD_CHUNK_BYTES, 42))).status, 200)
  const oversized = await send('/api/admin/reports', 'POST', '', {
    'x-upload-id': oversizedId, 'x-upload-parts': String(Math.ceil(oversizedBytes / UPLOAD_CHUNK_BYTES)), 'x-upload-size': String(oversizedBytes),
  })
  assert.equal(oversized.status, 413)
  assert.equal(JSON.parse(oversized.bytes).error, 'too-large')
  assert.equal((await f.raw.list('uploads/', null, 100)).objects.length, 0)
  assert.equal((await f.db.listReports()).length, 1)
})
