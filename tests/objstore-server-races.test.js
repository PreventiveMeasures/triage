// The races of `server-e2e/objstore/` over SQLite, and the partial states they and a crash leave; server-objstore.test.js has one
// operation at a time. Nothing takes a lock: a commit or a delete wins on the version it checks, blobs are named by their content,
// and the reaper deletes a staging row only if it is still stale. So no race may promote a truncated upload, leave a live row
// without its bytes, or unlink a blob that a live row names.

import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { buffer } from 'node:stream/consumers'
import { setTimeout as delay } from 'node:timers/promises'

import { MAX_RESOURCES_PER_WORKSPACE, abortPut, deleteObject, getLive, listLive } from '../server-e2e/objstore/store.ts'
import { durableRenameStagedToLive } from '../server-e2e/objstore/fs.ts'
import { reapOrphans } from '../server-e2e/objstore/reaper.ts'
import { RANDOM_ID, SIGNATURE, ageBlob, chash, onto, openStore, tags } from './_objstore-store.js'

const insertLive = (handle, resourceTag, contentHash, length) =>
  handle.insertLiveIfAbsent.get('ws-1', resourceTag, RANDOM_ID, contentHash, length, SIGNATURE, Date.now())

// The blob of a deleted resource, due for the GC.
async function strand({ put, dropRow, livePath }, resourceTag, workspaceTag = 'ws-1') {
  assert.equal((await put({ workspaceTag, resourceTag })).ok, true)
  dropRow(resourceTag, workspaceTag)
  const blob = livePath(chash(resourceTag), workspaceTag)
  assert.equal(existsSync(blob), true)
  ageBlob(blob)
  return blob
}

// A commit that crashed with its blob promoted and its row in, but its staging row not dropped.
async function halfCommit({ handle, stage, livePath }, resourceTag) {
  const { stagingId, path: staged } = await stage({ resourceTag }), blob = livePath(chash(resourceTag))
  assert.equal(await durableRenameStagedToLive(staged, blob), true)
  await insertLive(handle, resourceTag, chash(resourceTag), 16)
  return { stagingId, staged, blob }
}

describe('isolation: many concurrent puts on distinct resources', () => {
  it('MAX_RESOURCES_PER_WORKSPACE different resources commit in parallel without conflicts', async t => {
    const { handle, put } = openStore(t)
    const results = await Promise.all(tags(MAX_RESOURCES_PER_WORKSPACE).map(resourceTag => put({ resourceTag })))
    for (const [i, { ok, row }] of results.entries()) {
      assert.equal(ok, true, `commit ${i} should succeed`)
      assert.equal(row.version, 1, `commit ${i} should be v1`)
    }
    assert.equal((await listLive(handle, 'ws-1')).length, MAX_RESOURCES_PER_WORKSPACE)
  })

  it('100 different resources across 4 workspaces — no cross-workspace contention', async t => {
    const { handle, put } = openStore(t)
    const results = await Promise.all(tags(100).map((resourceTag, i) => put({ workspaceTag: `ws-${i % 4}`, resourceTag })))
    for (const r of results) assert.equal(r.ok, true)
    for (let w = 0; w < 4; w++) assert.equal((await listLive(handle, `ws-${w}`)).length, 25)
  })
})

describe('CAS serialisation: many concurrent commits on the SAME resource', () => {
  it('20 concurrent commits — exactly one wins, rest see conflict, the winner row names a blob holding the winner bytes', async t => {
    const { handle, put, livePath } = openStore(t)
    const racers = await Promise.all(Array.from({ length: 20 }, async (_, i) => {
      const bytes = Buffer.from(`RACE${String(i).padStart(4, '0')}`), contentHash = chash(`race@${i}`)
      return { bytes, contentHash, ...await put({ contentHash }, bytes) }
    }))
    const losers = racers.filter((r) => !r.ok), winners = racers.filter((r) => r.ok)
    assert.equal(winners.length, 1, 'exactly one PUT must win')
    assert.equal(losers.length, 19, '19 PUTs must lose')
    for (const loser of losers) assert.equal(loser.reason, 'conflict', 'loser must report conflict, not size-mismatch or no-staging')
    const live = await getLive(handle, 'ws-1', 'res-1')
    assert.equal(live?.version, 1, 'only one upsert landed — version stays at 1')
    assert.equal(live.contentHash, winners[0].contentHash, 'live row names the winner content hash')
    assert.deepEqual(readFileSync(livePath(live.contentHash)), winners[0].bytes, 'winner blob holds the winner bytes')
  })

  it('5 concurrent puts on the SAME resource resolve to exactly one winner', async t => {
    // Of the same bytes too, so all five promote to one blob.
    const { put } = openStore(t)
    const results = await Promise.all(Array.from({ length: 5 }, () => put()))
    assert.equal(results.filter((r) => r.ok).length, 1)
    assert.equal(results.filter((r) => !r.ok && r.reason === 'conflict').length, 4)
  })

  it('long chain: 10 sequential put-with-correct-prevVersion → version increments cleanly to 10', async t => {
    // Each promotes to the one path its hash names, so the last writer's bytes must be there.
    const { put, livePath } = openStore(t)
    let bytes, over
    for (let i = 1; i <= 10; i++) {
      bytes = Buffer.from(`v${i}`.padEnd(10, 'x'))
      const { ok, row } = await put(over, bytes)
      assert.equal(ok, true)
      assert.equal(row.version, i)
      over = onto(row)
    }
    assert.deepEqual(readFileSync(livePath(chash('res-1'))), bytes)
  })
})

