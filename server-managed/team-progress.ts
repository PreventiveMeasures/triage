// What the landing counts of each of a reader's teams, and of all of them
// together: the findings triaged In progress and Fixed, and the GitHub issues
// (open, closed) and pull requests (open, merged) linked to its findings, as
// GET /api/teams/<id>/fixes reads them (github-pulls.ts workspaceFixUrls), by
// their status as last read of GitHub (cachedFixStatuses), a link naming a
// repository as it was named before GitHub renamed it (an alias of the whole
// of it) counting as one naming it now. GitHub is never asked: an item not
// read yet counts in neither, as does a pull request closed unmerged. An item
// counts once however many links name it, whichever findings they are on; a
// finding or item several teams share, once in the total.
import type { BlobStore } from './blob-store.ts'
import type { ManagedDb } from './db.ts'
import { type CachedFixStatus, cachedFixStatuses, workspaceFixUrls } from './github-pulls.ts'
import { visibleManagedIssues } from './managed-issues.ts'
import { eachOf } from './queue.ts'
import type { RepositoryAlias } from './repository-aliases.ts'
import { CLASSIFY_CONCURRENCY } from './team-app.ts'
import { TeamReportsError, recheckTeam, teamSnapshot, teamWorkspaceFindingIds } from './team-reports.ts'

export interface TeamProgress {
  inprogress: number
  fixed: number
  issues: { open: number; closed: number }
  pulls: { open: number; merged: number }
}
// A team's In progress and Fixed findings, by their IDs, and its linked items'
// statuses, by the item (cachedFixStatuses): what its progress counts, and the
// total counts each once.
interface Tally {
  findings: Map<string, 'inprogress' | 'fixed'>
  items: Map<string, CachedFixStatus>
}

// A team's, as its reader's workspace of it shows it (teamWorkspaceFindingIds);
// null where it shows none now: too large or unreadable, or changed while it
// was read. A session ended while it is read ends the request.
async function tallyTeam(db: ManagedDb, store: BlobStore, sessionId: string, teamId: string, aliases: readonly RepositoryAlias[]): Promise<Tally | null> {
  try {
    const snapshot = await teamSnapshot(db, sessionId, teamId)
    const ids = [...await teamWorkspaceFindingIds(db, store, snapshot)]
    const [rows, issues] = await Promise.all([db.listTriage(ids), db.listManagedIssues(ids)])
    const findings: Tally['findings'] = new Map()
    for (const row of rows) if (row.triage === 'inprogress' || row.triage === 'fixed') findings.set(row.findingId, row.triage)
    const urls = workspaceFixUrls(rows.map(row => row.fix), visibleManagedIssues(issues, snapshot, aliases))
    const items = await cachedFixStatuses(db, snapshot, urls, aliases)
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
  // Links naming a repository as it was named before GitHub renamed it count as it.
  const aliases = await db.listRepositoryAliases()
  // Each team's workspace a cold instance builds as its catalog does.
  const tallies = await eachOf(teamIds, CLASSIFY_CONCURRENCY, teamId => tallyTeam(db, store, sessionId, teamId, aliases))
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
