import assert from 'node:assert/strict'
import { test } from 'node:test'
import { openDbFile } from './_managed-db-file.js'
import { checkHiddenTeams } from './_managed-hidden-teams.js'
import { openDb } from './_managed-server.js'

test('hidden teams disable navigation, grants and public links on SQLite', async t => {
  await checkHiddenTeams(openDb(t))
})

test('SQLite migrates existing teams as visible and preserves hidden teams across restarts', async t => {
  const { db, reopen } = await openDbFile(t)
  await db.createTeam('team', 'Team', 1)
  const upgraded = await reopen(raw => raw.exec('ALTER TABLE managed_team DROP COLUMN hidden'))
  assert.equal((await upgraded.getTeam('team')).hidden, false)
  await upgraded.setTeamHidden('team', true, 2)
  assert.equal((await (await reopen()).getTeam('team')).hidden, true)
})
