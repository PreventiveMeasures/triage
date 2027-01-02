// `server-e2e/db.ts` over SQLite: what every revision store does (_revision-db-contract.js), and how this one opens a file, those
// of older versions included.

import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'

import { chainFrom, commitRevision, commitRevisionSqlite, headFor, openDb, revisionExists } from '../server-e2e/db.ts'
import { insertRow, rev, revisionContract } from './_revision-db-contract.js'
import { sqliteQuery } from './_sqlite.js'
import { tempDir } from './_temp-dir.js'

// `name` in a directory of the test's own, and how to open it: closed before the directory goes.
async function dbFile(t, name = 'data.db') {
  let handle
  t.after(() => handle?.close())
  const file = path.join(await tempDir(t), name)
  return { file, open: () => { handle = openDb(file); return handle } }
}

revisionContract(async t => {
  const { open } = await dbFile(t)
  const handle = open()
  return {
    handle,
    query: sqliteQuery(handle.db),
    reopen: async () => { await handle.close(); return open() },
    failNext({ before, error }) {
      const { get } = handle.gatedInsert
      handle.gatedInsert.get = () => {
        handle.gatedInsert.get = get
        before?.()
        throw error
      }
    },
  }
}, {
  seqTaken: new Error('UNIQUE constraint failed: workspace_revision.workspace_tag, workspace_revision.seq'),
  idTaken: new Error('UNIQUE constraint failed: workspace_revision.workspace_tag, workspace_revision.id'),
  badKeyframe: /CHECK constraint failed/u,
})

// Writes `file` as a version left it whose table had this `keyframe` column and was `strict` or not, with `rows`.
function seedLegacy(file, { keyframe = 'keyframe INTEGER NOT NULL DEFAULT 0,', strict = 'STRICT', rows = [] } = {}) {
  const db = new DatabaseSync(file)
  db.exec(`
    CREATE TABLE workspace_revision (
      workspace_tag TEXT NOT NULL, seq INTEGER NOT NULL, id TEXT NOT NULL, base TEXT, ${keyframe}
      nonce TEXT NOT NULL, ciphertext TEXT NOT NULL, signature TEXT NOT NULL, created_at INTEGER NOT NULL,
      PRIMARY KEY (workspace_tag, seq), UNIQUE (workspace_tag, id)
    ) ${strict}
  `)
  for (const row of rows) insertRow(sqliteQuery(db), row)
  db.close()
}

describe('openDb — files', () => {
  it('creates missing parent directories for the SQLite file', async t => {
    const { open } = await dbFile(t, 'nested/data.db')
    const handle = open()
    await commitRevision(handle, rev())
    assert.equal(await revisionExists(handle, 'tag-A', 'r1'), true)
  })

  it('migrates a legacy DB created before the keyframe column existed', async t => {
    const { file, open } = await dbFile(t)
    seedLegacy(file, { keyframe: '', rows: [{ id: 'pre-migration' }] })
    const handle = open()
    assert.equal(await headFor(handle, 'tag-A'), 'pre-migration')
    const chain = await chainFrom(handle, 'tag-A', null)
    assert.equal(chain.length, 1)
    assert.equal(chain[0].keyframe, 0, 'legacy revs default to non-keyframe')
    assert.throws(() => insertRow(sqliteQuery(handle.db), { seq: 2, id: 'bad-kf', keyframe: 2 }), /CHECK constraint failed/u, 'the added column has its CHECK')

    await commitRevision(handle, rev({ id: 'post-migration', base: 'pre-migration', keyframe: true }))
    const after = await chainFrom(handle, 'tag-A', null)
    assert.equal(after.length, 1)
    assert.equal(after[0].id, 'post-migration')
    assert.equal(after[0].keyframe, 1)
  })

  it('throws when an existing workspace_revision is non-STRICT, and closes the underlying DB handle (counts close() via spy)', async t => {
    // `CREATE TABLE IF NOT EXISTS … STRICT` leaves such a table as it is. Only a spy can tell the handle is closed: with WAL, one
    // left open would not stop the next.
    const { file } = await dbFile(t)
    seedLegacy(file, { strict: '' })
    const close = t.mock.method(DatabaseSync.prototype, 'close')
    assert.throws(() => openDb(file), /non-STRICT/u)
    assert.equal(close.mock.callCount(), 1, 'openDb closed its internal handle on throw')
  })

  it('auto-migrates an existing STRICT keyframe column that lacks the CHECK (data preserved)', async t => {
    // SQLite cannot add a CHECK to a column, so openDb rebuilds the table.
    const { file, open } = await dbFile(t)
    seedLegacy(file, { rows: [{ keyframe: 0 }, { seq: 2, id: 'kf', base: 'r1', keyframe: 1 }] })
    const handle = open(), query = sqliteQuery(handle.db)
    const keyframes = query('SELECT id, keyframe FROM workspace_revision ORDER BY seq').map((r) => [r.id, r.keyframe])
    assert.deepEqual(keyframes, [['r1', 0], ['kf', 1]])
    assert.equal(await headFor(handle, 'tag-A'), 'kf')
    assert.throws(() => insertRow(query, { seq: 3, id: 'bad-kf', base: 'kf', keyframe: 2 }), /CHECK constraint failed/u)
    assert.equal(query(`SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'workspace_revision_tag_id_idx'`).length, 1, 'tag/id index recreated after rebuild')
    // What the next openDb looks for, to not rebuild it again.
    const [{ sql }] = query(`SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'workspace_revision'`)
    assert.match(sql, /CHECK\s*\(\s*keyframe\s+IN\b/u, 'rebuilt table carries the CHECK')
    await commitRevision(handle, rev({ id: 'post', base: 'kf' }))
    assert.equal(await headFor(handle, 'tag-A'), 'post')
  })

  it('rebuild aborts and preserves the original table when a pre-CHECK row holds keyframe outside {0, 1}', async t => {
    const { file } = await dbFile(t)
    seedLegacy(file, { rows: [{ id: 'poison', keyframe: 2 }] })
    assert.throws(() => openDb(file), /CHECK constraint failed/u)
    const db = new DatabaseSync(file)
    try {
      assert.equal(db.prepare(`SELECT keyframe FROM workspace_revision WHERE id = 'poison'`).get().keyframe, 2, 'original poison row preserved')
      assert.equal(db.prepare(`SELECT name FROM sqlite_master WHERE name = 'workspace_revision_new'`).get(), undefined, 'no half-built _new table leaks')
    } finally { db.close() }
  })
})

it('commitRevision rejects when invoked on a Handle whose gatedInsert is missing (not created by openDb)', async () => {
  const handle = { tryCommit: (input) => commitRevisionSqlite(handle, input) }
  await assert.rejects(() => commitRevision(handle, rev()), /handle not opened via openDb/u)
})
