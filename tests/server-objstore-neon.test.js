// The objstore over Neon (`server-e2e/objstore/store-neon.ts`), in-process (_neon-pglite.js), with its blobs in a directory as over
// SQLite: what every store does (_objstore-store-contract.js), and two replicas on one database and blob store.

import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import { deleteObject, getLive, listLive } from '../server-e2e/objstore/store.ts'
import { freshNeonObjstore } from './_neon-pglite.js'
import { chash, onto, storeFixture } from './_objstore-store.js'
import { storeContract } from './_objstore-store-contract.js'

async function openStore(t) {
  const { handle, objDir, pg, reopen, cleanup } = await freshNeonObjstore()
  t.after(cleanup)
  return { ...storeFixture(handle, { objDir, query: async (sql, params) => (await pg.query(sql, params)).rows }), reopen }
}

async function twoReplicas(t) {
  const one = await openStore(t)
  return [one, storeFixture(await one.reopen(), one)]
}

storeContract(openStore)

describe('openNeonObjstore — schema (PGlite)', () => {
  it('creates the two objstore tables on a fresh DB', async t => {
    const { query } = await openStore(t)
    assert.deepEqual((await query(
      `SELECT table_name FROM information_schema.tables
       WHERE table_schema = 'public' AND table_name LIKE 'workspace_object%'
       ORDER BY table_name`,
    )).map((r) => r.table_name), ['workspace_object', 'workspace_object_staging'])
  })

  it('a second openNeonObjstore on the same DB is idempotent (committed row visible cross-handle)', async t => {
    const { put, reopen } = await openStore(t)
    const { row } = await put()
    assert.equal(row.version, 1)
    assert.deepEqual(await listLive(await reopen(), 'ws-1'), [row])
  })
})

describe('commit version-CAS — cross-replica races (two Handles, one PGlite)', () => {
  // Without a lock, only the insert or update that checks the version decides who wins; the losers rebase off a `conflict`.

  it('two replicas racing a first-write: exactly one inserts v1, the other conflicts', async t => {
    const [one, two] = await twoReplicas(t)
    const a = await one.stage({ contentHash: chash('A') }), b = await two.stage({ contentHash: chash('B') })
    const results = await Promise.all([a.commit(), b.commit()])
    assert.equal(results.filter((r) => r.ok).length, 1, 'exactly one first-write wins (insertLiveIfAbsent)')
    assert.equal(results.filter((r) => !r.ok && r.reason === 'conflict').length, 1)
    assert.equal((await listLive(one.handle, 'ws-1')).length, 1, 'one live row, no fork')
  })

  it('two replicas racing a re-upload off the same base version: one wins v2, the other conflicts', async t => {
    const [one, two] = await twoReplicas(t)
    const base = onto((await one.put()).row)
    const a = await one.stage({ ...base, contentHash: chash('A@v2') }), b = await two.stage({ ...base, contentHash: chash('B@v2') })
    const results = await Promise.all([a.commit(), b.commit()])
    const losers = results.filter((r) => !r.ok && r.reason === 'conflict'), winners = results.filter((r) => r.ok)
    assert.equal(winners.length, 1, 'exactly one re-upload wins (updateLiveCAS)')
    assert.equal(winners[0].row.version, 2)
    assert.equal(losers.length, 1)
    assert.equal(losers[0].conflict.version, 2, "loser sees the winner's v2")
  })

  it('delete vs concurrent re-upload off the same version: exactly one wins, no lost update', async t => {
    const [one, two] = await twoReplicas(t)
    const { row } = await one.put()
    const upload = await two.stage({ ...onto(row), contentHash: chash('B@v2') })
    const [del, commit] = await Promise.all([deleteObject(one.handle, 'ws-1', 'res-1', 1, row.incarnation), upload.commit()])
    assert.notEqual(del.ok, commit.ok, 'exactly one of {delete, commit} wins — no lost update')
    const live = await getLive(one.handle, 'ws-1', 'res-1')
    if (commit.ok) {
      assert.equal(commit.row.version, 2)
      assert.equal(live?.version, 2, 'commit won → row at v2')
      assert.equal(del.reason, 'conflict')
    } else {
      assert.equal(del.deletedVersion, 1)
      assert.equal(live, null, 'delete won → row gone')
      assert.equal(commit.reason, 'conflict')
    }
  })
})
