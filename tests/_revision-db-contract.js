// What a revision store does whichever database keeps it: server-db.test.js runs it over SQLite, server-db-neon.test.js over Postgres.
import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { chainFrom, commitRevision, headFor, revisionExists } from '../server-e2e/db.ts'

export const rev = over => ({ tag: 'tag-A', id: 'r1', base: null, keyframe: false, nonce: 'nonce-x', ciphertext: 'ct-x', signature: 'sig-x', ...over })

// A revision put there past `commitRevision`, as by another process.
export function insertRow(query, over) {
  const row = { workspace_tag: 'tag-A', seq: 1, id: 'r1', base: null, nonce: 'n', ciphertext: 'c', signature: 's', created_at: 1, ...over }
  return query(`INSERT INTO workspace_revision (${Object.keys(row)}) VALUES (${Object.keys(row).map((_, i) => `$${i + 1}`)})`, Object.values(row))
}

// Commits a chain of `ids`, each on the one before; those that start with "kf" are keyframes.
async function commitChain(handle, ids) {
  for (const [i, id] of ids.entries()) {
    assert.deepEqual(await commitRevision(handle, rev({ id, base: ids[i - 1] ?? null, keyframe: id.startsWith('kf') })), { kind: 'inserted' })
  }
}

const idsFrom = async (handle, from) => (await chainFrom(handle, 'tag-A', from)).map((r) => r.id)

