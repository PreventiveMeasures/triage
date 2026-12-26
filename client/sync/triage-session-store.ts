// Per-workspace sync-session persistence: the versioned sessions blob in
// secure storage (read-modify-write under a Web Lock) and the "persistence
// degraded" latch the UI shows when it can't be written.

import { syncHost } from './host.ts'
import type { TriageStateMap } from './triage-changeset.ts'

const SESSION_STATE_KEY = 'deepview.sync.sessions'
const SESSION_STATE_LOCK = SESSION_STATE_KEY
const SESSIONS_VERSION = 1

// Untrusted (localStorage, other tabs): every reader re-validates.
type PersistedSession = {
  serverUrl?: unknown
  baseRevision?: unknown
  baseState?: unknown
  hasBase?: unknown
  savesSinceKeyframe?: unknown
}
export type PersistedSessionsMap = { [workspaceId: string]: PersistedSession | undefined }

// Current state, not sticky: clearing the blob recovers without a reload.
let persistenceDegradedLatch = false
const persistenceDegradedListeners = new Set<(degraded: boolean) => void>()

export function persistenceDegraded(): boolean {
  return persistenceDegradedLatch
}

export function setPersistenceDegraded(next: boolean): void {
  if (persistenceDegradedLatch === next) return
  persistenceDegradedLatch = next
  if (next) {
    console.warn(
      'triage-sync: can\'t persist the sessions blob — either it\'s an unrecognised future version (writes skipped to avoid clobbering a newer build\'s data) or the write itself failed (storage full / vault locked). ' +
      'Your in-memory triage state still works this session but will not persist across reload. ' +
      'Free up storage and/or clear localStorage[deepview.sync.sessions]; the badge clears on the next successful save.',
    )
  } else {
    // `warn`, not `info`: browsers hide `info` by default.
    console.warn('triage-sync: persistence recovered; persisted-sessions blob is now writable.')
  }
  for (const cb of persistenceDegradedListeners) {
    try { cb(next) } catch (err) { console.warn('persistenceDegraded listener:', err) }
  }
}

// Also delivers the current value once, on a microtask. Each subscription
// wraps `cb` so subscribing the same function twice stays independent.
export function onPersistenceDegraded(cb: (degraded: boolean) => void): () => void {
  const wrapped = (degraded: boolean) => cb(degraded)
  persistenceDegradedListeners.add(wrapped)
  queueMicrotask(() => {
    if (!persistenceDegradedListeners.has(wrapped)) return
    try { wrapped(persistenceDegradedLatch) } catch (err) { console.warn('persistenceDegraded listener:', err) }
  })
  return () => persistenceDegradedListeners.delete(wrapped)
}

// 'unknown-version' is a future build's blob: writing a v1 shape over it
// would destroy that data, so writes must be skipped.
export type LoadAllSessionsResult =
  | { kind: 'v1' | 'legacy'; map: PersistedSessionsMap }
  | { kind: 'empty' }
  | { kind: 'unknown-version' }

export function loadAllSessionsResult(): LoadAllSessionsResult {
  return parseSessions(syncHost().getSecureItem(SESSION_STATE_KEY))
}

function parseSessions(raw: string | null): LoadAllSessionsResult {
  try {
    if (!raw) return { kind: 'empty' }
    const parsed: unknown = JSON.parse(raw)
    if (!parsed || typeof parsed !== 'object') return { kind: 'empty' }
    const obj = parsed as { version?: unknown, sessions?: unknown }
    if (obj.version === SESSIONS_VERSION) {
      // A malformed blob of our own version starts empty and is rewritten cleanly.
      return obj.sessions && typeof obj.sessions === 'object' && !Array.isArray(obj.sessions)
        ? { kind: 'v1', map: obj.sessions as PersistedSessionsMap }
        : { kind: 'empty' }
    }
    if ('version' in obj) return { kind: 'unknown-version' }
    // Pre-version (v0): a bare map keyed by workspaceId.
    return { kind: 'legacy', map: obj as PersistedSessionsMap }
  } catch { return { kind: 'empty' } }
}

// False on a swallowed failure (quota exceeded, vault locked), which
// callers surface as degraded persistence.
async function writeAllSessionsRaw(map: PersistedSessionsMap): Promise<boolean> {
  try {
    await syncHost().setSecureItem(SESSION_STATE_KEY, JSON.stringify({
      version: SESSIONS_VERSION,
      sessions: map,
    }))
    return true
  } catch (err) {
    console.warn('Triage sync: could not persist session state:', err)
    return false
  }
}

export type RestoredSession = {
  baseRevision: string | null
  baseState: TriageStateMap
  hasBase?: true
  savesSinceKeyframe: number
}

// Read-only, so no lock; read-then-write callers use `mutateAllSessions`.
export function loadPersistedSession(workspaceId: string, currentServerUrl: string): RestoredSession | null {
  if (!currentServerUrl) return null
  const r = loadAllSessionsResult()
  const entry = 'map' in r ? r.map[workspaceId] : undefined
  if (!entry || entry.serverUrl !== currentServerUrl) return null
  return {
    baseRevision: typeof entry.baseRevision === 'string' ? entry.baseRevision : null,
    ...(entry.hasBase === true ? { hasBase: true as const } : {}),
    // Null prototype, so a persisted `__proto__` own key can't hit
    // Object.prototype's setter downstream.
    baseState: (entry.baseState && typeof entry.baseState === 'object')
      ? Object.assign(Object.create(null), entry.baseState)
      : Object.create(null),
    savesSinceKeyframe: typeof entry.savesSinceKeyframe === 'number' ? entry.savesSinceKeyframe : 0,
  }
}

type SessionsMutator = (all: PersistedSessionsMap) => Promise<unknown> | unknown

// Runs `mutator` on a fresh read under the Web Lock (so other tabs' writes
// are seen); a `false` return skips the write.
export async function mutateAllSessions(mutator: SessionsMutator): Promise<void> {
  await navigator.locks.request(SESSION_STATE_LOCK, async () => {
    // The cache can still hold the value from before a sibling's write (its
    // `storage` event is a later task), or none while it is being rehydrated.
    const r = parseSessions(await syncHost().hydrateSecureItem(SESSION_STATE_KEY))
    if (r.kind === 'unknown-version') {
      setPersistenceDegraded(true)
      return
    }
    const all = 'map' in r ? r.map : {}
    const result = await mutator(all)
    if (result === false) return
    setPersistenceDegraded(!await writeAllSessionsRaw(all))
  })
}

// Drop entries for deleted workspaces and, given `currentUrl`, for other
// relays. `null` skips the URL check (module load runs before it's known).
export function prunePersistedSessions(currentUrl: string | null = null): void {
  mutateAllSessions((all) => {
    const ids = Object.keys(all)
    if (ids.length === 0) return false
    const live = new Set(syncHost().listWorkspaces().map((w) => w.id))
    // Unlike `all`, the list comes from a cache, which is empty while the vault
    // decrypts it again: that must not read as every workspace deleted.
    if (live.size === 0) return false
    let changed = false
    for (const id of ids) {
      const stale = !live.has(id)
        || (currentUrl != null && all[id]?.serverUrl !== currentUrl)
      if (stale) {
        delete all[id]
        changed = true
      }
    }
    return changed ? undefined : false
  }).catch((err) => { console.warn('Triage sync: prunePersistedSessions lock failed:', err) })
}

// Callers that must observe the wipe before reading the blob can await it.
export function dropPersistedSession(workspaceId: string): Promise<void> {
  return mutateAllSessions((all) => {
    if (!(workspaceId in all)) return false
    delete all[workspaceId]
    return undefined
  })
}
