// Revision storage over Neon (`server-e2e/db-neon.ts`), in-process (_neon-pglite.js): what every revision store does
// (_revision-db-contract.js), and that it only opens an endpoint whose commits are durable.

import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import { assertDurableSyncCommit } from '../server-e2e/db-neon.ts'
import { failNextCommit, freshNeonDb } from './_neon-pglite.js'
import { revisionContract } from './_revision-db-contract.js'

const uniqueViolation = (constraint) => Object.assign(new Error(`duplicate key value violates unique constraint "${constraint}"`), { code: '23505' })

revisionContract(async t => {
  const { handle, pg, reopen, cleanup } = await freshNeonDb()
  t.after(cleanup)
  return { handle, query: async (sql, params) => (await pg.query(sql, params)).rows, reopen, failNext: failNextCommit }
}, {
  seqTaken: uniqueViolation('workspace_revision_pkey'),
  idTaken: uniqueViolation('workspace_revision_workspace_tag_id_key'),
  badKeyframe: { code: '23514' },
})

describe('assertDurableSyncCommit', () => {
  it('assertDurableSyncCommit passes for the PGlite endpoint default', async () => {
    const { pg } = await freshNeonDb()
    const sql = { query: async (text) => (await pg.query(text)).rows }
    await assertDurableSyncCommit(sql)
    const [{ synchronous_commit: level }] = await sql.query('SHOW synchronous_commit')
    assert.ok(['local', 'on', 'remote_write', 'remote_apply'].includes(level), `durable level, got '${level}'`)
  })

  it('assertDurableSyncCommit rejects an endpoint configured synchronous_commit=off', async () => {
    // The only level at which a commit may be acknowledged and then lost.
    const offSql = { query: () => Promise.resolve([{ synchronous_commit: 'off' }]) }
    await assert.rejects(() => assertDurableSyncCommit(offSql), /synchronous_commit='off'/u)
  })
})
