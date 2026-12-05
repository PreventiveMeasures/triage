// Scan schedules as the store keeps them (server-managed/scan-schedules.ts),
// the same on SQLite and Postgres: each its owner's, its targets held to
// their grants as they are now.
import assert from 'node:assert/strict'
import { config, setup } from './_managed-mutation-safety.js'
import { createSession } from '../server-managed/session.ts'
import { hashToken } from '../server-managed/crypto.ts'
import { nextScheduleRun } from '../common/managed/scan-schedule.ts'

const sidOf = session => hashToken(session.setCookie.split(';')[0].slice(4))
export const scheduleScan = { mode: 'code', analyzer: 'security', isolate: false, model: 'anthropic/claude-opus-5.5', effort: 'max' }
export const scheduleInput = (targets, more = {}) => ({ name: 'Nightly', enabled: true, cadence: { every: 'day', hour: 6 }, onlyChanged: true,
  targets, scans: [scheduleScan], ...more })

// An admin (setup: repositories 1 and 2 connected), a manager whose team
// reads repository 1's `apps`, and a triage user; each's session id.
export async function scheduleUsers(db) {
  const admin = await setup(db)
  const users = { admin: { ...admin, sid: sidOf(admin) } }
  for (const [n, [login, role]] of [['manager', 'manage'], ['triager', 'triage']].entries()) {
    const session = await createSession(config, db, { githubUserId: 10 + n, login, name: null, avatarUrl: null }, Date.now())
    await db.setUserRole(session.userId, role)
    users[login] = { ...session, sid: sidOf(session) }
  }
  await db.createTeam('apps', 'apps', Date.now())
  await db.setTeamRepo('apps', 1, 'apps')
  for (const who of ['manager', 'triager']) await db.setTeamMember('apps', users[who].userId, { dependencies: false, security: false })
  return users
}