describe('(ws, res, sid) tuple integrity — stagingIds are scoped', () => {
  // Else a confused deputy could splice one PUT's bytes into another resource.
  for (const [what, other] of [['resource', { resourceTag: 'r-other' }], ['workspace', { workspaceTag: 'ws-B' }]]) {
    it(`commit with sid from a DIFFERENT ${what} → no-staging (cross-${what})`, async t => {
      const { commit } = await openStore(t).stage()
      assert.deepEqual(await commit(other), { ok: false, reason: 'no-staging' })
      const own = await commit()
      assert.equal(own.ok, true, 'its own tuple still commits')
      assert.equal(own.row.version, 1)
    })
  }

  it('abortPut with sid from a DIFFERENT resource leaves the original staging row intact', async t => {
    // Not its file, whose path has no resource in it.
    const { handle, stage } = openStore(t)
    const { stagingId } = await stage()
    await abortPut(handle, 'ws-1', 'r-other', stagingId)
    assert.ok(await handle.selectStaging.get('ws-1', 'res-1', stagingId), 'staging row survives an abort against (ws, r-other, sid)')
  })

  it('two concurrent identical commits for the SAME (ws, res, sid) — exactly one succeeds, the other loses', async t => {
    // A request issued twice. How the loser fails depends on how far it got before the winner consumed the staging slot: it lost on
    // the version (conflict), found no row (no-staging), or had its file promoted away (io-error).
    const { handle, stage } = openStore(t)
    const { commit } = await stage()
    const results = await Promise.all([commit(), commit()])
    assert.equal(results.filter((c) => c.ok).length, 1, 'exactly one commit succeeds')
    assert.equal(results.filter((c) => !c.ok && ['conflict', 'no-staging', 'io-error'].includes(c.reason)).length, 1,
      'the other loses with conflict / no-staging / io-error — never a second success')
    assert.equal((await getLive(handle, 'ws-1', 'res-1'))?.version, 1)
  })
})

