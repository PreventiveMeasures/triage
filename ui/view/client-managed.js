// Lazy proxy for managed API calls and Manage custom elements. The heavy module is
// imported via a variable path so esbuild keeps it out of the main view bundle; the
// browser resolves the path against the page URL.
import { state } from '#client/index.js'
import { lazyEntry } from './lazy-entry.js'
import { managedHistory } from './managed-history.js'
import { canViewFindingHistory } from './finding-history.js'
import { applyManagedIssues } from './managed-issues.js'
import { invalidateManagedFixes } from './managed-pull-requests.js'
import { forgetGithubUsers, knowingGithubUsers } from './github-users.js'

const chunk = lazyEntry('./client-managed.js')

// Synchronous reads/reset never load the chunk on an E2E or standalone visit.
export function getPreviewRole() { return chunk.module?.getPreviewRole() ?? null }
export function clearPreviewRole() { chunk.module?.setPreviewRole(null) }
export function resetManagedAppState() { forgetGithubUsers(); githubUsersSession = null; chunk.module?.resetManagedAppState() }
// Another user's or role's session forgets the GitHub users kept.
let githubUsersSession = null
export function setManagedAppSession(session) {
  const key = session ? `${session.id}\0${session.role}` : null
  if (key !== githubUsersSession) { forgetGithubUsers(); githubUsersSession = key }
  chunk.module?.setManagedAppSession(session)
}
export function setManagedReportCatalog(teams) { return chunk.module?.setManagedReportCatalog(teams) ?? new Set() }
export function readReportSources(id, teamId = state.currentManagedTeam) { return chunk.module?.readReportSources(id, teamId) }
export function clearReportSources() {
  chunk.module?.clearReportSources()
  chunk.module?.clearFindingHistory()
}
export async function fetchReportSources(id, teamId = state.currentManagedTeam) { return (await loadManagedBundle()).fetchReportSources(id, teamId) }

export function loadManagedBundle() { return chunk.load() }

async function call(name, args) { return (await loadManagedBundle())[name](...args) }
// For an answer naming GitHub users, known as it arrives.
function callKnowing(name, args) { return knowingGithubUsers(() => call(name, args)) }
// Every name read from it is a function calling the module's own of that name.
const proxied = via => new Proxy({}, { get: (_, name) => (...args) => via(name, args) })

export const {
  probeSession, probeTeams, logout, stopViewing, fetchProfile, chooseProfileAccounts, unlinkGithubAccount,
  fetchTeamReports, fetchTeamTrees, fetchTeamAnnotations, fetchTeamProgress, watchTeamFeed,
  fetchManagedBundleCatalog, fetchBundleMetadata, fetchBundleContents, fetchBundleDependencyReview, fetchBundleValidation, runBundleValidation,
  fetchBrowsableRepositories, fetchRepositoryCode, fetchRepositoryRefs, fetchRepositoryContents, fetchRepositoryTree,
  fetchRepositoryCommitWeeks, fetchRepositoryStasisConfigs, fetchRepositoryChanges, fetchPullDependencies, fetchPullDependenciesOf,
  fetchNpmPackage, prefetchNpmPackage, fetchNpmVersions, fetchNpmStats, fetchNpmAdvisories, fetchNpmTags, fetchNpmRisk, fetchNpmSocket,
  fetchNpmProvenance, fetchNpmDeltas, fetchTeamDependencies, fetchTeamReviewChanges,
  fetchPrettyBundleFile, fetchPrettyNpmFile, fetchPrettyNpmFiles, fetchPrettyBundleChanges, fetchPrettyNpmChanges,
  fetchBundleRenameDiff, fetchBundleRenameDiffs, fetchNpmRenameDiff, fetchNpmRenameDiffs,
  fetchBundleTypeOnly, fetchNpmTypeOnly, fetchBundleComparison, fetchNpmComparison,
  dependencyReviews, myDependencyReviews, teamDependencyReviews, discardDependencyReview, latestDependencyReview, publishDependencyReviews,
} = proxied(call)
export const {
  fetchRepositoryHistory, fetchRepositoryLastCommit, fetchRepositoryAgents, fetchRepositoryIssues, fetchRepositoryItem, fetchRepositoryPull,
  fetchRepositoryPulse, fetchRepositoryPulseItems,
} = proxied(callKnowing)
// A hoisted declaration: managed-pull-requests.js, which this module imports, takes it as it is evaluated.
export function fetchFixes(...args) { return call('fetchFixes', args) }

export async function prefetchActivity(repoId, tab, options) {
  (await loadManagedBundle()).prefetchActivity(repoId, tab, options)
}

// The session as it is once the module has loaded.
export async function openManagedShareDialog(team) {
  return (await loadManagedBundle()).openManagedShareDialog(team, '', state.managedSession)
}

// `render` is the caller's: API-only consumers must not load the renderer or touch
// the DOM, so this module never imports it.
export async function openManagedIssueDialog({ render, ...props }) {
  const isCurrent = () => state.managedSession?.id === props.session.id
    && state.managedSession?.csrfToken === props.session.csrfToken && state.currentManagedTeam === props.teamId
  const managed = await loadManagedBundle()
  if (!isCurrent()) return null
  return managed.openManagedIssueDialog({ ...props, isCurrent, onCreated: url => {
    if (!isCurrent()) return
    const id = props.context.findingId, previous = state.managedIssues.get(id)
    const changed = applyManagedIssues([id], { [id]: previous?.url === url ? previous : { url } })
    invalidateManagedFixes(props.teamId)
    if (changed) render()
  } })
}

export async function openFindingHistoryDialog(finding) {
  if (!canViewFindingHistory(finding)) return null
  const reports = state.reports, session = state.managedSession, teamId = state.currentManagedTeam
  const isCurrent = () => canViewFindingHistory(finding) && state.managedSession === session
    && state.currentManagedTeam === teamId && state.reports === reports
  const managed = await loadManagedBundle()
  if (!isCurrent()) return null
  return managed.openFindingHistoryDialog({ finding, teamId, isCurrent })
}

// Those of a team default to the one shown.
export function fetchReportTriage(id, teamId = state.currentManagedTeam, options) { return call('fetchReportTriage', [id, teamId, options]) }
export function fetchReportComments(id, teamId = state.currentManagedTeam, options) { return call('fetchReportComments', [id, teamId, options]) }
export function saveReportComment(reportId, entry, csrfToken, teamId = state.currentManagedTeam) {
  return call('saveReportComment', [reportId, entry, csrfToken, teamId])
}
export function deleteReportComment(reportId, commentId, version, csrfToken, teamId = state.currentManagedTeam) {
  return call('deleteReportComment', [reportId, commentId, version, csrfToken, teamId])
}
export function pushReportTriage(id, entries, csrfToken, teamId = state.currentManagedTeam) { return call('pushReportTriage', [id, entries, csrfToken, teamId]) }

export async function login(loginPath) {
  if (loginPath) managedHistory?.rememberFinding()
  return (await loadManagedBundle()).login(loginPath)
}

export function fetchBundleAdvisories(id, teamId = state.currentManagedTeam, reason = '', repoAdvisories = false, details = false) {
  return call('fetchBundleAdvisories', [id, teamId, reason, repoAdvisories, details])
}
