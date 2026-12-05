import { randomUUID } from 'node:crypto'
import { type ScheduleCadence, type ScheduleInput, type ScheduleScan, type ScheduleTarget, lockfileDirectory, nextScheduleRun } from '../common/managed/scan-schedule.ts'
import { inUserTeamScope, withinTeamPath } from './db-schema.ts'
import { ManagedMutationError } from './management.ts'
import type { ManagedSql } from './sql.ts'

// `repo_directory` is kept so targets are checked against grants as a bundle's location is.
// `next_run_at` is null while paused.
export const SCAN_SCHEDULE_SCHEMA = `
CREATE TABLE IF NOT EXISTS managed_scan_schedule (
  id           TEXT PRIMARY KEY,
  name         TEXT NOT NULL,
  owner_id     TEXT NOT NULL REFERENCES managed_user(id) ON DELETE CASCADE,
  enabled      INTEGER NOT NULL DEFAULT 1,
  cadence      TEXT NOT NULL,
  only_changed INTEGER NOT NULL DEFAULT 1,
  scans        TEXT NOT NULL,
  next_run_at  INTEGER,
  last_run_at  INTEGER,
  created_at   INTEGER NOT NULL,
  updated_at   INTEGER NOT NULL
) STRICT;
CREATE INDEX IF NOT EXISTS managed_scan_schedule_owner_idx ON managed_scan_schedule(owner_id);
CREATE INDEX IF NOT EXISTS managed_scan_schedule_next_idx ON managed_scan_schedule(next_run_at);
CREATE TABLE IF NOT EXISTS managed_scan_schedule_target (
  schedule_id    TEXT NOT NULL REFERENCES managed_scan_schedule(id) ON DELETE CASCADE,
  repo_id        INTEGER NOT NULL REFERENCES managed_selected_repo(repo_id) ON DELETE CASCADE,
  repo_directory TEXT NOT NULL,
  path           TEXT NOT NULL,
  PRIMARY KEY (schedule_id, repo_id, path)
) STRICT;
CREATE INDEX IF NOT EXISTS managed_scan_schedule_target_repo_idx ON managed_scan_schedule_target(repo_id);
`

// A target's part in its schedule's latest run (`run_at`, the slot it was due at):
// queued, then taken by one runner at a time till `claimed_until`, then what came of it.
// `built_commit` outlives runs, for Only when changed.
export const SCAN_SCHEDULE_RESULT_SCHEMA = `
CREATE TABLE IF NOT EXISTS managed_scan_schedule_result (
  schedule_id   TEXT NOT NULL,
  repo_id       INTEGER NOT NULL,
  path          TEXT NOT NULL,
  run_at        INTEGER NOT NULL,
  state         TEXT NOT NULL,
  attempts      INTEGER NOT NULL DEFAULT 0,
  claim         TEXT,
  claimed_until INTEGER,
  commit_sha    TEXT,
  bundle_id     TEXT REFERENCES managed_bundle(id) ON DELETE SET NULL,
  error         TEXT,
  scan_status   TEXT,
  built_commit  TEXT,
  updated_at    INTEGER NOT NULL,
  PRIMARY KEY (schedule_id, repo_id, path),
  FOREIGN KEY (schedule_id, repo_id, path) REFERENCES managed_scan_schedule_target(schedule_id, repo_id, path) ON DELETE CASCADE
) STRICT;
CREATE INDEX IF NOT EXISTS managed_scan_schedule_result_state_idx ON managed_scan_schedule_result(state, run_at);
CREATE INDEX IF NOT EXISTS managed_scan_schedule_result_bundle_idx ON managed_scan_schedule_result(bundle_id);
`

// `queued` and `running` are waiting on the runner (scan-schedule-runner.ts).
export type ScheduleResultState = 'queued' | 'running' | 'built' | 'unchanged' | 'skipped' | 'failed'
// What a target's latest run made of it, as of `at`. `scanStatus` is 'unsupported'
// while scans aren't connected to a scan service.
export interface ScheduleTargetResult {
  state: ScheduleResultState
  runAt: number
  at: number
  commit: string | null
  error: string | null
  scanStatus: string | null
}

// Targets the reader can't read now (disconnected, or outside their grants) are
// only counted, in `hiddenTargets`, so their paths don't leak.
export interface ScanSchedule {
  id: string
  name: string
  enabled: boolean
  cadence: ScheduleCadence
  onlyChanged: boolean
  targets: (ScheduleTarget & { fullName: string; result: ScheduleTargetResult | null })[]
  hiddenTargets: number
  scans: ScheduleScan[]
  owner: { id: string; login: string }
  mine: boolean
  nextRunAt: number | null
  lastRunAt: number | null
  createdAt: number
  updatedAt: number
}