describe('delete-then-recreate (the user-data scenario)', () => {
  // A new row at v1, not a resurrection: nothing of its predecessor may show through.
  it('delete then put-fresh under same tag → live file holds NEW bytes only', async t => {
    const { handle, put, livePath } = openStore(t)
    const original = Buffer.from('ORIGINAL-BYTES'), replacement = Buffer.from('REPLACEMENT-BYTES')
    const first = await put({ contentHash: chash('original') }, original)
    assert.equal(first.ok, true)
    assert.equal(first.row.version, 1)
    const blob = livePath(chash('replacement')), predecessor = livePath(chash('original'))
    assert.equal(existsSync(predecessor), true)
    assert.equal((await deleteObject(handle, 'ws-1', 'res-1', 1, first.row.incarnation)).ok, true)
    assert.equal(await getLive(handle, 'ws-1', 'res-1'), null)
    assert.equal(existsSync(predecessor), true, 'delete drops the row but leaves the blob for the reaper')
    const second = await put({ contentHash: chash('replacement') }, replacement)
    assert.equal(second.ok, true)
    assert.equal(second.row.version, 1, 'new incarnation starts back at v1 (no tombstone)')
    assert.deepEqual(readFileSync(blob), replacement)
    ageBlob(predecessor)
    await reapOrphans(handle)
    assert.equal(existsSync(predecessor), false, 'unreferenced predecessor blob GCd once aged')
    assert.deepEqual(readFileSync(blob), replacement, 'live incarnation untouched by the GC')
  })

  it('delete-recreate loop × 20 cycles — every cycle isolates bytes; version resets to 1 each time', async t => {
    // Every cycle promotes to the one path its hash names.
    const { handle, put, livePath } = openStore(t)
    for (let cycle = 0; cycle < 20; cycle++) {
      const bytes = Buffer.from(`CYCLE-${cycle}`)
      const { ok, row } = await put({}, bytes)
      assert.equal(ok, true)
      assert.equal(row.version, 1, `cycle ${cycle}: version always 1 after delete+recreate`)
      assert.deepEqual(readFileSync(livePath(chash('res-1'))), bytes, `cycle ${cycle}: live bytes match this cycle's payload`)
      assert.equal((await deleteObject(handle, 'ws-1', 'res-1', 1, row.incarnation)).ok, true)
    }
  })

  it('mid-cycle interleave: delete arrives between two commit phases on the same resource', async t => {
    const { handle, put, stage, livePath } = openStore(t)
    const { row } = await put({ contentHash: chash('v1') })
    const update = await stage({ ...onto(row), contentHash: chash('v2') })
    assert.equal((await deleteObject(handle, 'ws-1', 'res-1', 1, row.incarnation)).ok, true)
    assert.equal(await getLive(handle, 'ws-1', 'res-1'), null)
    assert.deepEqual(await update.commit(), { ok: false, reason: 'conflict' })
    assert.equal(await getLive(handle, 'ws-1', 'res-1'), null)
    assert.equal(existsSync(livePath(chash('v2'))), false, 'v2 bytes never promoted (conflict precedes the promote)')
    const blob = livePath(chash('v1'))
    ageBlob(blob)
    await reapOrphans(handle)
    assert.equal(existsSync(blob), false, 'unreferenced v1 blob GCd once aged')
  })

  it('many concurrent peers each doing delete-then-recreate cycles — final state is consistent (no partial bytes)', async t => {
    const { handle, put, livePath } = openStore(t)
    const payloads = new Map([[chash('seed'), Buffer.from('SEED-PAYLOAD-XYZ12')], [chash('fresh'), Buffer.from('FRESH-PAYLOAD-AB99')]])
    const [[seed, seedBytes], [fresh, freshBytes]] = payloads
    await put({ contentHash: seed }, seedBytes)
    await Promise.all(Array.from({ length: 10 }, async () => {
      // Whichever peer got there first, each of these answers with a result: one that rejects is a defect.
      const live = await getLive(handle, 'ws-1', 'res-1')
      if (live) await deleteObject(handle, 'ws-1', 'res-1', live.version, live.incarnation)
      return put({ contentHash: fresh }, freshBytes)
    }))
    const live = await getLive(handle, 'ws-1', 'res-1')
    if (live) {
      assert.equal(live.version, 1, 'live row is v1 (seed v1 or fresh-incarnation v1)')
      assert.equal(live.contentLength, 18, 'declared length matches both known payloads')
      assert.ok(payloads.has(live.contentHash), `live row must name a known content hash, got ${live.contentHash}`)
      assert.deepEqual(readFileSync(livePath(live.contentHash)), payloads.get(live.contentHash), 'the live blob is byte-for-byte the payload its hash names')
    } else {
      await reapOrphans(handle, 0)
      assert.equal(existsSync(livePath(seed)), false, 'no live row ⇒ seed blob unreferenced, GCd')
      assert.equal(existsSync(livePath(fresh)), false, 'no live row ⇒ fresh blob unreferenced, GCd')
    }
  })
})

