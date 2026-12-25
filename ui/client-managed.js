// Lazy managed-client entry (authenticated API calls and Manage elements),
// imported at runtime by view/client-managed.js so it stays out of view.js.
import './managed/pages.js'
import './managed/links.js'
import './managed/deduplication.js'
import './managed/repository-risk.js'
import { managedAppState } from './managed/state.js'
import { lazyEntry } from './view/lazy-entry.js'

const workspaceImport = lazyEntry('./client-managed-import.js')
export const loadWorkspaceImportPage = () => workspaceImport.load()
export function clearFindingHistory() { managedAppState.invalidate(['finding-history']) }
export { openFindingHistoryDialog, openManagedIssueDialog, openManagedShareDialog } from './view/lazy-dialogs.js'
export * from '../client/managed/session.js'
export * from '../client/managed/profile.js'
export { fetchTeamProgress } from '../client/managed/team-progress.js'
export { watchTeamFeed } from '../client/managed/team-feed.js'
export { fetchTeamReports, fetchTeamTrees } from './managed/report-data.js'
export { fetchManagedLinkWorkspace } from './managed/deduplication-data.js'
export { getPreviewRole, setPreviewRole } from '../client/managed/request.js'
export { resetManagedAppState, setManagedAppSession, setManagedReportCatalog } from './managed/state.js'
export { fetchBundleMetadata, fetchBundleContents, fetchBundleAdvisories, fetchManagedBundleCatalog, fetchNpmAdvisories, fetchNpmPackage, fetchNpmProvenance, fetchNpmRisk, fetchNpmSocket, fetchNpmStats, fetchNpmTags, fetchNpmVersions, fetchBrowsableRepositories, fetchRepositoryCode, fetchRepositoryContents, fetchRepositoryHistory, fetchRepositoryLastCommit, fetchRepositoryCommitWeeks, fetchRepositoryStasisConfigs, fetchRepositoryChanges, fetchRepositoryTree, fetchRepositoryIssues, fetchRepositoryAgents, fetchRepositoryItem, fetchRepositoryPull, fetchPullDependencies, fetchPullDependenciesOf, fetchBundleDependencyReview, fetchBundleValidation, runBundleValidation, fetchTeamDependencies, fetchTeamReviewChanges, fetchRepositoryPulse, fetchRepositoryPulseItems, fetchRepositoryRefs, prefetchActivity, fetchPrettyBundleChanges, fetchPrettyBundleFile, fetchPrettyNpmChanges, fetchPrettyNpmFile, fetchPrettyNpmFiles, fetchBundleRenameDiff, fetchBundleRenameDiffs, fetchNpmRenameDiff, fetchNpmRenameDiffs, fetchBundleTypeOnly, fetchNpmTypeOnly, fetchNpmDeltas, fetchBundleComparison, fetchNpmComparison, prefetchNpmPackage } from './managed/bundle-data.js'
export { fetchReportSources, readReportSources, clearReportSources } from './managed/report-sources.js'
export { dependencyReviews, myDependencyReviews, teamDependencyReviews, discardDependencyReview, latestDependencyReview, publishDependencyReviews } from './managed/dependency-reviews.js'
