// What the landing counts of each of a reader's teams, and of all of them
// together: the findings triaged In progress and Fixed, and the GitHub issues
// (open, closed) and pull requests (open, merged) linked to its findings, as
// their Fix links and saved issues (the links GET /api/teams/<id>/fixes reads),
// by their status as last read of GitHub (github-pulls.ts cachedFixStatuses).
// GitHub is never asked: an item not read yet counts in neither, as does a
// pull request closed unmerged. A finding or item several teams share counts
// once in the total.
import type { GithubFixRef, GithubFixStatus } from '../common/github-pr.ts'
import type { BlobStore } from './blob-store.ts'
import type { ManagedDb } from './db.ts'
import { cachedFixStatuses } from './github-pulls.ts'
import { visibleManagedIssues } from './managed-issues.ts'
import { eachOf } from './queue.ts'
import { TeamReportsError, recheckTeam, teamSnapshot, teamWorkspaceFindingIds } from './team-reports.ts'

export interface TeamProgress {
  inprogress: number
  fixed: number
  issues: { open: number; closed: number }
  pulls: { open: number; merged: number }
}
// A team's In progress and Fixed findings, by their IDs, and its linked items'
// statuses, by their cache keys: what its progress counts, and the total
// counts each once.
interface Tally {
  findings: Map<string, 'inprogress' | 'fixed'>
  items: Map<string, { kind: GithubFixRef['kind']; status: GithubFixStatus }>
}

// Each team's workspace a cold instance builds as its catalog does (team-app.ts).
const TEAMS_AT_ONCE = 2

// A team's, as its reader's workspace of it shows it (teamWorkspaceFindingIds);
// null where it shows none now: too large or unreadable, or changed while it
// was read. A session ended while it is read ends the request.
async function tallyTeam(db: ManagedDb, store: BlobStore, sessionId: string, teamId: string): Promise<Tally | null> {
  try {
    const snapshot = await teamSnapshot(db, sessionId, teamId)
    const ids = [...await teamWorkspaceFindingIds(db, store, snapshot)]
    const findings: Tally['findings'] = new Map()
    for (const row of await db.listTriage(ids)) if (row.triage === 'inprogress' || row.triage === 'fixed') findings.set(row.findingId, row.triage)
    const issues = visibleManagedIssues(await db.listManagedIssues(ids), snapshot)
    const urls = [...await db.listTriageFixes(ids), ...issues.flatMap(issue => [issue.issueUrl, issue.autoFixUrl, issue.duplicateOfUrl])]
    const items = await cachedFixStatuses(db, snapshot, urls)
    await recheckTeam(db, sessionId, snapshot)
    return { findings, items }
  } catch (error) {
    if (error instanceof TeamReportsError && error.status !== 401) return null
    throw error
  }
}

function count({ findings, items }: Tally): TeamProgress {
  const progress: TeamProgress = { inprogress: 0, fixed: 0, issues: { open: 0, closed: 0 }, pulls: { open: 0, merged: 0 } }
  for (const triage of findings.values()) progress[triage]++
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
  const tallies = await eachOf([...teamIds], TEAMS_AT_ONCE, teamId => tallyTeam(db, store, sessionId, teamId))
  const teams: Record<string, TeamProgress> = {}
  const all: Tally = { findings: new Map(), items: new Map() }
  tallies.forEach((tally, index) => {
    if (!tally) return
    teams[teamIds[index]!] = count(tally)
    for (const [id, triage] of tally.findings) all.findings.set(id, triage)
    for (const [key, item] of tally.items) all.items.set(key, item)
  })
  return { teams, total: count(all) }
}
