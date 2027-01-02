// The objstore with its blobs in Vercel Blob (`server-e2e/objstore/blob-vercel.ts`), over an in-memory stand-in for the SDK: what
// it calls the SDK with, what it makes of its errors, and that a PUT, a GET, a delete and the reaper work as over a directory.

import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { Readable, Writable } from 'node:stream'
import { buffer } from 'node:stream/consumers'
import { pipeline } from 'node:stream/promises'

import { openVercelBlobBackend } from '../server-e2e/objstore/blob-vercel.ts'
import { abortPut, beginPut, deleteObject, getLive } from '../server-e2e/objstore/store.ts'
import { reapOrphans } from '../server-e2e/objstore/reaper.ts'
import { handleRest } from '../server-e2e/objstore/rest.ts'
import { mintGetToken, newTokenSecret } from '../server-e2e/objstore/tokens.ts'
import { RANDOM_ID, TWO_HOURS, chash, fakeBegin, openStore, storeFixture } from './_objstore-store.js'

class MockBlobNotFoundError extends Error {
  constructor() { super('Vercel Blob: The requested blob does not exist') }
}

// What the backend uses of `@vercel/blob`, over `blobs` (pathname → { bytes, uploadedAt }).
function mockSdk() {
  const blobs = new Map(), calls = []
  const stored = (pathname) => {
    const blob = blobs.get(pathname)
    if (!blob) throw new MockBlobNotFoundError()
    return blob
  }
  const sdk = {
    put: async (pathname, body) => { blobs.set(pathname, { bytes: await buffer(body), uploadedAt: Date.now() }) },
    head: (pathname) => ({ size: stored(pathname).bytes.length }),
    get: (pathname) => {
      const { bytes } = stored(pathname)
      return { statusCode: 200, stream: new Blob([bytes]).stream(), blob: { size: bytes.length } }
    },
    copy: (from, to) => { blobs.set(to, { bytes: stored(from).bytes, uploadedAt: Date.now() }) },
    del: (pathname) => { stored(pathname); blobs.delete(pathname) },
    // 'folded': the blobs right under the prefix, and the folders beside them.
    list: ({ prefix = '', mode }) => {
      const found = [...blobs].filter(([pathname]) => pathname.startsWith(prefix)).map(([pathname, { uploadedAt }]) => ({ pathname, uploadedAt }))
      if (mode !== 'folded') return { blobs: found, hasMore: false }
      const nested = ({ pathname }) => pathname.includes('/', prefix.length)
      const folders = found.filter(nested).map(({ pathname }) => pathname.slice(0, pathname.indexOf('/', prefix.length) + 1))
      return { blobs: found.filter((blob) => !nested(blob)), folders: [...new Set(folders)], hasMore: false }
    },
  }
  for (const [fn, answer] of Object.entries(sdk)) sdk[fn] = (...args) => { calls.push({ fn, args }); return Promise.try(answer, ...args) }
  return { sdk: { ...sdk, BlobNotFoundError: MockBlobNotFoundError }, blobs, calls }
}

// The store over SQLite, its blobs in the stand-in: named there as in a directory, hence no `objDir`.
async function openVercelStore(t) {
  const { handle, query } = openStore(t), { sdk, blobs, calls } = mockSdk()
  handle.blob = await openVercelBlobBackend({ token: 'test-token', sdk })
  // Nor has the handle one in production.
  delete handle.dir
  // As rest.ts writes a body.
  const write = async (tag, stagingId, bytes) => {
    const writer = await handle.blob.openStagingWriter(tag, stagingId)
    await pipeline(Readable.from([bytes]), writer.writable)
    await writer.finalize()
  }
  return { ...storeFixture(handle, { objDir: '', query, write }), sdk, blobs, calls }
}

// A GET through the REST handler, with just what it uses of a request and a response.
async function restGet(handle, secret, url, token) {
  const chunks = [], res = new Writable({ write(chunk, _encoding, done) { chunks.push(chunk); done() } })
  res.headersSent = false
  res.writeHead = (status) => { res.statusCode = status; res.headersSent = true; return res }
  const deps = { handle, secret, broadcast: () => {}, publishObjPut: () => {}, debug: false }
  await handleRest(deps, { method: 'GET', url, headers: { authorization: `Bearer ${token}` } }, res)
  return { status: res.statusCode, body: Buffer.concat(chunks) }
}

