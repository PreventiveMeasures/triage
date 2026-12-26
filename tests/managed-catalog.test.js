import { test } from 'node:test'
import { checkManagementCatalog } from './_managed-catalog.js'
import { openDb } from './_managed-server.js'

test('management catalog snapshots preserve ownership, path grants, links and revocation', async t => {
  await checkManagementCatalog(openDb(t))
})
