// What an objstore does whichever database keeps its metadata: server-objstore.test.js runs it over SQLite, server-objstore-neon.test.js over Postgres.
import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { existsSync, readFileSync, rmSync, statSync } from 'node:fs'
import { MAX_RESOURCES_PER_WORKSPACE, abortPut, beginPut, commitPut, deleteObject, getLive, listLive } from '../server-e2e/objstore/store.ts'
import { reapOrphans } from '../server-e2e/objstore/reaper.ts'
import { RANDOM_ID, SIGNATURE, ageBlob, chash, fakeBegin, onto, tags } from './_objstore-store.js'

// A workspace at its cap: rows alone, which is all the cap counts.
async function fill(handle, workspaceTag) {
  for (const tag of tags(MAX_RESOURCES_PER_WORKSPACE)) {
    assert.equal((await handle.insertLiveIfAbsent.get(workspaceTag, tag, RANDOM_ID, chash(tag), 4, SIGNATURE, 1)).ok, 1)
  }
  assert.equal((await listLive(handle, workspaceTag)).length, MAX_RESOURCES_PER_WORKSPACE)
}

// `open(t)` is a fixture of _objstore-store.js, on a store of the test's own.
export function storeContract(open) {
  describe('beginPut → commitPut happy path', () => {
    it('produces a live row, version 1, file at the canonical path', async t => {
      const { handle, stage, livePath } = await open(t)
      const staged = await stage()
      const { ok, row } = await staged.commit()
      assert.equal(ok, true)
      assert.equal(row.resourceTag, 'res-1')
      assert.equal(row.version, 1)
      assert.equal(row.contentLength, 16)
      assert.equal(statSync(livePath(chash('res-1'))).size, 16)
      assert.equal(existsSync(staged.path), false, 'staging promoted away')
      assert.deepEqual(await listLive(handle, 'ws-1'), [row])
    })

    it('a second PUT with prevVersion=1 bumps version to 2 and lands new bytes at a new content-addressed path', async t => {
      const { put, livePath } = await open(t)
      const contentHash = chash('res-1@v2'), first = await put({}, Buffer.alloc(8))
      const second = await put({ ...onto(first.row), contentHash }, Buffer.alloc(24))
      assert.equal(second.ok, true)
      assert.equal(second.row.version, 2)
      assert.equal(second.row.contentHash, contentHash)
      assert.equal(statSync(livePath(contentHash)).size, 24)
      assert.equal(statSync(livePath(chash('res-1'))).size, 8, 'v1’s blob is left for the reaper')
    })

    it('round-trips a payload byte-for-byte across put → commit → file read', async t => {
      const { put, livePath } = await open(t)
      const payload = Buffer.from('the bytes that the relay never decrypts')
      assert.equal((await put({}, payload)).ok, true)
      assert.deepEqual(readFileSync(livePath(chash('res-1'))), payload)
    })
  })

  describe('beginPut — version preconditions', () => {
    it('rejects a fresh PUT with prevVersion=N when the row is missing', async t => {
      const { handle } = await open(t)
      assert.deepEqual(await beginPut(handle, fakeBegin({ prevVersion: 1, prevIncarnation: RANDOM_ID })), { ok: false, reason: 'conflict', conflict: null })
    })

    it('rejects a stale PUT after a successful overwrite — conflict echoes the live row', async t => {
      const { handle, put } = await open(t)
      const { row } = await put()
      assert.deepEqual(await beginPut(handle, fakeBegin()), { ok: false, reason: 'conflict', conflict: row })
    })
  })

  describe('beginPut — per-workspace resource cap', () => {
    it('rejects the (MAX+1)th NEW resource with reason=workspace-full', async t => {
      const { handle } = await open(t)
      await fill(handle, 'ws-1')
      assert.deepEqual(await beginPut(handle, fakeBegin({ resourceTag: 'one-too-many' })), { ok: false, reason: 'workspace-full' })
    })

    it('allows re-uploads (new versions) of existing resources at the cap', async t => {
      const { handle, put } = await open(t)
      await fill(handle, 'ws-1')
      const again = await put({ resourceTag: 'r-0000', ...onto(await getLive(handle, 'ws-1', 'r-0000')) })
      assert.equal(again.ok, true)
      assert.equal(again.row.version, 2)
      assert.equal((await listLive(handle, 'ws-1')).length, MAX_RESOURCES_PER_WORKSPACE)
    })

    it('caps are per-workspace, not global — a second workspace still has full headroom', async t => {
      const { handle } = await open(t)
      await fill(handle, 'ws-A')
      assert.equal((await beginPut(handle, fakeBegin({ workspaceTag: 'ws-B', resourceTag: 'r-0000' }))).ok, true)
    })
  })

  describe('commitPut — size + race checks', () => {
    for (const [what, expectedLength, staged] of [['shorter', 100, 50], ['larger', 10, 20]]) {
      it(`rejects size-mismatch when the staged file is ${what} than expected`, async t => {
        const { handle, put, livePath } = await open(t)
        assert.deepEqual(await put({ expectedLength }, Buffer.alloc(staged)), { ok: false, reason: 'size-mismatch' })
        assert.deepEqual(await listLive(handle, 'ws-1'), [])
        assert.equal(existsSync(livePath(chash('res-1'))), false)
      })
    }

    it('rejects on conflict: a competing commit landed between our begin and commit', async t => {
      const { stage } = await open(t)
      const ours = await stage({ contentHash: chash('ours') }), theirs = await stage({ contentHash: chash('theirs') })
      const { ok, row } = await theirs.commit()
      assert.equal(ok, true)
      assert.equal(row.version, 1)
      assert.deepEqual(await ours.commit(), { ok: false, reason: 'conflict', conflict: row })
    })

    it('returns no-staging for an unknown stagingId', async t => {
      const { handle } = await open(t)
      assert.deepEqual(await commitPut(handle, { workspaceTag: 'ws-1', resourceTag: 'res-1', stagingId: 'never-seen-before' }), { ok: false, reason: 'no-staging' })
    })

    it('maps a vanished staging file (raced abort / reaper) to io-error, not size-mismatch', async t => {
      // The server's fault, which REST answers with a 500, not the client's (400).
      const { handle, stage } = await open(t)
      const staged = await stage()
      rmSync(staged.path)
      assert.deepEqual(await staged.commit(), { ok: false, reason: 'io-error' })
      assert.deepEqual(await listLive(handle, 'ws-1'), [])
    })
  })

  describe('abortPut — cleanup', () => {
    it('drops the staging row and unlinks the staging file; idempotent on re-call', async t => {
      const { handle, stage, stagingRow } = await open(t)
      const { stagingId, path } = await stage()
      assert.equal(existsSync(path), true)
      for (const call of ['first', 'second']) {
        await abortPut(handle, 'ws-1', 'res-1', stagingId)
        assert.equal(existsSync(path), false, call)
        assert.equal(await stagingRow(stagingId), undefined, call)
      }
    })
  })

  describe('deleteObject', () => {
    it('drops the row when prevVersion matches; the unreferenced blob is left for the reaper GC', async t => {
      // Another resource may hold the same bytes, so only the reaper can tell that none does.
      const { handle, put, livePath } = await open(t)
      const { row } = await put(), blob = livePath(chash('res-1'))
      assert.equal(existsSync(blob), true)
      assert.deepEqual(await deleteObject(handle, 'ws-1', 'res-1', 1, row.incarnation), { ok: true, deletedVersion: 1 })
      assert.equal(await getLive(handle, 'ws-1', 'res-1'), null)
      assert.equal(existsSync(blob), true)
      ageBlob(blob)
      await reapOrphans(handle)
      assert.equal(existsSync(blob), false)
    })

    it('returns a conflict when prevVersion mismatches', async t => {
      const { handle, put } = await open(t)
      const { row } = await put()
      assert.deepEqual(await deleteObject(handle, 'ws-1', 'res-1', 99, RANDOM_ID), { ok: false, reason: 'conflict', conflict: row })
    })

    it('idempotent: prevVersion=null on a missing row succeeds with sentinel deletedVersion=0', async t => {
      const { handle } = await open(t)
      for (const call of ['first', 'second']) assert.deepEqual(await deleteObject(handle, 'ws-1', 'res-1', null, null), { ok: true, deletedVersion: 0 }, call)
    })
  })

  describe('reapOrphans', () => {
    it('GCs an unreferenced live blob (row dropped) only once past the grace window', async t => {
      const { handle, put, livePath, dropRow } = await open(t)
      await put()
      await dropRow()
      const blob = livePath(chash('res-1'))
      assert.equal(existsSync(blob), true)
      // What protects a blob promoted but not yet in a row from a concurrent sweep.
      await reapOrphans(handle)
      assert.equal(existsSync(blob), true, 'grace window protects a recent blob')
      ageBlob(blob)
      await reapOrphans(handle)
      assert.equal(existsSync(blob), false)
    })

    it('never GCs a blob whose hash a live row still references (even past the grace window)', async t => {
      const { handle, put, livePath } = await open(t)
      const { row } = await put(), blob = livePath(chash('res-1'))
      // Aged and swept with no grace: only its row can be what protects it.
      ageBlob(blob)
      await reapOrphans(handle, 0)
      assert.equal(existsSync(blob), true, 'a referenced blob is never collected')
      assert.deepEqual(await listLive(handle, 'ws-1'), [row])
    })

    it('drops staging rows older than the TTL and unlinks their files', async t => {
      const { handle, stage, backdate, stagingRow } = await open(t)
      const { stagingId, path } = await stage()
      await backdate(stagingId)
      await reapOrphans(handle)
      assert.equal(existsSync(path), false)
      assert.equal(await stagingRow(stagingId), undefined)
    })

    it('conditional delete spares a stale row whose begun_at was refreshed fresh', async t => {
      // A PUT refreshes its row once its body is in, so that an upload slower than the TTL still commits: here as the sweep has just
      // listed the row as stale.
      const { handle, stage, backdate, stagingRow } = await open(t)
      const { stagingId, path } = await stage()
      await backdate(stagingId)
      const refreshed = Date.now(), { all } = handle.listAllStaging
      handle.listAllStaging.all = async (...args) => {
        const rows = await all(...args)
        assert.deepEqual(rows.map((r) => r.staging_id), [stagingId])
        await handle.refreshStagingBegunAt.run(refreshed, 'ws-1', 'res-1', stagingId)
        return rows
      }
      await reapOrphans(handle)
      assert.equal(existsSync(path), true)
      assert.equal(Number((await stagingRow(stagingId)).begun_at), refreshed)
    })

    it('preserves a freshly-begun staging file when beginPut races the orphan-file sweep (per-file row lookup)', async t => {
      const { handle, stage, stagingRow } = await open(t)
      const { stagingId, path } = await stage()
      await reapOrphans(handle)
      assert.equal(existsSync(path), true, 'reaper must not unlink the file of a live staging row')
      assert.ok(await stagingRow(stagingId), 'staging row still present')
    })

    it('sweeps orphan staging files whose row is gone', async t => {
      const { handle, query, stage } = await open(t)
      const { stagingId, path } = await stage()
      await query('DELETE FROM workspace_object_staging WHERE staging_id = $1', [stagingId])
      await reapOrphans(handle)
      assert.equal(existsSync(path), false)
    })
  })
}
