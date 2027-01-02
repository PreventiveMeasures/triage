// The Neon backends of server-e2e/ (db-neon.ts, objstore/store-neon.ts) over an in-process Postgres (PGlite) in place of a Neon
// endpoint. They import the driver through server-e2e/neon-driver.ts, mocked here on import: unlike the optional package it wraps,
// that path always resolves, so the tests run without the package. Needs --experimental-test-module-mocks (`npm test` sets it).
//
// One connection carries everything, so races between replicas are serialised: these tests confirm what a commit answers and how
// it recovers, not that two replicas cannot fork a chain (see `tryCommitNeon`), which takes a real Postgres.

import { after, mock } from 'node:test'
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { startPglite } from './_pglite.js'

import { openNeonDb } from '../server-e2e/db-neon.ts'
import { openNeonObjstore } from '../server-e2e/objstore/store-neon.ts'
import { openFsBlobBackend } from '../server-e2e/objstore/blob-fs.ts'

// Shared by a file's tests, which run one after another: starting one costs far more than a test. Each opens on dropped tables.
const pg = await startPglite()
after(() => pg.close())

let pendingFault = null

// Makes the next transaction run `before()`, then throw `error`, once: the unique violation of a replica that landed our seq or id.
export function failNextCommit(fault) {
  pendingFault = fault
}

// What the backends use of the driver. `query` is lazy, as the driver's is: it runs once awaited, or inside the one transaction
// of the `transaction` it is handed to.
const sql = {
  query: (text, params = []) => ({
    text, params,
    // eslint-disable-next-line unicorn/no-thenable
    then: (resolve, reject) => pg.query(text, params).then((r) => r.rows).then(resolve, reject),
  }),
  async transaction(queries) {
    if (pendingFault) {
      const { before, error } = pendingFault
      pendingFault = null
      await before?.()
      throw error
    }
    return pg.transaction(async (tx) => {
      const out = []
      for (const q of queries) out.push((await tx.query(q.text, q.params)).rows)
      return out
    })
  },
}

mock.module('../server-e2e/neon-driver.ts', { namedExports: { neon: () => sql } })

// A revision store on an empty database. `reopen()` opens the same one again.
export async function freshNeonDb() {
  pendingFault = null
  await pg.exec('DROP TABLE IF EXISTS workspace_revision')
  const reopen = () => openNeonDb('pglite://revisions')
  const handle = await reopen()
  return { handle, pg, reopen, cleanup: () => handle.close() }
}

// An objstore on an empty database and blob directory. Its handle has no `dir`, hence `objDir`. `reopen()` opens the same store again,
// as another replica does.
export async function freshNeonObjstore() {
  pendingFault = null
  await pg.exec('DROP TABLE IF EXISTS workspace_object, workspace_object_staging')
  const root = mkdtempSync(path.join(tmpdir(), 'deepview-neon-obj-'))
  const objDir = path.join(root, 'objstore')
  mkdirSync(objDir)
  const reopen = () => openNeonObjstore('pglite://objstore', openFsBlobBackend(objDir))
  return { handle: await reopen(), objDir, pg, reopen, cleanup: () => { rmSync(root, { recursive: true, force: true }) } }
}