describe('reaper × concurrent ops — never unlink a live file', () => {
  it('reaper running concurrent with a delete-then-put cycle preserves the recreate file', async t => {
    // The recreate names the blob its predecessor did, whose row the sweep may have seen dropped.
    const { handle, put, livePath } = openStore(t)
    const { row } = await put({}, Buffer.from('original')), replacement = Buffer.from('replacement')
    await Promise.all([deleteObject(handle, 'ws-1', 'res-1', 1, row.incarnation), put({}, replacement), reapOrphans(handle)])
    const blob = livePath(chash('res-1')), live = await getLive(handle, 'ws-1', 'res-1')
    if (live) {
      assert.equal(readFileSync(blob).length, live.contentLength, 'live row content_length matches on-disk size')
    } else {
      if (existsSync(blob)) ageBlob(blob)
      await reapOrphans(handle, 0)
      assert.equal(existsSync(blob), false, 'no live row ⇒ blob unreferenced, GCd by a grace-0 sweep')
    }
  })

  it('reaper while many puts on different resources are mid-flight: zero collateral unlinks', async t => {
    const { handle, put, livePath } = openStore(t)
    const all = tags(30), seeded = all.slice(0, 15)
    for (const resourceTag of seeded) await put({ resourceTag })
    const [results] = await Promise.all([
      Promise.all(all.slice(15).map(resourceTag => put({ resourceTag }))), reapOrphans(handle), reapOrphans(handle), reapOrphans(handle),
    ])
    for (const tag of seeded) assert.equal(existsSync(livePath(chash(tag))), true, `seeded resource ${tag} file survives reap`)
    for (const { ok } of results) assert.equal(ok, true, 'in-flight put landed despite concurrent reapers')
    assert.equal((await listLive(handle, 'ws-1')).length, 30, 'all 30 live rows present')
  })

  it('multiple concurrent reaper sweeps run safely (idempotent, no missing files)', async t => {
    // initObjstore never starts two at once, but the sweep itself must bear it: all but one find each file gone already.
    const store = openStore(t), stranded = []
    for (const tag of tags(20)) stranded.push(await strand(store, tag))
    await Promise.all(Array.from({ length: 5 }, () => reapOrphans(store.handle)))
    for (const blob of stranded) assert.equal(existsSync(blob), false, `stranded file ${blob} reaped`)
  })

  it('reaper preserves a foreign file in the workspace dir (operator-seeded, non-base64url name)', async t => {
    const { handle, objDir } = openStore(t)
    const dir = path.join(objDir, 'ws-1'), foreign = path.join(dir, 'NOT-bin-file.txt'), invalidName = path.join(dir, 'bad+resource.bin')
    mkdirSync(path.join(dir, '.staging'), { recursive: true })
    for (const file of [foreign, invalidName]) writeFileSync(file, 'preserve me')
    await reapOrphans(handle)
    assert.equal(existsSync(foreign), true, 'non-.bin foreign file preserved')
    assert.equal(existsSync(invalidName), true, '.bin with non-base64url name preserved (defensive)')
  })

  it('reaper preserves a `.staging/*.bin` whose name fails staging-id validation', async t => {
    const { handle, objDir } = openStore(t)
    const dir = path.join(objDir, 'ws-1', '.staging')
    // The first has the 22 characters of a staging id, one of them outside its alphabet.
    const wrongCharset = path.join(dir, `${'bad+'.padEnd(22, 'X')}.bin`), wrongLen = path.join(dir, `${'a'.repeat(30)}.bin`)
    mkdirSync(dir, { recursive: true })
    for (const file of [wrongLen, wrongCharset]) writeFileSync(file, 'preserve me')
    await reapOrphans(handle)
    assert.equal(existsSync(wrongLen), true, 'malformed-length .staging .bin preserved (defensive)')
    assert.equal(existsSync(wrongCharset), true, 'malformed-charset .staging .bin preserved (defensive)')
  })

  it('reaper handles a workspace dir with ONLY a `.staging` subdir (no .bin) — no errors', async t => {
    const { handle, stage, livePath } = openStore(t)
    const staged = await stage()
    await reapOrphans(handle)
    assert.equal(existsSync(staged.path), true)
    assert.equal((await staged.commit()).ok, true)
    await reapOrphans(handle)
    assert.equal(existsSync(livePath(chash('res-1'))), true)
  })

  it('reaper handles an empty workspace dir (no .staging, no .bin)', async t => {
    const { handle, objDir } = openStore(t)
    const dir = path.join(objDir, 'ws-empty')
    mkdirSync(dir, { recursive: true })
    await reapOrphans(handle)
    assert.equal(existsSync(dir), true)
  })

  it('reaper handles a totally empty objDir (no workspaces yet)', async t => {
    // The sweep at boot, before any client: it must not throw.
    await reapOrphans(openStore(t).handle)
  })
})

describe('reaper × delete-then-recreate (the danger zone)', () => {
  // A recreate of the same bytes names its deleted predecessor's blob, stranded until then. What protects it is the grace window
  // before its row is in, and after that the GC's look for a live reference right before each unlink.
  it('referenced-set: a recreate that re-references the predecessor blob hash protects it from the delete-aimed sweep', async t => {
    const store = openStore(t), { handle, put, livePath } = store
    await put({ resourceTag: 'other' })
    const blob = await strand(store, 'R'), bytes = readFileSync(blob)
    await insertLive(handle, 'R', chash('R'), bytes.length)
    await reapOrphans(handle, 0)
    assert.equal(existsSync(livePath(chash('R'))), true, 'reaper must not unlink a blob whose hash a live row references')
    assert.deepEqual(readFileSync(blob), bytes, 'recreate bytes preserved')
    assert.ok(await getLive(handle, 'ws-1', 'R'))
  })

  it('grace-window: a just-promoted recreate blob survives a default sweep; aged + unreferenced → GCd', async t => {
    const { handle, put, livePath } = openStore(t)
    await put({ resourceTag: 'other' })
    // As a commit leaves it between the promote and the row.
    const blob = livePath(chash('R'))
    writeFileSync(blob, 'JUST-PROMOTED-BYTES')
    await reapOrphans(handle)
    assert.equal(existsSync(blob), true, 'grace window protects a just-promoted (young) blob from a concurrent sweep')
    ageBlob(blob)
    await reapOrphans(handle)
    assert.equal(existsSync(blob), false, 'an aged, unreferenced blob is collected')
  })

  it('rapid delete-recreate cycle while reaper sweeps periodically — no data loss across 50 reaps', async t => {
    const { handle, put, livePath } = openStore(t)
    const cycles = tags(12).map(async resourceTag => {
      for (let c = 0; c < 5; c++) {
        const { ok, row } = await put({ resourceTag }, Buffer.from(`${resourceTag} cycle ${c}`))
        await deleteObject(handle, 'ws-1', resourceTag, ok ? row.version : null, ok ? row.incarnation : null)
      }
      const bytes = Buffer.from(`${resourceTag} final`)
      return { resourceTag, bytes, ...await put({ resourceTag }, bytes) }
    })
    const [finals] = await Promise.all([Promise.all(cycles), ...Array.from({ length: 50 }, () => reapOrphans(handle))])
    for (const { resourceTag, bytes, ok } of finals) {
      assert.equal(ok, true, `final put for ${resourceTag} succeeded`)
      assert.deepEqual(readFileSync(livePath(chash(resourceTag))), bytes, `${resourceTag}: final bytes intact despite reapers`)
    }
    assert.equal((await listLive(handle, 'ws-1')).length, 12)
  })
})

