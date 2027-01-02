// `server-e2e/objstore/` over SQLite and the filesystem: what every store does (_objstore-store-contract.js), and what only this
// one has. tests/sync-server-objstore.test.js has the WebSocket round trips, tests/objstore-server-races.test.js the races.

import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import path from 'node:path'

import { abortPut, beginPut, getLive, isValidContentHash, isValidSignature, isValidStagingId, isValidTag, listLive } from '../server-e2e/objstore/store.ts'
import { stagingFilePath } from '../server-e2e/objstore/fs.ts'
import { reapOrphans } from '../server-e2e/objstore/reaper.ts'
import { initObjstore } from '../server-e2e/objstore/init.ts'
import { extractBearer, newTokenSecret, signToken, verifyToken } from '../server-e2e/objstore/tokens.ts'
import { RANDOM_ID, SIGNATURE, TWO_HOURS, chash, fakeBegin, openStore } from './_objstore-store.js'
import { storeContract } from './_objstore-store-contract.js'

storeContract(openStore)

const wiring = {
  reapIntervalMs: 60_000, send: () => {}, broadcast: () => {}, publishObjPut: () => {}, publishObjDeleted: () => {},
  getNonce: () => undefined, debug: false,
}

describe('initObjstore — auth-gate config guard', () => {
  it('throws when authGate is wired without sendUnauthorized (fail-loud, not fail-open)', () => {
    // The gate fires only with both, so one alone would let unauthenticated first writes in.
    assert.throws(() => initObjstore({ authGate: () => Promise.resolve(true) }), /authGate requires sendUnauthorized/u)
  })

  it('accepts a complete auth config (both authGate and sendUnauthorized)', async t => {
    const { handle } = openStore(t)
    const init = initObjstore({ ...wiring, handle, authGate: () => Promise.resolve(true), sendUnauthorized: () => {} })
    assert.equal(typeof init.stopReaper, 'function')
    // Also waits out the startup sweep, which would outlive the database.
    await init.stopReaper()
  })
})

describe('initObjstore — reaper disable (OBJSTORE_REAP_DISABLED)', () => {
  it('reapDisabled skips automatic sweeps but retains explicit cleanup', async t => {
    const { handle, stage, backdate, stagingRow } = openStore(t)
    const stale = await stage()
    backdate(stale.stagingId)
    const init = initObjstore({ ...wiring, handle, reapDisabled: true })
    assert.ok(init.handlers && init.restDeps, 'objstore still wired with the reaper off')
    await init.startupReap
    assert.equal(existsSync(stale.path), true, 'stale staging blob NOT reaped (reaper disabled)')
    assert.ok(await stagingRow(stale.stagingId), 'stale staging row NOT reaped (reaper disabled)')
    await init.reap()
    await init.stopReaper()
    assert.equal(existsSync(stale.path), false, 'explicit cleanup still collects the orphan')
  })
})

describe('openObjstore — schema', () => {
  it('creates both tables on a fresh DB', async t => {
    const { handle } = openStore(t)
    assert.deepEqual(await listLive(handle, 'ws-1'), [])
    assert.equal(await getLive(handle, 'ws-1', 'res-1'), null)
  })

  it('CHECK constraints reject negative version / length values (operator-write guard)', t => {
    // STRICT checks a column's type, not its range, and a version below zero would corrupt commitPut's arithmetic.
    const { query } = openStore(t)
    const insertObject = (version, contentLength) => query(`
      INSERT INTO workspace_object
        (workspace_tag, resource_tag, version, incarnation, content_hash, content_length, signature, put_at)
      VALUES ('ws', 'res', $1, 'inc', 'hash', $2, 'sig', 1)
    `, [version, contentLength])
    assert.throws(() => insertObject(-1, 0), /CHECK constraint failed/u, 'version >= 0')
    assert.throws(() => insertObject(0, -1), /CHECK constraint failed/u, 'content_length >= 0')
    insertObject(0, 0)

    const insertStaging = (stagingId, prevVersion, expectedLength) => query(`
      INSERT INTO workspace_object_staging
        (workspace_tag, resource_tag, staging_id, prev_version, expected_length, content_hash, signature, begun_at)
      VALUES ('ws', 'res', $1, $2, $3, 'hash', 'sig', 1)
    `, [stagingId, prevVersion, expectedLength])
    assert.throws(() => insertStaging('a', 0, -1), /CHECK constraint failed/u, 'expected_length >= 0')
    assert.throws(() => insertStaging('b', -1, 16), /CHECK constraint failed/u, 'prev_version >= 0 when present')
    insertStaging('c', null, 16) // a first write's
    insertStaging('d', 0, 0)
  })
})

