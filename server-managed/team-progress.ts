// The landing's counts per team and in total: rows triaged In progress and Fixed,
// as the findings view merges and rolls them up, and linked issues and pull requests
// by their status as last read (GitHub is never asked). Shared ones count once in the total.
import { createHash } from 'node:crypto'
import type { FindingRow } from '../common/managed/team-app.js'
import type { BlobStore } from './blob-store.ts'
import type { ManagedDb, UserTeam } from './db.ts'
import { type CachedFixStatus, cachedFixStatuses, keepFixStatus, workspaceFixUrls } from './github-pulls.ts'
import { visibleManagedIssues } from './managed-issues.ts'
import { eachOf } from './queue.ts'
import type { RepositoryAlias } from './repository-aliases.ts'
import { CLASSIFY_CONCURRENCY, teamAppKey } from './team-app.ts'
import { TeamReportsError, recheckTeam, teamSnapshot, teamWorkspaceAnnotationKeys, teamWorkspaceRows } from './team-reports.ts'
import { workspaceTriage } from './annotation-scope.ts'

export interface TeamProgress {
  inprogress: number
  fixed: number
  issues: { open: number; closed: number }
  pulls: { open: number; merged: number }
}
// A finding's triage as its row reads it: its bucket and its color.
type Annotation = { triage: string | null; color: string | null }
// `rows`: those with any finding triaged or colored.
interface Tally {
  rows: readonly FindingRow[]
  triage: Map<string, Annotation>
  items: Map<string, CachedFixStatus>
}

// Null where the workspace shows none now (too large, unreadable, or changed
// while read); a session ended meanwhile ends the request.
async function tallyTeam(db: ManagedDb, store: BlobStore, sessionId: string, teamId: string, aliases: readonly RepositoryAlias[]): Promise<Tally | null> {
  try {
    const snapshot = await teamSnapshot(db, sessionId, teamId)
    const workspace = await teamWorkspaceRows(db, store, snapshot)
    const wanted = await teamWorkspaceAnnotationKeys(db, store, snapshot)
    const [stored, issues] = await Promise.all([db.listTriage(wanted.keys), db.listManagedIssues(wanted.ids)])
    const entries = workspaceTriage(stored)
    const triage: Tally['triage'] = new Map(entries.filter(entry => entry.triage !== null || entry.color !== null)
      .map(entry => [entry.findingId, { triage: entry.triage, color: entry.color }]))
    const urls = workspaceFixUrls(entries.map(entry => entry.fix), visibleManagedIssues(issues, snapshot, aliases))
    const items = await cachedFixStatuses(db, snapshot, urls, aliases)
    await recheckTeam(db, sessionId, snapshot)
    return { rows: workspace.rows.filter(row => row.ids.some(id => triage.has(id))), triage, items }
  } catch (error) {
    if (error instanceof TeamReportsError && error.status !== 401) return null
    throw error
  }
}

// The bucket a row shows in, as its findings view rolls findings up (ui/view/group.js
// groupState commonTriage): the one its triaged or colored findings agree on; none where
// two differ in either, or where a colored finding triaged none differs from one triaged.
export function rowTriage(ids: readonly string[], triage: ReadonlyMap<string, Annotation>): string | null {
  let annotated = false, bucket: string | null = null, color: string | null = null
  for (const id of ids) {
    const entry = triage.get(id)
    if (!entry || entry.triage === null && entry.color === null) continue
    if (entry.color !== null) {
      if (color === null) color = entry.color
      else if (entry.color !== color) return null
    }
    if (!annotated) { annotated = true; bucket = entry.triage }
    else if (entry.triage !== bucket) return null
  }
  return bucket
}

