// What an instance keeps of the team workspaces it built (team-reports.ts), by
// workspace key, bounded in bytes, items and snapshots.
import type { Buffer } from 'node:buffer'
import type { FindingRow } from '../common/managed/team-app.js'
import type { ManagedDb } from './db.ts'
import type { TeamWorkspaceSummary } from './team-app.ts'

export type ReportVisibility = { ids: Set<string>; sourcePaths: Set<string> }
// `rows`: as the findings view merges them (common/managed/team-app.js).
export type Visibility = { reports: Map<string, ReportVisibility>; rows: readonly FindingRow[] }
// `lite`: the reports without their findings' detail, for the board.
export type WorkspaceBodies = { reports: Buffer; trees: Buffer }
export type RetainedWorkspace = { lite: Buffer; summary: TeamWorkspaceSummary } & Partial<WorkspaceBodies>

const VISIBILITY_CACHE_MAX_ITEMS = 250_000
const VISIBILITY_CACHE_MAX_SNAPSHOTS = 32
const REPORT_CACHE_BYTES = 64 * 1024 * 1024
const visibilityCaches = new WeakMap<ManagedDb, Map<string, Visibility>>()
const workspaceCaches = new WeakMap<ManagedDb, Map<string, RetainedWorkspace>>()

export const keptVisibility = (db: ManagedDb, key: string): Visibility | undefined => visibilityCaches.get(db)?.get(key)
export const keptWorkspace = (db: ManagedDb, key: string): RetainedWorkspace | undefined => workspaceCaches.get(db)?.get(key)

const encodedBytes = ({ reports, lite, trees }: RetainedWorkspace) => (reports?.length ?? 0) + lite.length + (trees?.length ?? 0)
// Whole reports, by far the largest part, are left out where they don't fit,
// then the trees: the board's copy, which a team's view opens on, is kept anyway.
export function retainWorkspace(db: ManagedDb, key: string, encoded: RetainedWorkspace) {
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
