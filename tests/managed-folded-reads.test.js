import { test } from 'node:test'
import { checkFoldedReads } from './_managed-folded-reads.js'
import { openDb } from './_managed-server.js'

test('SQLite reads folded into one statement answer as the reads they fold', async t => {
  await checkFoldedReads(openDb(t))
})
