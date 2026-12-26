import { test } from 'node:test'
import { openDbFile } from './_managed-db-file.js'
import { checkReportDedup } from './_managed-report-dedup.js'

test('SQLite report uploads reuse content atomically and preserve legacy copies', async t => {
  await checkReportDedup((await openDbFile(t)).db)
})