describe('abortPut idempotency + races', () => {
  it('abortPut concurrent with the reaper unlinking the same file is safe', async t => {
    // With its row gone the file is an orphan to the sweep, so both unlink it: the later one must bear finding it gone.
    const { handle, query, stage } = openStore(t)
    const { stagingId, path: staged } = await stage()
    query('DELETE FROM workspace_object_staging')
    await Promise.all([abortPut(handle, 'ws-1', 'res-1', stagingId), reapOrphans(handle)])
    assert.equal(existsSync(staged), false)
  })

  it('abortPut on a never-existed (ws, res, sid) tuple is a safe no-op', async t => {
    const { handle, query } = openStore(t)
    await abortPut(handle, 'ws-never', 'res-never', RANDOM_ID)
    assert.equal(query('SELECT * FROM workspace_object_staging').length, 0)
  })

  it('staging files persist across abortPut of a sibling stagingId on the same resource', async t => {
    const { handle, stage, stagingRow } = openStore(t)
    const aborted = await stage(), kept = await stage()
    await abortPut(handle, 'ws-1', 'res-1', aborted.stagingId)
    assert.equal(existsSync(aborted.path), false)
    assert.equal(existsSync(kept.path), true)
    assert.ok(await stagingRow(kept.stagingId))
    assert.equal((await kept.commit()).ok, true)
  })
})

describe('deleteObject idempotency + races', () => {
  it('two concurrent deleteObject(prev=N) calls on the same row → exactly one drops it (ok), the other not-found', async t => {
    const { handle, put } = openStore(t)
    const { row } = await put()
    const results = await Promise.all([1, 2].map(() => deleteObject(handle, 'ws-1', 'res-1', 1, row.incarnation)))
    const oks = results.filter((d) => d.ok)
    assert.equal(oks.length, 1, 'exactly one delete drops the row')
    assert.equal(oks[0].deletedVersion, 1)
    assert.equal(results.filter((d) => !d.ok && d.reason === 'not-found').length, 1, 'the loser sees the row already gone → not-found')
    assert.equal(await getLive(handle, 'ws-1', 'res-1'), null, 'row deleted')
  })

  it('concurrent delete(prev=1) and commit(prev=1) — exactly one wins; a committed version is never lost', async t => {
    // A delete that did not check the version could read v1 and destroy the v2 that a commit then reports as stored.
    for (let i = 0; i < 40; i++) {
      const { handle, put, stage } = openStore(t)
      const { row } = await put(), contentHash = chash('v2')
      const update = await stage({ ...onto(row), contentHash })
      // Delays either side of how long the commit takes, so that each of them wins some.
      const [commit, del] = await Promise.all([update.commit(), delay(i % 4).then(() => deleteObject(handle, 'ws-1', 'res-1', 1, row.incarnation))])
      const live = await getLive(handle, 'ws-1', 'res-1')
      if (commit.ok) {
        assert.ok(live, `iter ${i}: committed v2 must not be lost to a racing delete`)
        assert.equal(live.version, 2)
        assert.equal(live.contentHash, contentHash)
        assert.equal(del.ok, false, `iter ${i}: delete must not also succeed`)
        assert.equal(del.reason, 'conflict')
      } else {
        assert.equal(commit.reason, 'conflict', `iter ${i}: commit lost → conflict`)
        assert.equal(del.ok, true, `iter ${i}: delete won`)
        assert.equal(del.deletedVersion, 1)
        assert.equal(live, null, `iter ${i}: delete won → row gone`)
      }
    }
  })

  it('two concurrent deleteObject(prev=null) calls on a live row → both conflict, the row survives', async t => {
    const { handle, put } = openStore(t)
    const { row } = await put()
    for (const d of await Promise.all([1, 2].map(() => deleteObject(handle, 'ws-1', 'res-1', null, null)))) {
      assert.deepEqual(d, { ok: false, reason: 'conflict', conflict: row })
    }
    assert.ok(await getLive(handle, 'ws-1', 'res-1'), 'row survives — neither prev=null delete should drop an existing row')
  })
})