export interface ScanScheduleStore {
  // Admins see every schedule, managers their own.
  listScanSchedules(sessionId: string): Promise<ScanSchedule[]>
  // Owner only. Targets are checked against the owner's grants at save time.
  saveScanSchedule(sessionId: string, id: string | null, input: ScheduleInput, now: number): Promise<ScanSchedule>
  // Owner or admin.
  setScanScheduleEnabled(sessionId: string, id: string, enabled: boolean, now: number): Promise<ScanSchedule>
  // Owner or admin.
  deleteScanSchedule(sessionId: string, id: string): Promise<void>
  // The runner's (scan-schedule-runner.ts). Queues the targets of each enabled
  // schedule due by `now` and moves its next run past `now`, in one transaction,
  // so two instances never queue one run twice. Answers how many were due.
  queueDueScanSchedules(now: number): Promise<number>
  // Takes the next queued target, or one whose claim lapsed, as `claim` till
  // `until`. One already tried `maxAttempts` times fails as `gave-up` instead.
  claimScheduledTarget(now: number, claim: string, until: number, maxAttempts: number): Promise<ScheduledTarget | null>
  // Only while `target.claim` still holds it. A null outcome queues it again,
  // the attempt not counted.
  finishScheduledTarget(target: ScheduledTarget, outcome: ScheduledOutcome | null, now: number): Promise<boolean>
  // The owner's access to the target's directory now, as saving checks it.
  getScheduledTargetAccess(ownerId: string, repoId: number, path: string): Promise<ScheduledTargetAccess>
}

export interface ScheduledTarget {
  scheduleId: string
  scheduleName: string
  owner: { id: string; login: string }
  onlyChanged: boolean
  scans: ScheduleScan[]
  repoId: number
  path: string
  runAt: number
  // The commit it was last built at, by any run.
  builtCommit: string | null
  claim: string
}
export interface ScheduledOutcome {
  state: Exclude<ScheduleResultState, 'queued' | 'running'>
  commit: string | null
  bundleId: string | null
  error: string | null
  scanStatus: string | null
}
type TargetRefusal = 'no-repository' | 'target-scope'
export type ScheduledTargetAccess = { refused: null; admin: boolean } | { refused: 'owner-role' | TargetRefusal }

type Manager = { id: string; login: string; admin: boolean }
type ScheduleRow = { id: string; name: string; ownerId: string; ownerLogin: string; enabled: number; cadence: string; onlyChanged: number; scans: string
  nextRunAt: number | null; lastRunAt: number | null; createdAt: number; updatedAt: number }
type TargetRow = { scheduleId: string; repoId: number; path: string; fullName: string; readable: number
  state: ScheduleResultState | null; runAt: number | null; at: number | null; commitSha: string | null; error: string | null; scanStatus: string | null }

// Read inside the caller's transaction, so the role can't change mid-write.
async function sessionManager(db: ManagedSql, sessionId: string): Promise<Manager> {
  const user = await db.prepare(`SELECT u.id, u.login, u.role FROM managed_session s JOIN managed_user u ON u.id = s.user_id
    WHERE s.id = ? AND s.expires_at > ?`).get(sessionId, Date.now()) as { id: string; login: string; role: string } | undefined
  if (!user) throw new ManagedMutationError(401, 'unauthenticated')
  if (user.role !== 'admin' && user.role !== 'manage') throw new ManagedMutationError(403, 'forbidden')
  return { id: user.id, login: user.login, admin: user.role === 'admin' }
}

const SCHEDULE_COLUMNS = `s.id, s.name, s.owner_id AS ownerId, u.login AS ownerLogin, s.enabled, s.cadence, s.only_changed AS onlyChanged, s.scans,
  s.next_run_at AS nextRunAt, s.last_run_at AS lastRunAt, s.created_at AS createdAt, s.updated_at AS updatedAt`

