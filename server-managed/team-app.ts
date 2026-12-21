// Whether each team's sidebar entry opens collapsed to its App findings, decided
// before the catalog is sent so the first paint is final. Keyed by catalog content
// keys, so every change that can move a result also changes the catalog revision.
import type { TeamAppMetadata } from '../common/managed/team-app.js'
import type { BlobStore } from './blob-store.ts'
import type { ManagedDb, TeamReportAccessSnapshot, UserTeam } from './db.ts'
import type { WorkspaceShareSnapshot } from './workspace-shares.ts'
import { TeamReportsError, loadTeamSummary } from './team-reports.ts'
import { teamAppSummaryKey } from './team-app-summaries.ts'
import { eachOf } from './queue.ts'

export type { TeamAppMetadata }
// `empty`: reports a -deps or -security reader would find nothing in, left out of
// their list; `findings`: how many each report shows its reader, and `types`
// each one's own `type` where it names one, by ID.
export interface TeamWorkspaceSummary {
  app: TeamAppMetadata; empty: readonly string[]; findings?: Readonly<Record<string, number>>; types?: Readonly<Record<string, string>>
}
const NO_APP: TeamWorkspaceSummary = { app: { appMode: false }, empty: [] }

const CACHE_MAX_ENTRIES = 4096
// Each workspace build already reads four reports at a time.
export const CLASSIFY_CONCURRENCY = 2
const caches = new WeakMap<ManagedDb, Map<string, TeamWorkspaceSummary>>()
const pendingJobs = new WeakMap<ManagedDb, Map<string, Promise<TeamWorkspaceSummary | null>>>()

// Published reports with their content keys, and the team's own key (access,
// scopes and links). Equal keys describe the same filtered workspace, whoever
// reads it, so accounts with the same access share one classification.
export function teamAppKey(team: UserTeam): string {
  return JSON.stringify([team.cacheKey ?? null, published(team).map(report => [report.id, report.cacheKey]).toSorted()])
}

function published(team: UserTeam) {
  return team.reports.filter(report => report.visible !== false)
}

function remember(db: ManagedDb, key: string, summary: TeamWorkspaceSummary): TeamWorkspaceSummary {
  let cache = caches.get(db)
  if (!cache) { cache = new Map(); caches.set(db, cache) }
  cache.delete(key)
  cache.set(key, summary)
  for (const oldest of cache.keys()) {
    if (cache.size <= CACHE_MAX_ENTRIES) break
    cache.delete(oldest)
  }
  return summary
}

// Summaries kept in the database for every instance (team-app-summaries.ts),
// by key; a failed read is a miss, never a failed catalog, and an unreadable
// summary one to work out again.
async function storedSummaries(db: ManagedDb, keys: readonly string[]): Promise<Map<string, TeamWorkspaceSummary>> {
  const hashed = new Map(keys.map(key => [teamAppSummaryKey(key), key]))
  let rows: Map<string, string>
  try { rows = await db.getTeamAppSummaries([...hashed.keys()]) } catch (error) {
    console.warn('managed: stored team App classification read failed:', error)
    return new Map()
  }
  const summaries = new Map<string, TeamWorkspaceSummary>()
  for (const [hash, text] of rows) {
    const key = hashed.get(hash), summary = readSummary(text)
    if (summary && key !== undefined) summaries.set(key, summary)
  }
  return summaries
}

function readSummary(text: string): TeamWorkspaceSummary | null {
  try {
    const summary = JSON.parse(text) as TeamWorkspaceSummary
    const counts = summary?.findings, types = summary?.types
    const record = (value: unknown, valid: (entry: unknown) => boolean) => value === undefined || typeof value === 'object' && value !== null && Object.values(value).every(valid)
    return typeof summary?.app?.appMode === 'boolean' && Array.isArray(summary.empty) && summary.empty.every(id => typeof id === 'string')
      && record(counts, n => Number.isSafeInteger(n) && (n as number) >= 0) && record(types, type => typeof type === 'string') ? summary : null
  } catch { return null }
}

async function settle(db: ManagedDb, key: string, summary: TeamWorkspaceSummary): Promise<TeamWorkspaceSummary> {
  remember(db, key, summary)
  try { await db.setTeamAppSummary(teamAppSummaryKey(key), JSON.stringify(summary), Date.now()) } catch (error) {
    console.warn('managed: storing team App classification failed:', error)
  }
  return summary
}