describe('listLive consistency under concurrent writes', () => {
  it('listLive reflects every committed row; never a half-state showing some-but-not-all of a multi-resource commit batch', async t => {
    // A list taken meanwhile may hold any part of them, but nothing else.
    const { handle, put } = openStore(t)
    const all = tags(20)
    const [commits, lists] = await Promise.all([
      Promise.all(all.map(resourceTag => put({ resourceTag }))),
      Promise.all(Array.from({ length: 5 }, () => listLive(handle, 'ws-1'))),
    ])
    for (const c of commits) assert.equal(c.ok, true)
    for (const r of lists.flat()) {
      assert.ok(all.includes(r.resourceTag), `unexpected tag ${r.resourceTag} in interim list`)
      assert.equal(r.version, 1)
    }
    assert.deepEqual((await listLive(handle, 'ws-1')).map((r) => r.resourceTag).toSorted(), all)
  })
})

describe('reaper at scale', () => {
  it('100 stranded files across 4 workspaces — single reapOrphans sweep cleans them all', async t => {
    // No workspace has a live row left, so only the walk of the directories finds them.
    const store = openStore(t), stranded = []
    for (let w = 0; w < 4; w++) for (const tag of tags(25)) stranded.push(await strand(store, tag, `ws-${w}`))
    await reapOrphans(store.handle)
    for (const blob of stranded) assert.equal(existsSync(blob), false, `stranded ${blob} cleaned`)
  })

  it('mixed state: stranded committed files + stale staging rows + fresh in-flight rows — reaper distinguishes correctly', async t => {
    const store = openStore(t), { handle, put, stage, livePath, backdate, stagingRow } = store
    const fresh = [], halfCommitted = [], live = [], refreshed = [], stale = [], stranded = []
    for (let i = 0; i < 5; i++) {
      stranded.push(await strand(store, `stranded-${i}`))
      halfCommitted.push(await halfCommit(store, `half-${i}`))
      stale.push(await stage({ resourceTag: `stale-${i}` }))
      refreshed.push(await stage({ resourceTag: `refreshed-${i}` }))
      fresh.push(await stage({ resourceTag: `fresh-${i}` }))
      assert.equal((await put({ resourceTag: `live-${i}` })).ok, true)
      live.push(livePath(chash(`live-${i}`)))
    }
    for (const { stagingId } of [...halfCommitted, ...stale, ...refreshed]) backdate(stagingId)
    for (const [i, { stagingId }] of refreshed.entries()) await handle.refreshStagingBegunAt.run(Date.now(), 'ws-1', `refreshed-${i}`, stagingId)
    await reapOrphans(handle)
    for (const blob of stranded) assert.equal(existsSync(blob), false, `stranded ${blob} cleaned`)
    for (const { stagingId, path: staged } of stale) {
      assert.equal(existsSync(staged), false, `stale staging file ${staged} cleaned`)
      assert.equal(await stagingRow(stagingId), undefined, `stale staging row ${stagingId} dropped`)
    }
    for (const { stagingId, path: staged } of [...refreshed, ...fresh]) {
      assert.equal(existsSync(staged), true, `refreshed or fresh staging file ${staged} preserved`)
      assert.ok(await stagingRow(stagingId), `refreshed or fresh staging row ${stagingId} preserved`)
    }
    for (const { stagingId, blob } of halfCommitted) {
      assert.equal(existsSync(blob), true, `half-committed ${blob} preserved`)
      assert.equal(await stagingRow(stagingId), undefined, `staging row of ${blob} reaped`)
    }
    for (const blob of live) assert.equal(existsSync(blob), true, `live ${blob} preserved`)
    const rows = await listLive(handle, 'ws-1')
    assert.equal(rows.length, 10)
    for (const row of rows) assert.equal(row.version, 1)
  })
})

describe('cap enforcement under concurrent NEW resources', () => {
  // `beginPut` counts, then inserts, so begins at the same time all pass the check. Its docstring accepts that (a soft bound, not a
  // security invariant), but a holder of the seed can so grow a workspace past its cap. To be strict, count and insert in one
  // statement or transaction.
  it.todo('99 already-live + 10 concurrent new-resource begins: cap should be strict (currently overshoots up to (parallel-1))', async t => {
    const { handle, put } = openStore(t)
    await Promise.all(tags(MAX_RESOURCES_PER_WORKSPACE - 1).map(resourceTag => put({ resourceTag })))
    assert.equal((await listLive(handle, 'ws-1')).length, MAX_RESOURCES_PER_WORKSPACE - 1)
    const results = await Promise.all(Array.from({ length: 10 }, (_, i) => put({ resourceTag: `n-${i}` })))
    assert.equal(results.filter((r) => r.ok).length, 1, 'cap should be strict: exactly one of 10 concurrent NEW begins lands when 99 already live')
    assert.equal((await listLive(handle, 'ws-1')).length, MAX_RESOURCES_PER_WORKSPACE, 'final live count is exactly the cap')
  })

  it('update at the cap (re-upload of existing resource) always succeeds, regardless of concurrent attempts', async t => {
    const { handle, put } = openStore(t)
    const full = await Promise.all(tags(MAX_RESOURCES_PER_WORKSPACE).map(resourceTag => put({ resourceTag })))
    for (const r of await Promise.all(full.slice(0, 5).map(({ row }) => put({ resourceTag: row.resourceTag, ...onto(row) })))) {
      assert.equal(r.ok, true, 'update at cap should always succeed (no count change)')
      assert.equal(r.row.version, 2)
    }
    assert.equal((await listLive(handle, 'ws-1')).length, MAX_RESOURCES_PER_WORKSPACE)
  })
})