async function read(db: ManagedSql, user: Manager, id: string | null = null): Promise<ScanSchedule[]> {
  const where = [...user.admin ? [] : ['s.owner_id = ?'], ...id === null ? [] : ['s.id = ?']]
  const params = [...user.admin ? [] : [user.id], ...id === null ? [] : [id]]
  const rows = await db.prepare(`SELECT ${SCHEDULE_COLUMNS} FROM managed_scan_schedule s JOIN managed_user u ON u.id = s.owner_id
    ${where.length > 0 ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY lower(s.name), s.created_at, s.id`).all(...params) as ScheduleRow[]
  if (rows.length === 0) return []
  // Not `t`: inUserTeamScope aliases the team table as `t`.
  const readable = user.admin ? 'r.active = 1' : `r.active = 1 AND ${inUserTeamScope('?', 'st')}`
  const targets = await db.prepare(`SELECT st.schedule_id AS scheduleId, st.repo_id AS repoId, st.path, r.full_name AS fullName,
    CASE WHEN ${readable} THEN 1 ELSE 0 END AS readable, res.state, res.run_at AS runAt, res.updated_at AS at, res.commit_sha AS commitSha,
    res.error, res.scan_status AS scanStatus
    FROM managed_scan_schedule_target st JOIN managed_selected_repo r ON r.repo_id = st.repo_id
    LEFT JOIN managed_scan_schedule_result res ON res.schedule_id = st.schedule_id AND res.repo_id = st.repo_id AND res.path = st.path
    WHERE st.schedule_id IN (SELECT s.id FROM managed_scan_schedule s ${where.length > 0 ? `WHERE ${where.join(' AND ')}` : ''})
    ORDER BY st.repo_id, st.path`).all(...user.admin ? [] : [user.id], ...params) as TargetRow[]
  return rows.map(row => {
    const own = targets.filter(target => target.scheduleId === row.id)
    const shown = own.filter(target => target.readable)
    return { id: row.id, name: row.name, enabled: !!row.enabled, cadence: JSON.parse(row.cadence) as ScheduleCadence, onlyChanged: !!row.onlyChanged,
      targets: shown.map(target => ({ repoId: target.repoId, path: target.path, fullName: target.fullName, result: targetResult(target) })),
      hiddenTargets: own.length - shown.length,
      scans: JSON.parse(row.scans) as ScheduleScan[], owner: { id: row.ownerId, login: row.ownerLogin }, mine: row.ownerId === user.id,
      nextRunAt: row.nextRunAt, lastRunAt: row.lastRunAt, createdAt: row.createdAt, updatedAt: row.updatedAt }
  })
}

const targetResult = ({ state, runAt, at, commitSha, error, scanStatus }: TargetRow): ScheduleTargetResult | null =>
  state === null || runAt === null || at === null ? null : { state, runAt, at, commit: commitSha, error, scanStatus }

// 404 for a schedule the user can't see, so its existence isn't revealed.
async function changed(db: ManagedSql, user: Manager, id: string, admin: boolean): Promise<{ ownerId: string; cadence: string; nextRunAt: number | null }> {
  const row = await db.prepare('SELECT owner_id AS ownerId, cadence, next_run_at AS nextRunAt FROM managed_scan_schedule WHERE id = ?').get(id) as
    { ownerId: string; cadence: string; nextRunAt: number | null } | undefined
  if (!row || (row.ownerId !== user.id && !user.admin)) throw new ManagedMutationError(404, 'no-schedule')
  if (row.ownerId !== user.id && !admin) throw new ManagedMutationError(403, 'not-owner')
  return row
}

// Hidden teams grant nothing.
const granted = (within: boolean) => `CASE WHEN EXISTS (SELECT 1 FROM managed_team_repo tr JOIN managed_team_user tu ON tu.team_id = tr.team_id
  JOIN managed_team tm ON tm.id = tu.team_id AND tm.hidden = 0
  WHERE tu.user_id = ? AND tr.repo_id = r.repo_id${within ? ` AND ${withinTeamPath('d.repo_directory')}` : ''}) THEN 1 ELSE 0 END`

// 'no-repository' where the repository isn't connected or the user has no grant on it at all, as for a repository read.
async function targetAccess(db: ManagedSql, user: Pick<Manager, 'id' | 'admin'>, target: ScheduleTarget): Promise<TargetRefusal | null> {
  const repo = await db.prepare(`WITH d(repo_directory) AS (VALUES (?))
    SELECT ${user.admin ? '1' : granted(false)} AS reached, ${user.admin ? '1' : granted(true)} AS readable
    FROM managed_selected_repo r, d WHERE r.repo_id = ? AND r.active = 1`)
    .get(lockfileDirectory(target.path), ...user.admin ? [] : [user.id, user.id], target.repoId) as { reached: number; readable: number } | undefined
  if (!repo?.reached) return 'no-repository'
  return repo.readable ? null : 'target-scope'
}

async function heldToGrants(db: ManagedSql, user: Manager, targets: ScheduleTarget[]) {
  for (const target of targets) {
    const refused = await targetAccess(db, user, target)
    if (refused) throw new ManagedMutationError(refused === 'no-repository' ? 404 : 403, refused)
  }
}