// Null when the team can't be classified now (stale catalog, gone snapshot,
// storage failure): it stays expanded and a later catalog asks again. Oversized
// and unreadable workspaces never have an App view, so are remembered as such.
async function classify(db: ManagedDb, store: BlobStore, key: string, team: UserTeam,
  snapshot: () => Promise<TeamReportAccessSnapshot | null>, read = true): Promise<TeamWorkspaceSummary | null> {
  const cached = caches.get(db)?.get(key)
  if (cached) return remember(db, key, cached)
  const keys = new Map(published(team).map(report => [report.id, report.cacheKey]))
  if (keys.size === 0) return remember(db, key, NO_APP)
  const stored = read ? (await storedSummaries(db, [key])).get(key) : undefined
  if (stored) return remember(db, key, stored)
  let jobs = pendingJobs.get(db)
  if (!jobs) { jobs = new Map(); pendingJobs.set(db, jobs) }
  const existing = jobs.get(key)
  if (existing) return existing
  const job = (async () => {
    const access = await snapshot()
    // A catalog read before a concurrent change names other reports, or
    // other content or access of them: what is read now is no workspace of
    // its key, so nothing is kept under it.
    if (!access?.teamId || access.reports.length !== keys.size || access.reports.some(report => access.catalogKeys?.[report.id] !== keys.get(report.id))) return null
    return settle(db, key, await loadTeamSummary(db, store, access))
  })().catch((error: unknown) => {
    if (error instanceof TeamReportsError && [413, 422].includes(error.status)) return settle(db, key, NO_APP)
    if (!(error instanceof TeamReportsError)) console.warn('managed: team App classification failed:', error)
    return null
  })
  jobs.set(key, job)
  try { return await job } finally { jobs.delete(key) }
}

// The catalog's view of a classified team: its App classification, and its
// reports without the ones its restricted reader would find empty, each with
// how many findings it shows them where the summary counts them, and its `type`
// where it names one (the sidebar leaves out a `dependencies` one showing none).
export function withWorkspaceSummary<R extends { id: string }, T extends { reports: readonly R[] }>(team: T, summary: TeamWorkspaceSummary | null | undefined) {
  const counts = summary?.findings ?? {}, empty = new Set(summary?.empty), types = summary?.types ?? {}
  return { ...team, app: summary?.app ?? null, reports: team.reports.filter(report => !empty.has(report.id))
    .map(report => ({ ...report, ...Object.hasOwn(counts, report.id) ? { findings: counts[report.id] } : {}, ...Object.hasOwn(types, report.id) ? { type: types[report.id] } : {} })) }
}

// Classify a user's catalog, keyed by teamAppKey. `known` carries results from
// an earlier read of the same request, so only changed teams are classified.
export async function teamAppStates(db: ManagedDb, store: BlobStore, sessionId: string, teams: readonly UserTeam[],
  known: ReadonlyMap<string, TeamWorkspaceSummary | null> = new Map()): Promise<Map<string, TeamWorkspaceSummary | null>> {
  const states = new Map(known)
  const missing = [...new Map(teams.map(team => [teamAppKey(team), team])).entries()].filter(([key]) => !states.has(key))
  // Every key not in this instance's memory is read in one statement.
  const unknown = missing.filter(([key, team]) => !caches.get(db)?.has(key) && published(team).length > 0).map(([key]) => key)
  for (const [key, summary] of unknown.length > 0 ? await storedSummaries(db, unknown) : []) remember(db, key, summary)
  await eachOf(missing, CLASSIFY_CONCURRENCY, async ([key, team]) => {
    states.set(key, await classify(db, store, key, team, () => db.getTeamReportAccessSnapshot(sessionId, Date.now(), team.id), false))
  })
  return states
}

// A public link's workspace is its own access snapshot.
export function sharedTeamApp(db: ManagedDb, store: BlobStore, snapshot: WorkspaceShareSnapshot): Promise<TeamWorkspaceSummary | null> {
  return classify(db, store, JSON.stringify(['share', teamAppKey(snapshot.team)]), snapshot.team, () => Promise.resolve(snapshot))
}