export async function checkScanSchedules(db) {
  const users = await scheduleUsers(db)
  const now = Date.parse('2026-12-05T11:30:00Z')
  const mine = await db.saveScanSchedule(users.admin.sid, null, scheduleInput([{ repoId: 1, path: 'stasis.lock.json' }, { repoId: 2, path: 'web/stasis.lock.json' }]), now)
  assert.deepEqual({ ...mine, id: undefined }, { id: undefined, name: 'Nightly', enabled: true, cadence: { every: 'day', hour: 6 }, onlyChanged: true,
    targets: [{ repoId: 1, path: 'stasis.lock.json', fullName: 'org/repo1' }, { repoId: 2, path: 'web/stasis.lock.json', fullName: 'org/repo2' }], hiddenTargets: 0,
    scans: [scheduleScan], owner: { id: users.admin.userId, login: 'admin' }, mine: true, nextRunAt: Date.parse('2026-12-06T06:00:00Z'), lastRunAt: null,
    createdAt: now, updatedAt: now })

  // A manager's, of their team's directory alone.
  const theirs = await db.saveScanSchedule(users.manager.sid, null, scheduleInput([{ repoId: 1, path: 'apps/web/stasis.lock.json' }], { name: 'apps', enabled: false }), now)
  assert.deepEqual([theirs.targets, theirs.nextRunAt, theirs.mine], [[{ repoId: 1, path: 'apps/web/stasis.lock.json', fullName: 'org/repo1' }], null, true], 'paused: no next run')
  await assert.rejects(db.saveScanSchedule(users.manager.sid, null, scheduleInput([{ repoId: 1, path: 'stasis.lock.json' }]), now), /target-scope/u, 'above their directory')
  await assert.rejects(db.saveScanSchedule(users.manager.sid, null, scheduleInput([{ repoId: 1, path: 'appsx/stasis.lock.json' }]), now), /target-scope/u, 'a sibling named alike')
  await assert.rejects(db.saveScanSchedule(users.manager.sid, null, scheduleInput([{ repoId: 2, path: 'stasis.lock.json' }]), now), /no-repository/u, 'a repository none of theirs')
  await assert.rejects(db.saveScanSchedule(users.admin.sid, null, scheduleInput([{ repoId: 9, path: 'stasis.lock.json' }]), now), /no-repository/u, 'one not connected')
  await assert.rejects(db.saveScanSchedule(users.triager.sid, null, scheduleInput([{ repoId: 1, path: 'apps/stasis.lock.json' }]), now), /forbidden/u)
  await assert.rejects(db.listScanSchedules(users.triager.sid), /forbidden/u)
  await assert.rejects(db.listScanSchedules('no-session'), /unauthenticated/u)

  // Each sees their own; an admin all, theirs told apart.
  assert.deepEqual((await db.listScanSchedules(users.manager.sid)).map(({ name, mine: own }) => [name, own]), [['apps', true]])
  assert.deepEqual((await db.listScanSchedules(users.admin.sid)).map(({ name, mine: own, owner }) => [name, own, owner.login]), [['apps', false, 'manager'], ['Nightly', true, 'admin']])

  // Changed by its owner alone; paused, resumed or deleted by an admin too.
  await assert.rejects(db.saveScanSchedule(users.manager.sid, mine.id, scheduleInput([{ repoId: 1, path: 'apps/stasis.lock.json' }]), now), /no-schedule/u, 'another\'s, unseen')
  await assert.rejects(db.saveScanSchedule(users.admin.sid, theirs.id, scheduleInput([{ repoId: 1, path: 'apps/stasis.lock.json' }]), now), /not-owner/u)
  await assert.rejects(db.setScanScheduleEnabled(users.manager.sid, mine.id, false, now), /no-schedule/u)
  await assert.rejects(db.deleteScanSchedule(users.manager.sid, mine.id), /no-schedule/u)
  const later = now + 86_400_000
  const resumed = await db.setScanScheduleEnabled(users.admin.sid, theirs.id, true, later)
  assert.deepEqual([resumed.enabled, resumed.nextRunAt, resumed.updatedAt], [true, nextScheduleRun({ every: 'day', hour: 6 }, later), later], 'its next run from when it was resumed')
  assert.equal((await db.setScanScheduleEnabled(users.manager.sid, theirs.id, true, later + 1)).nextRunAt, resumed.nextRunAt, 'one running keeps its next run')
  assert.equal((await db.setScanScheduleEnabled(users.manager.sid, theirs.id, false, later)).nextRunAt, null)

  // Replaced whole by its owner: its targets too.
  const edited = await db.saveScanSchedule(users.manager.sid, theirs.id, scheduleInput([{ repoId: 1, path: 'apps/a/stasis.lock.json' }, { repoId: 1, path: 'apps/stasis.lock.json' }],
    { name: 'Weekly apps', cadence: { every: 'week', weekday: 1, hour: 3 }, onlyChanged: false }), later)
  assert.deepEqual([edited.name, edited.targets.map(target => target.path), edited.cadence, edited.onlyChanged, edited.createdAt, edited.nextRunAt],
    ['Weekly apps', ['apps/a/stasis.lock.json', 'apps/stasis.lock.json'], { every: 'week', weekday: 1, hour: 3 }, false, now, Date.parse('2026-12-07T03:00:00Z')])

  // Told as they read them now: a directory their grants no longer reach,
  // or a repository no longer connected, counted, not shown.
  await db.removeTeamRepo('apps', 1, 'apps')
  await db.setTeamRepo('apps', 1, 'apps/a')
  const narrowed = (await db.listScanSchedules(users.manager.sid))[0]
  assert.deepEqual([narrowed.targets.map(target => target.path), narrowed.hiddenTargets], [['apps/a/stasis.lock.json'], 1])
  await db.deactivateRepo(2)
  const deactivated = (await db.listScanSchedules(users.admin.sid)).find(schedule => schedule.id === mine.id)
  assert.deepEqual([deactivated.targets.map(target => target.repoId), deactivated.hiddenTargets], [[1], 1])
  await db.setTeamHidden('apps', true, Date.now())
  assert.deepEqual((await db.listScanSchedules(users.manager.sid))[0].hiddenTargets, 2, 'a hidden team grants nothing')
  await db.deleteRepo(2)
  assert.deepEqual((await db.listScanSchedules(users.admin.sid)).find(schedule => schedule.id === mine.id).hiddenTargets, 0, 'gone with its repository')

  await db.deleteScanSchedule(users.admin.sid, theirs.id)
  assert.deepEqual((await db.listScanSchedules(users.admin.sid)).map(schedule => schedule.id), [mine.id])
  await assert.rejects(db.deleteScanSchedule(users.admin.sid, theirs.id), /no-schedule/u)
}