describe('vercel blob backend — happy path', () => {
  it('begin → put bytes → commit promotes staging → live', async t => {
    const { handle, blobs, stage, livePath } = await openVercelStore(t)
    const staged = await stage()
    assert.equal(blobs.has(staged.path), true)
    assert.equal(await handle.blob.statStaging('ws-1', staged.stagingId), 16)
    const { ok, row } = await staged.commit()
    assert.equal(ok, true)
    assert.equal(row.version, 1)
    assert.equal(blobs.get(livePath(chash('res-1'))).bytes.length, 16)
    assert.equal(blobs.has(staged.path), false)
    assert.equal((await getLive(handle, 'ws-1', 'res-1'))?.version, 1)
  })

  it('beginPut gives no file path: the blob has none', async t => {
    const { handle } = await openVercelStore(t)
    const begin = await beginPut(handle, fakeBegin())
    assert.equal(begin.ok, true)
    assert.equal(begin.filePath, undefined)
  })

  it('openLiveReader streams the bytes back', async t => {
    const { handle, put } = await openVercelStore(t)
    const payload = Buffer.from('hello-vercel-blob')
    assert.equal((await put({}, payload)).ok, true)
    const opened = await handle.blob.openLiveReader('ws-1', chash('res-1'))
    assert.equal(opened.ok, true)
    assert.equal(opened.reader.size, payload.length)
    assert.deepEqual(await buffer(opened.reader.stream), payload)
  })
})

describe('vercel blob backend — error & race surfaces', () => {
  it('statStaging returns null on not-found (not a throw)', async t => {
    const { handle } = await openVercelStore(t)
    assert.equal(await handle.blob.statStaging('ws-1', RANDOM_ID), null)
  })

  it('openLiveReader returns unavailable (NOT not-found) when the blob is missing', async t => {
    // Only the REST layer, which knows the row, can tell that a resource is not there (404).
    const { handle } = await openVercelStore(t)
    assert.deepEqual(await handle.blob.openLiveReader('ws-1', chash('absent')), { ok: false, reason: 'unavailable', detail: 'vercel-get-not-found' })
  })

  it('openLiveReader falls back to head() when get() reports size 0 (Vercel private-read quirk)', async t => {
    const { handle, sdk, calls, put } = await openVercelStore(t)
    const payload = Buffer.from('private-read-needs-head'), { get } = sdk
    assert.equal((await put({}, payload)).ok, true)
    sdk.get = async (...args) => ({ ...await get(...args), blob: { size: 0 } })
    calls.length = 0
    const opened = await handle.blob.openLiveReader('ws-1', chash('res-1'))
    assert.equal(opened.ok, true)
    assert.equal(opened.reader.size, payload.length)
    assert.equal(calls.some((x) => x.fn === 'head'), true, 'expected a head() fallback')
    assert.deepEqual(await buffer(opened.reader.stream), payload)
  })

  it('REST GET → 503 (not 404) when the live row is present but the blob bytes are gone', async t => {
    // As when the GC races a new version, or the blob has not reached the edge yet. The client retries a 503, but gives up on a 404.
    const { handle, blobs, put, livePath } = await openVercelStore(t)
    const payload = Buffer.from('objstore-link-bytes'), secret = newTokenSecret()
    const { row } = await put({}, payload)
    const { token } = mintGetToken(secret, 'ws-1', 'res-1', row.version, row.incarnation)
    assert.deepEqual(await restGet(handle, secret, '/api/objstore/ws-1/res-1', token), { status: 200, body: payload }, 'link serves bytes while the blob is present')
    assert.equal(blobs.delete(livePath(row.contentHash)), true)
    const gone = await restGet(handle, secret, '/api/objstore/ws-1/res-1', token)
    assert.equal(gone.status, 503, 'row present + bytes gone → 503 unavailable')
    assert.deepEqual(JSON.parse(gone.body), { error: 'unavailable' })
  })

  it('unlinkStaging / unlinkLive tolerate not-found (idempotent)', async t => {
    const { handle } = await openVercelStore(t)
    await handle.blob.unlinkStaging('ws-1', RANDOM_ID)
    await handle.blob.unlinkLive('ws-1', 'res-not-there')
  })

  it('abortPut after a partial upload cleans the staging blob and the row', async t => {
    const { handle, blobs, stage, stagingRow } = await openVercelStore(t)
    const { stagingId, path } = await stage()
    assert.equal(blobs.has(path), true)
    await abortPut(handle, 'ws-1', 'res-1', stagingId)
    assert.equal(blobs.has(path), false)
    assert.equal(await stagingRow(stagingId), undefined)
  })

  it('deleteObject drops the live row; the reaper GCs the unreferenced blob past the grace window', async t => {
    const { handle, blobs, put, livePath } = await openVercelStore(t)
    const { row } = await put(), live = livePath(chash('res-1'))
    assert.equal(blobs.has(live), true)
    assert.deepEqual(await deleteObject(handle, 'ws-1', 'res-1', 1, row.incarnation), { ok: true, deletedVersion: 1 })
    assert.equal(blobs.has(live), true)
    blobs.get(live).uploadedAt = Date.now() - TWO_HOURS
    await reapOrphans(handle)
    assert.equal(blobs.has(live), false)
  })
})

