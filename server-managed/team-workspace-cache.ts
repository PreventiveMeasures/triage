// What an instance keeps of team workspaces (team-reports.ts) in memory, by workspace key, bounded in
// bytes, items and snapshots; and those the instances share (shareTeamWorkspaces), read where it
// holds none.
import { Buffer } from 'node:buffer'
import type { FindingRow } from '../common/managed/team-app.js'
import type { ManagedDb } from './db.ts'
import { perOwner, sharedRead } from './queue.ts'
import type { TeamWorkspaceSummary } from './team-app.ts'
import type { StoredWorkspacePart, TeamWorkspaceStorage } from './team-workspace-storage.ts'

export type ReportVisibility = { ids: Set<string>; sourcePaths: Set<string> }
// `rows`: as the findings view merges them (common/managed/team-app.js).
export type Visibility = { reports: Map<string, ReportVisibility>; rows: readonly FindingRow[] }
// A team's view opens on its `opening` (`lite`: the reports without their
// findings' detail, for the board); the far larger `bodies` are encoded behind it.
export type WorkspaceOpening = { lite: Buffer; summary: TeamWorkspaceSummary; visible: Visibility }
export type WorkspaceBodies = { reports: Buffer; trees: Buffer }
export type WorkspaceBuild = { opening: Promise<WorkspaceOpening>; bodies: Promise<WorkspaceBodies> }
// Those of its parts built or read here.
export type RetainedWorkspace = Partial<Pick<WorkspaceOpening, 'lite' | 'summary'> & WorkspaceBodies>

const VISIBILITY_CACHE_MAX_ITEMS = 250_000
const CACHE_MAX_SNAPSHOTS = 32
const REPORT_CACHE_BYTES = 64 * 1024 * 1024
const visibilityCaches = perOwner(() => new Map<string, Visibility>())
const workspaceCaches = perOwner(() => new Map<string, RetainedWorkspace>())

export const keptVisibility = (db: ManagedDb, key: string): Visibility | undefined => visibilityCaches(db).get(key)
export const keptWorkspace = (db: ManagedDb, key: string): RetainedWorkspace | undefined => workspaceCaches(db).get(key)

// The oldest go first; one kept again is counted once, and evicts no peer.
function retain<V>(cache: Map<string, V>, key: string, value: V, weight: (value: V) => number, limit: number): void {
  cache.delete(key)
  if (weight(value) > limit) return
  let total = [...cache.values()].reduce((sum, entry) => sum + weight(entry), weight(value))
  for (const [oldest, entry] of cache) {
    if (total <= limit && cache.size < CACHE_MAX_SNAPSHOTS) break
    cache.delete(oldest)
    total -= weight(entry)
  }
  cache.set(key, value)
}

const encodedBytes = ({ reports, lite, trees }: RetainedWorkspace) => (reports?.length ?? 0) + (lite?.length ?? 0) + (trees?.length ?? 0)
// Beside the parts kept already. Whole reports, by far the largest part, are left out where they
// don't fit, then the trees: the board's copy, which a team's view opens on, is kept anyway.
export function retainWorkspace(db: ManagedDb, key: string, parts: RetainedWorkspace) {
  const encoded = { ...keptWorkspace(db, key), ...parts }
  const { reports: _reports, ...treed } = encoded, { trees: _trees, ...opening } = treed
  const kept = [encoded, treed, opening].find(workspace => encodedBytes(workspace) <= REPORT_CACHE_BYTES)
  if (kept) retain(workspaceCaches(db), key, kept, encodedBytes, REPORT_CACHE_BYTES)
}
function visibilityWeight(visible: Visibility): number {
  return [...visible.reports.values()].reduce((sum, v) => sum + v.ids.size + v.sourcePaths.size, 0)
    + visible.rows.reduce((sum, row) => sum + row.ids.length, 0)
}
export function retainVisibility(db: ManagedDb, key: string, visible: Visibility): void {
  retain(visibilityCaches(db), key, visible, visibilityWeight, VISIBILITY_CACHE_MAX_ITEMS)
}

// What each database's instances share, and who sees their writes through (its app, which waits for
// them before closing it, and on serverless keeps its invocation alive till they settle).
const shared = new WeakMap<ManagedDb, { storage: TeamWorkspaceStorage; own: (write: Promise<void>) => void; reads: Map<string, Promise<Buffer | null>> }>()
export function shareTeamWorkspaces(db: ManagedDb, storage: TeamWorkspaceStorage, own: (write: Promise<void>) => void): void {
  shared.set(db, { storage, own, reads: new Map() })
}

type Reports = readonly { id: string }[]
const idsOf = (reports: Reports) => reports.map(report => report.id)

// Stores the workspace once all of it is encoded, so that what fails to build
// is never found in part. A failure to store it fails no request.
export function storeWorkspace(db: ManagedDb, key: string, reports: Reports, build: WorkspaceBuild): void {
  const sharing = shared.get(db)
  if (!sharing) return
  sharing.own((async () => {
    const built = await Promise.all([build.opening, build.bodies]).catch(() => null) // told to those who asked for it
    if (!built) return
    const [{ lite, summary, visible }, bodies] = built
    const opening = { summary, rows: visible.rows, reports: [...visible.reports].map(([id, { ids, sourcePaths }]) => [id, [...ids], [...sourcePaths]]) }
    try { await sharing.storage.write(key, idsOf(reports), { opening: Buffer.from(JSON.stringify(opening)), lite, ...bodies }) }
    catch (error) { console.warn('managed: storing a team workspace failed:', error) }
  })())
}

// A part as another instance stored it, null where none did or it can't be
// read, to be built. Requests asking for it together share one read.
function readStored(db: ManagedDb, key: string, reports: Reports, part: StoredWorkspacePart): Promise<Buffer | null> {
  const sharing = shared.get(db)
  if (!sharing) return Promise.resolve(null)
  return sharedRead(sharing.reads, `${part} ${key}`, () => sharing.storage.read(key, idsOf(reports), part).catch((error: unknown) => {
    console.warn('managed: reading a stored team workspace failed:', error)
    return null
  }))
}

// A stored body, or what the workspace's readers see and its summary, kept in
// memory from then on.
export async function storedBody(db: ManagedDb, key: string, reports: Reports, part: 'lite' | 'reports' | 'trees'): Promise<Buffer | null> {
  const body = await readStored(db, key, reports, part)
  if (body) retainWorkspace(db, key, { [part]: body })
  return body
}
export async function storedOpening(db: ManagedDb, key: string, reports: Reports): Promise<Pick<WorkspaceOpening, 'summary' | 'visible'> | null> {
  const body = await readStored(db, key, reports, 'opening')
  if (!body) return null
  const stored = JSON.parse(body.toString('utf8')) as { summary: TeamWorkspaceSummary; rows: FindingRow[]; reports: [string, string[], string[]][] }
  const visible: Visibility = { rows: stored.rows, reports: new Map(stored.reports.map(([id, ids, paths]) => [id, { ids: new Set(ids), sourcePaths: new Set(paths) }])) }
  retainVisibility(db, key, visible)
  retainWorkspace(db, key, { summary: stored.summary })
  return { summary: stored.summary, visible }
}
