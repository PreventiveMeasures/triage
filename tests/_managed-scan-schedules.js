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
    targets: [{ repoId: 1, path: 'stasis.lock.json', fullName: 'org/repo1', result: null }, { repoId: 2, path: 'web/stasis.lock.json', fullName: 'org/repo2', result: null }],
    hiddenTargets: 0,
    scans: [scheduleScan], owner: { id: users.admin.userId, login: 'admin' }, mine: true, nextRunAt: Date.parse('2026-12-06T06:00:00Z'), lastRunAt: null,
    createdAt: now, updatedAt: now })

  // A manager's, of their team's directory alone.
  const theirs = await db.saveScanSchedule(users.manager.sid, null, scheduleInput([{ repoId: 1, path: 'apps/web/stasis.lock.json' }], { name: 'apps', enabled: false }), now)
  assert.deepEqual([theirs.targets, theirs.nextRunAt, theirs.mine], [[{ repoId: 1, path: 'apps/web/stasis.lock.json', fullName: 'org/repo1', result: null }], null, true],
    'paused: no next run')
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

const due = Date.parse('2026-12-06T06:00:00Z')
const head = 'a'.repeat(40)
const built = commit => ({ state: 'built', commit, bundleId: null, error: null, scanStatus: 'unsupported' })
const resultsOf = async (db, sid, id) => Object.fromEntries((await db.listScanSchedules(sid)).find(schedule => schedule.id === id).targets.map(target => [target.path, target.result]))

