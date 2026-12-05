// The sync password, replayed on every socket's reconnect. `inMemory` serves
// synchronous reads; secure storage mirrors it under one key, which
// `setServerUrl` clears on a relay switch.

import { syncHost } from './host.ts'

const KEY = 'deepview.sync.password'

let inMemory: string | null = null

export function getCachedSyncPassword(): string | null {
  return inMemory
}

// Called once per boot from triage-sync's secure-storage hydrate listener.
export function loadCachedSyncPasswordFromStorage(): void {
  const raw = syncHost().getSecureItem(KEY)
  inMemory = typeof raw === 'string' && raw.length > 0 ? raw : null
}

// `inMemory` updates synchronously, before the awaited secure-storage write.
export async function setCachedSyncPassword(password: string | null): Promise<void> {
  inMemory = password
  const host = syncHost()
  if (password == null) await host.removeSecureItem(KEY)
  else await host.setSecureItem(KEY, password)
}
