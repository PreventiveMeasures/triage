// The lazy sync chunk's entry. It imports no non-sync `client/*` file, so its
// graph stays disjoint from the main bundle's (see `client/sync-host.js`).

export {
  closeWorkspace,
  deleteBundleFromRemote,
  deleteFromRemote,
  discoverRemoteBundleIntegrities,
  differingReports,
  discoverRemoteFileNames,
  downloadFileFromRemote,
  fetchBundleFromRemote,
  fetchFile,
  holdLocalChangeChecks,
  isBundleInRemote,
  isInRemote,
  onAutoDownloaded,
  onBundleAutoDownloaded,
  onChange,
  openWorkspace,
  openWorkspaceIds,
  putBundleToRemote,
  putFile,
  recheckRemoteStorage,
  remoteBundleName,
  resolveReportDifference,
  remoteCount,
} from './sync/objstore-presence.js'

export {
  setAuthenticationResolver,
  setHydrationConflictResolver,
  setRedraw,
  triageSync,
} from './sync/triage-sync.ts'

export { installSyncHost } from './sync/host.ts'
