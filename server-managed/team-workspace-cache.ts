// What an instance keeps of team workspaces (team-reports.ts) in memory, by workspace key, bounded in
// bytes, items and snapshots; and those the instances share (shareTeamWorkspaces), read where it
// holds none.
import { Buffer } from 'node:buffer'
import type { FindingRow } from '../common/managed/team-app.js'
import type { ManagedDb } from './db.ts'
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
const VISIBILITY_CACHE_MAX_SNAPSHOTS = 32
const REPORT_CACHE_BYTES = 64 * 1024 * 1024
const visibilityCaches = new WeakMap<ManagedDb, Map<string, Visibility>>()
const workspaceCaches = new WeakMap<ManagedDb, Map<string, RetainedWorkspace>>()

export const keptVisibility = (db: ManagedDb, key: string): Visibility | undefined => visibilityCaches.get(db)?.get(key)
export const keptWorkspace = (db: ManagedDb, key: string): RetainedWorkspace | undefined => workspaceCaches.get(db)?.get(key)

const encodedBytes = ({ reports, lite, trees }: RetainedWorkspace) => (reports?.length ?? 0) + (lite?.length ?? 0) + (trees?.length ?? 0)
// Beside the parts kept already. Whole reports, by far the largest part, are left out where they
// don't fit, then the trees: the board's copy, which a team's view opens on, is kept anyway.
export function retainWorkspace(db: ManagedDb, key: string, parts: RetainedWorkspace) {
  const encoded = { ...keptWorkspace(db, key), ...parts }
  const { reports: _reports, ...treed } = encoded, { trees: _trees, ...opening } = treed
  const kept = [encoded, treed, opening].find(workspace => encodedBytes(workspace) <= REPORT_CACHE_BYTES)
  if (!kept) return
  let cache = workspaceCaches.get(db)
  if (!cache) { cache = new Map(); workspaceCaches.set(db, cache) }
  cache.delete(key)
  let total = encodedBytes(kept) + [...cache.values()].reduce((sum, value) => sum + encodedBytes(value), 0)
  for (const [oldest, value] of cache) {
    if (total <= REPORT_CACHE_BYTES && cache.size < VISIBILITY_CACHE_MAX_SNAPSHOTS) break
    cache.delete(oldest); total -= encodedBytes(value)
  }
  cache.set(key, kept)
}
function visibilityWeight(visible: Visibility): number {
  return [...visible.reports.values()].reduce((sum, v) => sum + v.ids.size + v.sourcePaths.size, 0)
    + visible.rows.reduce((sum, row) => sum + row.ids.length, 0)
}
export function retainVisibility(db: ManagedDb, key: string, visible: Visibility): void {
  let cache = visibilityCaches.get(db)
  // Replacement contributes its weight once and does not evict a peer merely
  // because the cache already holds the maximum number of snapshots.
  cache?.delete(key)
  const incoming = visibilityWeight(visible)
  if (incoming > VISIBILITY_CACHE_MAX_ITEMS) return
  if (!cache) { cache = new Map(); visibilityCaches.set(db, cache) }
  let total = incoming + [...cache.values()].reduce((sum, entry) => sum + visibilityWeight(entry), 0)
  for (const [oldest, entry] of cache) {
    if (cache.size < VISIBILITY_CACHE_MAX_SNAPSHOTS && total <= VISIBILITY_CACHE_MAX_ITEMS) break
    cache.delete(oldest)
    total -= visibilityWeight(entry)
  }
  cache.set(key, visible)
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
  const { storage, reads } = sharing, name = `${part} ${key}`
  let read = reads.get(name)
  if (!read) {
    read = storage.read(key, idsOf(reports), part).catch((error: unknown) => {
      console.warn('managed: reading a stored team workspace failed:', error)
      return null
    }).finally(() => { reads.delete(name) })
    reads.set(name, read)
  }
  return read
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