// `open(t)` gives a store of the test's own: its `handle`, `query` for SQL past it, `reopen()` for another handle on the same
// database, and `failNext({ before, error })`, which makes the next commit run `before` and then throw `error`. `errors` are the
// database's own: `seqTaken` and `idTaken`, what it throws on each unique constraint, and `badKeyframe`, what its CHECK rejects with.
export function revisionContract(open, { seqTaken, idTaken, badKeyframe }) {
  describe('opening', () => {
    it('a second open of the same database preserves its data (idempotent bootstrap)', async t => {
      const { handle, reopen } = await open(t)
      await commitRevision(handle, rev())
      assert.equal(await headFor(await reopen(), 'tag-A'), 'r1')
    })

    it('keyframe CHECK constraint rejects values outside {0, 1} (operator-write guard)', async t => {
      // Read back as no keyframe, such a row would differ from what its signature covers.
      const { handle, query } = await open(t)
      await assert.rejects(Promise.try(insertRow, query, { keyframe: 2 }), badKeyframe)
      await insertRow(query, { keyframe: 0 })
      assert.equal(await revisionExists(handle, 'tag-A', 'r1'), true)
    })
  })

  describe('headFor', () => {
    it('returns null for an unknown workspace tag', async t => {
      const { handle } = await open(t)
      assert.equal(await headFor(handle, 'never-seen'), null)
    })

    it('returns the most recent revision id', async t => {
      const { handle } = await open(t)
      await commitChain(handle, ['first', 'second', 'third'])
      assert.equal(await headFor(handle, 'tag-A'), 'third')
    })

    it('scopes by workspace tag', async t => {
      const { handle } = await open(t)
      await commitRevision(handle, rev({ tag: 'A', id: 'a1' }))
      await commitRevision(handle, rev({ tag: 'B', id: 'b1' }))
      await commitRevision(handle, rev({ tag: 'A', id: 'a2', base: 'a1' }))
      assert.equal(await headFor(handle, 'A'), 'a2')
      assert.equal(await headFor(handle, 'B'), 'b1')
    })
  })

  describe('chainFrom — cutoff semantics', () => {
    for (const [name, chain, from, expected] of [
      ['returns the full chain when from=null and no keyframe has landed', ['r1', 'r2', 'r3'], null, ['r1', 'r2', 'r3']],
      ['returns from the latest keyframe forward when from=null and a keyframe exists', ['r1', 'r2', 'kf1', 'r4', 'r5'], null, ['kf1', 'r4', 'r5']],
      ['returns only newer revisions when from=<known id>', ['r1', 'r2', 'r3', 'r4'], 'r2', ['r3', 'r4']],
      ['returns an empty chain when from=<head> (caller is up-to-date)', ['r1', 'r2'], 'r2', []],
      // The database was reset, or the client lies.
      ['falls back to the keyframe path when from=<unknown id>', ['r1', 'kf1', 'r3'], 'never-existed', ['kf1', 'r3']],
      ['returns full chain on from=<unknown id> when no keyframe ever landed', ['r1', 'r2'], 'never-existed', ['r1', 'r2']],
      ['uses the most recent keyframe when multiple keyframes exist', ['kf1', 'r2', 'kf2', 'r4', 'kf3', 'r6'], null, ['kf3', 'r6']],
      ['returns post-keyframe revisions only when from=<keyframe id>', ['r1', 'kf', 'r3'], 'kf', ['r3']],
      // Not from the keyframe on: a client wants each revision based on the one before.
      ['returns the in-between revisions when from=<id BEFORE the keyframe>', ['r1', 'r2', 'kf', 'r4'], 'r1', ['r2', 'kf', 'r4']],
    ]) {
      it(name, async t => {
        const { handle } = await open(t)
        await commitChain(handle, chain)
        assert.deepEqual(await idsFrom(handle, from), expected)
      })
    }

    it('chain entries carry every signed-payload field for re-verification', async t => {
      const { handle } = await open(t)
      await commitRevision(handle, rev({ nonce: 'NN', ciphertext: 'CT', signature: 'SG' }))
      const [row] = await chainFrom(handle, 'tag-A', null)
      assert.equal(row.id, 'r1')
      assert.equal(row.base, null)
      assert.equal(row.keyframe, 0)
      assert.equal(row.nonce, 'NN')
      assert.equal(row.ciphertext, 'CT')
      assert.equal(row.signature, 'SG')
    })
  })

  describe('commitRevision', () => {
    it('assigns monotonic seq starting from 1', async t => {
      const { handle, query } = await open(t)
      await commitChain(handle, ['r1', 'r2', 'r3'])
      const rows = await query('SELECT id, seq FROM workspace_revision ORDER BY seq')
      assert.deepEqual(rows.map((r) => [r.id, Number(r.seq)]), [['r1', 1], ['r2', 2], ['r3', 3]])
    })

    it('a same-id retransmit returns { kind: "duplicate" } — no throw, no extra row', async t => {
      const { handle } = await open(t)
      assert.deepEqual(await commitRevision(handle, rev()), { kind: 'inserted' })
      assert.deepEqual(await commitRevision(handle, rev()), { kind: 'duplicate' })
      assert.deepEqual(await idsFrom(handle, null), ['r1'])
    })

    it('a save with a stale base returns { kind: "stale-base", head } without inserting', async t => {
      const { handle } = await open(t)
      await commitChain(handle, ['r1', 'r2'])
      assert.deepEqual(await commitRevision(handle, rev({ id: 'r2b', base: 'r1' })), { kind: 'stale-base', head: 'r2' })
      assert.deepEqual(await idsFrom(handle, null), ['r1', 'r2'])
    })

    it('different tags can share the same revision id (per-tag scope)', async t => {
      const { handle } = await open(t)
      for (const tag of ['A', 'B']) await commitRevision(handle, rev({ tag, id: 'shared' }))
      assert.equal(await headFor(handle, 'A'), 'shared')
      assert.equal(await headFor(handle, 'B'), 'shared')
    })

    it('keyframe column uses strict === true (truthy-non-true values store as 0)', async t => {
      // As the signed bytes do, which would otherwise not match the row.
      const { handle } = await open(t)
      let base = null
      for (const [id, keyframe] of [['false', false], ['number', 1], ['string', 'true'], ['object', {}], ['true', true], ['after', false]]) {
        await commitRevision(handle, rev({ id, base, keyframe }))
        base = id
      }
      const flags = async from => (await chainFrom(handle, 'tag-A', from)).map((r) => [r.id, r.keyframe])
      assert.deepEqual(await flags('false'), [['number', 0], ['string', 0], ['object', 0], ['true', 1], ['after', 0]])
      assert.deepEqual(await flags(null), [['true', 1], ['after', 0]], 'only the real keyframe cuts the chain')
    })
  })

  describe('commitRevision — concurrency via the single gated INSERT (no lock)', () => {
    it('two concurrent same-id retransmits: one inserts, one duplicates; chain has one row', async t => {
      const { handle } = await open(t)
      const results = await Promise.all([commitRevision(handle, rev()), commitRevision(handle, rev())])
      assert.deepEqual(results.map((r) => r.kind).toSorted(), ['duplicate', 'inserted'])
      assert.equal((await chainFrom(handle, 'tag-A', null)).length, 1, 'exactly one row landed')
    })

    it('two concurrent same-base different-id saves: one inserts, one stale-base; chain does NOT fork', async t => {
      const { handle } = await open(t)
      const results = await Promise.all(['a', 'b'].map(id => commitRevision(handle, rev({ id }))))
      assert.deepEqual(results.map((r) => r.kind).toSorted(), ['inserted', 'stale-base'])
      assert.equal((await chainFrom(handle, 'tag-A', null)).length, 1, 'chain MUST NOT fork')
    })

    it('N concurrent same-base saves: exactly one inserts, N-1 return stale-base', async t => {
      const { handle } = await open(t)
      const ids = Array.from({ length: 10 }, (_, i) => `r-${i}`)
      const results = await Promise.all(ids.map(id => commitRevision(handle, rev({ id }))))
      const inserted = results.filter((r) => r.kind === 'inserted'), stale = results.filter((r) => r.kind === 'stale-base')
      assert.equal(inserted.length, 1, 'exactly one save wins')
      assert.equal(stale.length, 9, 'all others see the advanced head')
      for (const s of stale) assert.equal(s.head, ids[results.indexOf(inserted[0])], 'losers see the same head')
      assert.equal((await chainFrom(handle, 'tag-A', null)).length, 1, 'only the winner is persisted')
    })

    it('different workspaces both commit cleanly under concurrency', async t => {
      const { handle } = await open(t)
      const results = await Promise.all([commitRevision(handle, rev({ tag: 'A', id: 'a1' })), commitRevision(handle, rev({ tag: 'B', id: 'b1' }))])
      assert.deepEqual(results, [{ kind: 'inserted' }, { kind: 'inserted' }])
      assert.equal(await headFor(handle, 'A'), 'a1')
      assert.equal(await headFor(handle, 'B'), 'b1')
    })

    it('pipelined saves on the same workspace: r2 with base=r1.id lands, both insert', async t => {
      // A client need not wait for the first ack.
      const { handle } = await open(t)
      const results = await Promise.all([commitRevision(handle, rev()), commitRevision(handle, rev({ id: 'r2', base: 'r1' }))])
      assert.deepEqual(results, [{ kind: 'inserted' }, { kind: 'inserted' }])
      assert.deepEqual(await idsFrom(handle, null), ['r1', 'r2'])
    })

    it('mixed concurrent: same-id retransmit + two same-base different-id saves', async t => {
      const { handle } = await open(t)
      await commitRevision(handle, rev())
      const results = await Promise.all([rev(), rev({ id: 'b', base: 'r1' }), rev({ id: 'c', base: 'r1' })].map(r => commitRevision(handle, r)))
      assert.deepEqual(results.map((r) => r.kind).toSorted(), ['duplicate', 'inserted', 'stale-base'])
      assert.equal((await chainFrom(handle, 'tag-A', null)).length, 2)
    })

    it('chainFrom is safe to call alongside concurrent commits — observed chains are valid prefixes', async t => {
      const { handle } = await open(t)
      const ids = Array.from({ length: 8 }, (_, i) => `r-${i}`)
      const [commits, chains] = await Promise.all([
        Promise.all(ids.map((id, i) => commitRevision(handle, rev({ id, base: ids[i - 1] ?? null })))),
        Promise.all(ids.map(() => chainFrom(handle, 'tag-A', null))),
      ])
      for (const r of commits) assert.equal(r.kind, 'inserted')
      for (const chain of chains) {
        for (const [i, { id, base }] of chain.entries()) {
          assert.equal(id, ids[i], 'chain ids in order')
          assert.equal(base, ids[i - 1] ?? null, 'base points at predecessor')
        }
      }
    })
  })

  describe('commitRevision — unique-violation recovery + error handling', () => {
    // Another replica, or a repair script, lands our seq or id first: the constraints are what keeps the chain from forking then.
    it('unique-violation with a sibling at our seq (different id) → stale-base', async t => {
      const { handle, query, failNext } = await open(t)
      failNext({ before: () => insertRow(query, { id: 'sibling-id' }), error: seqTaken })
      assert.deepEqual(await commitRevision(handle, rev({ id: 'our-id' })), { kind: 'stale-base', head: 'sibling-id' })
      assert.deepEqual(await idsFrom(handle, null), ['sibling-id'], 'only the sibling row is in the chain')
    })

    it('unique-violation where our id already landed → inserted (row is in the chain; broadcast)', async t => {
      // It may be our own INSERT that landed, so peers must hear of it; hearing of it twice does no harm.
      const { handle, query, failNext } = await open(t)
      failNext({ before: () => insertRow(query, { id: 'our-id' }), error: idTaken })
      assert.deepEqual(await commitRevision(handle, rev({ id: 'our-id' })), { kind: 'inserted' })
      assert.deepEqual(await idsFrom(handle, null), ['our-id'])
    })

    it('non-unique driver errors are NOT caught — they rethrow as rejections, and the next commit succeeds', async t => {
      const { handle, failNext } = await open(t)
      failNext({ error: new Error('connection refused') })
      await assert.rejects(commitRevision(handle, rev()), /connection refused/u)
      assert.deepEqual(await chainFrom(handle, 'tag-A', null), [], 'nothing inserted on a hard failure')
      assert.deepEqual(await commitRevision(handle, rev({ id: 'r2' })), { kind: 'inserted' })
      assert.deepEqual(await idsFrom(handle, null), ['r2'])
    })
  })

  describe('revisionExists', () => {
    it('returns true for an inserted revision, false otherwise', async t => {
      const { handle } = await open(t)
      await commitRevision(handle, rev())
      assert.equal(await revisionExists(handle, 'tag-A', 'r1'), true)
      assert.equal(await revisionExists(handle, 'tag-A', 'nope'), false)
      assert.equal(await revisionExists(handle, 'tag-B', 'r1'), false, 'scoped by tag')
    })
  })
}