// Targets kept by a save keep their results.
async function writeTargets(db: ManagedSql, id: string, targets: ScheduleTarget[]) {
  const keyOf = (target: ScheduleTarget) => `${target.repoId}\0${target.path}`
  const kept = new Set(targets.map(keyOf))
  const had = await db.prepare('SELECT repo_id AS repoId, path FROM managed_scan_schedule_target WHERE schedule_id = ?').all(id) as ScheduleTarget[]
  for (const dropped of had.filter(target => !kept.has(keyOf(target)))) {
    await db.prepare('DELETE FROM managed_scan_schedule_target WHERE schedule_id = ? AND repo_id = ? AND path = ?').run(id, dropped.repoId, dropped.path)
  }
  for (const target of targets) {
    await db.prepare(`INSERT INTO managed_scan_schedule_target (schedule_id, repo_id, repo_directory, path) VALUES (?, ?, ?, ?)
      ON CONFLICT (schedule_id, repo_id, path) DO NOTHING`).run(id, target.repoId, lockfileDirectory(target.path), target.path)
  }
}

async function one(db: ManagedSql, user: Manager, id: string): Promise<ScanSchedule> {
  const [schedule] = await read(db, user, id)
  if (!schedule) throw new ManagedMutationError(404, 'no-schedule')
  return schedule
}

