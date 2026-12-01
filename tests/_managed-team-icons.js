import assert from 'node:assert/strict'

// A team's icon as the store keeps it, on SQLite and PostgreSQL alike: on the
// team wherever it is read, in its members' catalog and its revision, and
// readable by its members while it is visible. An id past 32 bits, as
// GitHub's grow to.
export async function checkTeamIcons(db) {
  const icon = { id: 3_000_000_001, login: 'Acme' }
  const member = await db.upsertUser({ githubUserId: 1, login: 'member', name: null, avatarUrl: null }, 1)
  const outsider = await db.upsertUser({ githubUserId: 2, login: 'outsider', name: null, avatarUrl: null }, 1)
  for (const user of [member, outsider]) await db.setUserRole(user, 'view')
  await db.createSession({ id: 'session', userId: member, csrfToken: 'csrf', expiresAt: Date.now() + 60_000 }, 1)
  await db.selectRepo({ repoId: 1, fullName: 'acme/app', private: true, installationId: null, defaultBranch: 'main', htmlUrl: '', addedBy: member }, 1)
  await db.createTeam('team', 'Team', 1)
  await db.setTeamRepo('team', 1, null)
  await db.setTeamMember('team', member, { dependencies: false, security: false })

  const before = await db.getUserTeamFeedSnapshot('session', 10)
  assert.equal('icon' in await db.getTeam('team'), false, 'none chosen: the default icon')
  assert.equal('icon' in before.teams[0], false)
  assert.equal(await db.userCanReadTeamIcon(member, icon.id), false)

  assert.equal(await db.setTeamIcon('missing', icon, 2), false)
  assert.equal(await db.setTeamIcon('team', icon, 2), true)
  assert.deepEqual((await db.getTeam('team')).icon, icon)
  assert.deepEqual((await db.listTeams())[0].icon, icon)
  assert.deepEqual((await db.listTeamsForUser(member))[0].icon, icon)
  const chosen = await db.getUserTeamFeedSnapshot('session', 10)
  assert.deepEqual(chosen.teams[0].icon, icon)
  assert.notEqual(chosen.revision, before.revision, 'the catalog tells members of it')
  assert.ok(chosen.catalog > before.catalog)

  assert.equal(await db.userCanReadTeamIcon(member, icon.id), true)
  assert.equal(await db.userCanReadTeamIcon(member, 7), false, 'no other organization')
  assert.equal(await db.userCanReadTeamIcon(outsider, icon.id), false, 'not a member')
  await db.setTeamHidden('team', true, 3)
  assert.equal(await db.userCanReadTeamIcon(member, icon.id), false, 'a hidden team shows none')
  assert.deepEqual((await db.listTeams())[0].icon, icon, 'hiding keeps it')
  await db.setTeamHidden('team', false, 4)

  assert.equal(await db.setTeamIcon('team', null, 5), true)
  assert.equal('icon' in await db.getTeam('team'), false, 'reset to the default')
  assert.equal('icon' in (await db.listTeams())[0], false)
  assert.equal(await db.userCanReadTeamIcon(member, icon.id), false)
  assert.equal((await db.getUserTeamFeedSnapshot('session', 10)).revision, before.revision)
}
