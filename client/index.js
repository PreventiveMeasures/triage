// The UI's single entry point into client/. Only what `/ui` uses is
// re-exported; tests and client modules import the source modules directly.

export {
  bundleFindingsWalk,
  ensureBundleFindingsIndexed,
  findingTitleForId,
  findingsForFileHash,
  getPackagesIndex,
  getRepositoriesIndex,
  indexedHashFindingCount,
  reportsForFinding,
  reportsForFindingByPackage,
  reportsForFindingByRepo,
  reportsInBucket,
  reportsForFindingId,
  reportRowsCitingFindingIds,
  reportRowsForFindingIds,
  subscribeToBundleFindingIndex,
} from './bundle-finding-index.js'

export { compareVersionsDesc, isPlaceholderNpmPackage } from './bundle-finding-versions.js'

export {
  bundleFilePath,
  bundlesForFileHash,
  dropBundleFromHashIndex,
  hasBundleFileHashes,
  recordBundleFileHashes,
  subscribeToBundleHashIndex,
} from './bundle-hash-index.js'

export {
  analyzeContent,
  ensureCounts,
  getCount,
  getKind,
  removeCount,
  setCount,
} from './counts.js'

export {
  buildFindingUrl,
  computeLinkHint,
  encodeFindingRef,
  extractFindingRef,
  isLinkableFindingId,
  knownLinkHint,
} from './finding-link.js'

export {
  findReportWithFinding,
  reportForHint,
  workspaceForHint,
  workspacesHoldingReport,
} from './finding-locate.js'

export { buildFindingLookupForLoadedReports } from './finding-lookup.js'

export { LINKS_KIND, parseLinkedFindings } from './linked-findings.js'

export {
  duplicatesOf,
  ensureKnownLinkedFindingsIndexed,
  ensureLinkedFindingsIndexed,
  hasLinkedFindings,
  linkFiles,
  subscribeToLinkedFindings,
} from './linked-findings-index.js'

export { migrateLegacyFilenames } from './migrate-legacy.js'
export { createManagedLocalImportSource, managedWorkspaceImportDeps } from './managed/local-import.js'

export {
  disableEncryption,
  enableEncryption,
  hasOrphanedUserId,
  isDisablingInThisTab,
  isEncryptionEnabled,
  isPasskeyEnvironmentSupported,
  isUnlocked,
  isWipingInThisTab,
  onVaultStateChange,
  unlockEncryption,
  wipeAllVaultData,
} from './passkey-vault.js'

export {
  getStorageInfo,
  requestPersistentStorage,
} from './persistence.js'

export {
  getItem as getSecureItem,
  hydrate as hydrateSecureStorage,
  migrateToEncrypted as migrateSecureStorageToEncrypted,
  migrateToPlaintext as migrateSecureStorageToPlaintext,
  removeItem as removeSecureItem,
  setItem as setSecureItem,
} from './secure-storage.js'

export { forgetScanAccess, hasSavedScanAccess, onSavedScanAccessChange, readSavedScanAccess, saveScanAccess } from './scan-access.js'

export {
  BUNDLE_SOURCE_WRAP_KEY,
  FOCUS_SPLIT_DEFAULT,
  FOCUS_SPLIT_KEY,
  FOCUS_SPLIT_MAX,
  FOCUS_SPLIT_MIN,
  KANBAN_DETAIL_FULLSCREEN_KEY,
  SEVERITY_MODE_KEY,
  VIEW_MODE_KEY,
  adoptRepoUrlFor,
  adoptRepoUrls,
  clampFocusSplit,
  loadRepoUrlFor,
  saveRepoUrlFor,
  isManagedUiMode,
  clientModeLabel,
  configureClientMode,
  setLocalMode,
  toggleClientMode,
  state,
} from './state.ts'

export {
  CONFIG_PATH,
  isCombinedServerMode,
  isManagedModeLink,
  mergeSyncServerInfo,
  hasStandaloneProbeHint,
  parseServerInfo,
  probeServerInfo,
  readCachedServerInfo,
  rememberStandaloneProbe,
  waitForServerInfo,
  writeCachedServerInfo,
} from './sync/server-mode.ts'

export {
  deleteBundle,
  deleteFile,
  gunzipBytes,
  hasAnyBundles,
  listBundles,
  listFiles,
  migrateOpfsBundlesDecrypt,
  migrateOpfsBundlesEncrypt,
  migrateOpfsFilesDecrypt,
  migrateOpfsFilesEncrypt,
  onBundleMutated,
  onFileMutated,
  readBundle,
  readBundleIndex,
  readFile,
  readFileBytes,
  saveBundle,
  saveBundleIndex,
  saveFile,
  saveFileBytes,
} from './storage.js'

export {
  applyTriageImport,
  buildTriageExportGzip,
  parseTriageExportGzip,
} from './triage-export.js'

export {
  analyzeTriageImpact,
  pruneOrphanTriage,
} from './triage-gc.js'

export {
  ensureTriageLoaded,
  reloadTriageFromStorage,
  migrateTriageToEncrypted,
  migrateTriageToPlaintext,
  saveTriage,
  migrateLoadedIgnores,
  setManagedTriageChangeNotifier,
  setTriageChangeNotifier,
  setTriageReloadNotifier,
} from './triage.js'

export {
  bucketOf,
  isReportIgnored,
  patchEntry,
  setEntry,
  setReportIgnored,
} from './triage-entry.ts'

export { isEncryptedBundle } from './workspace-bundle-crypto.js'

export { buildRawReportsExportGzip, buildWorkspaceExportBundle } from './workspace-export.js'

export {
  applyWorkspaceImport,
  parseWorkspaceBundleBytes,
  parseWorkspaceJson,
  readBundleBytes,
} from './workspace-import.js'

export { classifyGzipExport, isRawReportsExport } from './raw-reports-import.js'

export {
  buildShareUrl,
  decodeShareLink,
  encodeShareLink,
  extractShareEncoded,
} from './workspace-share-link.js'

export {
  addBundleToWorkspace,
  addReportToWorkspace,
  attachSharedWorkspace,
  createWorkspace,
  deleteWorkspace,
  listWorkspaces,
  removeBundleFromWorkspace,
  removeReportFromWorkspace,
  renameWorkspace,
  sanitizeWorkspaceName,
  setBundleWorkspace,
  setReportWorkspace,
  syncObservedAfterHydrate,
  workspaceById,
} from './workspaces.js'

export { cacheWorkspaceAppMetadata, getWorkspaceAppMetadata, getWorkspaceAppModeHint, onWorkspaceAppMetadataChanged, workspaceAppCacheToken, workspaceAppReportsCurrent } from './workspace-app-cache.js'