export function scanScheduleMethods(db: ManagedSql): ScanScheduleStore {
  return {
    async listScanSchedules(sessionId) {
      return read(db, await sessionManager(db, sessionId))
    },
    async saveScanSchedule(sessionId, id, input, now) {
      const user = await sessionManager(db, sessionId)
      if (id !== null) await changed(db, user, id, false)
      await heldToGrants(db, user, input.targets)
      const key = id ?? randomUUID()
      const next = input.enabled ? nextScheduleRun(input.cadence, now) : null
      const values = [input.name, input.enabled ? 1 : 0, JSON.stringify(input.cadence), input.onlyChanged ? 1 : 0, JSON.stringify(input.scans), next, now]
      if (id === null) {
        await db.prepare(`INSERT INTO managed_scan_schedule (name, enabled, cadence, only_changed, scans, next_run_at, updated_at, id, owner_id, created_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(...values, key, user.id, now)
      } else {
        await db.prepare(`UPDATE managed_scan_schedule SET name = ?, enabled = ?, cadence = ?, only_changed = ?, scans = ?, next_run_at = ?, updated_at = ?
          WHERE id = ?`).run(...values, key)
      }
      await writeTargets(db, key, input.targets)
      return one(db, user, key)
    },
    async setScanScheduleEnabled(sessionId, id, enabled, now) {
      const user = await sessionManager(db, sessionId)
      const row = await changed(db, user, id, true)
      // Resuming one already running mustn't push its next run back.
      const next = enabled ? row.nextRunAt ?? nextScheduleRun(JSON.parse(row.cadence) as ScheduleCadence, now) : null
      await db.prepare('UPDATE managed_scan_schedule SET enabled = ?, next_run_at = ?, updated_at = ? WHERE id = ?').run(enabled ? 1 : 0, next, now, id)
      return one(db, user, id)
    },
    async deleteScanSchedule(sessionId, id) {
      const user = await sessionManager(db, sessionId)
      await changed(db, user, id, true)
      await db.prepare('DELETE FROM managed_scan_schedule WHERE id = ?').run(id)
    },
    ...scheduledRunMethods(db),
  }
}

const RESULT_KEY = 'schedule_id = ? AND repo_id = ? AND path = ?'
type ClaimRow = { scheduleId: string; repoId: number; path: string; runAt: number; attempts: number; builtCommit: string | null; scheduleName: string
  ownerId: string; ownerLogin: string; onlyChanged: number; scans: string }

// A slot missed while no runner ran is run once, not once per slot missed.
function scheduledRunMethods(db: ManagedSql): Pick<ScanScheduleStore, 'queueDueScanSchedules' | 'claimScheduledTarget' | 'finishScheduledTarget' | 'getScheduledTargetAccess'> {
  return {
    async queueDueScanSchedules(now) {
      const due = await db.prepare(`SELECT id, cadence, next_run_at AS nextRunAt FROM managed_scan_schedule
        WHERE enabled = 1 AND next_run_at IS NOT NULL AND next_run_at <= ?`).all(now) as { id: string; cadence: string; nextRunAt: number }[]
      for (const schedule of due) {
        await db.prepare('UPDATE managed_scan_schedule SET next_run_at = ?, last_run_at = ? WHERE id = ?')
          .run(nextScheduleRun(JSON.parse(schedule.cadence) as ScheduleCadence, now), now, schedule.id)
        // A target still waiting from the run before is queued for this one instead.
        await db.prepare(`INSERT INTO managed_scan_schedule_result (schedule_id, repo_id, path, run_at, state, attempts, updated_at)
          SELECT schedule_id, repo_id, path, ?, 'queued', 0, ? FROM managed_scan_schedule_target WHERE schedule_id = ?
          ON CONFLICT (schedule_id, repo_id, path) DO UPDATE SET run_at = excluded.run_at, state = 'queued', attempts = 0, claim = NULL,
            claimed_until = NULL, commit_sha = NULL, bundle_id = NULL, error = NULL, scan_status = NULL, updated_at = excluded.updated_at`)
          .run(schedule.nextRunAt, now, schedule.id)
      }
      return due.length
    },
    async claimScheduledTarget(now, claim, until, maxAttempts) {
      // Paused schedules' targets wait, queued, till they're resumed.
      const next = db.prepare(`SELECT r.schedule_id AS scheduleId, r.repo_id AS repoId, r.path, r.run_at AS runAt, r.attempts, r.built_commit AS builtCommit,
        s.name AS scheduleName, s.owner_id AS ownerId, u.login AS ownerLogin, s.only_changed AS onlyChanged, s.scans
        FROM managed_scan_schedule_result r JOIN managed_scan_schedule s ON s.id = r.schedule_id AND s.enabled = 1 JOIN managed_user u ON u.id = s.owner_id
        WHERE (r.state = 'queued' OR (r.state = 'running' AND r.claimed_until <= ?))
        ORDER BY r.run_at, r.schedule_id, r.repo_id, r.path LIMIT 1`)
      for (let row = await next.get(now) as ClaimRow | undefined; row; row = await next.get(now) as ClaimRow | undefined) {
        const key = [row.scheduleId, row.repoId, row.path]
        // Its runner may have crashed on it each time, as a build past the process's memory would.
        if (row.attempts >= maxAttempts) {
          await db.prepare(`UPDATE managed_scan_schedule_result SET state = 'failed', error = 'gave-up', claim = NULL, claimed_until = NULL, updated_at = ?
            WHERE ${RESULT_KEY}`).run(now, ...key)
          continue
        }
        await db.prepare(`UPDATE managed_scan_schedule_result SET state = 'running', claim = ?, claimed_until = ?, attempts = attempts + 1, updated_at = ?
          WHERE ${RESULT_KEY}`).run(claim, until, now, ...key)
        return { scheduleId: row.scheduleId, scheduleName: row.scheduleName, owner: { id: row.ownerId, login: row.ownerLogin }, onlyChanged: !!row.onlyChanged,
          scans: JSON.parse(row.scans) as ScheduleScan[], repoId: row.repoId, path: row.path, runAt: row.runAt, builtCommit: row.builtCommit, claim }
      }
      return null
    },
    async finishScheduledTarget(target, outcome, now) {
      const key = [target.scheduleId, target.repoId, target.path, target.claim]
      if (outcome === null) {
        const requeued = await db.prepare(`UPDATE managed_scan_schedule_result SET state = 'queued', attempts = attempts - 1, claim = NULL, claimed_until = NULL,
          updated_at = ? WHERE ${RESULT_KEY} AND claim = ?`).run(now, ...key)
        return Number(requeued.changes) > 0
      }
      // A bundle deleted since it was stored is none.
      const finished = await db.prepare(`UPDATE managed_scan_schedule_result SET state = ?, commit_sha = ?, bundle_id = (SELECT id FROM managed_bundle WHERE id = ?),
        error = ?, scan_status = ?, built_commit = COALESCE(?, built_commit), claim = NULL, claimed_until = NULL, updated_at = ? WHERE ${RESULT_KEY} AND claim = ?`)
        .run(outcome.state, outcome.commit, outcome.bundleId, outcome.error, outcome.scanStatus, outcome.state === 'built' ? outcome.commit : null, now, ...key)
      return Number(finished.changes) > 0
    },
    async getScheduledTargetAccess(ownerId, repoId, path) {
      const owner = await db.prepare('SELECT role FROM managed_user WHERE id = ?').get(ownerId) as { role: string } | undefined
      if (owner?.role !== 'admin' && owner?.role !== 'manage') return { refused: 'owner-role' }
      const admin = owner.role === 'admin'
      const refused = await targetAccess(db, { id: ownerId, admin }, { repoId, path })
      return refused ? { refused } : { refused: null, admin }
    },
  }
}
