// The lockfiles a repository's dependency review holds to: all but those
// `exclude` names, or only those `include` names. A path ending in `/` names
// every lockfile under it. `include` may also name stasis.config.json files,
// holding the review to the versions their entries reach (stasis-dependencies.ts).
import { isStasisConfig } from '../common/managed/stasis-config.ts'

export { isStasisConfig }
export interface LockfileScope { mode: 'exclude' | 'include'; paths: string[] }
export const EVERY_LOCKFILE: LockfileScope = { mode: 'exclude', paths: [] }
const MAX_SCOPED_LOCKFILES = 100
const MAX_PATH = 300

// Relative; no empty, `.` or `..` segments, backslashes or control characters.
function namedPath(path: unknown): path is string {
  if (typeof path !== 'string' || path.length === 0 || path.length > MAX_PATH || path.startsWith('/')) return false
  if (/[\\\p{Cc}]/u.test(path)) return false
  const names = path.endsWith('/') ? path.slice(0, -1).split('/') : path.split('/')
  return names.every(name => name !== '' && name !== '.' && name !== '..')
}

// Paths deduped and sorted. Excluding a stasis.config.json is invalid.
export function scopeOf(value: unknown): LockfileScope | null {
  const { mode, paths } = (value ?? {}) as { mode?: unknown; paths?: unknown }
  if ((mode !== 'exclude' && mode !== 'include') || !Array.isArray(paths) || paths.length > MAX_SCOPED_LOCKFILES || !paths.every(namedPath)) return null
  if (mode === 'exclude' && (paths as string[]).some(isStasisConfig)) return null
  return { mode, paths: [...new Set(paths as string[])].toSorted() }
}

// Every lockfile where the stored JSON is missing or invalid.
export function storedScope(text: string | null): LockfileScope {
  if (!text) return EVERY_LOCKFILE
  try { return scopeOf(JSON.parse(text)) ?? EVERY_LOCKFILE } catch { return EVERY_LOCKFILE }
}
export const scopeText = (scope: LockfileScope) => isEvery(scope) ? null : JSON.stringify({ mode: scope.mode, paths: scope.paths })
export const isEvery = (scope: LockfileScope) => scope.mode === 'exclude' && scope.paths.length === 0

const names = (path: string, named: string) => named.endsWith('/') ? path.startsWith(named) : path === named
export function heldTo(scope: LockfileScope, path: string) {
  const named = scope.paths.some(one => names(path, one))
  return scope.mode === 'include' ? named : !named
}
// A directory without lockfiles counts as reviewed.
export const reviewedIn = (scope: LockfileScope, paths: string[]) => paths.length === 0 || paths.some(path => heldTo(scope, path))
export const stasisConfigs = (scope: LockfileScope) => scope.mode === 'include' ? scope.paths.filter(isStasisConfig) : []
