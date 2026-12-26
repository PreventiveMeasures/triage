// A managed server's database kept in a file, for what must outlast its
// closing: a restart, or the upgrade of one an older version left.
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { openSqliteManagedDb } from '../server-managed/db.ts'
import { tempDir } from './_temp-dir.js'

// The database `db` in a file at `path`, closed as the test ends. `reopen`
// closes it and opens it again, `edit` given the plain SQLite between.
export async function openDbFile(t) {
  const path = join(await tempDir(t), 'managed.sqlite')
  let db = openSqliteManagedDb(path)
  t.after(() => db.close())
  return { path, db, async reopen(edit = () => {}) {
    await db.close()
    const raw = new DatabaseSync(path)
    try { edit(raw) } finally { raw.close() }
    db = openSqliteManagedDb(path)
    return db
  } }
}
