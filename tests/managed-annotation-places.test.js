// Annotations keep to the place their report sits in (tests/_managed-annotation-places.js),
// and existing ones are moved there (tests/_managed-annotation-migration.js).
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'
import { openSqliteManagedDb } from '../server-managed/db.ts'
import { annotationPlaceChecks } from './_managed-annotation-places.js'
import { BEFORE_SCOPES_SQL, checkScopedAnnotations, seedUnscopedAnnotations } from './_managed-annotation-migration.js'

for (const [name, check] of annotationPlaceChecks) {
  test(name, async t => {
    const db = openSqliteManagedDb(':memory:')
    t.after(() => db.close())
    await check(db)
  })
}

test('sqlite: existing annotations move under the place of the report each was written through, once', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'annotation-scope-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const path = join(dir, 'managed.db')
  let db = openSqliteManagedDb(path)
  const seeded = await seedUnscopedAnnotations(db)
  await db.close()
  const raw = new DatabaseSync(path)
  raw.exec(BEFORE_SCOPES_SQL)
  raw.close()
  db = openSqliteManagedDb(path)
  await checkScopedAnnotations(db, seeded)
  await db.close()
  db = openSqliteManagedDb(path)
  t.after(() => db.close())
  await checkScopedAnnotations(db, seeded)
})