describe('reaper × stale-staging × refresh', () => {
  // A PUT stamps its staging row afresh once its body is in, so one slower than the TTL is not stale when it commits.
  it('a refreshed-fresh row is not a reaper candidate, so a concurrent sweep + commit both win', async t => {
    const { handle, stage, backdate, livePath } = openStore(t)
    const staged = await stage()
    backdate(staged.stagingId)
    await handle.refreshStagingBegunAt.run(Date.now(), 'ws-1', 'res-1', staged.stagingId)
    const [c] = await Promise.all([staged.commit(), reapOrphans(handle)])
    assert.equal(c.ok, true, 'fresh-upload commit succeeded despite a racing reaper sweep')
    assert.equal(c.row.version, 1)
    assert.equal(existsSync(livePath(chash('res-1'))), true)
  })

  // A sweep before that stamp does reap the row of a body that takes longer than the TTL (an hour), and its commit then finds no
  // staging (REST 410). Accepted rather than have the reaper wait for uploads without bound (see `commitPut` and the reaper), but the
  // upload is lost. Stamping during the body, or a marker that the reaper honors, would close it.
  it.todo('reaper-vs-commit: a body that finishes AFTER exceeding the staging TTL can still be reaped mid-flight (accepted tradeoff)', async t => {
    const { handle, stage, backdate, livePath } = openStore(t)
    const staged = await stage()
    backdate(staged.stagingId)
    await reapOrphans(handle)
    await handle.refreshStagingBegunAt.run(Date.now(), 'ws-1', 'res-1', staged.stagingId)
    const c = await staged.commit()
    assert.equal(c.ok, true, 'an upload that finished streaming must not be lost to a racing reaper')
    assert.equal(c.row.version, 1)
    assert.equal(existsSync(livePath(chash('res-1'))), true)
  })

  it('commit that finishes before a sweep removes the staging row, so the sweep is a no-op', async t => {
    const { handle, stage, backdate, livePath } = openStore(t)
    const staged = await stage()
    backdate(staged.stagingId)
    await handle.refreshStagingBegunAt.run(Date.now(), 'ws-1', 'res-1', staged.stagingId)
    const c = await staged.commit()
    await reapOrphans(handle)
    assert.equal(c.ok, true, 'commit lands first → success')
    assert.equal(c.row.version, 1)
    assert.equal(existsSync(livePath(chash('res-1'))), true)
    assert.equal((await getLive(handle, 'ws-1', 'res-1'))?.version, 1)
  })
})

describe('crash-recovery / partial-state cleanup', () => {
  // A PUT promotes its blob before its row goes in, a delete drops the row and leaves the blob: wherever a crash falls, it leaves at
  // most a file too many, never a row without its bytes.
  it('crash AFTER upsertLive but BEFORE deleteStaging leaves a stranded staging row (live OK, staging cleaned after TTL)', async t => {
    const store = openStore(t), { handle, backdate, stagingRow } = store
    const { stagingId, staged, blob } = await halfCommit(store, 'res-1')
    assert.equal(existsSync(blob), true)
    assert.equal(existsSync(staged), false, 'staging file renamed away')
    assert.ok(await stagingRow(stagingId), 'staging row still present (crash before deleteStaging)')
    backdate(stagingId)
    await reapOrphans(handle)
    assert.equal(await stagingRow(stagingId), undefined, 'stale staging row reaped')
    assert.equal((await getLive(handle, 'ws-1', 'res-1'))?.version, 1)
    assert.equal(existsSync(blob), true)
  })

  it('startup-equivalent: closing + reopening the handle preserves committed rows', async t => {
    const { put, reopen } = openStore(t)
    for (const resourceTag of tags(5)) await put({ resourceTag })
    const { handle, livePath } = reopen()
    const live = await listLive(handle, 'ws-1')
    assert.equal(live.length, 5)
    for (const r of live) {
      assert.equal(r.version, 1)
      assert.equal(existsSync(livePath(r.contentHash)), true)
    }
    await reapOrphans(handle)
    assert.equal((await listLive(handle, 'ws-1')).length, 5)
  })

  it('startup-equivalent: reaper-on-boot cleans stranded files from before-the-crash', async t => {
    const store = openStore(t)
    const blob = await strand(store, 'pre-crash')
    await reapOrphans(store.reopen().handle)
    assert.equal(existsSync(blob), false, 'startup reaper GCs pre-crash stranded blob')
  })
})