// Rows of several workspaces, those that are one row merged, as a workspace
// merges its reports' (common/workspace-groups.js mergeReportGroups): those
// sharing an App finding, and those of none sharing any finding.
export function mergeRows(rows: readonly FindingRow[]): FindingRow[] {
  const parent = rows.map((_, index) => index)
  const find = (index: number): number => {
    while (parent[index] !== index) index = parent[index] = parent[parent[index]!]!
    return index
  }
  const first = new Map<string, number>()
  const join = (key: string, index: number) => {
    const other = first.get(key)
    if (other === undefined) first.set(key, index)
    else parent[find(index)] = find(other)
  }
  rows.forEach((row, index) => {
    if (row.app.length > 0) for (const id of row.app) join(`app\0${id}`, index)
    else for (const id of row.ids) join(`own\0${id}`, index)
  })
  const merged = new Map<number, Set<string>>()
  rows.forEach((row, index) => {
    const root = find(index)
    const ids = merged.get(root) ?? new Set()
    for (const id of row.ids) ids.add(id)
    merged.set(root, ids)
  })
  return [...merged.values()].map(ids => ({ ids: [...ids], app: [] }))
}

function count({ rows, triage, items }: Tally): TeamProgress {
  const progress: TeamProgress = { inprogress: 0, fixed: 0, issues: { open: 0, closed: 0 }, pulls: { open: 0, merged: 0 } }
  for (const row of rows) {
    const bucket = rowTriage(row.ids, triage)
    if (bucket === 'inprogress' || bucket === 'fixed') progress[bucket]++
  }
  for (const { kind, status } of items.values()) {
    if (kind === 'issue') {
      if (status === 'open') progress.issues.open++
      else if (status === 'closed') progress.issues.closed++
    } else if (status === 'open' || status === 'draft') progress.pulls.open++
    else if (status === 'merged') progress.pulls.merged++
  }
  return progress
}

type Progress = { teams: Record<string, TeamProgress>; total: TeamProgress }

// Teams with reports: a team of none has no findings to count.
export const countedTeams = (teams: readonly UserTeam[]): UserTeam[] => teams.filter(team => team.reports.length > 0)

// `teamIds`' counts by team (one counted none of left out) and in total.
export async function teamProgress(db: ManagedDb, store: BlobStore, sessionId: string, teamIds: readonly string[]): Promise<Progress> {
  // Links naming a repository as it was named before GitHub renamed it count as it.
  const aliases = await db.listRepositoryAliases()
  // Each team's workspace a cold instance builds as its catalog does.
  const tallies = await eachOf(teamIds, CLASSIFY_CONCURRENCY, teamId => tallyTeam(db, store, sessionId, teamId, aliases))
  const teams: Record<string, TeamProgress> = {}
  const rows: FindingRow[] = []
  const all: Tally = { rows, triage: new Map(), items: new Map() }
  tallies.forEach((tally, index) => {
    if (!tally) return
    teams[teamIds[index]!] = count(tally)
    for (const row of tally.rows) rows.push(row)
    for (const [id, entry] of tally.triage) all.triage.set(id, entry)
    for (const [key, item] of tally.items) keepFixStatus(all.items, key, item)
  })
  return { teams, total: count({ ...all, rows: mergeRows(rows) }) }
}

// A team's key: its catalog summary's (teamAppKey), of its reports and the reader's access.
const keyOf = (team: UserTeam) => createHash('sha256').update(teamAppKey(team)).digest('base64url')

// `progress` as kept (team-progress-store.ts), with each counted team's key.
export function keptProgress(teams: readonly UserTeam[], progress: Progress): string {
  return JSON.stringify({ keys: Object.fromEntries(teams.map(team => [team.id, keyOf(team)])), ...progress })
}

// What of `kept` still holds for `teams` now: teams whose key matches, and the
// total only if every key does and no other team was counted; null if none.
export function keptProgressFor(kept: string | null, teams: readonly UserTeam[]): { teams: Record<string, TeamProgress>; total: TeamProgress | null } | null {
  let read: Partial<Progress & { keys: Record<string, string> }> | null
  try { read = JSON.parse(kept ?? 'null') as typeof read } catch { return null }
  const keys = read?.keys ?? {}
  const counted = read?.teams ?? {}
  const same = teams.filter(team => keys[team.id] === keyOf(team))
  const progress = Object.fromEntries(same.flatMap(team => Object.hasOwn(counted, team.id) ? [[team.id, counted[team.id]!]] : []))
  const total = same.length === teams.length && Object.keys(keys).length === teams.length ? read?.total ?? null : null
  return Object.keys(progress).length > 0 || total ? { teams: progress, total } : null
}