describe('truncation invariant — a partial upload never becomes live', () => {
  it('size-mismatch commitPut leaves live unchanged; same-resourceTag retry uses retry bytes', async t => {
    const { handle, stage, livePath } = openStore(t)
    const truncated = await stage({ resourceTag: 'foo', expectedLength: 100 }, Buffer.alloc(50))
    assert.deepEqual(await truncated.commit(), { ok: false, reason: 'size-mismatch' })
    assert.equal(await getLive(handle, 'ws-1', 'foo'), null)
    assert.equal(existsSync(livePath(chash('foo'))), false)
    await abortPut(handle, 'ws-1', 'foo', truncated.stagingId) // as the REST handler does then

    const bytes = Buffer.from('R'.repeat(100))
    const retry = await stage({ resourceTag: 'foo' }, bytes)
    assert.notEqual(retry.stagingId, truncated.stagingId, 'retry gets a fresh stagingId')
    const { ok, row } = await retry.commit()
    assert.equal(ok, true)
    assert.equal(row.version, 1)
    assert.equal(row.contentLength, 100)
    assert.deepEqual(readFileSync(livePath(chash('foo'))), bytes)
  })
})

describe('reapOrphans — malformed staging rows', () => {
  const insertStale = (handle, resourceTag, stagingId) =>
    handle.insertStaging.run('ws-1', resourceTag, stagingId, null, null, 1, chash('x'), SIGNATURE, Date.now() - TWO_HOURS)

  it('preserves the staging file of a row whose resource_tag is malformed (valid ws+sid pin the file)', async t => {
    const { handle, objDir, stagingRow } = openStore(t)
    await insertStale(handle, 'bad/resource', RANDOM_ID)
    const file = stagingFilePath(objDir, 'ws-1', RANDOM_ID)
    mkdirSync(path.dirname(file), { recursive: true })
    writeFileSync(file, 'would-be-corrupted')
    await reapOrphans(handle)
    assert.equal(existsSync(file), true, 'reaper must preserve staging files pinned by a (malformed-other-field) row')
    assert.ok(await stagingRow(RANDOM_ID), 'malformed-resource_tag row should not be deleted by the reaper')
  })

  it('skips a staging row with a malformed staging_id (path-traversal guard)', async t => {
    const { handle, objDir, stagingRow } = openStore(t)
    await insertStale(handle, 'res-1', '../../etc/passwd')
    const canary = path.join(objDir, '..', 'reaper-canary')
    writeFileSync(canary, 'do not delete')
    await reapOrphans(handle)
    assert.equal(existsSync(canary), true, 'reaper must not traverse outside its dir')
    assert.ok(await stagingRow('../../etc/passwd'), 'malformed-staging_id row should not be deleted by the reaper')
  })
})

describe('input validation', () => {
  it('rejects non-base64url tag shapes at the wire boundary', () => {
    assert.equal(isValidTag(''), false)
    assert.equal(isValidTag('a'.repeat(257)), false, 'caps at 256 chars')
    assert.equal(isValidTag('a/b'), false, 'no `/` in base64url')
    assert.equal(isValidTag('valid_tag-1'), true)
    assert.equal(isValidContentHash('a'.repeat(43)), true)
    assert.equal(isValidContentHash('a'.repeat(42)), false)
    assert.equal(isValidSignature('a'.repeat(86)), true)
    assert.equal(isValidSignature('a'.repeat(85)), false)
    assert.equal(isValidStagingId('a'.repeat(22)), true)
    assert.equal(isValidStagingId('a'.repeat(21)), false)
    assert.equal(isValidStagingId('../../etc/passwd'), false, 'path-bearing staging_id rejected')
  })
})