describe('reaper × orphan row (row stays, file gone)', () => {
  // `handleRestGet` (rest.ts) answers 503 for such a row, as a state "the reaper will sort out", but no pass of the reaper looks for
  // one. An operator's `rm` or a corrupt disk so leaves a row that lists the resource and answers 503 until a peer happens to PUT it
  // anew. With the bytes gone, the reaper should drop the row.
  it.todo('reapOrphans should clean live rows whose file is missing (currently leaves them pointing at nothing)', async t => {
    const { handle, put, livePath } = openStore(t)
    assert.equal((await put()).ok, true)
    rmSync(livePath(chash('res-1')))
    assert.ok(await getLive(handle, 'ws-1', 'res-1'), 'pre-condition: row exists, file gone')
    await reapOrphans(handle)
    assert.equal(await getLive(handle, 'ws-1', 'res-1'), null, 'reaper should drop a row whose file is missing — currently leaves the row stuck')
  })
})

describe('content integrity invariants', () => {
  it('100 puts of varying sizes on distinct resources — every live file matches its row\'s content_length and the bytes we wrote', async t => {
    const { handle, put, livePath } = openStore(t)
    const written = tags(100).map((tag, i) => [tag, Buffer.from(`${tag}|${'x'.repeat(32 + (i * 37) % 4096)}`)])
    for (const r of await Promise.all(written.map(([resourceTag, bytes]) => put({ resourceTag }, bytes)))) assert.equal(r.ok, true)
    for (const [tag, bytes] of written) {
      assert.deepEqual(readFileSync(livePath(chash(tag))), bytes, `${tag}: bytes match exactly`)
      assert.equal((await getLive(handle, 'ws-1', tag)).contentLength, bytes.length)
    }
  })
})

describe('GET (openLiveReader) immutability under concurrent re-upload + GC', () => {
  it('an in-flight reader keeps its bytes across a re-upload + GC of its (now-unreferenced) hash', async t => {
    // The GET takes no lock either: it never serves torn or wrong bytes, at worst a clean refusal.
    const { handle, put, livePath } = openStore(t)
    const h1 = chash('v1'), h2 = chash('v2'), v1 = Buffer.from('VERSION-ONE-BYTES'), v2 = Buffer.from('VERSION-TWO-DIFFERENT-LEN')
    const { row } = await put({ contentHash: h1 }, v1)
    const opened = await handle.blob.openLiveReader('ws-1', h1)
    assert.equal(opened.ok, true)
    await put({ ...onto(row), contentHash: h2 }, v2)
    ageBlob(livePath(h1))
    await reapOrphans(handle)
    assert.equal(existsSync(livePath(h1)), false, 'unreferenced v1 blob GCd')
    assert.deepEqual(await buffer(opened.reader.stream), v1, 'in-flight reader sees v1 bytes intact')
    assert.deepEqual(await handle.blob.openLiveReader('ws-1', h1), { ok: false, reason: 'unavailable', detail: 'fs-enoent' })
    assert.equal((await getLive(handle, 'ws-1', 'res-1')).contentHash, h2)
    assert.deepEqual(readFileSync(livePath(h2)), v2)
  })
})

describe('content dedup — shared blob safety across resources', () => {
  it('two resources with identical bytes share one blob; deleting one keeps the other readable', async t => {
    const { handle, put, livePath } = openStore(t)
    const bytes = Buffer.from('SHARED-IDENTICAL-BYTES'), contentHash = chash('shared')
    const blob = livePath(contentHash)
    const a = await put({ resourceTag: 'res-A', contentHash }, bytes), b = await put({ resourceTag: 'res-B', contentHash }, bytes)
    assert.equal(existsSync(blob), true, 'shared blob exists')
    assert.equal((await getLive(handle, 'ws-1', 'res-A')).contentHash, contentHash)
    assert.equal((await getLive(handle, 'ws-1', 'res-B')).contentHash, contentHash)
    assert.equal((await deleteObject(handle, 'ws-1', 'res-A', 1, a.row.incarnation)).ok, true)
    ageBlob(blob)
    await reapOrphans(handle)
    assert.equal(existsSync(blob), true, 'shared blob survives — still referenced by res-B')
    const opened = await handle.blob.openLiveReader('ws-1', contentHash)
    assert.equal(opened.ok, true)
    assert.deepEqual(await buffer(opened.reader.stream), bytes, 'res-B bytes intact after res-A deleted')
    assert.equal((await deleteObject(handle, 'ws-1', 'res-B', 1, b.row.incarnation)).ok, true)
    await reapOrphans(handle)
    assert.equal(existsSync(blob), false, 'blob GCd once no live row references it')
  })
})
