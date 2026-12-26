// Dependency-injection seam: lets `client/sync/` use the rest of `client/`
// without importing it. The UI boot (`ui/view.js`) calls `installSyncHost`
// once; sync modules defer module-init wiring via `onSyncHostInstalled`.

import type { State, TriageBucket, TriageEntry } from '../state.ts'

// Structural copies of JS-typed parent-module shapes (no `.d.ts` to import),
// which also keeps the dependency direction one-way.
export interface SyncHostWorkspace {
  id: string
  name: string
  privateKey: string
  reports?: string[]
  bundles?: string[]
}

export interface SyncHostBundleMeta {
  integrity: string
  name: string
}

export type SyncHostAnalyzeResult =
  | { recognized: true, count: number, source?: string }
  | { recognized: false, count: number }

export type { TriageBucket, TriageEntry }

export interface SyncHost {
  // The same object the rest of the app holds, so sync's
  // `host.state.triage.set(...)` is observable everywhere.
  readonly state: State

  listWorkspaces(): SyncHostWorkspace[]
  addReportToWorkspace(filename: string, workspaceId: string): Promise<unknown>
  addBundleToWorkspace(integrity: string, workspaceId: string): Promise<unknown>
  onReportMembershipChanged(cb: (workspaceId: string) => void): () => void
  onBundleMembershipChanged(cb: (workspaceId: string) => void): () => void
  onWorkspaceDeleted(cb: (workspaceId: string) => void): () => void
  onWorkspacePrivateKeyChanged(cb: (workspaceId: string) => void): () => void

  analyzeContent(content: string): SyncHostAnalyzeResult
  setCount(name: string, count: number, source: string | undefined): void

  gunzipBytes(bytes: Uint8Array): Promise<Uint8Array>
  listBundles(): Promise<SyncHostBundleMeta[]>
  listFiles(): Promise<string[]>
  // The gzipped on-disk bytes of a stored report, as the objstore upload consumes them.
  readFileBytes(name: string): Promise<Uint8Array>
  readBundle(integrity: string): Promise<Uint8Array | null>
  saveBundle(name: string, bytes: Uint8Array): Promise<unknown>
  saveFileBytes(name: string, bytes: Uint8Array): Promise<unknown>
  // Fires after any save/delete of a stored report, so presence can spot a
  // local change the cloud lacks. Optional: without it such changes surface
  // only on a re-check.
  onFileMutated?(cb: (name: string, kind: 'save' | 'delete') => void): () => void

  saveTriage(): Promise<unknown>

  getSecureItem(key: string): string | null
  // Reads storage itself, not the cache `getSecureItem` answers from.
  hydrateSecureItem(key: string): Promise<string | null>
  setSecureItem(key: string, value: string): Promise<void>
  removeSecureItem(key: string): Promise<void>
  onSecureStorageHydrated(cb: () => void): () => void
}

let installed: SyncHost | null = null
const installListeners: Array<(host: SyncHost) => void> = []

function notifyInstalled(cb: (host: SyncHost) => void, host: SyncHost): void {
  try { cb(host) } catch (err) { console.warn('SyncHost install listener:', err) }
}

// Re-installing the same host is a no-op; a different one throws (one
// wiring per page lifetime).
export function installSyncHost(host: SyncHost): void {
  if (installed === host) return
  if (installed !== null) {
    throw new Error('SyncHost: a different host is already installed')
  }
  installed = host
  for (const cb of installListeners.splice(0)) notifyInstalled(cb, host)
}

// Throws pre-install so a misconfigured app fails loudly instead of no-op'ing.
export function syncHost(): SyncHost {
  if (installed === null) {
    throw new Error('SyncHost: not installed — call installSyncHost(host) during app boot')
  }
  return installed
}

// Runs `cb` synchronously if the host is already installed, else on install.
export function onSyncHostInstalled(cb: (host: SyncHost) => void): void {
  if (installed === null) installListeners.push(cb)
  else notifyInstalled(cb, installed)
}
