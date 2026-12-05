// What the landing counts of each of a reader's teams, and of all of them
// together: the rows of findings triaged In progress and Fixed, each row as
// its findings view merges it (common/managed/team-app.js findingRows) and in
// the bucket it shows in, its findings' triage rolled up as the view rolls it
// up (rowTriage), however many findings it holds; and the GitHub issues
// (open, closed) and pull requests (open, merged) linked to its findings, as
// GET /api/teams/<id>/fixes reads them (github-pulls.ts workspaceFixUrls), by
// their status as last read of GitHub (cachedFixStatuses), a link naming a
// repository as it was named before GitHub renamed it (an alias of the whole
// of it) counting as one naming it now. GitHub is never asked: an item not
// read yet counts in neither, as does a pull request closed unmerged. An item
// counts once however many links name it, whichever findings they are on; a
// row or item several teams share, once in the total (mergeRows).
import type { FindingRow } from '../common/managed/team-app.js'
import type { BlobStore } from './blob-store.ts'
import type { ManagedDb } from './db.ts'
import { type CachedFixStatus, cachedFixStatuses, keepFixStatus, workspaceFixUrls } from './github-pulls.ts'
import { visibleManagedIssues } from './managed-issues.ts'
import { eachOf } from './queue.ts'
import type { RepositoryAlias } from './repository-aliases.ts'
import { CLASSIFY_CONCURRENCY } from './team-app.ts'
import { TeamReportsError, recheckTeam, teamSnapshot, teamWorkspaceRows } from './team-reports.ts'

export interface TeamProgress {
  inprogress: number
  fixed: number
  issues: { open: number; closed: number }
  pulls: { open: number; merged: number }
}
// A finding's triage as its row reads it: its bucket and its color.
type Annotation = { triage: string | null; color: string | null }
// A team's rows any of whose findings is triaged or colored, the triage of
// their findings by ID, and its linked items' statuses, by the item
// (cachedFixStatuses): what its progress counts, and the total counts each
// once.
interface Tally {
  rows: readonly FindingRow[]
  triage: Map<string, Annotation>
  items: Map<string, CachedFixStatus>
}

// A team's, as its reader's workspace of it shows it (teamWorkspaceRows);
// null where it shows none now: too large or unreadable, or changed while it
// was read. A session ended while it is read ends the request.
async function tallyTeam(db: ManagedDb, store: BlobStore, sessionId: string, teamId: string, aliases: readonly RepositoryAlias[]): Promise<Tally | null> {
  try {
    const snapshot = await teamSnapshot(db, sessionId, teamId)
    const workspace = await teamWorkspaceRows(db, store, snapshot)
    const ids = [...workspace.ids]
    const [entries, issues] = await Promise.all([db.listTriage(ids), db.listManagedIssues(ids)])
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

// The bucket a row shows in, as its findings view rolls its findings up
// (ui/view/group.js groupState commonTriage): the one its triaged or colored
// findings agree on, none where two differ in either, a colored finding
// triaged none differing from one triaged.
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

// Those of `teamIds` (a reader's catalog), by team, a team counted none of
// left out, and their total.
export async function teamProgress(db: ManagedDb, store: BlobStore, sessionId: string, teamIds: readonly string[]): Promise<{ teams: Record<string, TeamProgress>; total: TeamProgress }> {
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
