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

// Targets the reader can't read now (disconnected, or outside their grants) are
// only counted, in `hiddenTargets`, so their paths don't leak.
export interface ScanSchedule {
  id: string
  name: string
  enabled: boolean
  cadence: ScheduleCadence
  onlyChanged: boolean
  targets: (ScheduleTarget & { fullName: string })[]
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
}

type Manager = { id: string; login: string; admin: boolean }
type ScheduleRow = { id: string; name: string; ownerId: string; ownerLogin: string; enabled: number; cadence: string; onlyChanged: number; scans: string
  nextRunAt: number | null; lastRunAt: number | null; createdAt: number; updatedAt: number }
type TargetRow = { scheduleId: string; repoId: number; path: string; fullName: string; readable: number }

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
    CASE WHEN ${readable} THEN 1 ELSE 0 END AS readable
    FROM managed_scan_schedule_target st JOIN managed_selected_repo r ON r.repo_id = st.repo_id
    WHERE st.schedule_id IN (SELECT s.id FROM managed_scan_schedule s ${where.length > 0 ? `WHERE ${where.join(' AND ')}` : ''})
    ORDER BY st.repo_id, st.path`).all(...user.admin ? [] : [user.id], ...params) as TargetRow[]
  return rows.map(row => {
    const own = targets.filter(target => target.scheduleId === row.id)
    const shown = own.filter(target => target.readable)
    return { id: row.id, name: row.name, enabled: !!row.enabled, cadence: JSON.parse(row.cadence) as ScheduleCadence, onlyChanged: !!row.onlyChanged,
      targets: shown.map(({ repoId, path, fullName }) => ({ repoId, path, fullName })), hiddenTargets: own.length - shown.length,
      scans: JSON.parse(row.scans) as ScheduleScan[], owner: { id: row.ownerId, login: row.ownerLogin }, mine: row.ownerId === user.id,
      nextRunAt: row.nextRunAt, lastRunAt: row.lastRunAt, createdAt: row.createdAt, updatedAt: row.updatedAt }
  })
}

// 404 for a schedule the user can't see, so its existence isn't revealed.
async function changed(db: ManagedSql, user: Manager, id: string, admin: boolean): Promise<{ ownerId: string; cadence: string; nextRunAt: number | null }> {
  const row = await db.prepare('SELECT owner_id AS ownerId, cadence, next_run_at AS nextRunAt FROM managed_scan_schedule WHERE id = ?').get(id) as
    { ownerId: string; cadence: string; nextRunAt: number | null } | undefined
  if (!row || (row.ownerId !== user.id && !user.admin)) throw new ManagedMutationError(404, 'no-schedule')
  if (row.ownerId !== user.id && !admin) throw new ManagedMutationError(403, 'not-owner')
  return row
}

// 404 where the user has no grant on the repository at all, as for a repository read.
async function heldToGrants(db: ManagedSql, user: Manager, targets: ScheduleTarget[]) {
  // Hidden teams grant nothing.
  const granted = (within: boolean) => `CASE WHEN EXISTS (SELECT 1 FROM managed_team_repo tr JOIN managed_team_user tu ON tu.team_id = tr.team_id
    JOIN managed_team tm ON tm.id = tu.team_id AND tm.hidden = 0
    WHERE tu.user_id = ? AND tr.repo_id = r.repo_id${within ? ` AND ${withinTeamPath('d.repo_directory')}` : ''}) THEN 1 ELSE 0 END`
  for (const target of targets) {
    const repo = await db.prepare(`WITH d(repo_directory) AS (VALUES (?))
      SELECT ${user.admin ? '1' : granted(false)} AS reached, ${user.admin ? '1' : granted(true)} AS readable
      FROM managed_selected_repo r, d WHERE r.repo_id = ? AND r.active = 1`)
      .get(lockfileDirectory(target.path), ...user.admin ? [] : [user.id, user.id], target.repoId) as { reached: number; readable: number } | undefined
    if (!repo?.reached) throw new ManagedMutationError(404, 'no-repository')
    if (!repo.readable) throw new ManagedMutationError(403, 'target-scope')
  }
}

async function writeTargets(db: ManagedSql, id: string, targets: ScheduleTarget[]) {
  await db.prepare('DELETE FROM managed_scan_schedule_target WHERE schedule_id = ?').run(id)
  for (const target of targets) {
    await db.prepare('INSERT INTO managed_scan_schedule_target (schedule_id, repo_id, repo_directory, path) VALUES (?, ?, ?, ?)')
      .run(id, target.repoId, lockfileDirectory(target.path), target.path)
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
  }
}
