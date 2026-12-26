// The default host `client/sync/*` reads the rest of `client/` through. Kept
// out of `client/sync.js` so the lazy sync chunk doesn't bundle its own copy
// of `client/triage.js`, whose notifier slot would then never fire.

import { state } from './state.ts'
import { analyzeContent, setCount } from './counts.js'
import { addBundleToWorkspace, addReportToWorkspace, listWorkspaces, onBundleMembershipChanged, onReportMembershipChanged, onWorkspaceDeleted, onWorkspacePrivateKeyChanged } from './workspaces.js'
import { gunzipBytes, listBundles, listFiles, onFileMutated, readBundle, readFileBytes, saveBundle, saveFileBytes } from './storage.js'
import { migrateLocalStoredIgnores, saveTriage, setTriageChangeNotifier } from './triage.js'
import { getItem as getSecureItem, hydrateKey as hydrateSecureItem, onAfterHydrate as onSecureStorageHydrated, removeItem as removeSecureItem, setItem as setSecureItem } from './secure-storage.js'

export const defaultSyncHost = {
  get state() { return state },
  listWorkspaces,
  addReportToWorkspace,
  addBundleToWorkspace,
  onReportMembershipChanged,
  onBundleMembershipChanged,
  onWorkspaceDeleted,
  onWorkspacePrivateKeyChanged,
  analyzeContent,
  setCount,
  gunzipBytes,
  listBundles,
  listFiles,
  readBundle,
  readFileBytes,
  saveBundle,
  saveFileBytes,
  onFileMutated,
  async saveTriage() {
    await migrateLocalStoredIgnores()
    return saveTriage()
  },
  getSecureItem,
  hydrateSecureItem,
  setSecureItem,
  removeSecureItem,
  onSecureStorageHydrated,
}

export function applyDefaultSyncHost(syncMod) {
  syncMod.installSyncHost(defaultSyncHost)
  // Late-bound so tests that stub `triageSync.notify` see their stub called.
  setTriageChangeNotifier(() => syncMod.triageSync.notify())
}