// What the runner (scan-schedule-runner.ts) asks of the store: each due run
// queued once, each target taken by one runner at a time, its result kept.
export async function checkScheduledRuns(db) {
  const users = await scheduleUsers(db)
  const now = Date.parse('2026-12-05T11:30:00Z')
  const mine = await db.saveScanSchedule(users.admin.sid, null, scheduleInput([{ repoId: 1, path: 'stasis.lock.json' }, { repoId: 2, path: 'web/stasis.lock.json' }]), now)
  const theirs = await db.saveScanSchedule(users.manager.sid, null, scheduleInput([{ repoId: 1, path: 'apps/stasis.lock.json' }], { name: 'Apps', enabled: false }), now)
  assert.equal(await db.queueDueScanSchedules(due - 1), 0, 'none due yet')
  assert.equal(await db.queueDueScanSchedules(due + 60_000), 1, 'a paused one is never due')
  assert.equal(await db.queueDueScanSchedules(due + 120_000), 0, 'nor one already queued')
  const queued = (await db.listScanSchedules(users.admin.sid)).find(schedule => schedule.id === mine.id)
  assert.deepEqual([queued.nextRunAt, queued.lastRunAt, queued.updatedAt], [due + 86_400_000, due + 60_000, now], 'its next run moved on')
  assert.deepEqual(Object.values(await resultsOf(db, users.admin.sid, mine.id)), Array.from({ length: 2 }, () =>
    ({ state: 'queued', runAt: due, at: due + 60_000, commit: null, error: null, scanStatus: null })))

  // One runner at a time: a target taken is another's till its claim lapses.
  const at = due + 180_000
  const first = await db.claimScheduledTarget(at, 'one', at + 1000, 3)
  assert.deepEqual({ ...first, scans: undefined }, { scheduleId: mine.id, scheduleName: 'Nightly', owner: { id: users.admin.userId, login: 'admin' }, onlyChanged: true,
    scans: undefined, repoId: 1, path: 'stasis.lock.json', runAt: due, builtCommit: null, claim: 'one' })
  assert.deepEqual(first.scans, [scheduleScan])
  const second = await db.claimScheduledTarget(at, 'two', at + 1000, 3)
  assert.equal(second.path, 'web/stasis.lock.json')
  assert.equal(await db.claimScheduledTarget(at, 'three', at + 1000, 3), null, 'each taken')
  assert.equal(await db.finishScheduledTarget({ ...first, claim: 'two' }, built(head), at), false, 'another\'s claim finishes none')
  assert.equal(await db.finishScheduledTarget(first, built(head), at + 500), true)
  assert.equal(await db.finishScheduledTarget(first, built(head), at + 500), false, 'nor finishes it twice')
  assert.equal(await db.finishScheduledTarget(second, null, at + 500), true, 'its build slot another\'s: queued again')
  const again = await db.claimScheduledTarget(at + 600, 'four', at + 1600, 3)
  assert.deepEqual([again.path, again.claim], ['web/stasis.lock.json', 'four'])
  assert.deepEqual((await resultsOf(db, users.admin.sid, mine.id))['stasis.lock.json'],
    { state: 'built', runAt: due, at: at + 500, commit: head, error: null, scanStatus: 'unsupported' })

  // A runner that never finishes (one whose build ended its process) has its
  // target taken again once its claim lapses, and given up on its third try.
  assert.equal((await db.claimScheduledTarget(at + 1600, 'five', at + 2600, 3)).claim, 'five')
  assert.equal(await db.finishScheduledTarget(again, built(head), at + 1700), false, 'a lapsed claim finishes none')
  assert.equal(await db.claimScheduledTarget(at + 2600, 'six', at + 3600, 2), null, 'tried twice already')
  assert.deepEqual((await resultsOf(db, users.admin.sid, mine.id))['web/stasis.lock.json'],
    { state: 'failed', runAt: due, at: at + 2600, commit: null, error: 'gave-up', scanStatus: null })

  // The next run is queued afresh, telling the commit last built; a save
  // keeps the results of the targets it keeps.
  const next = due + 86_400_000
  assert.equal(await db.queueDueScanSchedules(next), 1)
  const rebuilt = await db.claimScheduledTarget(next, 'seven', next + 1000, 3)
  assert.deepEqual([rebuilt.path, rebuilt.builtCommit, rebuilt.runAt], ['stasis.lock.json', head, next])
  await db.finishScheduledTarget(rebuilt, { state: 'unchanged', commit: head, bundleId: 'gone', error: null, scanStatus: null }, next + 1)
  await db.saveScanSchedule(users.admin.sid, mine.id, scheduleInput([{ repoId: 1, path: 'stasis.lock.json' }, { repoId: 1, path: 'b/stasis.lock.json' }]), next + 2)
  assert.deepEqual(await resultsOf(db, users.admin.sid, mine.id), {
    'b/stasis.lock.json': null, 'stasis.lock.json': { state: 'unchanged', runAt: next, at: next + 1, commit: head, error: null, scanStatus: null } })
  const kept = await db.queueDueScanSchedules(next + 86_400_000) && await db.claimScheduledTarget(next + 86_400_000, 'eight', next + 86_401_000, 3)
  assert.deepEqual([kept.path, kept.builtCommit], ['b/stasis.lock.json', null], 'one never built has no commit built before')
  const unchanged = await db.claimScheduledTarget(next + 86_400_000, 'nine', next + 86_401_000, 3)
  assert.deepEqual([unchanged.path, unchanged.builtCommit], ['stasis.lock.json', head])

  // A paused schedule's targets wait, queued, till it is resumed.
  await db.setScanScheduleEnabled(users.manager.sid, theirs.id, true, due)
  assert.equal(await db.queueDueScanSchedules(next + 86_400_000), 1)
  await db.setScanScheduleEnabled(users.manager.sid, theirs.id, false, due)
  assert.equal(await db.claimScheduledTarget(next + 86_400_000, 'ten', next + 86_401_000, 3), null)
  await db.setScanScheduleEnabled(users.manager.sid, theirs.id, true, due)
  assert.equal((await db.claimScheduledTarget(next + 86_400_000, 'ten', next + 86_401_000, 3)).path, 'apps/stasis.lock.json')

  // The owner's access as it is now, as a save checks it.
  assert.deepEqual(await db.getScheduledTargetAccess(users.admin.userId, 2, 'web/stasis.lock.json'), { refused: null, admin: true })
  assert.deepEqual(await db.getScheduledTargetAccess(users.manager.userId, 1, 'apps/web/stasis.lock.json'), { refused: null, admin: false })
  assert.deepEqual(await db.getScheduledTargetAccess(users.manager.userId, 1, 'stasis.lock.json'), { refused: 'target-scope' })
  assert.deepEqual(await db.getScheduledTargetAccess(users.manager.userId, 2, 'stasis.lock.json'), { refused: 'no-repository' })
  await db.setTeamHidden('apps', true, Date.now())
  assert.deepEqual(await db.getScheduledTargetAccess(users.manager.userId, 1, 'apps/stasis.lock.json'), { refused: 'no-repository' }, 'a hidden team grants nothing')
  await db.setUserRole(users.manager.userId, 'triage')
  assert.deepEqual(await db.getScheduledTargetAccess(users.manager.userId, 1, 'apps/stasis.lock.json'), { refused: 'owner-role' })
  await db.deactivateRepo(2)
  assert.deepEqual(await db.getScheduledTargetAccess(users.admin.userId, 2, 'web/stasis.lock.json'), { refused: 'no-repository' })

  // A bundle kept as its uploader may keep it now: a manager's within their grants alone.
  await db.setTeamHidden('apps', false, Date.now())
  await db.setUserRole(users.manager.userId, 'manage')
  const bundle = (id, repoDirectory) => ({ id, integrity: id, filename: `${id}.stasis.code.br`, kind: 'stasis', byteSize: 1, uploadedBy: users.manager.userId,
    uploadedByLogin: 'manager', repoId: 1, repoDirectory, provenance: 'build' })
  await db.insertBundle(bundle('inside', 'apps/web'), now, { asUploader: true })
  await assert.rejects(db.insertBundle(bundle('outside', ''), now, { asUploader: true }), /repo-forbidden/u)
  await db.setUserRole(users.manager.userId, 'triage')
  await assert.rejects(db.insertBundle(bundle('demoted', 'apps/web'), now, { asUploader: true }), /forbidden/u)
  await assert.rejects(db.insertBundle({ ...bundle('nobody', 'apps/web'), uploadedBy: null }, now, { asUploader: true }), /unauthenticated/u)
}