describe('token payload validation', () => {
  const secret = newTokenSecret()
  const exp = Date.now() + 60_000
  const put = { op: 'put', tag: 't', res: 'r', sid: 's', len: 1024, exp }
  const get = { op: 'get', tag: 't', res: 'r', ver: 1, inc: 'i', exp }

  it('verifyToken accepts a well-formed put and get', () => {
    for (const payload of [put, get]) assert.equal(verifyToken(secret, signToken(secret, payload))?.op, payload.op)
  })

  it('verifyToken rejects a forged signature even when payload shape is valid', () => {
    assert.equal(verifyToken(secret, signToken(newTokenSecret(), put)), null)
  })

  for (const [name, payload] of Object.entries({
    'an expired token': { ...get, exp: Date.now() - 1 },
    'a missing op': { ...put, op: undefined },
    'an unknown op': { ...put, op: 'patch' },
    // Past 2^53-1 an integer no longer equals only itself once parsed, so it could pass for another length or version.
    'an unsafe-integer len': { ...put, len: Number.MAX_SAFE_INTEGER + 1 },
    'an unsafe-integer ver': { ...get, ver: Number.MAX_SAFE_INTEGER + 1 },
    'an unsafe-integer exp': { ...put, exp: Number.MAX_SAFE_INTEGER + 1 },
    'a NaN exp': { ...put, exp: NaN },
    'a negative len': { ...put, len: -1 },
    'a negative ver': { ...get, ver: -1 },
    'a non-string sid': { ...put, sid: 123 },
    'a non-number ver': { ...get, ver: 'v1' },
    'a get without its incarnation': { ...get, inc: undefined },
    'a non-string inc': { ...get, inc: 123 },
  })) {
    it(`verifyToken rejects ${name}`, () => assert.equal(verifyToken(secret, signToken(secret, payload)), null))
  }

  it('extractBearer is case-insensitive on scheme but strict on shape', () => {
    for (const [header, token, why] of [
      ['Bearer abc.def', 'abc.def'],
      ['bearer abc.def', 'abc.def'],
      ['Bearer  abc.def  ', 'abc.def', 'trailing whitespace tolerated'],
      ['Bearer\tabc.def', 'abc.def', 'a tab may separate them too'],
      ['Bearer \t abc.def', 'abc.def', 'mixed whitespace allowed'],
      ['Basic abc.def', null],
      ['Bearer', null, 'no token component'],
      ['Bearer   ', null, 'whitespace-only after scheme'],
      ['', null, 'empty header'],
      [undefined, null],
      [null, null],
    ]) assert.equal(extractBearer(header), token, why ?? String(header))
  })
})

describe('directory layout', () => {
  it('places committed files under ${OBJSTORE_DIR}/${tag}/${contentHash}.bin', async t => {
    const { objDir, put } = openStore(t)
    await put()
    assert.deepEqual(readdirSync(path.join(objDir, 'ws-1')).filter((n) => n.endsWith('.bin')), [`${chash('res-1')}.bin`])
  })

  it('places staging files under ${OBJSTORE_DIR}/${tag}/.staging/${stagingId}.bin, each attempt its own', async t => {
    const { handle, objDir } = openStore(t)
    const begun = await Promise.all([beginPut(handle, fakeBegin()), beginPut(handle, fakeBegin())])
    assert.notEqual(begun[0].stagingId, begun[1].stagingId)
    for (const { stagingId, filePath } of begun) assert.equal(filePath, path.join(objDir, 'ws-1', '.staging', `${stagingId}.bin`))
  })
})