describe('vercel blob backend — listing for the reaper', () => {
  it('lists workspace tags, live blob hashes, and staging ids', async t => {
    const { handle, put, stage } = await openVercelStore(t), staged = {}
    for (const workspaceTag of ['ws-A', 'ws-B']) {
      await put({ workspaceTag, resourceTag: 'r' })
      staged[workspaceTag] = (await stage({ workspaceTag, resourceTag: 'r2' })).stagingId
    }
    assert.deepEqual((await handle.blob.listWorkspaceTags()).toSorted(), ['ws-A', 'ws-B'])
    for (const tag of ['ws-A', 'ws-B']) {
      const live = await handle.blob.listLiveBlobs(tag)
      assert.deepEqual(live.map((b) => b.hash), [chash('r')])
      assert.equal(typeof live[0].modifiedMs, 'number')
      assert.deepEqual(await handle.blob.listStagingIds(tag), [staged[tag]])
    }
  })

  it('reaper GCs a stranded live blob (row deleted out-of-band) once past the grace window', async t => {
    const { handle, blobs, put, dropRow, livePath } = await openVercelStore(t)
    await put()
    dropRow()
    const live = livePath(chash('res-1'))
    await reapOrphans(handle)
    assert.equal(blobs.has(live), true, 'grace window protects a recent blob')
    blobs.get(live).uploadedAt = Date.now() - TWO_HOURS
    await reapOrphans(handle)
    assert.equal(blobs.has(live), false, 'reaper unlinks the stranded live blob')
  })

  it('reaper drops a stranded staging blob whose row was never inserted', async t => {
    const { handle, blobs, write } = await openVercelStore(t)
    await write('ws-1', RANDOM_ID, Buffer.alloc(8))
    assert.equal(blobs.has(`ws-1/.staging/${RANDOM_ID}.bin`), true)
    await reapOrphans(handle)
    assert.equal(blobs.has(`ws-1/.staging/${RANDOM_ID}.bin`), false)
  })
})

describe('vercel blob backend — SDK call shape', () => {
  it('put uses access:private + allowOverwrite + multipart', async t => {
    const { calls, write } = await openVercelStore(t)
    await write('ws-1', RANDOM_ID, Buffer.alloc(4))
    const [pathname, , options] = calls.find((c) => c.fn === 'put').args
    assert.equal(pathname, `ws-1/.staging/${RANDOM_ID}.bin`)
    assert.equal(options.access, 'private')
    assert.equal(options.allowOverwrite, true)
    assert.equal(options.multipart, true)
    assert.equal(options.token, 'test-token')
  })

  it('copy uses access:private and references the canonical staging+live pathnames', async t => {
    const { calls, stage } = await openVercelStore(t)
    const { stagingId, commit } = await stage()
    await commit()
    const [from, to, options] = calls.find((c) => c.fn === 'copy').args
    assert.equal(from, `ws-1/.staging/${stagingId}.bin`)
    assert.equal(to, `ws-1/${chash('res-1')}.bin`)
    assert.equal(options.access, 'private')
    assert.equal(options.token, 'test-token')
  })

  it('get uses access:private with the token', async t => {
    const { handle, calls, put } = await openVercelStore(t)
    await put()
    calls.length = 0
    assert.equal((await handle.blob.openLiveReader('ws-1', chash('res-1'))).ok, true)
    assert.deepEqual(calls, [{ fn: 'get', args: [`ws-1/${chash('res-1')}.bin`, { access: 'private', useCache: false, token: 'test-token' }] }])
  })
})
