// HTTP router for the managed auth server. There is no api/sync here: a managed
// server doesn't speak the e2e sync protocol yet.
import { isObject } from '../common/managed/finding-values.js'
import { mergeLinkGroups } from './link-reports.ts'
import { advisoryLinker } from '../common/advisory-links.js'
import { backfillFindingIds, reportEntries } from '@preventive/report'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { setTimeout as delay } from 'node:timers/promises'
import { type KeptStore, REPOSITORY_READ_KEPT_MS, REPOSITORY_VIEW_KEPT_MS, authoredCommitStore, branchTipStore, bundleValidationStore, codeHeadStore, codeTreeStore, commitPullStore, githubTagStore, historyChangeStore, historyPageStore, historySquashStore, historyTreeStore,
  issueListStore, keptEach, keptUnder, lockfileReadStore,
  npmDeltaStore, npmPublishTimeStore, npmVersionDeltaStore, npmVersionStore, ownKeptPrunes, patchStore, privateVersionDeltaStore, pullDependencyStore, pullListStore, pulseWalkStore, repositoryReadStore, repositoryViewStore,
  reviewBaselineStore, reviewChangesStore, riskKeptStore, riskLineStore,
  scanReadStore, stasisDependencyStore, teamDependencyStore, toldRepositoryStore } from './npm-kept.ts'
import { type NpmDelta, countedDeltas, npmDelta, versionDeltaKey } from './npm-delta.ts'
import { ADVISORIES_TIMEOUT_MS, RECHECK_WAIT_MS, advisoriesTimeout, fetchBundleAdvisories, fetchKnownBundleAdvisories, fetchKnownRepositoryAdvisories, lazyGithubClient, versionsRepositories } from './bundle-advisories.ts'
import { knownListings } from './known-listings.ts'
import { type UpstreamCacheStore, auditCache, auditedKeys, lastListing } from './upstream-cache.ts'
import { batchedCache } from './batched-cache.ts'
import type { BundleAdvisoryInventory } from './bundle-advisory-inventory.ts'
import { UPLOAD_CHUNK_BYTES, type UploadKind, deleteUpload, newUploadKey, openSessionUpload, putUploadPart, readUpload, uploadPublicKey, validUpload, validUploadPart } from './uploads.ts'
import { UPLOAD_SEAL_HEADER, maxSealedBytes } from '../common/managed/upload-seal.ts'
import { type BundleCache, type BundleCachePart, MAX_PACKAGE_INVENTORY_BYTES, readBundleDetails } from './bundle-cache.ts'
import { BUNDLE_VALIDATION_READ, type BundleValidation, type PlannedBundle, validateAtCommit, validateDependencies, validationPlan } from './bundle-validation.ts'
import type { CacheStorage } from './cache-storage.ts'
import { backfillBundleSummaries, bundleSummaries } from './bundle-catalog.ts'
import { type CatalogCommit, backfillBundleCommits, bundleCommits, cacheCommitDetails } from './bundle-commits.ts'
import { contentAccess } from './content-access.ts'
import type { BundleStore } from './bundle-store.ts'
import { Buffer } from 'node:buffer'
import { createHash, randomUUID } from 'node:crypto'
import { type AvatarStore, type CachedAvatar, type GithubAvatar, githubAvatarKey, githubAvatarUrl } from './avatar-store.ts'
import type { BlobStore, OpenedBlob } from './blob-store.ts'
import { bundleFilePrefix, bundleIntegrity, bundleKind, bundleRepo, reportBundleHashes } from './bundle.ts'
import { ourRepositoryNames, resolveRepositoryImportLocation } from './repository-aliases.ts'
import type { ManagedConfig } from './config.ts'
import type { AdminTeam, BundleBuildConditions, BundleInput, BundleProvenance, BundleReuse, BundleUploader, ManagedBundle, ManagedDb, ManagedSession, ReportRecord, SelectedRepo,
  StoredUser, TeamRepoLink, TriageEventRow } from './db.ts'
import type { OriginGate } from '../server-common/origin.ts'
import { type Role, isRole, roleAtLeast } from '../common/managed/roles.ts'
import { VISIBILITY_PERMISSIONS, parseTeamUserPermissions } from '../common/managed/permissions.ts'
import { filterReportData } from '../common/managed/report-filter.ts'
import { ourRepoSlugs, withoutStrayRepos } from '../common/finding-repo.js'
import type { TriageEntryPatch } from '../common/managed/triage.ts'
import { GITHUB_AGENTS } from '../common/managed/github-agents.ts'
import { isDirectoryEcosystem } from '../common/managed/directory-packages.ts'
import { MAX_FINDING_ID, MAX_TRIAGE_BODY_BYTES, MAX_TRIAGE_ENTRIES, MAX_TRIAGE_HISTORY, parseTriageEntryPatch } from '../common/managed/triage.ts'
import { reportRepoGithub, repoDirectory as stampedDirectory } from '@preventive/report'
import { findingsRepository, loadManagedFindings, ownFileDirectory, readManagedReport } from '../common/managed/report-content.ts'
import type { ReportSourcesCache } from './report-sources.ts'
import { directoryOf, normalizeTeamPath } from './repo-path.ts'
import { DEFAULT_MANAGED_SCAN_MODEL, MANAGED_SCAN_MODELS } from '../common/managed/scan-models.ts'
import { isScheduleLockfile, lockfileDirectory, parseScheduleInput } from '../common/managed/scan-schedule.ts'
import { CONFIG_PATH, type ManagedSessionInfo, type ServerInfo } from '../common/server-info.ts'
import { bundleCommitHash } from '../common/bundle-commit.js'
import { collectRepos, fetchPublicRepository, installUrl, publicRepositoryName, repositoryInstallation } from './github-app.ts'
import { type TaggedRead, type TaggedStore, keepTaggedReadsIn, withTaggedReadsIn } from './github-requests.ts'
import { SHA, isId, isSha, timeOf } from './github-values.ts'
import { ORGANIZATION_AVATAR, isOrganizationLogin, teamOrganizations } from './team-icons.ts'
import { GithubApiError, refusedRead, upstreamGithub } from './github-errors.ts'
import { STASIS_CONFIG } from './stasis-config.ts'
import { createClient } from '@preventive/upstream/github.js'
import type { ConnectedRepo } from './github-app.ts'
import { canAddAnyPublicRepository, canAddRepositories, passesPublicRepositorySafeguard } from './repository-policy.ts'
import { RepositoryDiscovery } from './repository-discovery.ts'
import { RISK_KEPT_MS, SCAN_READ_KEPT_MS, repositoryRiskLines, sharedRiskCaches } from './repository-risk.ts'
import type { RepositoryRiskLine, ScanProgress } from './repository-risk-lines.ts'
import { riskLinePacker } from '../common/managed/risk-lines.js'
import { keptRepositories } from './repository-risk-kept.ts'
import { type RiskStasisRead, type StasisConfigRow, advisedOf, keptRead, lockfileOf, stasisConfigRow } from './repository-risk-read.ts'
import { type Audit, auditAdvised } from './repository-risk-audit.ts'
import { isNpmLegacy, isYarnBerry } from './locked-packages.ts'
import { WORKFLOWS_DIR } from './repository-actions.ts'
import { githubActionsSource } from './github-actions.ts'
import { type KeptWalk, keptWalk } from './pulse-walk.ts'
import { type RepositoryEntry, createRepositoryBrowser, repositoryTreeFiles, scopedDirectory } from './repository-browser.ts'
import { lru } from './lru.ts'
import { CALLBACK_PATH, LOGIN_PATH, OAuthError, buildLoginRedirect, cacheAvatar, ensureUserAccessToken, handleCallback } from './github-oauth.ts'
import { clearCookie, endSession, readSession, runRequestPresence, sessionIds } from './session.ts'
import { runTimed } from './request-timing.ts'
import { VIEW_AS_PATH, VIEW_ONLY_ERROR, clearViewCookie, endViewSession, runViewing, startViewSession, viewToken } from './view-as.ts'
import type { ActivityContext, ActivityInput } from './activity.ts'
import { acceptsReportMetadata } from './report-response.ts'
import { TeamReportsError, loadTeamAnnotations, loadTeamReportsResponse, recheckTeam, teamFindingIds, teamResponsePart, teamSnapshot, teamSourcePaths, teamWorkspaceFindingIds } from './team-reports.ts'
import { shareTeamWorkspaces } from './team-workspace-cache.ts'
import type { TeamWorkspaceStorage } from './team-workspace-storage.ts'
import { FINDING_CATALOG_PAGE_BYTES, FINDING_CATALOG_PAGE_COUNT, MAX_REPORT_QUERY_BYTES, MAX_REPORT_QUERY_COUNT } from './report-query.ts'
import { lookupFixes, storedFixUrls, workspaceFixUrls } from './github-pulls.ts'
import { countedTeams, keptProgress, keptProgressFor, teamProgress } from './team-progress.ts'
import { lookupIssueLinks } from './github-issue-links.ts'
import { visibleManagedIssues } from './managed-issues.ts'
import { IssueError, MAX_ISSUE_BODY_BYTES, createGithubIssue, parseIssueContext, prepareGithubIssue } from './github-issues.ts'
import { ISSUE_LOGIN_PATH, isIssueOAuthCallback, issueLoginRedirect, issueOAuthCallback } from './github-issue-oauth.ts'
import { LINK_LOGIN_PATH, isLinkOAuthCallback, linkLoginRedirect, linkOAuthCallback } from './github-link-oauth.ts'
import type { ProfileChoice } from './github-links.ts'
import { withAppUsers, withLineUsers } from './github-users.ts'
import { COMMIT_WEEKS, type CommitWeeks, commitWeeks } from './commit-weeks.ts'
import { isBlobId } from './object-storage.ts'
import { BROTLI_JSON, attachmentDisposition, openLines, sendBlob, sendEncoded, sendJson, sendLines, sendPackedJson, writeResponse, writeResponseParts } from './http-response.ts'
import { triageWireEntry } from './triage-response.ts'
import { handlePublicWorkspace } from './public-workspace.ts'
import { serveUserTeamFeed } from './team-feed.ts'
import { teamAppKey, teamAppStates, withWorkspaceSummary } from './team-app.ts'
import { hashToken, randomToken, safeEqual } from './crypto.ts'
import { canDeleteComment, parseCommentBody } from '../common/managed/comments.ts'
import { ManagedMutationError, reportReferenceSnapshot } from './management.ts'
import { confirmedDefaultOffered, readConfirmedOffered, withConfirmedOffered } from './report-opening.ts'
import { BundleBuildError, buildRepositoryBundle, buildRepositoryLockfile, buildScheduledBundle, deferredBuild, parseBundleBuild, withBundleBuildLease } from './bundle-build.ts'
import { type RunScheduledTarget, submitScheduledScans } from './scan-schedule-runner.ts'
import type { ScheduledOutcome, ScheduledTarget } from './scan-schedules.ts'
import { NpmPackageError, type NpmReader, type NpmVersionDocument, type NpmVersionStore, canReadPrivateNpm, npmExecutablePaths, npmFileRows, npmListedVersions, npmPublishTime, npmScopesCount, npmTarballFilename, readNpmPackument, readNpmVersion, readNpmVersions, readTogether } from './npm-packages.ts'
import { loadNpmPackageBody, loadNpmTarball, withNpmFiles } from './npm-loads.ts'
import { type ReadPatch, type RequestedPatch, foundPatch, keptPatch, patchedFiles, readPatch, requestedPatch, withPatchFiles } from './npm-patch.ts'
import { type RepositoryCodeKept, loadRepositoryCodeBody, repositoryCodeFits, repositoryCodeKept } from './repository-code.ts'
import { type ChangesStore, type CommitChanges, type CommitTree, TREES_READ, changesAsked, changesWithin, directoryFiles, repositoryChanges, repositoryTree, scopeFiles } from './repository-changes.ts'
import { COAUTHORS_READ, coauthorsOf } from './commit-coauthors.ts'
import { type AllHeads, HISTORY_GLUED, HISTORY_PAGE, type HistoryCommit, type HistoryPages, MAX_HISTORY_PAGE, allListed, allStarts, historyFrom, historyStarts, openPullHeads,
  repositoryAllHeads, repositoryAllHistory, repositoryHistory, repositoryLastCommit, repositoryRefTips } from './repository-history.ts'
import { type KeptSquash, type KnownMerges, type SquashedPull, type Squashes, squashedPulls } from './repository-squashes.ts'
import { AGENTS_READ_VERSION, type AuthoredCommit, type BranchTip, type BranchTips, COMMITS_CURSOR, type CommitPulls, agentBranches, authoredCommits, latestIssues, namedAgents, pullsReadTo,
  repositoryAgents } from './repository-agents.ts'
import { AGENT_PARTS, type AgentPart, agentCommitsPart, agentPullsPart } from './agent-parts.ts'
import { DEPENDENCIES_LABEL, ISSUES_CURSOR, ISSUES_READ_VERSION, OPEN_PULLS_READ, OPEN_PULLS_SIZES, repositoryIssues, repositoryItem, repositoryLabel, repositoryOpenPulls } from './repository-issues.ts'
import { repositoryPull } from './repository-pull.ts'
import { type DirectoryDependencies, type GithubAsked, type ListedLockfile, type LockfileRead, type LockfileStore, MAX_LOCKED, PULL_DEPENDENCIES_READ, type PullCommits,
  type PullDependencies,
  type PullDependencyStore, type PullRefs, lockfileFormat, pullDependenciesAt, pullKey, pullRefs } from './pull-dependencies.ts'
import { alone, eachOf, inTurns, perOwner, sharedRead } from './queue.ts'
import { isBusy, notBusy } from './repository-risk-assess.ts'
import { lockedAt, lockedIn, lockfilesAt } from './commit-lockfiles.ts'
import { MAX_REQUIRED_REVIEWS, type PublishedReview, type RepoDependencyReview } from './repository-dependency-reviews.ts'
import { EVERY_LOCKFILE, type LockfileScope, heldTo, isStasisConfig, reviewedIn, scopeOf, stasisConfigs } from './lockfile-scope.ts'
import { type StasisDependencyReader, type StasisWant, stasisDependencyReader, stasisDirectory, wantingBeside, withReach } from './stasis-dependencies.ts'
import { type BundledVersion, bundleDependencies, installsBundle } from './bundle-dependency-reviews.ts'
import { type CommentReviews, type ReviewBaselineStore, baselineFor, heldDependencies, reviewedDependencies, reviewedPackages } from './pull-dependency-reviews.ts'
import { formattedPull, withFormatted } from './dependency-review-comments.ts'
import type { ReviewedBase, ReviewedDependencies } from './reviewed-dependencies.ts'
import { commentReviews } from './pull-comment-reviews.ts'
import { PULSE_WEEKS, PULSE_YEAR_VERSION, type PulseNarrowing, type PulseStats, StatsPending, commitStats, defaultHead, periodStats, pulseSince,
  repositoryActivity, repositoryLines,
  repositoryStats, withLines, yearCommits } from './repository-pulse.ts'
import { type AgentMerges, agentCommits, agentMerges, directCommits, sameMerges } from './agent-merges.ts'
import { listedActivity } from './listed-activity.ts'
import { STAMP_READ, besideIssues, repositoryStamp } from './repository-stamp.ts'
import { ISSUES_LIST_READ_VERSION, type IssueList, type Listed, PULLS_READ_VERSION, type PullList, readIssues, readPulls } from './repository-pulls.ts'
import { AGENT_MARKS_READ } from './app-agents.ts'
import { releaseCommits } from './release-commits.ts'
import { bundleFileMeta, computeBundleDiff } from '../common/bundle-compare-diff.js'
import type { DependencyReview, ReviewChange, ReviewContext, ReviewInput, ReviewedTarballs } from './dependency-reviews.ts'
import { MAX_PUBLISHED_REVIEWS, REVIEW_VERDICTS, allowedReviewVerdicts, isReviewableFile, npmReviewVerdictLimit, npmTakenDown } from '../common/dependency-reviews.js'
import { type NpmAdvisoryOptions, keptNpmAdvisories, npmAdvisories, npmCommitTags, npmDownloads, npmGithubStats, npmKnown, npmLatestRepo, npmSocketReport } from './npm-insights.ts'
import { npmProvenance } from './npm-provenance.ts'
import { npmKeptRepositories, npmReadyScanDownload, npmReadyScanDownloads, npmRisk, npmRiskAsKept, npmRiskMalware, npmRiskRemoved } from './npm-risk.ts'
import { NpmRiskError } from '../risk/index.js'
import { type PrettyCache, PrettyError, type PrettyRequest, compared, prettyRequest, prettyText } from './pretty-print.ts'
import { npmCopies } from './pretty-copies.ts'
import { renameDiffOf, renameDiffRequest, renamedPairs } from './rename-diff.ts'
import { runsAsked, typeOnlyFiles } from './type-only.ts'
import { bundlesCompared, comparisonBody, emptySide, npmComparedSide, patchedVersionBody } from './comparison.ts'
import { isNpmPackageName, isNpmPackageSpec, isPatchHash, npmPackageScope } from '../common/managed/npm-packages.js'

const LOGOUT_PATH = '/api/auth/logout'
const REPORT_QUERY_PATH = '/api/reports/query'
const NPM_PACKAGE_PATH = '/api/npm/package'
const NPM_VERSIONS_PATH = '/api/npm/versions'
const NPM_DOWNLOAD_PATH = '/api/npm/download'
const NPM_STATS_PATH = '/api/npm/stats'
const NPM_ADVISORIES_PATH = '/api/npm/advisories'
const NPM_TAGS_PATH = '/api/npm/tags'
const NPM_SOCKET_PATH = '/api/npm/socket'
const NPM_PROVENANCE_PATH = '/api/npm/provenance'
const NPM_PRETTY_PATH = '/api/npm/pretty'
const NPM_RENAME_DIFF_PATH = '/api/npm/rename-diff'
const NPM_TYPE_ONLY_PATH = '/api/npm/type-only'
const NPM_COMPARISON_PATH = '/api/npm/comparison'
const NPM_RISK_PATH = '/api/npm/risk'
const NPM_DELTA_PATH = '/api/npm/delta'
// HTTP statuses for risk's NpmRiskError codes; any other code is npm failing (502).
const NPM_RISK_STATUS: Partial<Record<string, number>> = { 'package-not-found': 404, 'version-not-found': 404, 'package-too-large': 413, 'tarball-conflict': 422 }
// Only server-side (5xx) causes are logged; the reader gets the code alone.
function riskRefusal(err: NpmRiskError): Refusal {
  const status = NPM_RISK_STATUS[err.code] ?? 502
  if (status >= 500) console.error(`managed: npm risk failed (${err.code}):`, err.message)
  return refusal(status, err.code)
}
const NPM_PATHS = [NPM_PACKAGE_PATH, NPM_VERSIONS_PATH, NPM_DOWNLOAD_PATH, NPM_STATS_PATH, NPM_ADVISORIES_PATH, NPM_TAGS_PATH, NPM_SOCKET_PATH, NPM_PROVENANCE_PATH, NPM_PRETTY_PATH,
  NPM_RENAME_DIFF_PATH, NPM_TYPE_ONLY_PATH, NPM_RISK_PATH, NPM_COMPARISON_PATH, NPM_DELTA_PATH]
// The routes taking an `otherVersion`, each with what it may be but a version.
const NPM_OTHER_VERSIONS: Partial<Record<string, readonly string[]>> = {
  [NPM_RENAME_DIFF_PATH]: [], [NPM_TYPE_ONLY_PATH]: ['(empty)'], [NPM_PRETTY_PATH]: [''], [NPM_RISK_PATH]: ['', '(empty)'], [NPM_COMPARISON_PATH]: ['(empty)'], [NPM_DELTA_PATH]: ['(empty)'],
}
// How long an npm response may go unread before its connection is dropped.
const NPM_RESPONSE_IDLE_MS = 60_000
// Aborted once the reader leaves an answer not yet ended.
function readerGone(res: ServerResponse): AbortSignal {
  const controller = new AbortController()
  res.once('close', () => { if (!res.writableEnded) controller.abort() })
  return controller.signal
}
function dropIdle(res: ServerResponse): void { res.setTimeout(NPM_RESPONSE_IDLE_MS, () => res.destroy()) }
function sendBytes(res: ServerResponse, bytes: Buffer, type: Record<string, string> = BROTLI_JSON): void {
  dropIdle(res)
  res.writeHead(200, { ...type, 'content-length': String(bytes.byteLength), 'cache-control': 'private, no-store', 'x-content-type-options': 'nosniff' })
  writeResponse(res, bytes)
}
const MAX_TEAM_NAME = 100
// A view-as covers these and the auth routes. Other paths fall through to a
// combined e2e server, whose own authentication a view never touches.
const MANAGED_DATA_PREFIXES = ['/api/admin', '/api/reports', '/api/bundles', '/api/teams', '/api/avatar', '/api/github', '/api/npm']
const VIEW_PREFIXES = [...MANAGED_DATA_PREFIXES, '/api/auth', '/api/oauth']
const underPrefix = (path: string, prefixes: readonly string[]) => prefixes.some(prefix => path === prefix || path.startsWith(prefix + '/'))

// Counts kept for the catalog to send next time (keptProgress); failing to
// keep them fails nothing.
async function handleTeamProgress({ res, deps, s: { session } }: DataAsked): Promise<void> {
  const snapshot = await deps.db.getUserTeamFeedSnapshot(session.id, Date.now())
  if (!snapshot) { sendJson(res, 401, { error: 'unauthenticated' }); return }
  const teams = countedTeams(snapshot.teams)
  const progress = await teamProgress(deps.db, deps.reportStore, session.id, teams.map(team => team.id))
  try { await deps.db.setTeamProgress(snapshot.user.id, keptProgress(teams, progress)) } catch (error) {
    console.warn('managed: keeping team progress failed:', error)
  }
  sendJson(res, 200, progress)
}

async function handleWorkspaceFixes({ res, deps, cookie, id: teamId, query, s }: DataAsked): Promise<void> {
  const snapshot = await teamSnapshot(deps.db, s.session.id, teamId, query.get('reportId'))
  const ids = [...await teamWorkspaceFindingIds(deps.db, deps.reportStore, snapshot)]
  const manualUrls = storedFixUrls(await deps.db.listTriageFixes(ids))
  const [storedIssues, aliases] = await Promise.all([deps.db.listManagedIssues(ids), deps.db.listRepositoryAliases()])
  const issues = visibleManagedIssues(storedIssues, snapshot, aliases)
  const visibleIds = new Set(issues.map(issue => issue.findingId))
  // A saved issue's duplicate is read with it, as a kept redirect is followed:
  // its status even where only cached metadata can be shown.
  const urls = workspaceFixUrls(manualUrls, issues)
  await recheckTeam(deps.db, s.session.id, snapshot)
  const result = issues.length > 0
    ? await lookupIssueLinks(deps.config, deps.db, snapshot, urls, storedIssues.filter(issue => visibleIds.has(issue.findingId)))
    : { fixes: await lookupFixes(deps.config, deps.db, snapshot, urls), updates: [] }
  // Cold report reads, token refresh and upstream batches can outlive changes
  // to security/links, team grants, publication, sessions or the Fix links.
  const currentUrls = storedFixUrls(await deps.db.listTriageFixes(ids))
  if (await sessionAs('view', res, deps, cookie) == null) return
  await recheckTeam(deps.db, s.session.id, snapshot)
  if (JSON.stringify(currentUrls) !== JSON.stringify(manualUrls)
    || (result.updates.length > 0 && !await deps.db.applyManagedIssueFixes(s.session.id, snapshot, result.updates))) {
    sendJson(res, 404, { error: 'workspace-changed' }); return
  }
  sendJson(res, 200, { fixes: result.fixes })
}

async function handleWorkspaceIssue({ req, res, deps, s, id, query }: DataAsked): Promise<void> {
  const teamId = decodeURIComponent(id)
  if (req.method !== 'GET' && req.method !== 'POST') { send405(res, 'GET, POST'); return }
  if (req.method === 'POST' && !mayMutate(req, res, s)) return
  let body: unknown = Object.fromEntries(query)
  if (req.method === 'POST') {
    try { body = await readSealableJsonBody(req, s.session, MAX_ISSUE_BODY_BYTES) }
    catch { sendJson(res, 400, { error: 'bad-body' }); return }
  }
  const context = parseIssueContext(body)
  const prepared = await prepareGithubIssue(deps.config, deps.db, deps.reportStore, s.session, teamId, context)
  await prepared.recheck()
  if (req.method === 'POST' && prepared.mode === 'api') {
    sendJson(res, 201, await createGithubIssue(prepared, body)); return
  }
  sendJson(res, 200, { mode: prepared.mode, labels: prepared.labels,
    ...(prepared.mode === 'existing' ? { url: prepared.url } : {}),
    ...(prepared.mode === 'pending' ? { repositoryUrl: prepared.repositoryUrl } : {}),
    ...(prepared.mode === 'authorize' || prepared.mode === 'permissions' ? { authorizationPath: prepared.authorizationPath } : {}) })
}

function activity(deps: ManagedHttpDeps, user: StoredUser, kind: ActivityInput['kind'], action: string, context: Pick<ActivityInput, 'repo' | 'reportId' | 'bundleId' | 'report' | 'repoId' | 'repoDirectory'> = {}): Promise<void> {
  return deps.db.recordActivity({ kind, actor: user.login, actorId: user.id, action, ...context }, Date.now())
}

function repositoryName(deps: ManagedHttpDeps, repoId: number | null | undefined): Promise<string | null> {
  return repoId == null ? Promise.resolve(null) : deps.db.getRepoFullName(repoId)
}

// Workspace history is authorized BEFORE filtering, counting, or paging.
// Managers get content activity for their currently accessible team content;
// even the displayed report context must come from those accessible reports.
async function handleHistory({ res, deps, query, s }: DataAsked): Promise<void> {
  const page = Number(query.get('page') ?? 1)
  const limit = Number(query.get('limit') ?? 100)
  const kind = query.get('kind') ?? 'all'
  const search = (query.get('q') ?? '').trim()
  const repo = query.get('repo') ?? ''
  const actor = query.get('actor') ?? ''
  if (!Number.isSafeInteger(page) || page < 1 || !Number.isSafeInteger(limit) || limit < 1 || limit > 100
    || !['all', 'triage', 'review', 'upload', 'visibility', 'access', 'repository', 'delete'].includes(kind) || search.length > 500
    || repo.length > 500 || actor.length > 500) {
    sendJson(res, 400, { error: 'bad-request' }); return
  }
  let contexts: ActivityContext[] | null = null
  if (s.user.role !== 'admin') {
    const findings = new Map<string, ActivityContext>()
    const reports = kind === 'all' || kind === 'triage' ? await deps.db.listActivityReports(s.user.id) : []
    // Every report's record in one read, as visibleFindingIds reads each one's.
    const snapshot = reports.length > 0 ? await deps.db.getReportAccessSnapshot(s.session.id, Date.now(), reports.map(report => report.reportId)) : { reports: [] }
    if (snapshot == null) { sendJson(res, 401, { error: 'unauthenticated' }); return }
    const records = new Map(snapshot.reports.map(record => [record.id, record]))
    for (const report of reports) {
      const record = records.get(report.reportId)
      if (record == null) continue
      for (const finding of await reportFindingIds(deps, record, record.repo.github)) {
        if (!findings.has(finding)) findings.set(finding, { finding, ...report })
      }
    }
    contexts = [...findings.values()]
  }
  sendJson(res, 200, await deps.db.listActivity({ page, limit, kind, query: search, repo, actor, contexts, userId: s.user.id }))
}

export interface ManagedHttpDeps {
  config: ManagedConfig
  db: ManagedDb
  avatarStore: AvatarStore
  reportStore: BlobStore
  bundleStore: BundleStore
  bundleCache?: BundleCache
  reportSourcesCache?: ReportSourcesCache
  prettyCache?: PrettyCache
  // The public npm cache, where risk keeps public packages' assessments (npm-risk.ts).
  npmCacheStorage?: CacheStorage
  // Where the code viewer keeps the default branch's head's directories
  // (repository-code.ts repositoryCodeKept).
  repositoryCodeStorage?: CacheStorage
  // Where a deployment's instances share the team workspaces they build.
  teamWorkspaceStorage?: TeamWorkspaceStorage
  uploadStore?: BlobStore
  originGate: OriginGate
  isShuttingDown: () => boolean
  // Keeps in-flight requests drainable on shutdown.
  track: (p: Promise<unknown>) => void
  // Serverless (Vercel's): keeps the invocation alive for work that goes on
  // past its answer, as a kept read read again behind it does.
  waitUntil?: (p: Promise<unknown>) => void
  // Combined boot delegates unmatched paths to e2e and overrides discovery.
  serveStatic?: (req: IncomingMessage, res: ServerResponse) => boolean
  next?: Handler
  serverInfo?: ServerInfo
  // The reviewed dependencies the host registered, as the server was
  // assembled (reviewed-dependencies.ts).
  reviewedDependencies?: ReviewedDependencies
}

type Handler = (req: IncomingMessage, res: ServerResponse) => void | Promise<void>

// Work going on behind a request's answer: tracked, and on serverless its
// invocation kept alive till it settles.
function trackBehind(deps: ManagedHttpDeps, work: Promise<unknown>): void {
  deps.track(work)
  deps.waitUntil?.(work)
}

function send405(res: ServerResponse, allow: string): void {
  sendJson(res, 405, { error: 'method-not-allowed' }, { allow })
}

function sendRedirect(res: ServerResponse, location: string, setCookie: string | string[]): void {
  res.writeHead(302, { location, 'set-cookie': setCookie, 'cache-control': 'no-store' })
  res.end()
}

function firstHeader(v: string | string[] | undefined): string | null {
  return typeof v === 'string' ? v : v?.[0] ?? null
}

// Others' avatar changes show within minutes; revalidation by ETag answers 304
// when unchanged. A user's own change shows at once (ui/view/github-users.js refreshAvatar).
const USER_AVATAR_CACHE = 'private, max-age=300, stale-while-revalidate=86400'

// `key` is the image chosen for `id`; one not cached falls back to `id`'s own.
async function serveAvatar(req: IncomingMessage, res: ServerResponse, avatarStore: AvatarStore, id: string, key: string): Promise<void> {
  sendAvatar(req, res, await avatarStore.get(key) ?? (key === id ? null : await avatarStore.get(id)), USER_AVATAR_CACHE)
}

function sendAvatar(req: IncomingMessage, res: ServerResponse, avatar: CachedAvatar | null, cacheControl: string): void {
  if (avatar == null) { sendJson(res, 404, { error: 'no-avatar' }); return }
  const etag = `"${createHash('sha256').update(`${avatar.contentType}\0`).update(avatar.bytes).digest('base64url').slice(0, 22)}"`
  const headers = { 'etag': etag, 'cache-control': cacheControl, 'x-content-type-options': 'nosniff' }
  const asked = req.headers['if-none-match']
  if (typeof asked === 'string' && asked.split(',').some(tag => ['*', etag, `W/${etag}`].includes(tag.trim()))) { res.writeHead(304, headers); res.end(); return }
  res.writeHead(200, { ...headers, 'content-type': avatar.contentType, 'content-length': String(avatar.bytes.length) })
  res.end(avatar.bytes)
}

// The only avatars `/api/avatar/app-<id>` and `/api/avatar/user-<id>` serve:
// the agents' (GITHUB_AGENTS), each fetched from GitHub once and kept.
const AGENT_AVATARS: ReadonlySet<string> = new Set(Object.values(GITHUB_AGENTS).flatMap(agent => 'avatar' in agent ? [agent.avatar] : []))
const AGENT_AVATAR = /^(app|user)-([1-9]\d{0,11})$/u
// An agent's mark is a public image no profile change affects.
const AGENT_AVATAR_CACHE = 'private, max-age=86400'

// Replaces the kept avatar; a failure is logged, never thrown.
function keepGithubAvatar(avatarStore: AvatarStore, kind: GithubAvatar, id: number | string): Promise<void> {
  return cacheAvatar(avatarStore, githubAvatarKey(kind, id), githubAvatarUrl(kind, id), globalThis.fetch)
    .catch((err) => { console.warn(`managed: ${kind} ${id} avatar caching failed:`, err) })
}

async function serveGithubAvatar(req: IncomingMessage, res: ServerResponse, avatarStore: AvatarStore, kind: GithubAvatar, id: number | string, cacheControl: string): Promise<void> {
  const key = githubAvatarKey(kind, id)
  sendAvatar(req, res, await avatarStore.get(key) ?? await keepGithubAvatar(avatarStore, kind, id).then(() => avatarStore.get(key)), cacheControl)
}

// The generic path serves only user and linked-account ids (v4 UUIDs), never a
// GitHub account's kept avatar, which only its own path serves.
const USER_AVATAR = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u

const MAX_JSON_BODY_BYTES = 4096

// Throws 'too-large' as soon as the body exceeds `maxBytes`, bounding memory.
async function readBodyBytes(req: IncomingMessage, maxBytes: number): Promise<Buffer> {
  const chunks: Buffer[] = []
  let size = 0
  for await (const chunk of req) {
    const c = chunk as Buffer
    size += c.length
    if (size > maxBytes) { req.destroy(); throw new Error('too-large') }
    chunks.push(c)
  }
  return Buffer.concat(chunks)
}

// Opens a body the browser sealed to this session (common/managed/upload-seal.ts).
// Link reports are never sent in parts. Null once answered 413 or 400.
async function readUploadBody(req: IncomingMessage, res: ServerResponse, deps: ManagedHttpDeps, session: ManagedSession, kind: UploadKind | 'links'): Promise<Buffer | null> {
  try {
    const maxBytes = kind === 'bundles' ? deps.config.maxBundleBytes : deps.config.maxReportBytes
    const sealed = req.headers[UPLOAD_SEAL_HEADER] !== undefined
    const limit = sealed ? maxSealedBytes(maxBytes) : maxBytes
    let bytes
    if (kind === 'links' || req.headers['x-upload-id'] == null) bytes = await readBodyBytes(req, limit)
    else if (deps.uploadStore) {
      bytes = await readUpload(deps.uploadStore, req, session.id, kind, limit, cleanup => { trackBehind(deps, cleanup) })
    }
    else throw new Error('bad-upload')
    return sealed ? await openSessionUpload(session.uploadKey, bytes, maxBytes) : bytes
  } catch (err) {
    const tooLarge = err instanceof Error && err.message === 'too-large'
    sendJson(res, tooLarge ? 413 : 400, { error: tooLarge ? 'too-large' : 'bad-body' })
    return null
  }
}

// A JSON body sealed as uploads are (issue drafts); unsealed ones are still accepted.
async function readSealableJsonBody(req: IncomingMessage, session: ManagedSession, maxBytes: number): Promise<unknown> {
  const sealed = req.headers[UPLOAD_SEAL_HEADER] !== undefined
  const bytes = await readBodyBytes(req, sealed ? maxSealedBytes(maxBytes) : maxBytes)
  return JSON.parse((sealed ? await openSessionUpload(session.uploadKey, bytes, maxBytes) : bytes).toString('utf8') || 'null')
}

// Created on first use. Only this session's server-side private key opens what
// is sealed to it. Any workspace user's: issue drafts, which need only view,
// are sealed too, while each upload route still checks its own role.
async function handleUploadKey({ res, deps, s }: DataAsked): Promise<void> {
  const key = s.session.uploadKey ?? await deps.db.ensureSessionUploadKey(s.session.id, newUploadKey())
  if (!key) { sendJson(res, 401, { error: 'unauthenticated' }); return }
  sendJson(res, 200, { key: uploadPublicKey(key) })
}

async function handleUploadPart({ req, res, deps, cookie, path, s }: DataAsked): Promise<void> {
  const cancel = req.method === 'DELETE'
  if (req.method !== 'POST' && !cancel) { send405(res, 'POST, DELETE'); return }
  if (!mayMutate(req, res, s, 'manage')) return
  if (!deps.uploadStore) { sendJson(res, 404, { error: 'not-found' }); return }
  const match = /^\/api\/admin\/uploads\/(reports|bundles)\/([^/]+)(?:\/(0|[1-9][0-9]*))?$/u.exec(path)
  if (!match || (cancel ? match[3] !== undefined : match[3] === undefined)) { sendJson(res, 400, { error: 'bad-upload' }); return }
  const id = match[2]!, kind = match[1] as UploadKind
  if (cancel) {
    const count = Number(req.headers['x-upload-parts'])
    if (!validUpload(id, count)) { sendJson(res, 400, { error: 'bad-upload' }); return }
    await deleteUpload(deps.uploadStore, s.session.id, kind, id, count)
    sendJson(res, 200, { ok: true }); return
  }
  const index = Number(match[3])
  const maxBytes = kind === 'reports' ? deps.config.maxReportBytes : deps.config.maxBundleBytes
  const discard = async () => {
    if (validUpload(id, index + 1)) {
      await deleteUpload(deps.uploadStore!, s.session.id, kind, id, index + 1).catch(err => console.warn('managed: upload cleanup failed:', err))
    }
  }
  if (!validUploadPart(id, index, maxBytes)) { await discard(); sendJson(res, 400, { error: 'bad-upload' }); return }
  let bytes
  try { bytes = await readBodyBytes(req, Math.min(UPLOAD_CHUNK_BYTES, maxSealedBytes(maxBytes))) }
  catch { await discard(); sendJson(res, 413, { error: 'too-large' }); return }
  if (bytes.length === 0) { await discard(); sendJson(res, 400, { error: 'empty' }); return }
  if (await checkMutation(req, res, deps, cookie, { role: 'manage' }) == null) return
  await putUploadPart(deps.uploadStore, s.session.id, kind, id, index, bytes)
  sendJson(res, 200, { ok: true })
}

// `maxBytes` overrides the small default for the one endpoint whose JSON body
// legitimately grows (triage entry batches).
async function readJsonBody(req: IncomingMessage, maxBytes = MAX_JSON_BODY_BYTES): Promise<unknown> {
  const buf = await readBodyBytes(req, maxBytes)
  return JSON.parse(buf.toString('utf8') || 'null')
}

// A body that is no object (null, `false`, an array…) reads as `{}`. Null once
// answered 400 for an unreadable body.
async function readBodyFields(req: IncomingMessage, res: ServerResponse, maxBytes?: number): Promise<Record<string, unknown> | null> {
  let body: unknown
  try { body = await readJsonBody(req, maxBytes) } catch { sendJson(res, 400, { error: 'bad-body' }); return null }
  return isObject(body) ? body : {}
}

// Null once answered 400 where the body is no object.
async function readBodyObject(req: IncomingMessage, res: ServerResponse, maxBytes?: number): Promise<Record<string, unknown> | null> {
  const body = await readJsonBody(req, maxBytes).catch(() => null)
  if (isObject(body)) return body
  sendJson(res, 400, { error: 'bad-body' })
  return null
}

// Same-origin is enforced by the router; a mutation also needs a session whose
// CSRF token matches X-CSRF-Token. Null once answered 401/403. A view as another
// user writes nothing; `viewing` admits only the endpoints that end it.
async function checkMutation(req: IncomingMessage, res: ServerResponse, deps: ManagedHttpDeps, cookie: string | undefined, { viewing = false, role = 'none' as Role } = {}): Promise<UserSession | null> {
  const s = await sessionAs('none', res, deps, cookie)
  return s && mayMutate(req, res, s, role, viewing) ? s : null
}
function mayMutate(req: IncomingMessage, res: ServerResponse, s: UserSession, role: Role = 'none', viewing = false): boolean {
  const csrf = firstHeader(req.headers['x-csrf-token'])
  if (csrf == null) { sendJson(res, 403, { error: 'csrf-missing' }); return false }
  if (!safeEqual(csrf, s.session.csrfToken)) { sendJson(res, 403, { error: 'csrf-mismatch' }); return false }
  if (s.session.viewer && !viewing) { sendViewOnly(res); return false }
  return requireRole(res, s.user, role)
}

function sendViewOnly(res: ServerResponse): void {
  sendJson(res, 403, { error: VIEW_ONLY_ERROR })
}

// While viewing as another user only reads, ending the view, signing out and
// effect-free POSTs pass. Issue authorization and account linking would act
// on the viewed user's behalf.
function viewAllows(method: string, path: string): boolean {
  if (method === 'GET' || method === 'HEAD') return path !== ISSUE_LOGIN_PATH && path !== LINK_LOGIN_PATH
  return (method === 'DELETE' && path === VIEW_AS_PATH) || (method === 'POST' && (path === LOGOUT_PATH || path === REPORT_QUERY_PATH || TEAM_REVIEW_CHANGES.test(path)))
}
const TEAM_REVIEW_CHANGES = /^\/api\/teams\/([^/]+)\/dependency-reviews\/changed$/u

// Also ends a view opened from the session.
async function handleLogout({ req, res, deps, cookie }: Asked): Promise<void> {
  const s = await checkMutation(req, res, deps, cookie, { viewing: true })
  if (s == null) return
  await endSession(deps.config, deps.db, cookie)
  const cleared = clearCookie(deps.config.sessionCookieName, deps.config.cookieSecure)
  res.writeHead(204, { 'set-cookie': s.session.viewer ? [cleared, clearViewCookie(deps.config)] : cleared, 'cache-control': 'no-store' })
  res.end()
}

async function handleEndView({ req, res, deps, cookie }: Asked): Promise<void> {
  if (await checkMutation(req, res, deps, cookie, { viewing: true }) == null) return
  await endViewSession(deps.config, deps.db, cookie)
  res.writeHead(204, { 'set-cookie': clearViewCookie(deps.config), 'cache-control': 'no-store' })
  res.end()
}

// Opens an admin's read-only view as another user.
async function handleViewAs({ res, deps, s, body }: Posted): Promise<void> {
  const { userId } = body
  if (typeof userId !== 'string') { sendJson(res, 400, { error: 'bad-request' }); return }
  if (userId === s.user.id) { sendJson(res, 400, { error: 'cannot-view-as-self' }); return }
  const target = await deps.db.getUser(userId)
  if (!target) { sendJson(res, 404, { error: 'not-found' }); return }
  // The insert itself rechecks the admin session and role.
  const setCookie = await startViewSession(deps.config, deps.db, s.session, userId, Date.now())
  if (setCookie == null) { sendJson(res, 403, { error: 'forbidden' }); return }
  await activity(deps, s.user, 'access', `viewed as ${target.login}`)
  res.writeHead(204, { 'set-cookie': setCookie, 'cache-control': 'no-store' })
  res.end()
}

// Workspace access is required: the accounts a user links are reserved for them.
async function handleProfile({ res, deps, cookie }: Asked): Promise<void> {
  const s = await sessionAs('view', res, deps, cookie)
  if (s) await sendProfile(res, deps, s.user.id)
}
async function handleSetProfile({ res, deps, s, body }: Posted): Promise<void> {
  const choice = parseProfileChoice(body)
  if (choice == null) { sendJson(res, 400, { error: 'bad-request' }); return }
  await deps.db.setProfileChoice(s.session.id, choice, Date.now())
  await sendProfile(res, deps, s.user.id)
}

async function handleUnlinkAccount({ req, res, deps, cookie, id }: Asked): Promise<void> {
  const s = await checkMutation(req, res, deps, cookie, { role: 'view' })
  if (s == null) return
  const link = await deps.db.unlinkGithubAccount(s.session.id, id, Date.now())
  if (link == null) { sendJson(res, 404, { error: 'no-account' }); return }
  await deps.avatarStore.delete(link.id).catch((err) => { console.warn('managed: linked avatar removal failed:', err) })
  await activity(deps, s.user, 'access', `unlinked GitHub account @${link.login}`)
  await sendProfile(res, deps, s.user.id)
}

async function sendProfile(res: ServerResponse, deps: ManagedHttpDeps, userId: string): Promise<void> {
  const profile = await deps.db.getProfile(userId)
  if (profile == null) { sendJson(res, 401, { error: 'unauthenticated' }); return }
  sendJson(res, 200, { profile })
}

// { name?, avatar? }, each a linked account's id or null; at least one.
function parseProfileChoice(body: unknown): ProfileChoice | null {
  if (!isObject(body)) return null
  const choice: ProfileChoice = {}
  for (const key of ['name', 'avatar'] as const) {
    if (!Object.hasOwn(body, key)) continue
    const value = body[key]
    if (value !== null && (typeof value !== 'string' || !isBlobId(value))) return null
    choice[key] = value
  }
  return Object.keys(choice).length > 0 ? choice : null
}

// Refused for the caller's own id, so an admin can't drop their own admin role.
async function handleSetRole({ res, deps, cookie, s, body }: Posted): Promise<void> {
  const { userId, role } = body
  if (typeof userId !== 'string' || !isRole(role)) { sendJson(res, 400, { error: 'bad-request' }); return }
  if (userId === s.user.id) { sendJson(res, 403, { error: 'cannot-change-own-role' }); return }
  const target = await deps.db.getUser(userId)
  // A caller can hold the body open while their admin access is revoked.
  if (await sessionAs('admin', res, deps, cookie) == null) return
  const ok = await deps.db.setUserRole(userId, role)
  if (!ok) { sendJson(res, 404, { error: 'not-found' }); return }
  if (target?.role !== role) await activity(deps, s.user, 'access', `changed ${target?.login ?? userId}'s role to ${role}`)
  sendJson(res, 200, { ok: true })
}

type UserSession = { session: ManagedSession; user: StoredUser }

// What a route's handler is given: `id` and `part` are its pattern's groups.
interface Asked {
  req: IncomingMessage; res: ServerResponse; deps: ManagedHttpDeps; cookie: string | undefined
  path: string; query: URLSearchParams; id: string; part: string | undefined
}
// `s` is the session a data route's gate read.
type DataAsked = Asked & { s: UserSession }
type Posted = DataAsked & { body: Record<string, unknown> }
type Handle<A> = (asked: A) => Promise<void> | void
// By method, in the order a 405's `allow` names them; a function answers every method itself.
type Route<A> = Handle<A> | Partial<Record<'GET' | 'HEAD' | 'POST' | 'PATCH' | 'DELETE', Handle<A>>>

async function answerRoute<A extends Asked>(route: Route<A>, asked: A): Promise<void> {
  const handle = typeof route === 'function' ? route : route[(asked.req.method ?? 'GET') as keyof typeof route]
  if (handle) await handle(asked)
  else send405(asked.res, Object.keys(route).join(', '))
}

// A mutation of a small JSON body: `s` is its session, `body` its fields.
const posts = (role: Role, handle: Handle<Posted>): Route<Asked & { s?: UserSession }> => ({ POST: async asked => {
  const { req, res, deps, cookie } = asked
  const s = asked.s ?? await sessionAs('none', res, deps, cookie)
  const body = s && mayMutate(req, res, s, role) && await readBodyFields(req, res)
  if (body) await handle({ ...asked, s, body })
} })
// The other handlers for users of at least `role`: of reads, and of mutations.
const readAs = (role: Role, handle: Handle<DataAsked>): Handle<DataAsked> => asked => requireRole(asked.res, asked.s.user, role) ? handle(asked) : undefined
const writeAs = (role: Role, handle: Handle<DataAsked>): Handle<DataAsked> => asked => mayMutate(asked.req, asked.res, asked.s, role) ? handle(asked) : undefined

// `manage` opens the management pages, matching the sidebar's gate. Workspace
// access and repository connections are administered separately from content
// management, as `admin`: managers cannot change their own access via teams.
function requireRole(res: ServerResponse, user: StoredUser, role: Role): boolean {
  if (role === 'none' || roleAtLeast(user.role, role)) return true
  sendJson(res, 403, { error: 'forbidden' })
  return false
}

// A read needs no CSRF token. Null once answered 401/403.
async function sessionAs(role: Role, res: ServerResponse, deps: ManagedHttpDeps, cookie: string | undefined): Promise<UserSession | null> {
  const s = await readSession(deps.config, deps.db, cookie, Date.now())
  if (s == null) { sendJson(res, 401, { error: 'unauthenticated' }); return null }
  return requireRole(res, s.user, role) ? s : null
}

// While an admin views as another user, that user with the admin as `viewer`;
// a view that has ended is cleared, falling back to the own session.
async function currentSession(config: ManagedConfig, db: ManagedDb, cookie: string | undefined): Promise<{ body: ManagedSessionInfo | null; headers: Record<string, string> }> {
  const now = Date.now()
  let s = await readSession(config, db, cookie, now)
  const ended = s == null && viewToken(config, cookie) != null
  if (ended) s = await readSession(config, db, cookie, now, { own: true })
  const reviews = s != null && (await db.listDependencyReviewTeams(s.user.id)).length > 0
  return {
    body: s && {
      user: { id: s.user.id, login: s.user.login, name: s.user.name, role: s.user.role },
      csrfToken: s.session.csrfToken,
      ...(s.session.viewer ? { viewer: s.session.viewer } : {}),
      ...(reviews ? { dependencyReview: true as const } : {}),
    },
    headers: ended ? { 'set-cookie': clearViewCookie(config) } : {},
  }
}

// Names are intentionally absent; the client derives them from ids.
function handleListModels({ res }: DataAsked): void {
  sendJson(res, 200, { models: MANAGED_SCAN_MODELS, defaultModel: DEFAULT_MANAGED_SCAN_MODEL })
}

const listedRepository = (repo: ConnectedRepo, selected: ReadonlySet<number>) => ({
  id: repo.id, fullName: repo.fullName, private: repo.private, visibility: repo.visibility, htmlUrl: repo.htmlUrl,
  installed: repo.installationId != null, selected: selected.has(repo.id),
})

// The potentially large GitHub discovery lists are opt-in (`scope=installed` or
// `scope=public`); each is returned whole for local search and filtering.
async function handleListRepositories(req: IncomingMessage, res: ServerResponse, deps: ManagedHttpDeps, s: UserSession, discovery: RepositoryDiscovery): Promise<void> {
  if ((req.method ?? 'GET') !== 'GET') { send405(res, 'GET'); return }
  if (!requireRole(res, s.user, 'admin')) return
  const url = new URL(req.url ?? '/', 'http://localhost')
  // Older clients send no scope and get the original response shape.
  if ([...url.searchParams.keys()].length === 0) {
    const token = await ensureUserAccessToken(deps.config, deps.db, s.user.id, Date.now())
    const listing = await collectRepos(deps.config, token)
    const selected = new Set((await deps.db.listSelectedRepos()).map((repo) => repo.repoId))
    sendJson(res, 200, {
      installUrl: installUrl(deps.config),
      repositories: listing.repositories.map(repo => listedRepository(repo, selected)),
      tokenMissing: listing.tokenMissing,
    })
    return
  }
  const scope = url.searchParams.get('scope') ?? 'connected'
  if (scope !== 'connected' && scope !== 'installed' && scope !== 'public') { sendJson(res, 400, { error: 'bad-scope' }); return }
  const selectedRows = await deps.db.listSelectedRepos()
  const allRows = scope === 'connected' ? await deps.db.listAllRepos() : []
  const selected = new Set(selectedRows.map((r) => r.repoId))
  let tokenMissing = false
  let repositories
  if (scope === 'connected') {
    const reviews = await deps.db.listRepoDependencyReviews()
    const reviewTeams = await deps.db.listRepoReviewTeams()
    // A hidden team grants nothing, so it is left out.
    const teams = Map.groupBy((await deps.db.listTeams()).filter(team => !team.hidden)
      .flatMap(({ id, name, icon, repos }) => [...new Set(repos.map(link => link.repoId))].map(repoId => ({ repoId, team: { id, name, ...icon ? { icon } : {} } }))), entry => entry.repoId)
    repositories = allRows.map((r) => ({
      id: r.repoId, fullName: r.fullName, private: r.private, htmlUrl: r.htmlUrl,
      installed: r.installationId != null, selected: r.active, active: r.active,
      dependencyReview: reviews.get(r.repoId) ?? { enabled: false, required: 1, since: null, lockfiles: EVERY_LOCKFILE },
      reviewTeams: reviewTeams.get(r.repoId) ?? [],
      teams: (teams.get(r.repoId) ?? []).map(entry => entry.team),
    }))
  } else {
    const showAll = scope === 'installed' && url.searchParams.get('showAll') === 'true'
    const token = showAll ? null : await ensureUserAccessToken(deps.config, deps.db, s.user.id, Date.now())
    let listing
    try {
      listing = await discovery.list(scope, s.user.id, token, showAll, url.searchParams.get('refresh') === 'true')
    } catch (err) {
      if (!(err instanceof GithubApiError)) throw err
      sendJson(res, 502, { error: err.message })
      return
    }
    tokenMissing = listing.tokenMissing
    repositories = listing.repositories.map(repo => listedRepository(repo, selected))
  }
  repositories.sort((a, b) => a.fullName.localeCompare(b.fullName))
  const total = repositories.length
  sendJson(res, 200, {
    installUrl: installUrl(deps.config),
    canAddAnyPublicRepository: canAddAnyPublicRepository(s.user, await deps.db.getUserGithubId(s.user.id)),
    repositories,
    connectedCount: selectedRows.length,
    inactiveCount: allRows.filter((r) => !r.active).length,
    total,
    tokenMissing,
    ...deps.reviewedDependencies ? { reviewedDependencies: true } : {},
  })
}

// Re-lists the caller's reachable repos to verify access (never trust a
// client-supplied id) and capture the read context. A private repo with no
// installation can't be read server-side (409).
async function selectRepository(res: ServerResponse, deps: ManagedHttpDeps, user: StoredUser, repoId: number, cookie: string | undefined): Promise<void> {
  if (!canAddRepositories(user)) { sendJson(res, 403, { error: 'forbidden' }); return }
  const userId = user.id
  const token = await ensureUserAccessToken(deps.config, deps.db, userId, Date.now())
  const { repositories } = await collectRepos(deps.config, token)
  let repo = repositories.find((r) => r.id === repoId)
  // A WHITEHAT addition may not appear in /user/repos. Revalidate the stored
  // canonical name when reactivating it, with the same permission gates.
  if (repo == null && canAddAnyPublicRepository(user, await deps.db.getUserGithubId(userId))) {
    const stored = (await deps.db.listAllRepos()).find(r => r.repoId === repoId)
    if (stored && !stored.private && stored.installationId == null) {
      try { repo = await fetchPublicRepository(stored.fullName) } catch (err) {
        if (!(err instanceof GithubApiError)) throw err
        sendJson(res, err.status, { error: err.message }); return
      }
      if (repo.id !== repoId) { sendJson(res, 409, { error: 'repo-identity-changed' }); return }
    }
  }
  if (repo == null) { sendJson(res, 404, { error: 'repo-not-accessible' }); return }
  // (0) Installed or explicitly public. For (3a), an admin may choose any App
  // installation; for (3b), /user/repos is the public involvement evidence.
  if (repo.installationId == null) {
    if (repo.private || repo.visibility !== 'public') { sendJson(res, 409, { error: 'repo-not-readable' }); return }
    if (!passesPublicRepositorySafeguard(await deps.db.getUserGithubId(userId), repositories.some(r => r.id === repoId))) {
      sendJson(res, 403, { error: 'forbidden' }); return
    }
  }
  if (await sessionAs('admin', res, deps, cookie) == null) return
  await connectRepository(res, deps, user, repo)
}

async function connectRepository(res: ServerResponse, deps: ManagedHttpDeps, user: StoredUser, repo: ConnectedRepo): Promise<void> {
  const alreadySelected = (await deps.db.listSelectedRepos()).some(row => row.repoId === repo.id)
  await deps.db.selectRepo({
    repoId: repo.id, fullName: repo.fullName, private: repo.private,
    installationId: repo.installationId, defaultBranch: repo.defaultBranch,
    htmlUrl: repo.htmlUrl, addedBy: user.id,
  }, Date.now())
  if (!alreadySelected) await activity(deps, user, 'repository', 'connected a repository', { repo: repo.fullName })
  sendJson(res, 200, { ok: true, selected: true })
}

// Separate from ordinary discovery: WHITEHAT bypasses only public involvement.
// Authentication, server admin permission, origin and CSRF remain mandatory.
async function handleAddPublicRepository({ req, res, deps, cookie, s }: DataAsked): Promise<void> {
  if (!canAddAnyPublicRepository(s.user, await deps.db.getUserGithubId(s.user.id))) { sendJson(res, 403, { error: 'forbidden' }); return }
  const body = await readBodyFields(req, res)
  if (!body) return
  const fullName = publicRepositoryName(body['repository'])
  if (fullName == null) { sendJson(res, 400, { error: 'bad-repository' }); return }
  let repo
  try { repo = await fetchPublicRepository(fullName) } catch (err) {
    if (!(err instanceof GithubApiError)) throw err
    sendJson(res, err.status, { error: err.message }); return
  }
  // A GitHub lookup can outlive a role change or logout.
  if (await sessionAs('admin', res, deps, cookie) == null) return
  // Only public access was verified. Keep its null installation context rather
  // than restoring a stored App installation that may no longer cover this repo.
  await connectRepository(res, deps, s.user, repo)
}

// Associate an existing connection with this App without changing its active
// state, ownership, team grants, or stored data. GitHub grants remain separate
// from the per-user checks required for browsing source.
async function handleConnectRepositoryApp({ res, deps, cookie, s, body }: Posted): Promise<void> {
  const { repoId } = body
  if (!isId(repoId)) { sendJson(res, 400, { error: 'bad-request' }); return }
  const repo = (await deps.db.listAllRepos()).find(row => row.repoId === repoId)
  if (repo == null) { sendJson(res, 404, { error: 'repo-not-connected' }); return }
  if (repo.installationId != null) { sendJson(res, 200, { connected: true }); return }
  let installationId
  try { installationId = await repositoryInstallation(deps.config, repo.repoId, repo.fullName) } catch (err) {
    if (!(err instanceof GithubApiError)) throw err
    // These credentials belong to the server App, not the user's session.
    sendJson(res, err.status === 401 ? 502 : err.status, { error: err.message }); return
  }
  if (await sessionAs('admin', res, deps, cookie) == null) return
  if (installationId == null) {
    const current = (await deps.db.listAllRepos()).find(row => row.repoId === repoId)
    if (current == null || current.fullName !== repo.fullName || current.addedAt !== repo.addedAt || current.installationId != null) {
      sendJson(res, 409, { error: 'repo-connection-changed' }); return
    }
    const url = installUrl(deps.config)
    if (url == null) { sendJson(res, 503, { error: 'github-app-not-configured' }); return }
    sendJson(res, 200, { connected: false, installUrl: url }); return
  }
  if (!await deps.db.connectRepoInstallation(repo, installationId, s.session.id, Date.now())) {
    sendJson(res, 409, { error: 'repo-connection-changed' }); return
  }
  await activity(deps, s.user, 'repository', 'connected GitHub App access', { repo: repo.fullName })
  sendJson(res, 200, { connected: true })
}

// Deactivating keeps a repo's reports, bundles and metadata, but drops the code
// the code viewer kept of it, which no one reads meanwhile.
async function handleSelectRepository({ res, deps, cookie, s, body }: Posted): Promise<void> {
  const { repoId, selected } = body
  if (typeof repoId !== 'number' || !Number.isSafeInteger(repoId) || typeof selected !== 'boolean') {
    sendJson(res, 400, { error: 'bad-request' }); return
  }
  if (!selected) {
    const repo = (await deps.db.listSelectedRepos()).find(row => row.repoId === repoId)
    if (await sessionAs('admin', res, deps, cookie) == null) return
    await deps.db.deactivateRepo(repoId)
    await removeKeptCode(deps, repoId)
    if (repo) await activity(deps, s.user, 'repository', 'deactivated a repository', { repo: repo.fullName })
    sendJson(res, 200, { ok: true, selected: false }); return
  }
  await selectRepository(res, deps, s.user, repoId, cookie)
}

// Registered reviewed dependencies replace `since`: sending one is then refused
// and the stored one is kept as it is.
async function handleRepositoryDependencyReview({ res, deps, cookie, s, body }: Posted): Promise<void> {
  const { repoId, enabled, required } = body
  const since = body['since'] ?? null
  // Kept as they are where none is sent.
  const lockfiles = body['lockfiles'] === undefined ? undefined : scopeOf(body['lockfiles'])
  if (typeof repoId !== 'number' || !Number.isSafeInteger(repoId) || typeof enabled !== 'boolean'
    || typeof required !== 'number' || !Number.isSafeInteger(required) || required < 1 || required > MAX_REQUIRED_REVIEWS
    || (since !== null && !isSha(since)) || lockfiles === null) {
    sendJson(res, 400, { error: 'bad-request' }); return
  }
  if (since !== null && deps.reviewedDependencies) { sendJson(res, 400, { error: 'since-unsupported' }); return }
  const fullName = await deps.db.getRepoFullName(repoId)
  // A caller can hold the body open while their admin access is revoked.
  if (await sessionAs('admin', res, deps, cookie) == null) return
  const setting = fullName === null ? null : await deps.db.setRepoDependencyReview(repoId, { enabled, required, ...deps.reviewedDependencies ? {} : { since },
    ...lockfiles ? { lockfiles } : {} })
  if (fullName === null || !setting) { sendJson(res, 404, { error: 'no-repository' }); return }
  await activity(deps, s.user, 'repository', enabled ? 'enabled dependency review' : 'disabled dependency review', { repo: fullName })
  sendJson(res, 200, { ok: true, dependencyReview: setting })
}

async function repositoryFindingIds(deps: ManagedHttpDeps, reports: { id: string, filename: string }[]): Promise<Set<string>> {
  const ids = new Set<string>()
  for (const report of reports) {
    const bytes = await deps.reportStore.get(report.id)
    if (bytes == null) throw new Error(`Cannot establish repository triage overlap: report ${report.id} is unavailable`)
    const parsed = await loadManagedFindings(bytes.toString('utf8'), report.filename)
    if (parsed == null) throw new Error(`Cannot establish repository triage overlap: report ${report.id} is unreadable`)
    for (const finding of parsed.findings) {
      const id = (finding as { id?: unknown })?.id
      if (typeof id === 'string' && id !== '') ids.add(id)
    }
  }
  return ids
}

async function repositoryImpact(deps: ManagedHttpDeps, repoId: number) {
  const allReports = await deps.db.listReports()
  const reports = allReports.filter((report) => report.repoId === repoId)
  const bundles = await deps.db.listBundlesForRepo(repoId)
  const triageIds = await repositoryExclusiveTriageIds(deps, allReports, repoId)
  return {
    reports: reports.map((report) => ({ id: report.id, filename: report.filename, repoDirectory: report.repoDirectory })),
    bundles,
    triageCount: triageIds.length,
  }
}

async function repositoryExclusiveTriageIds(deps: ManagedHttpDeps, reports: { id: string, filename: string, repoId: number | null }[], repoId: number, annotationsOnly = true): Promise<string[]> {
  const targetIds = await repositoryFindingIds(deps, reports.filter(report => report.repoId === repoId))
  const triage = annotationsOnly ? await deps.db.listTriage([...targetIds]) : []
  const commentIds = annotationsOnly ? await deps.db.listCommentedFindingIds([...targetIds]) : []
  // Removal includes every exclusive finding, including annotations created
  // during the blob scan; impact only needs the currently annotated subset.
  const annotatedIds = annotationsOnly ? new Set([...triage.map(entry => entry.findingId), ...commentIds]) : targetIds
  if (annotatedIds.size === 0) return []
  // TODO(managed): index finding IDs per report at upload time, so overlap
  // checks need not fetch and parse every other report blob.
  const otherIds = await repositoryFindingIds(deps, reports.filter(report => report.repoId !== repoId))
  return [...annotatedIds].filter((id) => !otherIds.has(id))
}

// What a permanent removal would destroy; separate from the repository list so
// the list stays cheap even with many reports.
async function handleRepositoryImpact({ res, deps, query }: DataAsked): Promise<void> {
  const repoId = Number(query.get('repoId'))
  if (!Number.isSafeInteger(repoId)) { sendJson(res, 400, { error: 'bad-repo' }); return }
  const fullName = await deps.db.getRepoFullName(repoId)
  if (fullName === null) { sendJson(res, 404, { error: 'no-repo' }); return }
  sendJson(res, 200, { repoId, fullName, ...await repositoryImpact(deps, repoId) })
}

// The exact name and acknowledgement are checked here too; the UI's dialog is
// a usability guard, not the policy.
async function handleRemoveRepository({ res, deps, s, body }: Posted): Promise<void> {
  const { repoId, fullName, acknowledge, deleteTriage } = body
  if (typeof repoId !== 'number' || !Number.isSafeInteger(repoId) || typeof fullName !== 'string' || acknowledge !== true || typeof deleteTriage !== 'boolean') {
    sendJson(res, 400, { error: 'confirmation-required' }); return
  }
  const repo = (await deps.db.listAllRepos()).find((candidate) => candidate.repoId === repoId)
  if (repo == null) { sendJson(res, 404, { error: 'no-repo' }); return }
  if (repo.fullName !== fullName) { sendJson(res, 400, { error: 'repo-name-mismatch' }); return }
  const allReports = deleteTriage ? await deps.db.listReports() : []
  const triageIds = deleteTriage ? await repositoryExclusiveTriageIds(deps, allReports, repoId, false) : []
  const { reports, bundles, deletedReports, deletedBundles, deletedTriage } = await deps.db.removeRepository(s.session.id, repo,
    deleteTriage ? { reports: reportReferenceSnapshot(allReports), ids: triageIds } : null)
  // Remove metadata first so a blob-store failure leaves an orphaned blob for
  // later cleanup, rather than a live row pointing at missing report data.
  for (const report of reports) {
    await deps.reportSourcesCache?.deleteReport(report).catch((err) => { console.warn('managed: report sources delete failed:', err) })
    await deps.reportStore.delete(report.id).catch(() => {})
  }
  for (const bundle of bundles) {
    // Best-effort derivative cleanup follows the committed metadata removal.
    await deps.bundleCache?.delete(bundle.id).catch((err) => { console.warn('managed: bundle cache delete failed:', err) })
    await deps.reportSourcesCache?.deleteBundle(bundle.id).catch((err) => { console.warn('managed: report sources delete failed:', err) })
    await deps.bundleStore.delete(bundle.id).catch(() => {})
  }
  await removeKeptCode(deps, repo.repoId)
  sendJson(res, 200, { ok: true, deletedReports, deletedBundles, deletedTriage })
}

// Best effort, like a bundle's derivatives: a failure is only logged.
async function removeKeptCode(deps: ManagedHttpDeps, repoId: number): Promise<void> {
  await repositoryCodeKeptOf(deps)?.remove(repoId).catch((err: unknown) => { console.warn('managed: kept repository code delete failed:', err) })
}

// The name is only for display, Content-Disposition and format detection (the
// bytes are keyed by a server uuid), so the cap keeps the extension the report
// reader needs.
function sanitizeFilename(raw: string | null, fallback: string): string {
  if (raw == null || raw === '') return fallback
  let decoded = raw
  try { decoded = decodeURIComponent(raw) } catch { /* kept as sent */ }
  // Build the cleaned name char-by-char: drop control chars, fold path
  // separators to '_' (avoids a control-character regex).
  let cleaned = ''
  for (const ch of decoded) {
    const code = ch.codePointAt(0) ?? 0
    if (code < 0x20 || code === 0x7f) continue
    cleaned += ch === '/' || ch === '\\' ? '_' : ch
  }
  cleaned = cleaned.trim()
  if (cleaned.length <= 200) return cleaned || fallback
  const dot = cleaned.lastIndexOf('.')
  const suffix = dot > 0 ? cleaned.slice(dot) : ''
  // An extension that alone exceeds the cap cannot fit; ordinary extensions
  // (including case-sensitive display names such as .CSV) remain unchanged.
  const extension = suffix.length < 200 ? suffix : ''
  return cleaned.slice(0, 200 - extension.length) + extension
}

// For the upload UI's repo picker.
function selectableRepos(repos: { repoId: number; fullName: string }[]): { repoId: number; fullName: string }[] {
  return repos.map((r) => ({ repoId: r.repoId, fullName: r.fullName }))
}

// The optional X-Repo-Id header must name a selected repo, so the FK can't
// dangle; a bad one is answered 400 (`ok: false`).
async function resolveUploadRepoId(req: IncomingMessage, res: ServerResponse, deps: ManagedHttpDeps): Promise<{ ok: true; repoId: number | null } | { ok: false }> {
  const raw = firstHeader(req.headers['x-repo-id'])
  if (raw == null || raw === '') return { ok: true, repoId: null }
  const n = Number(raw)
  if (!Number.isSafeInteger(n)) { sendJson(res, 400, { error: 'bad-repo' }); return { ok: false } }
  const selected = await deps.db.listSelectedRepos()
  if (!selected.some((r) => r.repoId === n)) { sendJson(res, 400, { error: 'repo-not-selected' }); return { ok: false } }
  return { ok: true, repoId: n }
}

// A null repoId detaches; the directory is relative to the repository root.
async function handleSetReportRepo({ res, deps, s, body }: Posted): Promise<void> {
  const { reportId } = body
  const repoId = body['repoId'] ?? null
  const directory = body['directory'] ?? ''
  if (typeof reportId !== 'string') { sendJson(res, 400, { error: 'bad-request' }); return }
  if (repoId !== null && (typeof repoId !== 'number' || !Number.isSafeInteger(repoId))) { sendJson(res, 400, { error: 'bad-repo' }); return }
  const normalized = normalizeTeamPath(directory)
  if (!normalized.ok) { sendJson(res, 400, { error: 'bad-directory' }); return }
  const { report, user } = await deps.db.mutateReport(s.session.id, reportId, { type: 'repo', repoId, directory: normalized.path ?? '' })
  if (report.repoId !== repoId || report.repoDirectory !== (repoId == null ? '' : normalized.path ?? '')) {
    await activity(deps, user, 'repository', repoId == null ? 'detached a report from its repository' : `assigned a report to repository path ${normalized.path || '/'}`, { reportId, report: report.filename, repo: await repositoryName(deps, repoId ?? report.repoId) })
  }
  sendJson(res, 200, { ok: true, repoId, repoDirectory: normalized.path ?? '' })
}

// New reports start hidden so an admin can inspect the parsed metadata first.
async function handleSetReportVisible({ res, deps, s, body }: Posted): Promise<void> {
  const { reportId, visible } = body
  if (typeof reportId !== 'string' || typeof visible !== 'boolean') { sendJson(res, 400, { error: 'bad-request' }); return }
  const { report, user } = await deps.db.mutateReport(s.session.id, reportId, { type: 'visibility', visible })
  if (report.visible !== visible) await activity(deps, user, 'visibility', visible ? 'published a report' : 'hid a report', { reportId, report: report.filename, repo: await repositoryName(deps, report.repoId) })
  sendJson(res, 200, { ok: true, visible })
}

// Opening on Confirmed is allowed only where the report offers it (409
// `not-offered`); one not yet read for that is read first (503 when its bytes
// can't be). Switching it off is always allowed.
async function handleSetReportOpening({ res, deps, s, body }: Posted): Promise<void> {
  const { reportId, confirmedDefault } = body
  if (typeof reportId !== 'string' || typeof confirmedDefault !== 'boolean') { sendJson(res, 400, { error: 'bad-request' }); return }
  if (confirmedDefault) {
    // The mutation checks access again as it writes; this read only for one
    // the manager may read, so it tells nothing of any other.
    const stored = await canViewReport(deps, s.user, reportId) ? await deps.db.getReport(reportId) : null
    if (stored?.confirmedOffered === null && await readConfirmedOffered(deps.db, deps.reportStore, stored) === null) { sendJson(res, 503, { error: 'unavailable' }); return }
  }
  const { report, user } = await deps.db.mutateReport(s.session.id, reportId, { type: 'opening', confirmedDefault })
  if (report.confirmedDefault !== confirmedDefault) {
    await activity(deps, user, 'visibility', confirmedDefault ? 'set a report to open on Confirmed' : 'set a report to open on its detected outcome', { reportId, report: report.filename, repo: await repositoryName(deps, report.repoId) })
  }
  sendJson(res, 200, { ok: true, confirmedDefault })
}

async function handleSetBundleVisible({ res, deps, s, body }: Posted): Promise<void> {
  const { bundleId, visible } = body
  if (typeof bundleId !== 'string' || typeof visible !== 'boolean') { sendJson(res, 400, { error: 'bad-request' }); return }
  const { bundle, user } = await deps.db.mutateBundle(s.session.id, bundleId, { type: 'visibility', visible })
  if (bundle.visible !== visible) await activity(deps, user, 'visibility', visible ? 'published a bundle' : 'hid a bundle', { bundleId, report: bundle.filename, repo: await repositoryName(deps, bundle.repoId) })
  sendJson(res, 200, { ok: true, visible })
}

async function handleSetBundleRepo({ res, deps, s, body }: Posted): Promise<void> {
  const { bundleId } = body
  const repoId = body['repoId'] ?? null
  const normalized = normalizeTeamPath(body['directory'] ?? '')
  if (!normalized.ok) { sendJson(res, 400, { error: 'bad-directory' }); return }
  const directory = repoId == null ? '' : normalized.path ?? ''
  if (typeof bundleId !== 'string') { sendJson(res, 400, { error: 'bad-request' }); return }
  if (repoId !== null && (typeof repoId !== 'number' || !Number.isSafeInteger(repoId))) { sendJson(res, 400, { error: 'bad-repo' }); return }
  const { bundle, user } = await deps.db.mutateBundle(s.session.id, bundleId, { type: 'repo', repoId, directory })
  if (bundle.repoId !== repoId || bundle.repoDirectory !== directory) await activity(deps, user, 'repository', repoId == null ? 'detached a bundle from its repository' : `assigned a bundle to repository path ${directory || '/'}`, { bundleId, report: bundle.filename, repo: await repositoryName(deps, repoId ?? bundle.repoId) })
  sendJson(res, 200, { ok: true, repoId, repoDirectory: directory })
}

// Reports uploaded before their opening was read are read for it as they list,
// a bounded share each time (report-opening.ts).
async function handleListReports({ res, deps, s: { session } }: DataAsked): Promise<void> {
  const catalog = await deps.db.getReportCatalog(session.id, Date.now())
  sendJson(res, 200, {
    ...catalog,
    reports: await withConfirmedOffered(deps.db, deps.reportStore, catalog.reports),
    maxBytes: deps.config.maxReportBytes,
  })
}

// The first declared integrity with a stored bundle wins. With none stored yet,
// the first declared one is kept so a later upload of it re-links.
async function resolveReportBundle(deps: ManagedHttpDeps, user: StoredUser, json: unknown): Promise<{ bundleId: string | null; integrity: string | null }> {
  const hashes = reportBundleHashes(json)
  for (const h of hashes) {
    const b = await deps.db.getBundleByIntegrity(h)
    if (b != null && await canAccessBundle(deps, user, b.id)) return { bundleId: b.id, integrity: h }
  }
  return { bundleId: null, integrity: hashes[0] ?? null }
}

async function sendUploadedReport(req: IncomingMessage, res: ServerResponse, deps: ManagedHttpDeps, cookie: string | undefined, report: ReportRecord, deduped: boolean): Promise<void> {
  const current = await checkMutation(req, res, deps, cookie, { role: 'manage' })
  if (!current) return
  // Uploading known bytes cannot reveal another team's report or its source
  // bundle. The stored location/ownership wins over the upload headers.
  if (!(await canViewReport(deps, current.user, report.id))) { sendJson(res, 409, { error: 'report-conflict' }); return }
  const bundleId = report.bundleId != null && await canAccessBundle(deps, current.user, report.bundleId) ? report.bundleId : null
  const { id, slug, filename, byteSize, sha256, repoId, repoDirectory, repoEmbedded, analyzer, visible } = report
  sendJson(res, deduped ? 200 : 201, { id, slug, filename, byteSize, sha256, repoId, repoDirectory, repoEmbedded, analyzer, visible, bundleId, ...(deduped ? { deduped: true } : {}) })
}

// An upload and the session read again after it; null once answered.
async function uploadedBytes({ req, res, deps, cookie, s: { session } }: DataAsked, kind: 'reports' | 'bundles'): Promise<{ bytes: Buffer; s: UserSession } | null> {
  const bytes = await readUploadBody(req, res, deps, session, kind)
  // Shared storage reads may outlast a session or role change.
  const s = bytes && await checkMutation(req, res, deps, cookie, { role: 'manage' })
  if (!bytes || !s) return null
  if (bytes.length > 0) return { bytes, s }
  sendJson(res, 400, { error: 'empty' })
  return null
}

// The repository comes from the report's header, else the X-Repo-* headers, else
// the repository its findings name within the uploader's access. Bytes are written
// before the row; an orphan blob is dropped only once the insert surely failed.
async function handleUploadReport(asked: DataAsked): Promise<void> {
  const uploaded = await uploadedBytes(asked, 'reports')
  if (!uploaded) return
  const { req, res, deps, cookie } = asked, { bytes, s } = uploaded
  const filename = sanitizeFilename(firstHeader(req.headers['x-report-filename']), 'report.json')
  const parsed = readManagedReport(bytes.toString('utf8'), filename)
  if (parsed.data == null) {
    sendJson(res, 400, { error: 'invalid-report', reason: parsed.reason ?? 'Unrecognized report format' })
    return
  }
  if (parsed.format === 'links' || parsed.data.source === 'links') {
    const result = await deps.db.importLinkReport(s.session.id, filename, bytes.toString('utf8'))
    sendJson(res, result.reused ? 200 : 201, { ...result.report, kind: 'links', deduped: result.reused })
    return
  }
  const repoGithub = reportRepoGithub(parsed.data)
  // The browser splits these documents before upload. Enforce that boundary
  // for direct API clients too: one stored record has only one repo's ACL.
  if (parsed.format === 'markdown-generic' && repoGithub == null) {
    sendJson(res, 400, { error: 'invalid-report', reason: 'Multi-product Markdown must be split into one report per product before upload.' })
    return
  }
  const repoEmbedded = repoGithub != null
  const rawHeaderDirectory = firstHeader(req.headers['x-repo-directory']) ?? ''
  let headerDirectory = rawHeaderDirectory
  try { headerDirectory = decodeURIComponent(rawHeaderDirectory) } catch { sendJson(res, 400, { error: 'bad-directory' }); return }
  // Validate the raw header, not repoDirectory()'s display/link normalization,
  // which trims characters and turns invalid paths into the repository root.
  const requestedDirectory = repoEmbedded ? parsed.data?.repo?.directory : headerDirectory
  const normalizedDirectory = normalizeTeamPath(requestedDirectory)
  if (!normalizedDirectory.ok) { sendJson(res, 400, { error: 'bad-directory' }); return }
  let directory = normalizedDirectory.path ?? ''
  const analyzer = typeof parsed.data.source === 'string' ? parsed.data.source : null
  const sha256 = createHash('sha256').update(bytes).digest('base64url')
  // Reuploads retain their stored location, including after an alias changes.
  const existing = await deps.db.getReportByHash(sha256, analyzer)
  let repoId: number | null = null
  if (repoGithub != null) {
    const location = existing ? { repoId: existing.repoId, directory: existing.repoDirectory }
      : await deps.db.getRepositoryImportLocation(repoGithub, directory)
    repoId = location.repoId; directory = location.directory
    if (!existing && repoId == null) { sendJson(res, 400, { error: 'repo-not-connected', repo: repoGithub }); return }
  }
  if (repoGithub == null) {
    const legacyRepo = await resolveUploadRepoId(req, res, deps)
    if (!legacyRepo.ok) return
    repoId = legacyRepo.repoId
    // X-Repo-Directory still overrides the suggested directory.
    if (repoId == null && !existing) {
      const suggestion = await suggestReportLocation(deps, s.user, parsed.data)
      if (suggestion?.repoId != null) {
        const inferred = req.headers['x-repo-directory'] == null ? suggestion.directory ?? '' : directory
        if (s.user.role === 'admin' || await deps.db.userCanReadRepoPath(s.user.id, suggestion.repoId, inferred)) {
          repoId = suggestion.repoId
          directory = inferred
        }
      }
    }
  }
  if (repoId != null && s.user.role !== 'admin' && !(await deps.db.userCanReadRepoPath(s.user.id, repoId, directory))) { sendJson(res, 403, { error: 'repo-forbidden' }); return }
  if (existing) { await sendUploadedReport(req, res, deps, cookie, existing, true); return }
  const id = randomUUID()
  const contentType = (firstHeader(req.headers['content-type']) ?? '').split(';', 1)[0]!.trim() || 'application/json'
  // A JSON report's parse is reused rather than parsed again for its hashes.
  const { bundleId, integrity } = await resolveReportBundle(deps, s.user, parsed.format === 'json' ? parsed.data : null)
  // Last, as it backfills the parse's finding IDs.
  const confirmedOffered = await confirmedDefaultOffered(filename, parsed.data)
  const dataKey = await deps.reportStore.put(id, bytes)
  let report: ReportRecord
  try {
    report = await deps.db.insertOrReuseReport({
      id, filename, contentType, byteSize: bytes.length, sha256, dataKey,
      uploadedBy: s.user.id, uploadedByLogin: s.user.login, repoId,
      repoDirectory: directory, repoEmbedded, analyzer, visible: false, bundleId, bundleIntegrity: integrity, confirmedOffered,
    }, Date.now(), s.session.id)
  } catch (err) {
    // A successful COMMIT can lose its acknowledgement. Never delete a file
    // until a writer-locked read confirms that this candidate did not commit.
    let committed: ReportRecord | null
    try { committed = await deps.db.resolveReportUpload(id) }
    catch (lookup) { throw new AggregateError([err, lookup], 'Report upload reconciliation failed', { cause: lookup }) }
    if (committed) report = committed
    else { await deps.reportStore.delete(id).catch(() => {}); throw err }
  }
  if (report.id !== id) await deps.reportStore.delete(id).catch(() => {})
  await sendUploadedReport(req, res, deps, cookie, report, report.id !== id)
}

// The recorded content-type is uploader-supplied, so the response is a `nosniff`
// attachment: never rendered inline against the app origin. 503 when the row
// exists but the bytes don't.
async function handleGetReport({ res, deps, cookie, id, s }: DataAsked): Promise<void> {
  if (!(await canViewReport(deps, s.user, id))) { sendJson(res, 404, { error: 'no-report' }); return }
  const rec = await deps.db.getReport(id)
  if (rec == null) { sendJson(res, 404, { error: 'no-report' }); return }
  const bytes = await deps.reportStore.get(id)
  if (bytes == null) { sendJson(res, 503, { error: 'unavailable' }); return }
  const current = await readSession(deps.config, deps.db, cookie, Date.now())
  if (!current || !roleAtLeast(current.user.role, 'manage') || !(await canViewReport(deps, current.user, id))) { sendJson(res, 404, { error: 'no-report' }); return }
  res.writeHead(200, {
    'content-type': rec.contentType,
    'content-length': String(bytes.length),
    'content-disposition': attachmentDisposition(rec.filename),
    'x-content-type-options': 'nosniff',
    'cache-control': 'no-store',
  })
  writeResponse(res, bytes)
}

// Drops the row, then best-effort the bytes.
async function handleDeleteReport({ res, deps, id, s }: DataAsked): Promise<void> {
  const { report, user } = await deps.db.mutateReport(s.session.id, id, { type: 'delete' })
  await deps.reportSourcesCache?.deleteReport(report).catch((err) => { console.warn('managed: report sources delete failed:', err) })
  await deps.reportStore.delete(id).catch((err) => { console.warn('managed: report bytes delete failed:', err) })
  await activity(deps, user, 'delete', 'deleted a report', { repoId: report.repoId, repoDirectory: report.repoDirectory, reportId: id, report: report.filename, repo: await repositoryName(deps, report.repoId) })
  sendJson(res, 200, { ok: true })
}

// Apply the same access rule to inventory, cached derivatives, raw downloads
// and mutations. Ownership is a manager exception; lower roles require teams.
async function canAccessBundle(deps: ManagedHttpDeps, user: StoredUser, id: string): Promise<boolean> {
  if (!roleAtLeast(user.role, 'view')) return false
  const rec = await deps.db.getBundle(id)
  if (!rec) return false
  if (user.role === 'admin') return true
  if (user.role === 'manage') return deps.db.userCanReadBundle(user.id, id)
  return rec.visible && rec.repoId !== null && deps.db.userCanReadRepoPath(user.id, rec.repoId, rec.repoDirectory)
}

async function repositoryBrowserUser(deps: ManagedHttpDeps, userId: string) {
  const [githubUserId, token] = await Promise.all([
    deps.db.getUserGithubId(userId), ensureUserAccessToken(deps.config, deps.db, userId, Date.now()),
  ])
  return { githubUserId, token }
}

// With the user's own GitHub access. A repository GitHub renamed or transferred
// since it was connected is renamed as it is read (renameRepository).
function repositoryBrowser(deps: ManagedHttpDeps, user: Awaited<ReturnType<typeof repositoryBrowserUser>>) {
  return createRepositoryBrowser(deps.config, user, undefined, async (repo, from, redirected) => { await deps.db.renameRepository(repo, from, redirected) })
}

async function repositoryReader(deps: ManagedHttpDeps, userId: string, repo: SelectedRepo) {
  return repositoryBrowser(deps, await repositoryBrowserUser(deps, userId)).reader(repo)
}

// After a catalog response: read the commit details it lacked with this
// user's repository access, for the next catalog to send.
async function backfillCatalogCommits(deps: ManagedHttpDeps, userId: string, missing: readonly CatalogCommit[]): Promise<void> {
  let browser: ReturnType<typeof createRepositoryBrowser> | undefined
  let repos: ReturnType<ManagedDb['listAllRepos']> | undefined
  await backfillBundleCommits(deps.db, userId, missing, async repoId => {
    // Read once for the repositories the backfill reaches, not once each.
    const repo = (await (repos ??= deps.db.listAllRepos())).find(item => item.repoId === repoId)
    if (!repo) return null
    browser ??= repositoryBrowser(deps, await repositoryBrowserUser(deps, userId))
    return browser.reader(repo)
  }).catch(err => { console.warn('managed: commit backfill failed:', err) })
}

// Names alone need only managed access (view or above); GitHub access is
// verified before any refs or directory data are returned.
async function handleBrowsableRepositories({ res, deps, s }: DataAsked): Promise<void> {
  sendJson(res, 200, { repos: selectableRepos((await repositoryGrants(deps, s.user)).repos) })
}

type RepositoryReader = Awaited<ReturnType<ReturnType<typeof createRepositoryBrowser>['reader']>>
type RepositoryContents = Awaited<ReturnType<typeof readRepositoryContents>>
type RepositoryRefs = Awaited<ReturnType<RepositoryReader['refs']>> & { defaultContents?: RepositoryContents | null }

// A listing at a commit never changes, so it can be kept (repositoryTreesOf).
type DirectoryListing = Awaited<ReturnType<RepositoryReader['directory']>>
type ListedAt = (commit: string, path: string, read: () => Promise<DirectoryListing>) => Promise<DirectoryListing>

async function readRepositoryContents(reader: RepositoryReader, ref: string, path: string, virtualEntries: RepositoryEntry[] | null, listed: ListedAt) {
  const commit = await reader.commit(ref)
  const contents = virtualEntries ? { entries: virtualEntries, limited: false } : await listed(commit, path, () => reader.directory(path, commit))
  return { ...contents, path, commit }
}

async function readRepositoryRefs(db: ManagedDb, reader: RepositoryReader, repo: SelectedRepo, withDefault: boolean, virtualEntries: RepositoryEntry[] | null,
  listed: ListedAt): Promise<RepositoryRefs> {
  // Wait for both, including failures: a deleted cached branch must not prevent
  // a successful live default lookup from recovering the initial directory.
  const [refs, contents] = await Promise.allSettled([
    reader.refs(),
    withDefault && repo.cachedDefaultBranch ? readRepositoryContents(reader, `heads/${repo.cachedDefaultBranch}`, '', virtualEntries, listed) : Promise.resolve(null),
  ])
  if (refs.status === 'rejected') throw refs.reason
  const defaultBranch = refs.value.defaultBranch || null
  const changed = defaultBranch !== repo.cachedDefaultBranch
  if (changed) await db.cacheRepoDefaultBranch(repo, defaultBranch)
  if (!withDefault) return refs.value
  if (!defaultBranch) return { ...refs.value, defaultContents: null }
  if (changed) return { ...refs.value, defaultContents: await readRepositoryContents(reader, `heads/${defaultBranch}`, '', virtualEntries, listed) }
  if (contents.status === 'rejected') throw contents.reason
  return { ...refs.value, defaultContents: contents.value }
}

// Whether the grants reach all of the directory, not just part of it.
async function reachesDirectory(deps: ManagedHttpDeps, user: StoredUser, repoId: number, path: string) {
  return repositoryAccessIn(await repositoryGrants(deps, user), repoId, path)?.virtualEntries === null
}

const holdsConfig = (contents: { entries: RepositoryEntry[] }) => contents.entries.some(entry => entry.name === STASIS_CONFIG && entry.type === 'file')

// Where the root holds no stasis.config.json, Create a bundle opens at the
// directory of the one the dependency review names alone, if the grants reach
// all of it and it holds the file at the root's commit.
async function reviewedConfigContents(deps: ManagedHttpDeps, reader: RepositoryReader, user: StoredUser, repoId: number,
  root: RepositoryContents | null, listed: ListedAt): Promise<RepositoryContents | null> {
  if (!root || holdsConfig(root)) return null
  const configs = stasisConfigs((await deps.db.repoDependencyReview(repoId))?.lockfiles ?? EVERY_LOCKFILE)
  if (configs.length !== 1) return null
  const path = directoryOf(configs[0]!)
  if (!path || !await reachesDirectory(deps, user, repoId, path)) return null
  try {
    const contents = { ...await listed(root.commit, path, () => reader.directory(path, root.commit)), path, commit: root.commit }
    return holdsConfig(contents) ? contents : null
  } catch (err) {
    if (err instanceof GithubApiError) return null
    throw err
  }
}

function scopeRepositoryContents(contents: RepositoryContents | null, virtualEntries: RepositoryEntry[] | null) {
  return contents && { ...contents, ...(virtualEntries ? {
    entries: virtualEntries, limited: false, configEntryPoints: [], packageEntryPoints: [], solidityEntryPoints: [], soliditySuggestionsLimited: false,
  } : {}) }
}

function askedRepoId(query: URLSearchParams): number | null {
  const repoId = Number(query.get('repoId'))
  return isId(repoId) ? repoId : null
}

// Null once answered 400.
function repositoryQuery(res: ServerResponse, query: URLSearchParams) {
  const repoId = askedRepoId(query)
  const normalized = normalizeTeamPath(query.get('path') ?? '')
  const ref = query.get('ref') ?? ''
  if (repoId === null || !normalized.ok || ref.length > 1024 || /\p{Cc}/u.test(ref)) {
    sendJson(res, 400, { error: 'bad-request' }); return null
  }
  return { repoId, ref, path: normalized.path ?? '' }
}

// `virtualEntries` is what the grants show of a directory they reach only part
// of (null: all of it), which `whole` refuses. The reader still checks the
// user's own GitHub permission on each read. Null once answered.
async function authorizeRepository(res: ServerResponse, deps: ManagedHttpDeps, cookie: string | undefined, repoId: number, path: string, whole: boolean, given?: UserSession) {
  const s = given ?? await sessionAs('view', res, deps, cookie)
  if (!s) return null
  const access = repositoryAccessIn(await repositoryGrants(deps, s.user), repoId, path)
  if (!access) { sendJson(res, 404, { error: 'no-repository' }); return null }
  if (whole && access.virtualEntries !== null) { sendJson(res, 404, { error: 'no-directory' }); return null }
  return { ...access, user: s.user }
}

// GitHub access and grants checked again after a read, and the repository
// still the same one; null once answered.
async function stillAuthorized<T extends { repo: SelectedRepo }>(res: ServerResponse, reader: RepositoryReader, authorize: () => Promise<T | null>,
  authorized: SelectedRepo): Promise<T | null> {
  await reader.recheckAccess()
  const current = await authorize()
  if (!current) return null
  if (!sameRepository(current.repo, authorized)) { sendJson(res, 409, { error: 'repository-changed' }); return null }
  return current
}

// Read once for as many repositories as a request asks of.
async function repositoryGrants(deps: ManagedHttpDeps, user: StoredUser) {
  const access = await contentAccess(deps.db, user)
  return { access, repos: (await deps.db.listSelectedRepos()).filter(access.bundle) }
}
function repositoryAccessIn({ access, repos }: Awaited<ReturnType<typeof repositoryGrants>>, repoId: number, path: string) {
  const repo = repos.find(item => item.repoId === repoId)
  if (!repo) return null
  const scopes = access.scopes == null ? [null] : access.scopes.filter(scope => scope.repoId === repoId).map(scope => scope.path)
  return { repo, scopes, virtualEntries: scopedDirectory(path, scopes) }
}

// Ignores the shared default branch hint, which a read may refresh meanwhile
// without changing identity, credentials or grants.
const sameRepository = (current: SelectedRepo, authorized: SelectedRepo) =>
  JSON.stringify({ ...current, cachedDefaultBranch: authorized.cachedDefaultBranch }) === JSON.stringify(authorized)

function answerGithubFailure(res: ServerResponse, err: unknown): void {
  if (!(err instanceof GithubApiError)) throw err
  sendRefusal(res, githubRefusal(err))
}

// Grants are rechecked after upstream reads, before returning names. Refs read
// `withDefault` (Create a bundle) carry the default branch's root and, where it
// opens elsewhere, that directory too (reviewedConfigContents).
async function handleRepositoryBrowser({ res, deps, cookie, path: route, query, s }: DataAsked): Promise<void> {
  const refs = route === '/api/admin/repositories/refs'
  const asked = repositoryQuery(res, query)
  if (!asked) return
  const { repoId, ref } = asked
  const withDefault = refs && query.get('withDefault') === 'true'
  const commitOnly = !refs && query.get('listing') === 'none'
  const path = refs ? '' : asked.path
  const authorize = async (given?: UserSession) => {
    const access = await authorizeRepository(res, deps, cookie, repoId, path, false, given)
    if (access && (!refs || withDefault) && access.virtualEntries?.length === 0) { sendJson(res, 404, { error: 'no-directory' }); return null }
    return access
  }
  const access = await authorize(s)
  if (!access) return
  try {
    const reader = await repositoryReader(deps, access.user.id, access.repo)
    // Microseconds, so overlapping browses practically never share a listing time.
    const observedUs = Math.round((performance.timeOrigin + performance.now()) * 1000)
    const trees = repositoryTreesOf(deps)
    const listedAt: ListedAt = (commit, at, read) => trees.listing(`${repoId}\0${LISTING_READ}\0${commit}\0${at}`, read)
    const revisions = refs ? await readRepositoryRefs(deps.db, reader, access.repo, withDefault, access.virtualEntries, listedAt) : null
    const configContents = withDefault ? await reviewedConfigContents(deps, reader, access.user, repoId, revisions?.defaultContents ?? null, listedAt) : null
    const contents = refs ? null : commitOnly ? { path, commit: await reader.commit(ref) } : await readRepositoryContents(reader, ref, path, access.virtualEntries, listedAt)
    const { tagCommits, tagsComplete, ...listed } = revisions ?? { tagCommits: [], tagsComplete: false }
    // Refreshes the tags bundle catalogs show, keeping a read tag even where the
    // listed page leaves it out. Like other GitHub caches, written before the fence.
    const tags = refs ? tagCommits : ref.length > 5 && ref.startsWith('tags/') && contents ? [{ name: ref.slice(5), sha: contents.commit }] : []
    if (refs || tags.length > 0) {
      await deps.db.refreshGithubTags(access.repo.repoId, tags, refs && tagsComplete, observedUs).catch(err => { console.warn('managed: tag cache refresh failed:', err) })
    }
    // This request (or another reader) may have refreshed the shared hint.
    const current = await stillAuthorized(res, reader, authorize, access.repo)
    if (!current) return
    const opened = configContents && await reachesDirectory(deps, current.user, repoId, configContents.path) ? configContents : null
    sendJson(res, 200, refs ? { ...listed, tagCommits, ...(withDefault ? {
      defaultContents: scopeRepositoryContents(revisions?.defaultContents ?? null, current.virtualEntries), ...(opened && { configContents: opened }),
    } : {}) } : commitOnly ? contents : scopeRepositoryContents(contents as RepositoryContents, current.virtualEntries))
  } catch (err) {
    answerGithubFailure(res, err)
  }
}

// GitHub's answers about trees, which a commit or tree id never changes: held
// per instance and kept in the database for every instance. They are asked only
// once the reader's own access has named the commit.
const REPOSITORY_TREES_KEPT = 4096
const REPOSITORY_LISTINGS_HELD = 256
// 2: listings GitHub failed a suggestion's read for are no longer kept.
const LISTING_READ = 2
type TreeFiles = Awaited<ReturnType<typeof repositoryTreeFiles>>
const repositoryTrees = perOwner(() => ({ ids: lru<string>(REPOSITORY_TREES_KEPT), files: lru<TreeFiles>(REPOSITORY_TREES_KEPT), listings: lru<DirectoryListing>(REPOSITORY_LISTINGS_HELD) }))
const treeFiles = (value: unknown): value is TreeFiles => value === null || (isObject(value)
  && Number.isSafeInteger(value['files']) && (value['files'] as number) >= 0 && Number.isSafeInteger(value['bytes']) && (value['bytes'] as number) >= 0)
const directoryListing = (value: unknown): value is DirectoryListing => isObject(value) && Array.isArray(value['entries']) && typeof value['limited'] === 'boolean'
function repositoryTreesOf(deps: ManagedHttpDeps) {
  const { ids, files, listings } = repositoryTrees(deps.db)
  return {
    id: (key: string, read: () => Promise<string>) => keptRead(ids, codeTreeStore<string>(deps.db, 'trees', deps.config.debug), key, read, undefined, isSha),
    files: (key: string, read: () => Promise<TreeFiles>) => keptRead(files, codeTreeStore<TreeFiles>(deps.db, 'tree-files', deps.config.debug), key, read, undefined, treeFiles),
    // A listing GitHub failed a suggestion's read for (degraded) is answered
    // with what was read, but neither held nor kept: the next asks again.
    listing: async (key: string, read: () => Promise<DirectoryListing>): Promise<DirectoryListing> => {
      const { degraded: _degraded, ...listing } = await keptRead(listings, codeTreeStore<DirectoryListing>(deps.db, 'listings', deps.config.debug), key, read,
        value => !value.degraded, directoryListing)
      return listing
    },
  }
}

// The default branch head's directories, kept in byte storage where the server
// has any.
function repositoryCodeKeptOf(deps: ManagedHttpDeps): RepositoryCodeKept | null {
  if (!deps.repositoryCodeStorage) return null
  const active = async (repoId: number) => (await deps.db.listSelectedRepos()).some(row => row.repoId === repoId)
  return repositoryCodeKept(deps.repositoryCodeStorage, codeHeadStore(deps.db, deps.config.debug), active, work => { trackBehind(deps, work) }, deps.config.debug)
}

// Only for a directory the grants reach whole. The tree's listing says whether
// its files fit before the tarball is asked for; access is checked again before
// anything is sent.
async function handleRepositoryCode({ res, deps, cookie, query, s }: DataAsked): Promise<void> {
  const asked = repositoryQuery(res, query)
  if (!asked) return
  const { repoId, ref, path } = asked
  const authorize = (given?: UserSession) => authorizeRepository(res, deps, cookie, repoId, path, true, given)
  const access = await authorize(s)
  if (!access) return
  try {
    const reader = await repositoryReader(deps, access.user.id, access.repo)
    const commit = await reader.commit(ref)
    const repo = access.repo.fullName
    const client = createClient({ token: reader.readToken() })
    const fenced = async () => await stillAuthorized(res, reader, authorize, access.repo) !== null
    // A kept load holds its place among the active loads till it is written or
    // abandoned, else gives it up before a GitHub read asks for its own.
    const at = { repoId, repo, commit, path }, kept = repositoryCodeKeptOf(deps)
    const atHead = kept !== null && await kept.at(at, ref, reader.defaultBranch)
    if (atHead) {
      const keptLoad = kept.read(at)
      res.once('close', keptLoad.release)
      const held = await keptLoad.result
      if (held) {
        if (await fenced() && !res.destroyed) sendBytes(res, held)
        return
      }
      keptLoad.release()
    }
    const trees = repositoryTreesOf(deps)
    // A directory the commit has none at is none to read, as browsing it says.
    const tree = await trees.id(`${repoId}\0${commit}\0${path}`, () => upstreamGithub(() => client.getRepoTreeId({ repo, sha: commit, ...(path ? { directory: path } : {}) }).catch((err: unknown) => {
      throw err instanceof Error && err.name === 'AssertionError' && err.message.includes(' has no directory at ') ? new GithubApiError(404, 'no-directory') : err
    })))
    // Too large names the commit it was read at, for History to read.
    const listed = await trees.files(`${repoId}\0${tree}`, () => repositoryTreeFiles(repo, reader.readToken(), tree))
    if (!repositoryCodeFits(listed)) {
      if (await fenced()) sendJson(res, 413, { error: 'directory-too-large', commit })
      return
    }
    if (res.destroyed) return
    // No tree in the tarball means @preventive/archive refused it (a symlink
    // past the repository's root): one the viewer cannot read.
    const load = loadRepositoryCodeBody({ repoId, repo, commit, path, tree, listed }, symlinksAbove => upstreamGithub(() => client.getRepoTreeTarball({ repo, tree, symlinksAbove }).catch((err: unknown) => {
      throw err instanceof Error && err.name === 'AssertionError' && err.message.includes(', got no tree: ') ? new GithubApiError(422, 'directory-unreadable') : err
    })))
    res.once('close', load.release)
    const bytes = await load.result
    // Like other GitHub caches, kept before the access fence below.
    if (atHead) kept.keep(at, bytes)
    if (!(await fenced()) || res.destroyed) return
    sendBytes(res, bytes)
  } catch (err) {
    if (res.headersSent || res.destroyed) return
    if (err instanceof NpmPackageError) sendJson(res, err.status, { error: err.message })
    else answerGithubFailure(res, err)
  }
}

// `all` reads across the most recently updated branches and needs a GitHub
// token. Whole-repository history is read in pages kept by their first commit
// and glued together (historyFrom); a later page reads on from `from`. `now=1`
// asks for what is had, waiting neither for squashed pull requests nor, where no
// branches are kept, for any but the default (`partial`); `only=pulls` for the
// squashed pull requests of a page alone.
async function handleRepositoryHistory({ res, deps, cookie, query, s }: DataAsked): Promise<void> {
  const asked = repositoryQuery(res, query)
  if (!asked) return
  const { repoId, ref, path } = asked
  const page = Number(query.get('page') ?? '1')
  const all = query.get('all') === 'true'
  // The client asks for fresh heads when a kept one misses the commit shown.
  const fresh = query.get('fresh') === 'true'
  const now = query.get('now') === '1', pullsAlone = query.get('only') === 'pulls'
  const from = query.get('from')
  const starts = from === null ? null : historyStarts(from)
  if (!Number.isSafeInteger(page) || page < 1 || page > MAX_HISTORY_PAGE || (all && (path !== '' || (page > 1) !== (starts !== null)))
    || (from !== null && (starts === null || path !== '' || page === 1))) { sendJson(res, 400, { error: 'bad-request' }); return }
  const authorize = (given?: UserSession) => authorizeRepository(res, deps, cookie, repoId, path, true, given)
  const access = await authorize(s)
  if (!access) return
  let readingPulls: Promise<{ number: number; sha: string }[] | null> = Promise.resolve(null)
  try {
    const reader = await repositoryReader(deps, access.user.id, access.repo)
    const repo = access.repo.fullName
    const token = reader.readToken()
    // With a token, pages are read with GraphQL.
    const pages = historyPages(deps, repoId, token !== null)
    const asker = token === null ? null : askerOf(token, query)
    const quiet = <T>(fallback: T) => (err: unknown) => {
      if (deps.config.debug) console.warn('managed: history pull requests read failed:', err)
      return fallback
    }
    // Open pull heads do not depend on the commit history. Start them with
    // it, handling failures immediately even if the history fails first.
    if (token && asker && path === '' && page === 1 && !pullsAlone) {
      readingPulls = keptAnswer(deps, `${repoId}\0openPulls`, () => openPullHeads(repo, token),
        { fresh, asker, stamp: fresh ? null : refsStampOf(deps, repoId, repo, token), view: true }).then(answer => answer.value.pulls, quiet(null))
    }
    let body: object
    // Where every branch's commits are listed from, and the pull requests squashed into them where kept with them.
    let glued: { starts: string[]; pulls: SquashedPull[] | null } | null = null
    if (all) {
      if (!token || !asker) { sendJson(res, 403, { error: 'github-token-required' }); return }
      const headsKey = `${repoId}\0heads`
      const kept = starts ? null : await repositoryViewStore(deps.db, deps.config.debug).readMany([headsKey, gluedKey(repoId)])
      const stored = kept?.get(headsKey) ?? null, whole = kept?.get(gluedKey(repoId))?.value as Glued | undefined
      const every = async () => {
        const heads = await allHeads(deps, repoId, repo, token,
          { stored, ...pullsAlone ? {} : { fresh, asker, behind: (read: AllHeads) => repositoryAllHistory(repo, token, read, pages) } })
        const tops = allStarts(heads.value)
        const same = whole?.starts.join() === tops.join() && (await pagesAlong(pages, whole)).size === 0 ? whole : null
        // Read once for all asking of the same branches meanwhile, as one first told a part does.
        const history = same ? allListed(heads.value, same.commits)
          : await sharedRead(repositoryRereads, `${repoId}\0history\0${heads.at}`, () => repositoryAllHistory(repo, token, heads.value, pages)) as Awaited<ReturnType<typeof repositoryAllHistory>>
        // Heads asked for afresh but answered as kept tell the client when to
        // ask again (`retryIn`).
        const retryIn = fresh && heads.kept ? heads.at + REPOSITORY_READ_FLOOR_MS - Date.now() : 0
        return { body: { all: true, ...history, ...retryIn > 0 ? { retryIn } : {}, ...toldStale(heads) }, glued: { starts: tops, pulls: same?.pulls ?? null } }
      }
      if (starts) body = { all: true, page, commits: (await historyFrom(repo, token, starts, pages)).commits, more: page < MAX_HISTORY_PAGE }
      else {
        const reading = every()
        let part: object | null = null
        if (now && !fresh && asker.until === null && (stored === null || Date.now() - stored.at >= REPOSITORY_VIEW_KEPT_MS)) {
          trackBehind(deps, reading.catch((err: unknown) => { console.warn('managed: repository read failed:', err) }))
          // None for an empty repository, or where it fails but isn't refused: every branch's is waited for.
          part = await defaultPage(deps, repoId, repo, token, asker, reader.defaultBranch, pages).catch((err: unknown) => { if (refusedRead(err)) throw err; return null })
        }
        if (part) body = part
        else ({ body, glued } = await reading)
      }
    } else {
      const commit = await reader.commit(ref)
      // Without a token, only GitHub's first page of branches and of tags.
      const naming = () => token
        ? allHeads(deps, repoId, repo, token).then(({ value }) => ({
          branches: value.heads.map(({ name, sha }) => ({ name, sha })), tags: value.tags }))
        : keptAnswer(deps, `${repoId}\0refs`, () => repositoryRefTips(repo, token)).then(answer => answer.value)
      const tips = page === 1 && !pullsAlone ? naming() : null
      // A directory's history, or a later page with no `from`, is paged by number.
      const history = path !== '' || (page > 1 && !starts) ? repositoryHistory(repo, token, commit, path, page)
        : historyFrom(repo, token, starts ?? [commit], pages).then(read => ({ commits: read.commits, more: (starts !== null || read.more) && page < MAX_HISTORY_PAGE }))
      const [read, named] = await Promise.all([history, tips])
      body = { commit, path, page, ...read, ...named }
    }
    // Squashed pull requests are drawn as the merges they were. Those GitHub is
    // still looking up after `waitMs` are left to finish behind the answer
    // (`pullsPending`, for the client to ask again).
    const waitMs = now ? 0 : asker?.until ? Math.max(0, asker.until - Date.now()) : SQUASH_WAIT_MS
    const listed = (body as { commits: HistoryCommit[] }).commits
    const none = { pulls: [] as SquashedPull[], pending: false, settled: false }
    const [squashed, openPulls] = token && path === '' ? await Promise.all([
      glued?.pulls ? { ...none, pulls: glued.pulls } : pulseMerges(deps, repoId).catch(quiet(null)).then(known => squashedPulls(repo, token, listed, historySquashes(deps, repoId), waitMs, globalThis.fetch, known)).then(read => {
        if (read.behind) trackBehind(deps, read.behind.catch(quiet(null)))
        return read
      }, quiet(none)),
      readingPulls,
    ]) : [none, null]
    const { pulls } = squashed
    if (!await stillAuthorized(res, reader, authorize, access.repo)) return
    if (glued && squashed.settled) trackBehind(deps, keepGlued(deps, repoId, pages, { starts: glued.starts, tops: [], commits: listed, pulls }))
    // Lines, author times and co-author addresses are kept, not sent.
    const shown = (commit: HistoryCommit) => ({ sha: commit.sha, parents: commit.parents, subject: commit.subject, authorName: commit.authorName,
      authorLogin: commit.authorLogin, authorId: commit.authorId ?? null, coauthors: coauthorsOf(commit), committedAt: commit.committedAt })
    await sendPackedJson(res, 200, await withAppUsers(deps.db, { ...pullsAlone ? {} : { ...body, commits: listed.map(shown) },
      ...pulls.length > 0 ? { pulls: pulls.map(pull => ({ ...pull, commits: pull.commits.map(shown) })) } : {}, ...squashed.pending ? { pullsPending: true } : {},
      ...openPulls?.length ? { openPulls } : {} }))
  } catch (err) {
    answerGithubFailure(res, err)
  } finally {
    // A failed history must not release the request's database lease while
    // its independent pull read is still writing to the cache.
    await readingPulls
  }
}

// Part of a last commit's kept key, so those kept under other rules are read again.
const LAST_COMMIT_READ = 1

// A team's Repositories tab's row: the default branch's latest commit within
// `path`, as kept (keptAnswer), at once, and read again behind one gone stale.
// `fresh` reads it now (`kept` false), for the row to show the kept one first
// and then the latest. Its author's account is told as the app's user or agent
// it is (`users`), as the Commits tab's are.
async function handleRepositoryLastCommit({ res, deps, cookie, query, s }: DataAsked): Promise<void> {
  const fresh = query.get('fresh') === 'true'
  await readForReplay(res, deps, cookie, s, query, async (fullName, token, repoId, path) => {
    const read = await keptAnswer(deps, `${repoId}\0last-commit\0${LAST_COMMIT_READ}\0${path}`, async () => ({ commit: await repositoryLastCommit(fullName, token, '', path) }),
      { fresh, stamp: token ? stampOf(deps, repoId, fullName, token) : null })
    const commit = read.value.commit
    return withAppUsers(deps.db, { path, kept: read.kept, at: read.at, commit: commit && { sha: commit.sha, subject: commit.subject, authorName: commit.authorName,
      authorLogin: commit.authorLogin, authorId: commit.authorId ?? null, committedAt: commit.committedAt } })
  }, toldReader(deps, TOLD_COMMIT, body => ({ commit: (body as ToldLastCommit).commit })))
}

const COMMIT_WEEKS_READ = 1

async function handleRepositoryCommitWeeks({ res, deps, cookie, query, s }: DataAsked): Promise<void> {
  const fresh = query.get('fresh') === 'true'
  await readForReplay(res, deps, cookie, s, query, async (fullName, token, repoId, path) => {
    // GitHub answers GraphQL only with a credential.
    if (!token) return { path, kept: false, at: Date.now(), weeks: null }
    // The week in the stamp: a new week shifts every count even where nothing was pushed.
    const read = await keptAnswer(deps, `${repoId}\0commit-weeks\0${COMMIT_WEEKS_READ}\0${path}`, async () => ({ weeks: await commitWeeks(fullName, token, path) }),
      { fresh, stamp: stampOf(deps, repoId, fullName, token, `\0${pulseSince(COMMIT_WEEKS, Date.now())}`) })
    return { path, kept: read.kept, at: read.at, weeks: read.value.weeks }
  }, toldReader(deps, TOLD_WEEKS, body => ({ weeks: (body as ToldWeeks).weeks })))
}

const STASIS_CONFIGS_READ = 1

// Those of the path's parents too, as a risk scan of the path reads them (lockfileOf).
async function handleRepositoryStasisConfigs({ res, deps, cookie, query, s }: DataAsked): Promise<void> {
  const fresh = query.get('fresh') === 'true'
  await readForReplay(res, deps, cookie, s, query, async (fullName, token, repoId, path) => {
    // The default branch's head is read with GraphQL, which needs a credential.
    if (!token) return { path, kept: false, at: Date.now(), configs: [] }
    const read = await keptAnswer(deps, `${repoId}\0stasis-configs\0${STASIS_CONFIGS_READ}\0${path}`, async madeOf => {
      // Current, not kept: rereading after a push must not list the previous head's files.
      const head = (await defaultTip(deps, repoId, fullName, token, { current: true, madeOf })).sha
      const tree = head ? await scopeFiles(fullName, token, head, path, commitTreeKept(deps, repoId)) : null
      return { configs: (tree?.files ?? []).filter(file => isStasisConfig(file) && lockfileOf(file, path ? [path] : undefined)) }
    }, { fresh, stamp: stampOf(deps, repoId, fullName, token) })
    return { path, kept: read.kept, at: read.at, configs: read.value.configs }
  }, toldReader(deps, TOLD_STASIS, body => ({ configs: (body as ToldStasis).configs })))
}

type LastCommit = { sha: string; subject: string; authorName: string | null; authorLogin: string | null; authorId: number | null; committedAt: number | null }
type ToldLastCommit = { commit: LastCommit | null }
type ToldWeeks = { weeks: CommitWeeks | null }
type ToldStasis = { configs: string[] }
// An unchanged value is rewritten once a day, not on every read, to outlive the store's expiry.
const TOLD_RENEWED_MS = 24 * 60 * 60_000
const TOLD_COMMIT = '', TOLD_STASIS = '\0stasis', TOLD_WEEKS = '\0weeks'
const toldKey = (userId: string, repoId: number, path: string, kind: string) => `${userId}\0${repoId}\0${path}${kind}`

// Kept per reader, not per repository: a reader sees only what GitHub let them read.
function toldReader(deps: ManagedHttpDeps, kind: string, told: (body: object) => object): ReplayTold {
  const store = toldRepositoryStore<object>(deps.db, deps.config.debug)
  return {
    async sent(userId, repoId, path, body) {
      const key = toldKey(userId, repoId, path, kind), value = told(body)
      const was = await store.read(key)
      if (was && Date.now() - was.at < TOLD_RENEWED_MS && JSON.stringify(was.value) === JSON.stringify(value)) return
      await store.write(key, value, Date.now())
    },
    refused: (userId, repoId, path) => store.remove(toldKey(userId, repoId, path, kind)),
  }
}

const validWeeks = (weeks: CommitWeeks | null | undefined) => weeks === null || (Number.isSafeInteger(weeks?.since) && Array.isArray(weeks?.counts)
  && weeks.counts.length === COMMIT_WEEKS && weeks.counts.every(count => Number.isSafeInteger(count) && count >= 0))

// Awaited before the catalog's final access check, as bundleCommits is. One read for every kind.
async function toldRows(deps: ManagedHttpDeps, userId: string, teams: readonly { repos: readonly TeamRepoLink[] }[]) {
  const keyOf = (repo: TeamRepoLink, kind: string) => toldKey(userId, repo.repoId, repo.path ?? '', kind)
  const keys = [...new Set(teams.flatMap(team => team.repos.flatMap(repo => [TOLD_COMMIT, TOLD_WEEKS, TOLD_STASIS].map(kind => keyOf(repo, kind)))))]
  const kept = keys.length > 0 ? await toldRepositoryStore<object>(deps.db, deps.config.debug).readMany(keys) : new Map<string, { value: object }>()
  const commits = new Map<string, LastCommit | null>(), stasis = new Map<string, string[]>(), weeks = new Map<string, CommitWeeks | null>()
  for (const [key, { value }] of kept) {
    if (key.endsWith(TOLD_WEEKS)) {
      const told = (value as ToldWeeks | null)?.weeks
      if (validWeeks(told)) weeks.set(key, told!)
    } else if (key.endsWith(TOLD_STASIS)) {
      const told = (value as ToldStasis | null)?.configs
      if (Array.isArray(told) && told.every(config => typeof config === 'string' && isStasisConfig(config))) stasis.set(key, told)
    } else {
      const commit = (value as ToldLastCommit | null)?.commit
      if (commit === null || typeof commit?.sha === 'string') commits.set(key, commit)
    }
  }
  const { users } = await withAppUsers(deps.db, { commits: [...commits.values()].filter(commit => commit !== null) })
  const lastCommit = (commit: LastCommit | null) => {
    const user = commit?.authorLogin ? users[commit.authorLogin] : undefined
    return commit && { ...commit, users: user && commit.authorLogin ? { [commit.authorLogin]: user } : {} }
  }
  return (repo: TeamRepoLink) => {
    const [commit, week, configs] = [TOLD_COMMIT, TOLD_WEEKS, TOLD_STASIS].map(kind => keyOf(repo, kind)) as [string, string, string]
    return { ...commits.has(commit) ? { lastCommit: lastCommit(commits.get(commit)!) } : {}, ...weeks.has(week) ? { commitWeeks: weeks.get(week) } : {},
      ...stasis.has(configs) ? { stasisConfigs: stasis.get(configs) } : {} }
  }
}

async function handleRepositoryChanges({ res, deps, cookie, query, s }: DataAsked): Promise<void> {
  const shas = changesAsked(query.get('shas'))
  if (!shas) { sendJson(res, 400, { error: 'bad-request' }); return }
  await readForReplay(res, deps, cookie, s, query, async (fullName, token, repoId, path) => {
    const changes = await repositoryChanges(fullName, token, shas, historyChanges(deps, repoId))
    return { path, changes: [...changes].map(([sha, read]) => read ? { sha, ...changesWithin(read, path) } : { sha, files: null, more: false }) }
  })
}

// For Replay and for the Treemap of a directory too large to open.
async function handleRepositoryTree({ res, deps, cookie, query, s }: DataAsked): Promise<void> {
  const commit = query.get('commit') ?? ''
  if (!SHA.test(commit)) { sendJson(res, 400, { error: 'bad-request' }); return }
  await readForReplay(res, deps, cookie, s, query, async (fullName, token, repoId, path) => {
    const tree = await directoryFiles(fullName, token, commit, path, commitTreeKept(deps, repoId))
    return { commit, path, ...tree ?? { files: null, sizes: null, cut: false } }
  })
}

const commitTreeKept = (deps: ManagedHttpDeps, repoId: number, db: UpstreamCacheStore = deps.db) => keptUnder(historyTreeStore<CommitTree>(db, deps.config.debug), `${repoId}\0${TREES_READ}\0`,
  tree => Array.isArray(tree?.files) && Array.isArray(tree.sizes) && tree.sizes.length === tree.files.length)

// Like the history: the reader's own GitHub access, a directory the grants
// reach whole, and access checked again before sending.
type ReplayTold = { sent(userId: string, repoId: number, path: string, body: object): Promise<void>; refused(userId: string, repoId: number, path: string): Promise<void> }
async function readForReplay(res: ServerResponse, deps: ManagedHttpDeps, cookie: string | undefined, s: UserSession, query: URLSearchParams,
  read: (fullName: string, token: string | null, repoId: number, path: string) => Promise<object>, told?: ReplayTold): Promise<void> {
  const asked = repositoryQuery(res, query)
  if (!asked) return
  const { repoId, path } = asked
  const authorize = (given?: UserSession) => authorizeRepository(res, deps, cookie, repoId, path, true, given)
  const access = await authorize(s)
  if (!access) return
  let body: object
  try {
    const reader = await repositoryReader(deps, access.user.id, access.repo)
    body = await read(access.repo.fullName, reader.readToken(), repoId, path)
    if (!await stillAuthorized(res, reader, authorize, access.repo)) return
  } catch (err) {
    if (refusedRead(err)) await told?.refused(access.user.id, repoId, path)
    answerGithubFailure(res, err)
    return
  }
  sendJson(res, 200, body)
  await told?.sent(access.user.id, repoId, path, body)
}

const historyChanges = (deps: ManagedHttpDeps, repoId: number): ChangesStore =>
  keptEach(historyChangeStore<CommitChanges>(deps.db, deps.config.debug), `${repoId}\0`, changes => Array.isArray(changes?.files))

// How long a kept read is answered without reading again, and how long one is
// answered as kept even when asked for afresh.
const REPOSITORY_READ_FRESH_MS = 2 * 60_000
const REPOSITORY_READ_FLOOR_MS = 10_000
const SQUASH_WAIT_MS = 1500
// One read of a key at a time; those asking meanwhile share it.
const repositoryRereads = new Map<string, Promise<unknown>>()

// With `stamp`, a reread is skipped while the repository's change stamp hasn't
// moved, for at most STAMP_TRUSTED_MS since the last whole read.
const STAMP_TRUSTED_MS = 60 * 60_000
interface KeptOptions<T> {
  // What is kept, where read already.
  stored?: { at: number; value: object } | null
  // A failure of a read the kept answer stands through.
  keepThrough?: (err: unknown) => boolean
  // Read now (unless read within the floor), falling back to the kept answer.
  fresh?: boolean
  // The same once stale, for what no one asks for again.
  current?: boolean
  // Who asks, for one waiting where asked again, or not asking GitHub where it is to wait.
  asker?: Asker | undefined
  // How old a kept answer is stale, where not as who asks has it.
  staleMs?: number
  stamp?: Stamp | null
  // Kept with what the Activity views open with (repositoryViewStore), so shown however long since.
  view?: boolean
  // The oldest kept answer told, as long as its store keeps one unless named.
  within?: number
  // A part of a longer read, which its next reads on: kept as already stale.
  unfinished?: (value: T) => boolean
}
// `kept`: told as kept at once, nothing waited for, so the access checked before it still stands.
// `stale`: being read again behind, or once GitHub allows it, so worth asking again shortly.
// `at`: when reading it began.
interface KeptAnswer<T> { value: T; kept: boolean; at: number; stale: boolean }
// Tells when a kept read that another is made of began.
type MadeOf = (at: number) => void

// Whose `token` asks; where it asks again (`again=1`) for what it was told stale, `until` when it waits for that
// to be read, sharing the read under way; and how old what it is told is stale (`staleMs`): sooner for one who
// comes back to what they were shown (`renew=1`), so for one asking again, who may have.
interface Asker { token: string; until: number | null; staleMs: number }
const AGAIN_WAIT_MS = 5000
function askerOf(token: string, query: URLSearchParams): Asker {
  if (query.get('again') === '1') return { token, until: Date.now() + AGAIN_WAIT_MS, staleMs: LIST_FRESH_MS }
  return { token, until: null, staleMs: query.get('renew') === '1' ? REPOSITORY_READ_FLOOR_MS : REPOSITORY_READ_FRESH_MS }
}
const lapse = (until: number) => delay(Math.max(0, until - Date.now()), null, { ref: false })
// What `read` tells by `until`; null where it doesn't, or fails. A refusal is told.
const readWithin = <T>(read: Promise<T>, until: number) => Promise.race([read.catch((err: unknown) => { if (refusedRead(err)) throw err; return null }), lapse(until)])

// Until when GitHub has each token it limited wait, by its hash: meanwhile what is held is told, none of it
// read again. In process alone, and never for a first read or one checking access.
const limits = perOwner(() => new Map<string, number>())
const isLimit = (err: unknown): err is GithubApiError => err instanceof GithubApiError && err.retryAfter !== null
function noteLimit(deps: ManagedHttpDeps, { token }: Asker, err: unknown) {
  if (!isLimit(err)) return
  const now = Date.now(), until = limits(deps.db)
  for (const [hash, at] of until) if (at <= now) until.delete(hash)
  until.set(hashToken(token), now + err.retryAfter! * 1000)
}
const isLimited = (deps: ManagedHttpDeps, { token }: Asker) => (limits(deps.db).get(hashToken(token)) ?? 0) > Date.now()

// A repository read shared by every reader (whose access is checked before):
// stale-while-revalidate past `staleMs`.
async function keptAnswer<T extends object>(deps: ManagedHttpDeps, key: string, read: (madeOf: MadeOf, held: T | null) => Promise<T>,
  { stored: given, keepThrough = () => false, fresh = false, current = false, asker, staleMs = asker?.staleMs ?? REPOSITORY_READ_FRESH_MS, stamp = null, view = false,
    within = view ? REPOSITORY_VIEW_KEPT_MS : REPOSITORY_READ_KEPT_MS, unfinished = () => false }: KeptOptions<T> = {}): Promise<KeptAnswer<T>> {
  const store = (view ? repositoryViewStore : repositoryReadStore)(deps.db, deps.config.debug)
  // Expired entries linger until pruned as others are written.
  const stored = given === undefined ? await store.read(key) : given
  const held = stored && Date.now() - stored.at < within ? stored : null
  const stampKey = `${key}\0stamp`
  // `stamped`, told before reading, is kept with the value: in one write, at one time. Not where what the
  // value is made of was read before that, unless kept by the same: it may lack what the stamp tells of.
  const readKept = async (stamped: Stamped | null = null): Promise<KeptAnswer<T>> => {
    const began = Date.now()
    let older = false
    try {
      const value = await read(at => { older ||= stamped !== null && at < stamped.told && at !== stamped.at }, held?.value as T | undefined ?? null)
      const stale = unfinished(value)
      const at = stale ? began - REPOSITORY_READ_FRESH_MS : began
      if (stamped === null || stale || older) await store.write(key, value, at)
      else await store.writeMany([[key, value], [stampKey, { stamp: stamped.stamp, read: at }]], at)
      return { value, at, kept: false, stale }
    } catch (err) {
      if (refusedRead(err)) await store.remove(key)
      throw err
    }
  }
  const refresh = async (): Promise<KeptAnswer<T>> => {
    if (held && stamp) {
      // A stamp kept at another time than what is held tells nothing of it: another instance read it whole
      // meanwhile, or with no stamp (`fresh`). What is held, kept as of the stamp, is written over nothing newer.
      const [told, latest] = await Promise.all([store.read(stampKey), stamp().catch((err: unknown) => { if (isLimit(err)) throw err; return null })])
      const was = told?.at === held.at ? told.value as { stamp?: unknown; read?: unknown } : null
      if (latest !== null && !unfinished(held.value as T) && was?.stamp === latest.stamp && typeof was.read === 'number'
        && Date.now() - was.read < STAMP_TRUSTED_MS) {
        await store.writeMany([[key, held.value], [stampKey, was]], latest.at)
        return { value: held.value as T, at: latest.at, kept: false, stale: false }
      }
      return readKept(latest)
    }
    return readKept()
  }
  const reread = () => sharedRead(repositoryRereads, key, () => refresh().catch((err: unknown) => {
    if (asker) noteLimit(deps, asker, err)
    throw err
  })) as Promise<KeptAnswer<T>>
  const age = held ? Date.now() - held.at : Infinity
  // One being read again is stale to who comes back, and who asks again, however lately it was read.
  const stale = age >= staleMs || (staleMs < REPOSITORY_READ_FRESH_MS && repositoryRereads.has(key))
  const now = fresh ? age >= REPOSITORY_READ_FLOOR_MS : current && stale
  const limited = asker !== undefined && isLimited(deps, asker)
  if (held && (!now || limited)) {
    const told = { value: held.value as T, kept: true, at: held.at, stale }
    if (!stale || limited) return told
    const began = !repositoryRereads.has(key)
    const under = reread()
    // A failure leaves the kept answer served until it expires, so log it.
    if (began) trackBehind(deps, under.catch((err: unknown) => { console.warn('managed: repository read failed:', err) }))
    return asker && asker.until !== null ? await readWithin(under, asker.until) ?? { ...told, kept: false } : told
  }
  try {
    return await reread()
  } catch (err) {
    if (held && (!refusedRead(err) || keepThrough(err))) return { value: held.value as T, kept: false, at: held.at, stale }
    throw err
  }
}
// Tells the client an answer is being read again behind it, by when it was read, for it to ask again shortly.
const toldStale = ({ stale, at }: Pick<KeptAnswer<object>, 'stale' | 'at'>) => stale ? { stale: at } : {}

// Read at most every REPOSITORY_READ_FLOOR_MS across readers. `also` is what
// else an answer moves with, as a period's days do.
type Stamp = () => Promise<Stamped>
// Asked for at `at`, told at `told`.
interface Stamped { stamp: string; at: number; told: number }
const stampOf = (deps: ManagedHttpDeps, repoId: number, fullName: string, token: string, also = ''): Stamp => async () => {
  const { value, at } = await keptAnswer(deps, `${repoId}\0stamp\0${STAMP_READ}`, async () => ({ ...await repositoryStamp(fullName, token), told: Date.now() }),
    { within: REPOSITORY_READ_FLOOR_MS })
  return { stamp: `${value.stamp}${also}`, at, told: value.told }
}
// For what reads branches, tags and open pull requests' heads alone.
function refsStampOf(...of: [deps: ManagedHttpDeps, repoId: number, fullName: string, token: string]): Stamp {
  const stamp = stampOf(...of)
  return async () => {
    const told = await stamp()
    return { ...told, stamp: besideIssues(told.stamp) }
  }
}
const today = () => `\0${Math.floor(Date.now() / (24 * 60 * 60_000))}`

// History pages kept by their first commit. `graphql` takes only pages read
// with GraphQL (REST pages lack lines and co-author accounts); `marks` only
// those with agent marks read by the current rules. The rest are read again.
function historyPages(deps: ManagedHttpDeps, repoId: number, graphql: boolean, marks = false): HistoryPages {
  const kept = keptUnder(historyPageStore<HistoryCommit[]>(deps.db, deps.config.debug), `${repoId}\0${COAUTHORS_READ}\0`,
    page => Array.isArray(page) && page.every(commit => Array.isArray(commit.named)) && (!graphql || page.every(commit => commit.additions != null))
      && (!marks || page.every(commit => commit.marked === AGENT_MARKS_READ)))
  return {
    read: kept.readMany,
    async readFirst(first, then) {
      const read = await kept.readFirst(first, then)
      return { first: read.first, pages: read.found }
    },
    write: kept.write,
  }
}

function commitPulls(deps: ManagedHttpDeps, repoId: number): CommitPulls {
  const kept = keptEach(commitPullStore<{ pulled: boolean }>(deps.db, deps.config.debug), `${repoId}\0`, value => typeof value?.pulled === 'boolean')
  return {
    read: async shas => new Map([...await kept.read(shas)].map(([sha, { pulled }]) => [sha, pulled])),
    writeMany: told => kept.writeMany(told.map(([sha, pulled]) => [sha, { pulled }])),
  }
}

const branchTips = (deps: ManagedHttpDeps, repoId: number): BranchTips =>
  keptEach(branchTipStore<BranchTip>(deps.db, deps.config.debug), `${repoId}\0${AGENT_MARKS_READ}\0`, Boolean)

const authoredLists = (deps: ManagedHttpDeps, repoId: number) =>
  keptUnder(authoredCommitStore<AuthoredCommit[]>(deps.db, deps.config.debug), `${repoId}\0${AGENT_MARKS_READ}\0`, Array.isArray)

// Shorter than keptAnswer's freshness, so one list read serves all its readers.
const LIST_FRESH_MS = 30_000
// A repository's list reads run one at a time, in order.
const listReads = new Map<string, Promise<unknown>>()

// Read on when stale or not read as far back as `need` (null: as far as read
// before, else a page, for the Agents tab). With `further` false a list is never
// read further back, only updated; with 'year', one short of `need` is read on as
// far as an answer reads.
type Further = boolean | 'year'
function keptList<L extends Listed<unknown>>(store: KeptStore<L>, key: string, read: (since: number, kept: L | null, need: number, topped: boolean) => Promise<L>,
  need: number | null, further: Further = true, madeOf: MadeOf = () => {}): Promise<L | null> {
  const reading = (listReads.get(key) ?? Promise.resolve()).catch(() => {}).then(async () => {
    const kept = await store.read(key)
    const list = kept?.value ?? null
    const topped = list !== null && Date.now() - kept!.at < LIST_FRESH_MS
    const newest = topped || list?.next ? list.newest ?? 0 : Date.now()
    if (topped && (need === null || pullsReadTo(list) <= need)) { madeOf(newest); return list }
    if (!further && need !== null && (!list || list.next || pullsReadTo(list) > need)) return list
    const since = pulseSince(52, Date.now())
    const asked = further === 'year' ? since : need ?? (list ? list.next ? since : list.reach ?? since : Number.POSITIVE_INFINITY)
    const listed = { ...await read(since, list, asked, topped), newest }
    await store.write(key, listed, Date.now())
    madeOf(newest)
    return listed
  })
  listReads.set(key, reading)
  void reading.catch(() => {}).finally(() => { if (listReads.get(key) === reading) listReads.delete(key) })
  return reading
}
const pullLists = (deps: ManagedHttpDeps) => pullListStore<PullList>(deps.db, deps.config.debug)
const pullListKey = (repoId: number) => `${repoId}\0${PULLS_READ_VERSION}\0${AGENTS_READ_VERSION}\0${PULSE_YEAR_VERSION}`
function keptPulls(deps: ManagedHttpDeps, repoId: number, fullName: string, token: string, need: number | null, further?: true | 'year', madeOf?: MadeOf): Promise<PullList>
function keptPulls(deps: ManagedHttpDeps, repoId: number, fullName: string, token: string, need: number, further: false, madeOf?: MadeOf): Promise<PullList | null>
function keptPulls(deps: ManagedHttpDeps, repoId: number, fullName: string, token: string, need: number | null, further: Further = true, madeOf?: MadeOf) {
  return keptList(pullLists(deps), pullListKey(repoId),
    (since, kept, asked, topped) => readPulls(fullName, token, since, kept, globalThis.fetch, asked, topped), need, further, madeOf)
}
const keptIssues = (deps: ManagedHttpDeps, repoId: number, fullName: string, token: string, need: number | null, madeOf: MadeOf) =>
  keptList(issueListStore<IssueList>(deps.db, deps.config.debug), `${repoId}\0${ISSUES_LIST_READ_VERSION}`,
    (since, kept, asked, topped) => readIssues(fullName, token, since, kept, globalThis.fetch, asked, topped), need, true, madeOf) as Promise<IssueList>

// The repository's branches and tags, as every tab keeps them: read now where `fresh`, or where stale and
// `current`. Where one read behind an answer is at a commit none was, they are gone on from by `behind`,
// for the next to find it done.
async function allHeads(deps: ManagedHttpDeps, repoId: number, fullName: string, token: string,
  { fresh = false, behind, madeOf = () => {}, ...options }: Pick<KeptOptions<AllHeads>, 'stored' | 'fresh' | 'current' | 'asker' | 'staleMs'>
    & { behind?: (heads: AllHeads) => Promise<unknown>; madeOf?: MadeOf } = {}) {
  const key = `${repoId}\0heads`, stamp = refsStampOf(deps, repoId, fullName, token)
  const read = async (_madeOf: MadeOf, held: AllHeads | null) => {
    const heads = await repositoryAllHeads(fullName, token, held)
    if (held && !fresh && behind) {
      const were = new Set(held.heads.map(head => head.sha))
      if (heads.heads.some(head => !were.has(head.sha))) trackBehind(deps, behind(heads).catch((err: unknown) => { console.warn('managed: repository read failed:', err) }))
    }
    return heads
  }
  const answer = await keptAnswer(deps, key, read, { ...options, fresh, stamp: fresh ? null : stamp, view: true })
  madeOf(answer.at)
  return answer
}

// What every branch's list opens with, glued from the many rows of its pages and squashed pull requests, kept in
// one: told while its branches are at the commits it lists from (`starts`), and no page is kept along it but those
// that were (`tops`), by which it may go on.
interface Glued { starts: string[]; tops: string[]; commits: HistoryCommit[]; pulls: SquashedPull[] }
const gluedKey = (repoId: number) => `${repoId}\0glued\0${COAUTHORS_READ}`
// Without what no answer tells: lines, author times and agents' marks.
const gluedCommit = ({ additions: _additions, deletions: _deletions, authoredAt: _authoredAt, authorZone: _authorZone, marks: _marks, marked: _marked, ...told }: HistoryCommit) => told
// The pages kept from a commit listed or the next of one, but `tops`; none are looked for where as many are listed as may be.
function pagesAlong(pages: HistoryPages, { tops, commits }: Glued) {
  const were = new Set(tops)
  return commits.length >= HISTORY_GLUED ? new Map<string, HistoryCommit[]>()
    : pages.read([...new Set(commits.flatMap(commit => [commit.sha, ...commit.parents]))].filter(sha => !were.has(sha)))
}
async function keepGlued(deps: ManagedHttpDeps, repoId: number, pages: HistoryPages, glued: Glued) {
  const along = await pagesAlong(pages, glued), listed = new Set(glued.commits.map(commit => commit.sha))
  // Kept since it was listed: the next answer goes on by it.
  if ([...along.values()].some(page => page.some(commit => !listed.has(commit.sha)))) return
  await repositoryViewStore(deps.db, deps.config.debug).write(gluedKey(repoId), { starts: glued.starts, tops: [...along.keys()], commits: glued.commits.map(gluedCommit),
    pulls: glued.pulls.map(pull => ({ ...pull, commits: pull.commits.map(gluedCommit) })) }, Date.now())
}

// The default branch's (`name`) own page of commits, shown while every branch's is read; null
// for an empty repository.
async function defaultPage(deps: ManagedHttpDeps, repoId: number, fullName: string, token: string, asker: Asker, name: string, pages: HistoryPages) {
  const { sha, at } = await defaultTip(deps, repoId, fullName, token, { asker })
  if (sha === null) return null
  const { commits } = await historyFrom(fullName, token, [sha], pages, globalThis.fetch, HISTORY_PAGE)
  return { all: true, partial: true, commits, branches: [{ name, sha }], tags: [], defaultBranch: name, unread: [], cut: false, more: false, stale: at }
}

// From the Commits tab's fresh branch heads where there are some, else read
// alone and kept; `current` rereads a stale one now, else one kept `within` is told.
async function defaultTip(deps: ManagedHttpDeps, repoId: number, fullName: string, token: string,
  { asker, staleMs = asker?.staleMs ?? REPOSITORY_READ_FRESH_MS, within = REPOSITORY_READ_KEPT_MS, madeOf = () => {}, ...options }:
    Pick<KeptOptions<object>, 'current' | 'asker' | 'staleMs' | 'within'> & { madeOf?: MadeOf } = {}) {
  const heads = await repositoryViewStore(deps.db, deps.config.debug).read(`${repoId}\0heads`)
  const all = heads?.value as AllHeads | undefined
  const tip = all?.heads.find(head => head.name === all.defaultBranch)?.sha
  if (isSha(tip) && Date.now() - heads!.at < staleMs) { madeOf(heads!.at); return { sha: tip, kept: true, stale: false, at: heads!.at } }
  const { value, ...read } = await keptAnswer(deps, `${repoId}\0pulse-head`, async () => ({ sha: await defaultHead(fullName, token) }),
    { ...options, asker, staleMs, stamp: refsStampOf(deps, repoId, fullName, token), view: true, within })
  // Of the two kept, the later read, so no answer goes back on one before it.
  const told = isSha(tip) && heads!.at > read.at ? { ...read, sha: tip, at: heads!.at } : { ...read, sha: value.sha }
  madeOf(told.at)
  return told
}

const pulseMergesKey = (repoId: number) => `${repoId}\0pulse-merges\0${PULSE_YEAR_VERSION}`

// What walks of the default branch's year found, for the Pulse and the Agents
// tab, which takes only pages with their commits' marks (`marks`).
const keptYearWalk = (deps: ManagedHttpDeps, repoId: number, marks = false) => keptWalk(pulseWalkStore<KeptWalk>(deps.db, deps.config.debug),
  `${repoId}\0${COAUTHORS_READ}\0${PULSE_YEAR_VERSION}`, historyPages(deps, repoId, true, marks))

// The merges the Pulse last read through, for the Commits tab to tell squashed
// pull requests by; null where none are kept or the read isn't finished.
async function pulseMerges(deps: ManagedHttpDeps, repoId: number): Promise<KnownMerges | null> {
  const kept = (await repositoryViewStore(deps.db, deps.config.debug).read(pulseMergesKey(repoId)))?.value as AgentMerges | undefined
  if (!kept || kept.next || kept.through === null || !Array.isArray(kept.pulls)) return null
  return { numbers: new Map(kept.pulls.map(([sha, , number]) => [sha, number ?? null])), from: Math.max(kept.reach ?? Number.NEGATIVE_INFINITY, pulseSince(52, Date.now())),
    to: kept.through }
}

// Null for a commit no pull request was squashed into. One kept before its
// commits' co-authors were read is read again.
function historySquashes(deps: ManagedHttpDeps, repoId: number): Squashes {
  const named = (pull: SquashedPull | undefined) => Array.isArray(pull?.commits) && pull.commits.every(commit => Array.isArray(commit.named))
  return keptEach(historySquashStore<KeptSquash>(deps.db, deps.config.debug), `${repoId}\0${COAUTHORS_READ}\0`,
    pull => pull === null || named('undecided' in pull ? pull.undecided : pull))
}

type WholeAnswer<T = object> = (fullName: string, token: string, user: StoredUser) => Promise<{ value: T; kept: boolean }>
// A GET of a whole repository (`repoId`), only for readers whose grants reach all of it, with a
// token. `read` is null where the rest of the query is bad. A kept answer is sent at once, a fresh
// one once access is checked again. What `unread` tells from the app's own data alone skips GitHub.
function wholeRead(read: (deps: ManagedHttpDeps, repoId: number, query: URLSearchParams) => WholeAnswer | null,
  unread: (deps: ManagedHttpDeps, repoId: number) => Promise<object | null> = () => Promise.resolve(null)) {
  return async ({ res, deps, cookie, query, s }: DataAsked): Promise<void> => {
    const repoId = askedRepoId(query)
    const answer = repoId === null ? null : read(deps, repoId, query)
    if (repoId === null || !answer) { sendJson(res, 400, { error: 'bad-request' }); return }
    const access = await wholeRepositoryAccess(deps, cookie, repoId, s)
    if ('error' in access) { sendRefusal(res, access); return }
    const told = await unread(deps, repoId)
    if (told) { sendJson(res, 200, await withAppUsers(deps.db, told)); return }
    const answered = await readWholeRepositoryOf(deps, cookie, access, answer)
    if ('error' in answered) { sendRefusal(res, answered); return }
    await sendPackedJson(res, 200, await withAppUsers(deps.db, answered.value))
  }
}

type Refusal = { status: number; error: string; retryAfter?: number }
const refusal = (status: number, error: string, retryAfter?: number | null): Refusal => ({ status, error, ...retryAfter == null ? {} : { retryAfter } })
function sendRefusal(res: ServerResponse, { status, error, retryAfter }: Refusal) {
  sendJson(res, status, { error }, retryAfter == null ? {} : { 'retry-after': String(retryAfter) })
}
// A token GitHub rejects is GitHub failing (502), not the reader's session.
const githubRefusal = (err: GithubApiError) => refusal(err.status === 401 ? 502 : err.status, err.message, err.retryAfter)
// `repo` by id or by name; a name matching none or several of the reader's
// repositories is none of theirs.
type WholeAccess = { repo: SelectedRepo; user: StoredUser }
async function wholeRepositoryAccess(deps: ManagedHttpDeps, cookie: string | undefined, repo: number | string, given?: UserSession): Promise<WholeAccess | Refusal> {
  const s = given ?? await readSession(deps.config, deps.db, cookie, Date.now())
  if (s == null) return refusal(401, 'unauthenticated')
  if (!roleAtLeast(s.user.role, 'view')) return refusal(403, 'forbidden')
  const grants = await repositoryGrants(deps, s.user)
  const ids = typeof repo === 'number' ? [repo] : grants.repos.filter(item => item.fullName.toLowerCase() === repo.toLowerCase()).map(item => item.repoId)
  return ids.length === 1 ? wholeAccessIn(grants, s.user, ids[0]!) : refusal(404, 'no-repository')
}
function wholeAccessIn(grants: Awaited<ReturnType<typeof repositoryGrants>>, user: StoredUser, repoId: number): WholeAccess | Refusal {
  const access = repositoryAccessIn(grants, repoId, '')
  if (!access) return refusal(404, 'no-repository')
  if (access.virtualEntries !== null) return refusal(404, 'no-directory')
  return { repo: access.repo, user }
}
// A fresh (not kept) answer stands only once access is checked again.
async function readWholeRepositoryOf<T>(deps: ManagedHttpDeps, cookie: string | undefined, access: WholeAccess, answer: WholeAnswer<T>): Promise<{ value: T; kept: boolean } | Refusal> {
  try {
    const reader = await repositoryReader(deps, access.user.id, access.repo)
    const token = reader.readToken()
    if (!token) return refusal(403, 'github-token-required')
    const answered = await answer(access.repo.fullName, token, access.user)
    if (answered.kept) return answered
    await reader.recheckAccess()
    const current = await wholeRepositoryAccess(deps, cookie, access.repo.repoId)
    if ('error' in current) return current
    if (!sameRepository(current.repo, access.repo)) return refusal(409, 'repository-changed')
    return answered
  } catch (err) {
    if (err instanceof GithubApiError) return githubRefusal(err)
    throw err
  }
}

// Read with the reader's own GitHub access and held to its hash. One named
// without a path is looked for only in a repository whose dependency review is
// on; one named by hash alone only as kept. A failure to read or apply throws.
async function npmPatchOf(deps: ManagedHttpDeps, cookie: string | undefined, patch: RequestedPatch): Promise<ReadPatch | Refusal> {
  if (!('repoId' in patch)) return keptPatchOf(deps, cookie, patch.hash)
  const access = await wholeRepositoryAccess(deps, cookie, patch.repoId)
  if ('error' in access) return access
  const { repoId } = access.repo, { hash, commit, path } = patch
  const read = await readWholeRepositoryOf(deps, cookie, access, async (fullName, token) => {
    const asked: GithubAsked = { github: false }, kept = patchStore(deps.db, deps.config.debug)
    const listed = async () => (await deps.db.repoDependencyReview(repoId))?.enabled ? repositoryTree(fullName, token, commit, commitTreeKept(deps, repoId)) : null
    const value = path === undefined ? await foundPatch(fullName, token, { hash, repoId, commit }, kept, listed, asked)
      : await readPatch(fullName, token, { hash, repoId, commit, path }, kept, asked)
    return { value, kept: !asked.github }
  })
  return 'error' in read ? read : read.value
}
// Only from a repository the reader can read all of; GitHub is never asked.
async function keptPatchOf(deps: ManagedHttpDeps, cookie: string | undefined, hash: string): Promise<ReadPatch | Refusal> {
  const s = await readSession(deps.config, deps.db, cookie, Date.now())
  if (s == null) return refusal(401, 'unauthenticated')
  if (!roleAtLeast(s.user.role, 'view')) return refusal(403, 'forbidden')
  const grants = await repositoryGrants(deps, s.user)
  const readable = grants.repos.flatMap(repo => { const whole = wholeAccessIn(grants, s.user, repo.repoId); return 'error' in whole ? [] : [whole] })
  const held = await keptPatch(readable.map(one => one.repo.repoId), hash, patchStore(deps.db, deps.config.debug))
  const access = held && readable.find(one => one.repo.repoId === held.source.repoId)
  if (!access) return refusal(404, 'patch-not-kept')
  const read = await readWholeRepositoryOf(deps, cookie, access, () => Promise.resolve({ value: held, kept: true }))
  return 'error' in read ? read : read.value
}
const patchFields = (field: (key: string) => unknown) => requestedPatch({ hash: field('patchHash'), repoId: field('patchRepoId'), commit: field('patchCommit'), path: field('patchPath') })

// Kept with open pull requests' commits, which are never sent (keptPullCommits
// reads them).
const handleRepositoryIssues = wholeRead((deps, repoId, query) => {
  const kind = query.get('kind')
  const state = query.get('state') ?? 'open'
  const after = query.get('after')
  if ((kind !== 'issues' && kind !== 'pulls') || (state !== 'open' && state !== 'closed') || (after !== null && !ISSUES_CURSOR.test(after))) return null
  return async (fullName, token) => {
    // A pull request's tile shows its checks, which move without its update
    // time, so only issues trust the change stamp.
    const read = await keptAnswer(deps, issuesKey(repoId, kind, state, after), async () => {
      const slow = kind === 'pulls' ? await slowPulls(deps, repoId, state, after) : null
      const { size, ...page } = await repositoryIssues(fullName, token, kind, state, after, slow?.size)
      return { kind, state, ...page, ...size === undefined ? {} : { slow: { size, since: slow?.since ?? Date.now() } satisfies SlowPulls } }
    }, { asker: askerOf(token, query), stamp: kind === 'issues' ? stampOf(deps, repoId, fullName, token) : null, view: after === null, current: after !== null })
    const { commits: _commits, slow: _slow, ...page } = read.value
    return { value: { ...page, readAt: read.at, ...after === null ? toldStale(read) : {} }, kept: read.kept }
  }
})
const issuesKey = (repoId: number, kind: string, state: string, after: string | null) => `${repoId}\0issues\0${ISSUES_READ_VERSION}\0${kind}\0${state}\0${after ?? ''}`
// How many pull requests GitHub answers of a page it is too slow for the whole
// of, kept with it, and `since` when: a try too slow takes ten seconds, so the
// whole is asked for again only a day later, however often it is read meanwhile.
interface SlowPulls { size: number; since: number }
const SLOW_PULLS_MS = 24 * 60 * 60_000
// Of this page, else of the first.
async function slowPulls(deps: ManagedHttpDeps, repoId: number, state: string, after: string | null) {
  const kept = (after === null ? null : await repositoryReadStore(deps.db, deps.config.debug).read(issuesKey(repoId, 'pulls', state, after)))
    ?? await repositoryViewStore(deps.db, deps.config.debug).read(issuesKey(repoId, 'pulls', state, null))
  const slow = (kept?.value as { slow?: SlowPulls } | undefined)?.slow
  return slow && Date.now() - slow.since < SLOW_PULLS_MS ? slow : null
}
// A team's Dependencies keeps its own, smaller pages of open pull requests.
const openPullsKey = (repoId: number, after: string | null, label: string | null) =>
  `${repoId}\0open-pulls\0${OPEN_PULLS_READ}\0${after ?? ''}${label === null ? '' : `\0label\0${label}`}`

// A repository's pull requests as kept, however long since, topped up behind
// them where no longer fresh, which one asking again waits for; read on as asked for more of the year than kept.
async function agentPullsAnswer(deps: ManagedHttpDeps, repoId: number, fullName: string, token: string, cursor: string | null, asker: Asker) {
  const stored = await pullLists(deps).read(pullListKey(repoId))
  // One read within LIST_FRESH_MS is told as it is (keptList).
  let stale = stored !== null && cursor === null && Date.now() - stored.at >= Math.max(LIST_FRESH_MS, asker.staleMs)
  let kept = stored !== null, list = stored?.value ?? null
  if (list && stale && !isLimited(deps, asker)) {
    // Those updated since alone, for the client's own next to find its turn soon.
    const to = pullsReadTo(list)
    const topped = keptPulls(deps, repoId, fullName, token, Number.isFinite(to) ? to : null).catch(async (err: unknown) => {
      noteLimit(deps, asker, err)
      if (refusedRead(err)) await pullLists(deps).remove(pullListKey(repoId))
      throw err
    })
    trackBehind(deps, topped.catch((err: unknown) => { console.warn('managed: repository read failed:', err) }))
    const now = asker.until === null ? null : await readWithin(topped, asker.until)
    kept = asker.until === null
    stale = now === null
    list = now ?? list
  }
  const { after, past, ...part } = await agentPullsPart(fullName, token, cursor, list ?? await keptPulls(deps, repoId, fullName, token, null), need => {
    kept = false
    return keptPulls(deps, repoId, fullName, token, need, 'year')
  })
  return { value: { ...part, ...past === undefined ? {} : { past }, more: after !== null, after, ...toldStale({ stale, at: stored?.at ?? 0 }) }, kept: kept && past === undefined }
}

// A part of the Agents tab from its start, as kept, however long since, while it is read again behind it.
async function agentPartAnswer(deps: ManagedHttpDeps, repoId: number, fullName: string, token: string, part: Exclude<AgentPart, 'pulls'>, asker: Asker) {
  const stamp = (part === 'branches' ? refsStampOf : stampOf)(deps, repoId, fullName, token)
  const key = `${repoId}\0agents\0${AGENTS_READ_VERSION}\0${part}`, { staleMs } = asker
  if (part === 'branches') {
    const read = await keptAnswer(deps, key, async madeOf => {
      const heads = await allHeads(deps, repoId, fullName, token, { current: true, staleMs, madeOf })
      return { branches: await agentBranches(fullName, token, heads.value, branchTips(deps, repoId)) }
    }, { asker, stamp, view: true })
    return { value: { ...read.value, ...toldStale(read) }, kept: read.kept }
  }
  if (part === 'issues') {
    const read = await keptAnswer(deps, key, async madeOf => ({ issues: await latestIssues(fullName, token, () => keptIssues(deps, repoId, fullName, token, null, madeOf)) }),
      { asker, stamp, view: true })
    return { value: { ...read.value, ...toldStale(read) }, kept: read.kept }
  }
  const read = await keptAnswer(deps, key, async madeOf => {
    const [{ sha: head }, pulls] = await Promise.all([defaultTip(deps, repoId, fullName, token, { current: true, staleMs, madeOf }), pullLists(deps).read(pullListKey(repoId))])
    // Beside the walk, which may fail first.
    const authored = alone(head === null ? Promise.resolve([]) : authoredCommits(fullName, token, head, authoredLists(deps, repoId), globalThis.fetch))
    // Those the pull requests kept brought, GitHub not asked of them.
    const merged = new Set((pulls?.value.rows ?? []).flatMap(row => row.merged ? [row.merged.sha, ...row.merged.own ?? []] : []))
    const first = pulseSince(52, Date.now())
    const walk = keptYearWalk(deps, repoId, true)
    const known = await walk.read()
    const year = head === null ? null : await yearCommits(fullName, token, head, first, walk.pages, globalThis.fetch, first, () => {}, known)
    if (year) await walk.write(known, year.walked, first)
    return agentCommitsPart(fullName, token, { walked: year?.walked ?? [], reading: year && !year.complete && !year.tooMany ? year.read : null, merged, authored: await authored },
      commitPulls(deps, repoId))
  }, { asker, stamp, view: true, unfinished: value => value.reading !== null })
  return { value: { ...read.value, more: read.value.after !== null, ...toldStale(read) }, kept: read.kept }
}

// The pull requests come from those kept for the Pulse too (keptPulls).
const handleRepositoryAgents = wholeRead((deps, repoId, query) => {
  const cursors = { pulls: query.get('pulls'), commits: query.get('commits') }
  const asked = query.get('part')
  const part = AGENT_PARTS.find(name => name === asked) ?? null
  // A part takes its own cursor alone.
  const others = part === null ? asked !== null : (part !== 'pulls' && cursors.pulls !== null) || (part !== 'commits' && cursors.commits !== null)
  if (others || (cursors.pulls !== null && !ISSUES_CURSOR.test(cursors.pulls)) || (cursors.commits !== null && !COMMITS_CURSOR.test(cursors.commits))) return null
  return async (fullName, token) => {
    const page = () => keptAnswer(deps, `${repoId}\0agents\0${AGENTS_READ_VERSION}\0${cursors.pulls ?? ''}\0${cursors.commits ?? ''}`,
      madeOf => repositoryAgents(fullName, token, cursors, historyPages(deps, repoId, true, true), commitPulls(deps, repoId), {
        pulls: () => keptPulls(deps, repoId, fullName, token, null, true, madeOf), issues: () => keptIssues(deps, repoId, fullName, token, null, madeOf),
        head: async () => (await defaultTip(deps, repoId, fullName, token, { current: true, madeOf })).sha,
        heads: async () => (await allHeads(deps, repoId, fullName, token, { current: true, madeOf })).value,
        tips: branchTips(deps, repoId), authored: authoredLists(deps, repoId),
      }), { stamp: stampOf(deps, repoId, fullName, token) })
    if (part === null) return page()
    if (cursors.commits !== null) {
      const { value: { commits, after }, kept } = await page()
      return { value: { commits, more: after.commits !== null, after: after.commits }, kept }
    }
    const asker = askerOf(token, query)
    const { value, kept } = part === 'pulls' ? await agentPullsAnswer(deps, repoId, fullName, token, cursors.pulls, asker)
      : await agentPartAnswer(deps, repoId, fullName, token, part, asker)
    return { value: { ...value, ...cursors.pulls === null ? { agents: namedAgents() } : {} }, kept }
  }
})

// `readAt` lets a reader holding two reads of the same tell the later.
const handleRepositoryItem = wholeRead((deps, repoId, query) => {
  const number = itemNumber(query.get('number'))
  if (number === null) return null
  return async (fullName, token) => {
    const { value, kept, at } = await keptAnswer(deps, `${repoId}\0item\0${ISSUES_READ_VERSION}\0${number}`, () => repositoryItem(fullName, token, number),
      { current: true, asker: askerOf(token, query) })
    return { value: { ...value, readAt: at }, kept }
  }
})

// GET /api/admin/repositories/pull: read anew each time, as a PR's head moves with each push; GitHub
// answers an unchanged one without counting it against the reader's rate.
const handleRepositoryPull = wholeRead((_deps, _repoId, query) => {
  const number = itemNumber(query.get('number'))
  return number === null ? null : async (fullName, token) => ({ value: await repositoryPull(fullName, token, number), kept: false })
})

// GraphQL takes an Int, at most 2³¹ − 1.
function itemNumber(text: string | null): number | null {
  const number = Number(text)
  return /^[1-9]\d{0,9}$/u.test(text ?? '') && number <= 2 ** 31 - 1 ? number : null
}

// A pull request's commits are kept by its number (its head moves with each push),
// and what they tell by the commits; reviews are read afresh, as they're published
// meanwhile. Several pull requests (`numbers=`) share one access check before and after.
const MAX_ASKED_PULLS = 20
const PULLS_AT_ONCE = 3
const handleRepositoryPullDependencies = wholeRead((deps, repoId, query) => {
  const review = query.get('review') === '1'
  const remaining = query.get('remaining') === '1'
  // Tiles (`listed=1`) take their commits from the kept list page where it has them.
  const tiles = query.get('listed') === '1'
  const listed = query.get('numbers')
  const numbers = listed === null ? [itemNumber(query.get('number'))] : listed.split(',').map(text => itemNumber(text))
  if (numbers.length > MAX_ASKED_PULLS || numbers.some(number => number === null) || new Set(numbers).size < numbers.length
    || !['1', null].includes(query.get('review')) || !['1', null].includes(query.get('listed')) || !['1', null].includes(query.get('remaining'))
    || (remaining && !review)) return null
  return async (fullName, token, user) => {
    const commits = tiles ? await keptPullCommits(deps, repoId, numbers as number[]) : new Map<number, PullCommits>()
    if (listed === null) {
      const answer = await pullDependencyAnswer(deps, fullName, token, user, repoId, numbers[0]!, review, commits.get(numbers[0]!), undefined, remaining)
      return review ? { ...answer, value: { ...answer.value, ...await withDeltas(deps, [answer.value]) } } : answer
    }
    const answers = await pullDependencyAnswers(deps, fullName, token, user, repoId, numbers as number[], review, commits, undefined, remaining)
    return { value: { pulls: answers.value, ...review ? await withDeltas(deps, answers.value) : {} }, kept: answers.kept }
  }
})

// Stasis builds are asked for together once all answers are known, so the
// highest priority is built first; or added to `wants` for the caller to ask.
async function pullDependencyAnswers(deps: ManagedHttpDeps, fullName: string, token: string, user: StoredUser, repoId: number, numbers: number[], review: boolean,
  commits: Map<number, PullCommits> | undefined, wants?: StasisWant[], remaining = false) {
  const asking = wants ?? []
  const answers = await eachOf(numbers, PULLS_AT_ONCE, number => pullDependencyAnswer(deps, fullName, token, user, repoId, number, review, commits?.get(number), asking, remaining)
    .catch((err: unknown) => {
      // GitHub was asked, though it failed, so access is checked again after.
      if (err instanceof GithubApiError) return { value: { number, error: err.message }, kept: false }
      throw err
    }))
  if (!wants) stasisReader(deps).build(asking)
  return { value: answers.map(({ value }) => value), kept: answers.every(({ kept }) => kept) }
}

// `kept` where GitHub was asked for none of it.
async function pullDependencyAnswer(deps: ManagedHttpDeps, fullName: string, token: string, user: StoredUser, repoId: number, number: number, review: boolean,
  commits?: PullCommits, wants?: StasisWant[], remaining = false) {
  const kept = pullDependencyKept(deps, repoId)
  const reading: { told?: PullDependencies } = {}
  // With review on, lockfiles it leaves out are told to no one.
  const setting = await deps.db.repoDependencyReview(repoId)
  // Where the host names bases, one into the default branch is read without
  // its merge base (`baseless`): the branch's own state is told apart.
  const repo = setting?.enabled ? (await deps.db.listSelectedRepos()).find(row => row.repoId === repoId) : undefined
  const defaultBranch = repo ? repo.cachedDefaultBranch ?? repo.defaultBranch : null, into = deps.reviewedDependencies?.base ? defaultBranch : null
  const answered = commits ? { value: { baseRef: commits.baseRef, headRef: commits.headRef, fork: commits.fork, commits: `${commits.base}...${commits.head}` }, kept: true }
    : await keptAnswer(deps, `${repoId}\0pull-commits\0${PULL_DEPENDENCIES_READ}\0${number}`, async () => {
      const { told, ...read } = await pullDependenciesAt(fullName, token, number, kept, undefined, undefined, into)
      reading.told = told
      return read
    }, { stamp: stampOf(deps, repoId, fullName, token) })
  const baseless = into !== null && answered.value.baseRef === into
  const held = reading.told ?? (typeof answered.value.commits === 'string' ? await kept.read(pullKey(answered.value.commits, baseless)) : null)
  const pulled = { number, ...held ?? (await pullDependenciesAt(fullName, token, number, kept, undefined, commits, into)).told }
  // Each stasis.config.json is a directory of its own, none waited for.
  const asked: GithubAsked = { github: false }, wanted: StasisWant[] = []
  const scoped = setting?.enabled ? withReach(heldDependencies({ ...pulled, lockfiles: [...pulled.lockfiles, ...await stasisDirectories(deps, fullName, token, repoId, setting.lockfiles,
    pulled.base, pulled.head, asked, wanted, pullRefs(answered.value.baseRef, answered.value.headRef, answered.value.fork), pulled.baseless === true)] }, setting.lockfiles)) : pulled
  const now = review ? await deps.db.repoDependencyReviewState(repoId, user.id, reviewedPackages(scoped)) : null
  // Review turned off meanwhile tells all lockfiles, as where it is off.
  const state = now && setting?.enabled ? { ...now, lockfiles: setting.lockfiles } : now
  const told = review && !now && setting?.enabled && !(await deps.db.repoDependencyReview(repoId))?.enabled ? pulled : scoped
  const reviewed = deps.reviewedDependencies ?? null
  const { baseline, unread, error } = state && !reviewed ? await baselineFor(fullName, token, repoId, state, baselineKept(deps), lockfileKept(deps, repoId))
    : { baseline: null, unread: [], error: null }
  const parse = reviewed?.parseComments
  const comments = state && parse ? commentReviews({ fullName, number, token, parse, reviewers: accounts => repoReviewers(deps, repoId, accounts) }) : null
  const commented: PublishedReview[] = []
  const noting: CommentReviews | null = comments && (async wanting => {
    const read = await comments(wanting)
    commented.push(...read.reviews)
    return read
  })
  const patched = state ? await withPatchFiles(told, repoId, fullName, token, patchStore(deps.db, deps.config.debug), asked) : told
  const bases = new Map<string, ReviewedBase>(), wantedIn = new Map<string[], number>()
  const dependencies = await reviewedDependencies(patched, state, { baseline, baselineUnread: unread, baselineError: error, reviewed, commentReviews: noting, namedBases: bases, user: user.id,
    wantedIn, drafts: versions => deps.db.listOwnDraftReviews(user.id, versions), remaining })
  askBuilds(deps, wanted, wantedIn, wants)
  // For the copy button, leaving out reviews its comments already make. Its
  // versions let a team's Dependencies hide one copying only another's.
  const formatted = await formattedPull(reviewed, deps.db, user.id, told, state, { repository: fullName, number }, commented, bases)
  const intoOther = review && defaultBranch !== null && typeof answered.value.baseRef === 'string' && answered.value.baseRef !== defaultBranch
  return { value: { number: told.number, ...dependencies, ...formatted ? { formatted: formatted.text, formattedVersions: formatted.versions } : {}, ...intoOther ? { intoOther } : {} },
    kept: answered.kept && held !== null && !asked.github }
}

// None is waited for: builds still to be made go to `wanted`, asked for once
// the review is known (askBuilds). A fork's head is no commit of the repository's
// own, which Stasis refuses, so nothing is built for it.
function stasisDirectories(deps: ManagedHttpDeps, fullName: string, token: string, repoId: number, scope: LockfileScope, base: string | null, head: string,
  asked: GithubAsked, wanted: StasisWant[], refs: PullRefs = {}, baseless = false): Promise<DirectoryDependencies[]> {
  if (refs.fork) return Promise.resolve(stasisConfigs(scope).map(config => ({ paths: [config], error: 'stasis-failed', detail: 'commit-not-own' })))
  const reader = stasisReader(deps), reads = lockfileKept(deps, repoId)
  return Promise.all(stasisConfigs(scope).map(config => stasisDirectory(config, base, head, async commit => {
    const read = await reader.read(repoId, commit, config)
    const branch = commit === head ? refs.headRef : refs.baseRef
    if (read.status === 'pending') wanted.push({ repo: { repoId, fullName }, token, commit, config, ...branch === undefined ? {} : { branch }, priority: 0 })
    return read
  }, (commit, held) => lockedAt(fullName, token, commit, reads, held, asked), baseless)))
}

// A build's priority is how many versions wanting review the lockfiles beside
// its stasis.config.json add. Added to `wants` where given, else asked for now.
function askBuilds(deps: ManagedHttpDeps, wanted: StasisWant[], wantedIn: Map<string[], number>, wants?: StasisWant[]) {
  const ranked = wanted.map(want => ({ ...want, priority: wantingBeside(wantedIn, want.config) }))
  if (wants) wants.push(...ranked)
  else if (ranked.length > 0) stasisReader(deps).build(ranked)
}

// One per database; builds run in the build worker under the deployment's
// lease, behind the answer asking for them.
const stasisReaders = new WeakMap<ManagedDb, StasisDependencyReader>()
function stasisReader(deps: ManagedHttpDeps): StasisDependencyReader {
  let reader = stasisReaders.get(deps.db)
  if (!reader) {
    reader = stasisDependencyReader({
      store: stasisDependencyStore(deps.db, deps.config.debug),
      build: (input, github, token, signal) => buildRepositoryLockfile(deps.db, { input, github, token, cacheDir: deps.config.upstreamCacheDir ?? null }, signal),
      behind: work => { trackBehind(deps, work) },
      stopping: () => deps.isShuttingDown(),
    })
    stasisReaders.set(deps.db, reader)
  }
  return reader
}

// A repository reviewing no dependencies is answered without asking GitHub.
const handleRepositoryBranchDependencies = wholeRead((deps, repoId) => (fullName, token, user) => branchDependencyAnswer(deps, fullName, token, user, repoId),
  async (deps, repoId) => (await deps.db.repoDependencyReview(repoId))?.enabled ? null : { review: null })

// All its lockfiles are one directory, an unreadable one a directory of its own
// failing the review. `known` is the review setting where already read.
async function branchDependencyAnswer(deps: ManagedHttpDeps, fullName: string, token: string, user: StoredUser, repoId: number,
  known?: RepoDependencyReview | null, wants?: StasisWant[]): Promise<{ value: object; kept: boolean }> {
  const headRead = await defaultTip(deps, repoId, fullName, token)
  const head = headRead.sha
  if (!head) return { value: { head: null, review: null }, kept: false }
  const asked: GithubAsked = { github: !headRead.kept }
  const setting = known === undefined ? await deps.db.repoDependencyReview(repoId) : known
  if (!setting?.enabled) return { value: { head, review: null }, kept: false }
  const reads = lockfileKept(deps, repoId)
  const read = await lockedAt(fullName, token, head, reads, path => heldTo(setting.lockfiles, path), asked)
  const { packages, paths } = lockedIn(read)
  const wanted: StasisWant[] = []
  const locked = withReach({ base: head, head, cut: false, lockfiles: [
    { paths, added: [], more: 0, locked: packages.slice(0, MAX_LOCKED), moreLocked: Math.max(0, packages.length - MAX_LOCKED) },
    ...read.unread.map(path => ({ paths: [path], error: lockfileFormat(path) === 'bun' ? 'lockfile-unsupported' : 'lockfile-unreadable' })),
    ...await stasisDirectories(deps, fullName, token, repoId, setting.lockfiles, null, head, asked, wanted)] }, read.lockfiles)
  askBuilds(deps, wanted, new Map(), wants)
  const now = await deps.db.repoDependencyReviewState(repoId, user.id, reviewedPackages(locked))
  if (!now) return { value: { head, review: null }, kept: !asked.github }
  // Every patch is kept, named ones with their files, so a link can find it by hash alone.
  const told = await withPatchFiles(locked, repoId, fullName, token, patchStore(deps.db, deps.config.debug), asked, { keepNamed: true })
  const state = { ...now, lockfiles: setting.lockfiles }
  const reviewed = deps.reviewedDependencies ?? null
  const { baseline, unread: baselineUnread, error } = reviewed ? { baseline: null, unread: [], error: null }
    : await baselineFor(fullName, token, repoId, state, baselineKept(deps), reads, asked)
  return { value: await reviewedDependencies(told, state, { baseline, baselineUnread, baselineError: error, reviewed, user: user.id }), kept: !asked.github }
}

// For the dependency review settings to name the lockfiles and stasis.config.json
// files it holds to.
const handleRepositoryLockfiles = wholeRead((deps, repoId) => async (fullName, token) => {
  const head = (await defaultTip(deps, repoId, fullName, token)).sha
  if (!head) return { value: { head, lockfiles: [], configs: [] }, kept: false }
  const [lockfiles, tree] = await Promise.all([lockfilesAt(fullName, token, head, lockfileKept(deps, repoId)), repositoryTree(fullName, token, head, commitTreeKept(deps, repoId))])
  return { value: { head, lockfiles: lockfiles.map(({ path, format }) => ({ path, format })), configs: (tree?.files ?? []).filter(isStasisConfig) }, kept: false }
})

// Uses the reader's own GitHub token and re-checks access after reading, so a
// schedule can't name a lockfile its owner couldn't open.
async function handleScanScheduleLockfiles({ res, deps, cookie, query, s }: DataAsked): Promise<void> {
  const repoId = askedRepoId(query)
  if (repoId === null) { sendJson(res, 400, { error: 'bad-request' }); return }
  const authorize = (given?: UserSession) => authorizeRepository(res, deps, cookie, repoId, '', false, given)
  const access = await authorize(s)
  if (!access || !requireRole(res, access.user, 'manage')) return
  try {
    const reader = await repositoryReader(deps, access.user.id, access.repo)
    const token = reader.readToken()
    if (!token) { sendJson(res, 403, { error: 'github-token-required' }); return }
    const head = (await defaultTip(deps, repoId, access.repo.fullName, token)).sha
    const tree = head ? await repositoryTree(access.repo.fullName, token, head, commitTreeKept(deps, repoId)) : null
    const current = await stillAuthorized(res, reader, authorize, access.repo)
    if (!current || !requireRole(res, current.user, 'manage')) return
    const grants = await contentAccess(deps.db, current.user)
    const files = new Set(tree?.files ?? [])
    const lockfiles = [...files].filter(path => isScheduleLockfile(path) && grants.report({ repoId, repoDirectory: lockfileDirectory(path) })).toSorted()
      .map(path => ({ path, configured: files.has(lockfileDirectory(path) ? `${lockfileDirectory(path)}/stasis.config.json` : 'stasis.config.json') }))
    sendJson(res, 200, { repoId, head, lockfiles, cut: tree?.cut ?? false })
  } catch (err) {
    answerGithubFailure(res, err)
  }
}

// Room for 100 target paths and 8 scans of 10 prompts each.
const MAX_SCHEDULE_BODY_BYTES = 1024 * 1024

// PATCH with `{ enabled }` alone pauses or resumes, which an admin may do to any
// schedule; any other PATCH replaces it and is the owner's alone.
async function handleScanSchedules({ req, res, deps, id, s }: DataAsked): Promise<void> {
  const method = req.method ?? 'GET'
  if (!(id ? ['PATCH', 'DELETE'] : ['GET', 'POST']).includes(method)) { send405(res, id ? 'PATCH, DELETE' : 'GET, POST'); return }
  if (!(method === 'GET' ? requireRole(res, s.user, 'manage') : mayMutate(req, res, s, 'manage'))) return
  if (method === 'GET') { sendJson(res, 200, { schedules: await deps.db.listScanSchedules(s.session.id) }); return }
  if (method === 'DELETE') {
    await deps.db.deleteScanSchedule(s.session.id, id)
    sendJson(res, 200, { ok: true }); return
  }
  const body = await readBodyFields(req, res, MAX_SCHEDULE_BODY_BYTES)
  if (!body) return
  if (id && Object.keys(body).length === 1 && 'enabled' in body) {
    const { enabled } = body
    if (typeof enabled !== 'boolean') { sendJson(res, 400, { error: 'bad-enabled' }); return }
    sendJson(res, 200, await deps.db.setScanScheduleEnabled(s.session.id, id, enabled, Date.now())); return
  }
  const parsed = parseScheduleInput(body, MANAGED_SCAN_MODELS)
  if (!parsed.ok) { sendJson(res, 400, { error: parsed.error }); return }
  sendJson(res, id ? 200 : 201, await deps.db.saveScanSchedule(s.session.id, id || null, parsed.schedule, Date.now()))
}

// A target built behind no request, as handleCreateBundle builds one: with the
// entries its stasis.config.json lists, at the default branch head, with the
// owner's own GitHub access. The owner's access is checked as saving checks it,
// before the build and again before the bundle is kept.
export function scheduledTargetRunner(deps: ManagedHttpDeps): RunScheduledTarget {
  return async (target, signal) => {
    let commit: string | null = null
    const ended = (state: ScheduledOutcome['state'], error: string | null): ScheduledOutcome => ({ state, commit, error, scanStatus: null })
    const directory = lockfileDirectory(target.path)
    const authorize = async () => {
      const owner = await deps.db.getUser(target.owner.id)
      if (!owner || !roleAtLeast(owner.role, 'manage')) return { refused: 'owner-role' as const }
      const access = repositoryAccessIn(await repositoryGrants(deps, owner), target.repoId, directory)
      if (!access) return { refused: 'no-repository' as const }
      if (access.virtualEntries !== null) return { refused: 'target-scope' as const }
      return { refused: null, owner, repo: access.repo, scopes: access.scopes }
    }
    try {
      const access = await authorize()
      if (access.refused !== null) return ended('skipped', access.refused)
      const user = await repositoryBrowserUser(deps, target.owner.id)
      if (!user.token) return ended('skipped', 'github-token-required')
      const reader = await repositoryBrowser(deps, user).reader(access.repo)
      commit = (await defaultTip(deps, target.repoId, access.repo.fullName, reader.readToken() ?? user.token, { current: true })).sha
      if (!commit) return ended('failed', 'no-head')
      if (target.onlyChanged && commit === target.builtCommit) return ended('unchanged', null)
      // Strict, and not the browser's kept listing: the config's entries alone, all of them,
      // the listing failing where GitHub fails any of its reads.
      const listing = await reader.directory(directory, commit, true)
      if (!listing.entries.some(entry => entry.path === target.path && entry.type === 'file')) return ended('skipped', 'no-lockfile')
      const entries = listing.configEntryPoints ?? []
      if (entries.length === 0) return ended('skipped', 'no-entries')
      const input = parseBundleBuild({ repoId: target.repoId, commit, entries, ...reader.defaultBranch ? { branch: reader.defaultBranch } : {} })
      signal.throwIfAborted()
      const commitCached = cacheCommitDetails(deps.db, reader, target.repoId, commit)
      const built = await buildScheduledBundle(deps.db, {
        input, github: access.repo.fullName, token: reader.readToken(), maxBytes: deps.config.maxBundleBytes, scopes: access.scopes,
        cacheDir: deps.config.upstreamCacheDir ?? null,
      }, signal)
      await commitCached
      await reader.recheckAccess()
      const current = await authorize()
      if (current.refused !== null) return ended('skipped', current.refused)
      if (!sameRepository(current.repo, access.repo)) return ended('skipped', 'repository-changed')
      if (scopedDirectory(built.directory, current.scopes) !== null) return ended('skipped', 'build-scope')
      const bundleId = await keepScheduledBundle(deps, target, current.owner, built, input.conditions)
      if (bundleId === null) return ended('skipped', 'bundle-conflict')
      return { state: 'built', commit, error: null, scanStatus: await submitScheduledScans(bundleId, target) }
    } catch (error) {
      // Not run now where its slot was another's, or the server is stopping.
      if (signal.aborted || deferredBuild(error)) return null
      if (error instanceof BundleBuildError) return ended('failed', error.code)
      if (error instanceof ManagedMutationError) return ended('skipped', error.message)
      if (error instanceof GithubApiError) return ended(refusedRead(error) ? 'skipped' : 'failed', error.message)
      throw error
    }
  }
}

// As storeUploadedBundle keeps a build, authorized as its uploader, the
// schedule's owner, has access as it is stored. An identical bundle already
// kept keeps its name, which is its uploader's to change, and is none (null)
// where the owner can't read it, as sendUploadedBundle's bundle-conflict.
async function keepScheduledBundle(deps: ManagedHttpDeps, target: ScheduledTarget, owner: StoredUser,
  built: { bytes: Buffer; directory: string; filename: string }, buildConditions: BundleBuildConditions | null): Promise<string | null> {
  const id = randomUUID(), integrity = bundleIntegrity(built.bytes), kind = bundleKind(built.filename)
  const existing = await deps.db.getBundleByIntegrity(integrity) ?? await insertBundleBytes(deps, {
    id, integrity, filename: built.filename, kind, provenance: 'build', buildConditions,
    uploadedBy: target.owner.id, uploadedByLogin: target.owner.login, repoId: target.repoId, repoDirectory: built.directory,
  }, built.bytes, { asUploader: true })
  if (existing) {
    await deps.db.reuseBundle(existing.id, { provenance: 'build', filename: built.filename, kind, rename: false, buildConditions })
    if (!(await canAccessBundle(deps, owner, existing.id))) return null
  }
  const kept = existing?.id ?? id
  await deps.db.linkReportsToBundle(integrity, kept, owner.role === 'admin' ? undefined : owner.id)
  prebuildBundle(deps, kept)
  return kept
}

// One ndjson stream for a team's Dependencies tab: per repository `{ repoId, branch, pulls }`
// (or `branch: null`, or `error`), then `{ repoId, dependencies }` batches, then `{ done: true }`
// or, out of time, `{ done: false, unread }`.
const TEAM_REPOSITORIES_AT_ONCE = 4
const TEAM_DEPENDENCIES_MS = 240_000
const TEAM_PULL_PAGES = 20
// Enough page reads for TEAM_PULLS at the smallest page size.
const TEAM_PULLS = 1000
const TEAM_PULL_READS = TEAM_PULLS / OPEN_PULLS_SIZES.at(-1)!
const TEAM_PULLS_TOGETHER = 20
const PARTIAL_ACCESS = new Set(['no-directory', 'no-repository'])
type TeamDependencyLine = Record<string, unknown> & { repoId?: number }
type TeamPull = { number: number; touchesLockfile?: boolean | null; base?: string; draft?: boolean }
// One whose base, or the default branch, is unknown counts as onto the default.
const ontoDefault = (item: TeamPull, defaultBranch: string | null) => !defaultBranch || !item.base || item.base === defaultBranch
// Whether pull requests into other branches than the default, and drafts, are read too.
type TeamEvery = { branch: boolean; draft: boolean }
async function handleTeamDependencies({ res, deps, cookie, s, id: teamId, query }: DataAsked): Promise<void> {
  const deadline = Date.now() + TEAM_DEPENDENCIES_MS
  const every = { branch: query.get('branches') === 'all', draft: query.get('drafts') === 'all' }
  const named = query.get('repoIds')
  const only = named === null ? null : new Set(named.split(',').map(Number))
  if ((only && (only.size === 0 || only.size > 1000 || [...only].some(id => !isId(id)))) || !['1', null].includes(query.get('kept'))) {
    sendJson(res, 400, { error: 'bad-request' }); return
  }
  const snapshot = await teamSnapshot(deps.db, s.session.id, teamId)
  const repoIds = [...new Set(snapshot.repositories.map(repo => repo.repoId))].filter(id => !only || only.has(id))
  const grants = await repositoryGrants(deps, s.user)
  const settings = await deps.db.getRepoDependencyReviews(repoIds)
  const out = openLines(res)
  let stopped = false
  // The stream runs for minutes and kept answers ask nothing again, so access
  // is rechecked before writing; the answer is cut short once it is lost.
  const send = async (...lines: TeamDependencyLine[]) => {
    if (stopped) return false
    const now = await readSession(deps.config, deps.db, cookie, Date.now())
    if (now?.user.id !== s.user.id || !roleAtLeast(now.user.role, 'view')) stopped = true
    const telling = lines.filter(line => line.repoId !== undefined && (line['branch'] || line['dependencies'])).map(line => line.repoId!)
    if (!stopped && telling.length > 0 && !await stillReads(now!.user, telling)) stopped = true
    const shown = stopped ? [] : await Promise.all(lines.map(line => line['branch'] || line['dependencies'] ? withAppUsers(deps.db, line) : line))
    for (const line of shown) if (stopped || !await out.write(line)) stopped = true
    if (stopped) out.cut()
    return !stopped
  }
  const stillReads = async (user: StoredUser, ids: number[]) => {
    const team = await teamSnapshot(deps.db, s.session.id, teamId).catch((err: unknown) => {
      if (err instanceof TeamReportsError) return null
      throw err
    })
    if (!team) return false
    const current = await repositoryGrants(deps, user)
    return ids.every(id => team.repositories.some(repo => repo.repoId === id) && !('error' in wholeAccessIn(current, user, id)))
  }
  const reading: { access: WholeAccess; setting: RepoDependencyReview }[] = []
  const answered: TeamDependencyLine[] = []
  for (const repoId of repoIds) {
    const access = wholeAccessIn(grants, s.user, repoId), setting = settings.get(repoId)
    if ('error' in access || !setting?.enabled) answered.push({ repoId, branch: null })
    else reading.push({ access, setting })
  }
  // `kept=1`: each repository's lines from the reader's last complete read go first.
  const kept = query.get('kept') === '1' ? await keptTeamLines(deps, reading, every) : []
  if (answered.length + kept.length > 0 && !await send(...answered, ...kept)) return
  const done = await eachOf(reading, TEAM_REPOSITORIES_AT_ONCE, ({ access, setting }) => stopped || Date.now() > deadline ? Promise.resolve(false)
    : teamRepositoryDependencies(deps, cookie, access, setting, deadline, send, every))
  if (stopped) return
  const unread = reading.filter((_, at) => !done[at]).map(({ access }) => access.repo.repoId)
  if (!await send(unread.length === 0 ? { done: true } : { done: false, unread })) return
  await out.end()
}

// Of the versions asked, those whose reviews counting for the team's
// repositories changed at `since` (an earlier answer's `now`) or after. Only
// asked versions are told, so no other team's reviews leak. Effect-free.
const MAX_CHANGED_ASKED = 5000
const MAX_CHANGED_BODY_BYTES = 512 * 1024
async function handleTeamReviewChanges({ req, res, deps, cookie, id: teamId }: Asked): Promise<void> {
  const s = await checkMutation(req, res, deps, cookie, { viewing: true })
  if (!s) return
  const body = await readBodyObject(req, res, MAX_CHANGED_BODY_BYTES)
  if (!body) return
  const { since = null, versions = [] } = body
  if ((since !== null && (!Number.isSafeInteger(since) || (since as number) < 0)) || !Array.isArray(versions) || versions.length > MAX_CHANGED_ASKED
    || !versions.every(one => Array.isArray(one) && one.length === 2 && isNpmPackageName(one[0]) && isNpmPackageSpec(one[1]))) {
    sendJson(res, 400, { error: 'bad-request' }); return
  }
  const snapshot = await teamSnapshot(deps.db, s.session.id, teamId)
  const now = Date.now()
  if (since === null) { sendJson(res, 200, { now }); return }
  const changed = await deps.db.changedReviewVersions([...new Set(snapshot.repositories.map(repo => repo.repoId))], since as number,
    (versions as [string, string][]).map(([name, version]) => ({ name, version })))
  sendJson(res, 200, { now, versions: changed.map(({ name, version }) => [name, version]) })
}

// Deltas are not kept: those counted since are added when it is sent. Keyed by
// the review setting too, so a changed setting tells nothing kept before.
type KeptTeamRepository = { branch: object; pulls: object; dependencies: object[] }
const TEAM_KEPT_VERSION = 1
const teamKeptKey = (user: StoredUser, repoId: number, setting: RepoDependencyReview, every: TeamEvery) =>
  JSON.stringify([TEAM_KEPT_VERSION, user.id, user.role, repoId, setting, every.branch, every.draft])
const keptTeamStore = (deps: ManagedHttpDeps) => teamDependencyStore<KeptTeamRepository>(deps.db, deps.config.debug)

async function keptTeamLines(deps: ManagedHttpDeps, reading: { access: WholeAccess; setting: RepoDependencyReview }[], every: TeamEvery): Promise<TeamDependencyLine[]> {
  if (reading.length === 0) return []
  const keys = reading.map(({ access, setting }) => teamKeptKey(access.user, access.repo.repoId, setting, every))
  const hits = await keptTeamStore(deps).readMany(keys)
  return Promise.all(reading.flatMap(({ access }, at) => {
    const hit = hits.get(keys[at]!)
    const value = hit?.value as Partial<KeptTeamRepository> | undefined
    if (!hit || !isObject(value?.branch) || !isObject(value.pulls) || !Array.isArray(value.dependencies)) return []
    const { branch, pulls, dependencies } = value
    return [withDeltas(deps, [branch, ...dependencies]).then(deltas => ({ repoId: access.repo.repoId, kept: hit.at, branch, pulls, dependencies, ...deltas }))]
  }))
}

// One with no review in effect, or unreadable, is dropped, lest a reader be
// shown what no longer reads.
async function keepTeamRepository(deps: ManagedHttpDeps, key: string, told: TeamDependencyLine[], began: number) {
  const store = keptTeamStore(deps)
  const head = told.find(line => line['branch'] !== undefined || line['error'] !== undefined)
  if (!head?.['branch'] || !isObject(head['pulls'])) { await store.remove(key); return }
  const dependencies = told.flatMap(line => Array.isArray(line['dependencies']) ? line['dependencies'] as { error?: unknown }[] : []).filter(answer => answer.error === undefined)
  await store.write(key, { branch: head['branch'] as object, pulls: head['pulls'], dependencies }, began)
}

// Whether all lines were written in time; only then are they kept.
async function teamRepositoryDependencies(deps: ManagedHttpDeps, cookie: string | undefined, access: WholeAccess, setting: RepoDependencyReview, deadline: number,
  send: (...lines: TeamDependencyLine[]) => Promise<boolean>, every: TeamEvery): Promise<boolean> {
  // Builds are asked for a batch of pull requests at a time, the branch's with the first.
  const wants: StasisWant[] = []
  const began = Date.now(), told: TeamDependencyLine[] = []
  const telling = (...lines: TeamDependencyLine[]) => {
    told.push(...lines)
    return send(...lines)
  }
  try {
    const whole = await teamRepositoryLines(deps, cookie, access, setting, deadline, telling, wants, every)
    if (whole) await keepTeamRepository(deps, teamKeptKey(access.user, access.repo.repoId, setting, every), told, began)
    return whole
  } finally { stasisReader(deps).build(wants) }
}
async function teamRepositoryLines(deps: ManagedHttpDeps, cookie: string | undefined, access: WholeAccess, setting: RepoDependencyReview, deadline: number,
  send: (...lines: TeamDependencyLine[]) => Promise<boolean>, wants: StasisWant[], every: TeamEvery): Promise<boolean> {
  const repoId = access.repo.repoId
  type Read = { branch: object | null; pulls?: { items: TeamPull[]; more: boolean; error?: string; defaultBranch?: string }; commits?: Map<number, PullCommits> }
  const read = await readWholeRepositoryOf<Read>(deps, cookie, access, async (fullName, token, user) => {
    const branch = await branchDependencyAnswer(deps, fullName, token, user, repoId, setting, wants)
    if (!(branch.value as { review?: unknown }).review) return { value: { branch: null }, kept: branch.kept }
    const pulls = await teamOpenPulls(deps, repoId, fullName, token, deadline)
    return { value: { branch: branch.value, pulls: { items: pulls.items, more: pulls.more, ...pulls.failed === null ? {} : { error: pulls.failed },
      ...pulls.defaultBranch ? { defaultBranch: pulls.defaultBranch } : {} }, commits: pulls.commits },
      kept: branch.kept && pulls.kept }
  })
  if ('error' in read) return send({ repoId, ...PARTIAL_ACCESS.has(read.error) ? { branch: null } : { error: read.error, status: read.status } })
  const { branch, pulls, commits } = read.value
  if (!branch) return send({ repoId, branch: null })
  if (!await send({ repoId, branch, pulls, ...await withDeltas(deps, [branch]) })) return false
  // The tab hides other branches' pull requests and drafts unless asked, and
  // reads them alone once it shows them.
  const numbers = pulls!.items.filter(item => (item.touchesLockfile === true || item.touchesLockfile === null)
    && (every.branch || ontoDefault(item, pulls!.defaultBranch ?? null)) && (every.draft || item.draft !== true)).map(item => item.number)
  for (let at = 0; at < numbers.length; at += TEAM_PULLS_TOGETHER) {
    if (Date.now() > deadline) return false
    const batch = numbers.slice(at, at + TEAM_PULLS_TOGETHER)
    const pulled = await readWholeRepositoryOf(deps, cookie, access,
      (fullName, token, user) => pullDependencyAnswers(deps, fullName, token, user, repoId, batch, true, commits, wants))
    stasisReader(deps).build(wants.splice(0))
    const dependencies = 'error' in pulled ? batch.map(number => ({ number, error: pulled.error })) : pulled.value
    if (!await send({ repoId, dependencies, ...await withDeltas(deps, dependencies) })) return false
  }
  return true
}
// Only deltas counted already; npm is never asked here.
const withDeltas = async (deps: ManagedHttpDeps, answers: object[]) => {
  const deltas = await countedDeltas(deps.db, answers, deps.config.debug)
  return deltas.length > 0 ? { deltas } : {}
}

// Where the repository has a DEPENDENCIES_LABEL label, only pull requests with
// it, so many open ones need few pages. A failed page or the deadline ends it
// with `failed`; the next request reads on from the kept pages.
async function teamOpenPulls(deps: ManagedHttpDeps, repoId: number, fullName: string, token: string, deadline: number) {
  const labelled = await keptAnswer(deps, `${repoId}\0label\0${DEPENDENCIES_LABEL}`, () => repositoryLabel(fullName, token, DEPENDENCIES_LABEL))
  const label = typeof labelled.value.label === 'string' && labelled.value.label !== '' ? labelled.value.label : null
  const items: TeamPull[] = []
  const commits = new Map<number, PullCommits>()
  let after: string | null = null, kept = labelled.kept, size = OPEN_PULLS_SIZES[0]!
  let defaultBranch: string | null = null
  for (let page = 0; page < TEAM_PULL_READS && items.length < TEAM_PULLS; page++) {
    if (Date.now() > deadline) return { items, commits, more: true, kept: false, failed: 'time-up', defaultBranch }
    const asked = size, cursor = after
    let answer
    try {
      answer = await keptAnswer(deps, openPullsKey(repoId, cursor, label), () => repositoryOpenPulls(fullName, token, cursor, label, asked))
    } catch (err) {
      if (!(err instanceof GithubApiError) || refusedRead(err)) throw err
      console.warn('managed: open pull requests read failed:', err)
      return { items, commits, more: true, kept: false, failed: err.message, defaultBranch }
    }
    kept &&= answer.kept
    const value = answer.value as OpenPullsPage
    // After a page answered smaller (GitHub was slow), later pages ask no more.
    if (typeof value.size === 'number' && value.size > 0) size = Math.min(size, value.size)
    if (typeof value.defaultBranch === 'string' && value.defaultBranch) defaultBranch ??= value.defaultBranch
    items.push(...(Array.isArray(value.items) ? value.items : []).filter(item => isId(item?.number)))
    pageCommits(value, commits)
    if (value.more !== true || typeof value.after !== 'string') return { items, commits, more: false, kept, failed: null, defaultBranch }
    after = value.after
  }
  return { items, commits, more: true, kept, failed: null, defaultBranch }
}
type OpenPullsPage = { items?: unknown; more?: unknown; after?: unknown; commits?: unknown; size?: unknown; defaultBranch?: unknown }
function pageCommits(page: OpenPullsPage, commits: Map<number, PullCommits>) {
  for (const pull of Array.isArray(page.commits) ? page.commits as { number?: unknown; base?: unknown; head?: unknown; baseRef?: unknown; headRef?: unknown; fork?: unknown }[] : []) {
    const { number, base, head, baseRef, headRef, fork } = pull ?? {}
    if (Number.isSafeInteger(number) && isSha(base) && isSha(head)) {
      commits.set(number as number, { base, head, ...pullRefs(baseRef, headRef, fork) })
    }
  }
}

// From the Pull requests tab's kept pages only; GitHub is never asked.
async function keptPullCommits(deps: ManagedHttpDeps, repoId: number, numbers: number[]) {
  const commits = new Map<number, PullCommits>()
  let after: string | null = null
  for (let page = 0; page < TEAM_PULL_PAGES && numbers.some(number => !commits.has(number)); page++) {
    const store: KeptStore<object> = (after === null ? repositoryViewStore : repositoryReadStore)(deps.db, deps.config.debug)
    const stored = await store.read(issuesKey(repoId, 'pulls', 'open', after))
    if (!stored || Date.now() - stored.at >= REPOSITORY_READ_KEPT_MS) break
    const value = stored.value as OpenPullsPage
    pageCommits(value, commits)
    if (value.more !== true || typeof value.after !== 'string') break
    after = value.after
  }
  return commits
}

// By lowercased login, only users publishing reviews that count for the repository.
async function repoReviewers(deps: ManagedHttpDeps, repoId: number, accounts: { login: string; githubId: number | null }[]) {
  const users = await deps.db.listUsersByAccount(accounts)
  const counted = await deps.db.listRepoReviewers(repoId, [...new Set(Object.values(users).map(user => user.id))])
  return new Map(Object.entries(users).flatMap(([login, user]) => counted.has(user.id) ? [[login.toLowerCase(), user.id] as const] : []))
}

// Its keys name the repository themselves.
const baselineKept = (deps: ManagedHttpDeps): ReviewBaselineStore => keptUnder(reviewBaselineStore(deps.db, deps.config.debug), '',
  baseline => [baseline?.versions, baseline?.unread].every(list => Array.isArray(list) && list.every(item => typeof item === 'string')))

const pullDependencyKept = (deps: ManagedHttpDeps, repoId: number): PullDependencyStore =>
  keptUnder(pullDependencyStore<PullDependencies>(deps.db, deps.config.debug), `${repoId}\0${PULL_DEPENDENCIES_READ}\0`, told => Array.isArray(told?.lockfiles))

function lockfileKept(deps: ManagedHttpDeps, repoId: number): LockfileStore {
  const prefix = `${repoId}\0${PULL_DEPENDENCIES_READ}\0`
  return {
    listings: keptUnder(lockfileReadStore<ListedLockfile[]>(deps.db, 'listings', deps.config.debug), prefix,
      listed => Array.isArray(listed) && listed.every(item => typeof item?.path === 'string' && typeof item.format === 'string' && lockfileFormat(item.path) === item.format
        && isSha(item.sha))),
    lockfiles: keptUnder(lockfileReadStore<LockfileRead>(deps.db, 'lockfiles', deps.config.debug), prefix,
      (read: { packages?: unknown; error?: unknown } | null) => Array.isArray(read?.packages) || read?.error === 'lockfile-unreadable'),
  }
}

// A year not read whole yet answers its progress (`reading`, `pulls`); GitHub
// still computing statistics answers `pending`; the client asks again.
const handleRepositoryPulse = wholeRead((deps, repoId, query) => {
  const weeks = Number(query.get('weeks') ?? '4')
  if (!PULSE_WEEKS.includes(weeks)) return null
  return async (fullName, token) => {
    const asker = askerOf(token, query)
    const last = lastPulseYear(deps, repoId, pulseSince(52, Date.now()))
    const year = pulseYearRead(deps, repoId, fullName, weeks, last, asker)
    // As last counted where GitHub fails, but not refuses.
    const counting = year.reading.catch(async (err: unknown) => {
      const kept = await last
      if (!kept || refusedRead(err)) throw err
      return { stats: kept.stats, reading: null, pulls: null, pending: false, kept: false, stale: kept.at }
    })
    const [period, counted] = await Promise.all([
      keptAnswer(deps, `${repoId}\0pulse\0${weeks}`, madeOf => pulseActivity(deps, repoId, fullName, token, weeks, madeOf),
        { asker, stamp: stampOf(deps, repoId, fullName, token, today()), view: true }),
      Promise.race([counting, asker.until === null ? last.then(kept => delay(kept ? PULSE_LAST_WAIT_MS : PULSE_YEAR_WAIT_MS, null, { ref: false })) : lapse(asker.until)]),
    ])
    const lately = await last
    // One to be read by what is now, no commit of it read yet, is told as last counted, not as begun.
    const waiting = year.current && lately !== null && year.progress.commits === 0
    const told = counted ?? { stats: lately?.stats ?? null, reading: waiting ? null : year.progress.commits, pulls: null, pending: false, kept: false, stale: waiting ? lately.at : null }
    const stale = [told.stale, period.stale ? period.at : null].filter(at => at !== null)
    return { value: { weeks, ...period.value, stats: told.stats && periodStats(told.stats, weeks), reading: told.reading, pulls: told.pulls,
      pending: told.pending, ...counted ? {} : { behind: true }, ...stale.length > 0 ? { stale: Math.min(...stale) } : {} }, kept: asker.until === null && period.kept && told.kept }
  }
})

// After PULSE_YEAR_WAIT_MS an answer goes without its year (`behind`), or sooner
// with the one last counted, and the year is read on behind it; concurrent
// askers share that read unless its last part is PULSE_YEAR_HELD_MS old. One
// asking again waits longer, and for what is stale of it to be read again first
// (`current`), once more where the read it shares told it as kept.
const PULSE_YEAR_WAIT_MS = 1500
const PULSE_LAST_WAIT_MS = 400
const PULSE_YEAR_HELD_MS = 60_000
const PULSE_YEAR_PARTS = 200
type PulseYear = Awaited<ReturnType<typeof pulseCommits>>
type PulseYearRead = { reading: Promise<PulseYear>; progress: { commits: number }; began: number; current: boolean }
const pulseYearReads = perOwner(() => new Map<string, PulseYearRead>())
function pulseYearRead(deps: ManagedHttpDeps, repoId: number, fullName: string, weeks: number, last: Promise<LastYear | null>, asker: Asker): PulseYearRead {
  const under = () => pulseYearReads(deps.db).get(`${repoId}\0${weeks}`)
  const held = under()
  const begin = () => beginPulseYear(deps, repoId, fullName, weeks, last, asker)
  if (!held || Date.now() - held.began >= PULSE_YEAR_HELD_MS) return begin()
  if (asker.until === null || held.current) return held
  return { ...held, current: true, reading: held.reading.then(year => {
    const now = under()
    return year.stale === null ? year : (now?.current ? now : begin()).reading
  }) }
}
function beginPulseYear(deps: ManagedHttpDeps, repoId: number, fullName: string, weeks: number, last: Promise<LastYear | null>, asker: Asker): PulseYearRead {
  const current = asker.until !== null, key = `${repoId}\0${weeks}`, reads = pulseYearReads(deps.db)
  const progress = { commits: 0 }
  // Null once the year is read whole.
  const reached = (part: PulseYear) => part.reading ?? part.pulls
  const readOn = async () => {
    let part = await pulseCommits(deps, repoId, fullName, weeks, progress, asker, last)
    // Serverless reads one part per answer (keptWalk); otherwise parts go on while each reads further.
    for (let parts = 1; !deps.config.serverless && reached(part) !== null && parts < PULSE_YEAR_PARTS; parts++) {
      year.began = Date.now()
      const next = await pulseCommits(deps, repoId, fullName, weeks, progress, asker)
      const further = reached(next) === null || reached(next)! > reached(part)! || (part.reading === null) !== (next.reading === null)
      part = next
      if (!further) break
    }
    return part
  }
  const year: PulseYearRead = { reading: readOn(), progress, began: Date.now(), current }
  reads.set(key, year)
  const settled = year.reading.catch((err: unknown) => { console.warn('managed: pulse year read failed:', err) })
    .finally(() => { if (reads.get(key) === year) reads.delete(key) })
  trackBehind(deps, settled)
  return year
}

// The year last counted whichever its head (`sha`), by the rules (`version`) and from the start (`first`) it was.
interface LastYear { first: number; stats: PulseStats; sha?: string; version?: number }
const pulseLastKey = (repoId: number) => `${repoId}\0pulse-year-last`
async function lastPulseYear(deps: ManagedHttpDeps, repoId: number, first: number) {
  const stored = await repositoryViewStore(deps.db, deps.config.debug).read(pulseLastKey(repoId))
  const kept = stored?.value as LastYear | undefined
  return kept && first - kept.first <= PULSE_LAST_MS ? { ...kept, at: stored!.at } : null
}

// How far behind a year last counted may be shown while it is counted again.
const PULSE_LAST_MS = 28 * 24 * 60 * 60_000
// Pulse items are narrowed by UTC days (YYYY-MM-DD) and up to PULSE_AUTHORS logins.
const PULSE_DAY = /^\d{4}-\d{2}-\d{2}$/u
const GITHUB_LOGIN = /^[a-z\d](?:[a-z\d]|-(?=[a-z\d])){0,38}(?:\[bot\])?$/iu
const PULSE_AUTHORS = 10
const pulseDay = (value: string | null) => value !== null && PULSE_DAY.test(value) ? timeOf(`${value}T00:00:00Z`) : null

// From the kept lists where they reach back to the previous period's start
// (pull requests are never read further back for this), else searched for.
async function pulseActivity(deps: ManagedHttpDeps, repoId: number, fullName: string, token: string, weeks: number, madeOf: MadeOf, narrowing: PulseNarrowing | null = null) {
  const now = Date.now()
  const need = Math.min(pulseSince(2 * weeks, now), narrowing?.from ?? Number.POSITIVE_INFINITY)
  const whole = (list: Listed<unknown> | null): list is Listed<unknown> => list !== null && !list.next && pullsReadTo(list) <= need
  // Peeked at first: where they fall short GitHub's search tells at once, not
  // after the year's read of them, or issues read for nothing.
  if (need >= pulseSince(52, now) && whole((await pullLists(deps).read(pullListKey(repoId)))?.value ?? null)) {
    const [pulls, issues] = await Promise.all([keptPulls(deps, repoId, fullName, token, need, false, madeOf), keptIssues(deps, repoId, fullName, token, need, madeOf)])
    if (whole(pulls) && whole(issues)) return listedActivity(pulls.rows, issues.rows, weeks, now, narrowing)
  }
  return repositoryActivity(fullName, token, weeks, now, globalThis.fetch, narrowing)
}

const handleRepositoryPulseItems = wholeRead((deps, repoId, query) => {
  const weeks = Number(query.get('weeks') ?? '4')
  const [from, to] = [pulseDay(query.get('from')), query.has('to') ? pulseDay(query.get('to')) : null]
  const logins = (query.get('authors') ?? '').split(',').filter(Boolean)
  // GitHub matches logins case-insensitively.
  const authors = [...new Set(logins.map(login => login.toLowerCase()))].toSorted()
  if (!PULSE_WEEKS.includes(weeks) || from === null || (query.has('to') && (to === null || to < from))
    || authors.length > PULSE_AUTHORS || !logins.every(login => GITHUB_LOGIN.test(login))) return null
  return async (fullName, token) => {
    const narrowing = { from, to, authors }
    const items = await keptAnswer(deps, `${repoId}\0pulse-items\0${weeks}\0${from}\0${to ?? ''}\0${narrowing.authors.join(',')}`,
      madeOf => pulseActivity(deps, repoId, fullName, token, weeks, madeOf, narrowing), { asker: askerOf(token, query), stamp: stampOf(deps, repoId, fullName, token, today()) })
    return { value: { weeks, ...items.value, ...toldStale(items) }, kept: items.kept }
  }
})

// The default branch's year, counted from its commits as the Commits tab keeps them
// and kept by the head read from; agents' merges come from the Agents tab's kept PRs.
// Until read as far as the period needs, it answers its progress beside the year last counted (`lastRead`,
// read by who asks, else here). For one asking again, what is stale of it is read again first, not behind it.
async function pulseCommits(deps: ManagedHttpDeps, repoId: number, fullName: string, weeks: number, progress: { commits: number }, { token, until, staleMs }: Asker,
  lastRead: Promise<LastYear | null> | null = null) {
  const now = Date.now()
  const asker: Asker = { token, until: null, staleMs }, current = until !== null
  const first = pulseSince(52, now)
  // The period and as many weeks before it, which it is shown beside.
  const need = Math.max(first, pulseSince(2 * weeks, now))
  const head = await defaultTip(deps, repoId, fullName, token, { current, asker, within: REPOSITORY_VIEW_KEPT_MS })
  const headStale = head.stale ? head.at : null
  if (!head.sha) return { stats: commitStats([], first), reading: null, pulls: null, pending: false, kept: head.kept, stale: headStale }
  const store = repositoryReadStore(deps.db, deps.config.debug)
  const views = repositoryViewStore(deps.db, deps.config.debug)
  const key = `${repoId}\0pulse-year\0${PULSE_YEAR_VERSION}\0${head.sha}\0${first}`
  const mergesKey = pulseMergesKey(repoId)
  const last = await (lastRead ?? lastPulseYear(deps, repoId, first))
  const sha = head.sha
  // A walk cut short goes on where it stopped; a head moved on is read only as
  // far as what is new.
  const walk = keptYearWalk(deps, repoId)
  const walkTo = async (back: number, progressed: (read: number) => void = () => {}) => {
    const known = await walk.read()
    const year = await yearCommits(fullName, token, sha, first, walk.pages, globalThis.fetch, back, progressed, known)
    await walk.write(known, year.walked, first)
    return year
  }
  // Whose the commits are: agents' merged pull requests and release commits,
  // read only as far back as `whole`, not the whole year.
  type Attribution = AgentMerges & { releases?: string[] }
  const keptAttribution = async () => ((await views.read(mergesKey))?.value as Attribution | undefined) ?? null
  const attribution = async (whole: number, madeOf?: MadeOf): Promise<Attribution> => {
    const [pulls, releases] = await Promise.all([keptPulls(deps, repoId, fullName, token, whole, true, madeOf),
      releaseCommits(fullName, token, whole, historyChanges(deps, repoId))])
    return { ...agentMerges(pulls, first), releases }
  }
  // `from` is since when commits, merges and releases are all read (absent
  // when all are); kept by its head and as the year last counted, but where a
  // longer period meanwhile counted the same head further back.
  const furtherBack = (kept: PulseStats | { tooMany: true } | undefined, stats: PulseStats) => kept !== undefined && !('tooMany' in kept)
    && (kept.from ?? Number.NEGATIVE_INFINITY) < (stats.from ?? Number.NEGATIVE_INFINITY)
  const count = async ({ commits, passed, from }: { commits: HistoryCommit[]; passed: HistoryCommit[]; from: number | null }, read: Attribution, since: number) => {
    const walked = [...commits, ...passed]
    const whole = Math.max(from ?? Number.NEGATIVE_INFINITY, pullsReadTo(read), since > first ? since : Number.NEGATIVE_INFINITY)
    const stats = { ...commitStats(commits, first, agentCommits(read, walked), new Set(read.releases), directCommits(read, walked, sha)),
      ...Number.isFinite(whole) ? { from: whole } : {} }
    const [kept, latest] = await Promise.all([store.read(key), lastPulseYear(deps, repoId, first)])
    await Promise.all([
      furtherBack(kept?.value as PulseStats | undefined, stats) ? null : store.write(key, stats, Date.now()),
      latest?.sha === sha && latest.first === first && furtherBack(latest.stats, stats) ? null
        : views.write(pulseLastKey(repoId), { first, stats, sha, version: PULSE_YEAR_VERSION } satisfies LastYear, Date.now()),
    ])
    return stats
  }
  // A label or tag can change whose the commits are without moving the head:
  // the attribution is reread like a kept answer and the year recounted where
  // it changed, the kept year answered meanwhile and on failure.
  const relabelled = async (stats: PulseStats) => {
    const recounted: { stats?: PulseStats } = {}
    // The year may have begun since it was counted from.
    const whole = Math.max(first, stats.from ?? first)
    const told = await keptAnswer(deps, mergesKey, async madeOf => {
      const kept = await keptAttribution()
      const read = await attribution(whole, madeOf)
      const same = kept && sameMerges(read, kept) && read.releases!.join() === (kept.releases ?? []).join() && pullsReadTo(kept) <= pullsReadTo(read)
      if (pullsReadTo(read) >= whole || same) return read
      const year = await walkTo(whole)
      if (year.complete) recounted.stats = await count(year, read, whole)
      return read
    }, { keepThrough: () => true, current, asker, stamp: stampOf(deps, repoId, fullName, token, today()), view: true, unfinished: read => pullsReadTo(read) >= whole })
      .catch((err: unknown) => { console.warn('managed: pulse attribution read failed:', err); return null })
    return { stats: recounted.stats ?? stats, stale: headStale ?? (told?.stale ? told.at : null) }
  }
  const enough = (stats: PulseStats) => stats.from === undefined || stats.from <= need
  const toldBy = async (stats: PulseStats) => ({ ...await relabelled(stats), reading: null, pulls: null, pending: false, kept: head.kept })
  // The year last counted, where of this head, tells what the one kept by it does.
  if (last?.sha === sha && last.first === first && last.version === PULSE_YEAR_VERSION && enough(last.stats)) return toldBy(last.stats)
  // Where commits are too many to read back to `within`, GitHub's statistics
  // stand in, so a week may still be read where the year can't.
  const tooManyKey = `${key}\0too-many`
  const [held, tooMany] = await Promise.all([store.read(key), store.read(tooManyKey)]).then(([year, marked]) => [
    year?.value as PulseStats | { tooMany: true } | undefined, marked?.value as { within?: unknown } | undefined] as const)
  if (held && !('tooMany' in held) && enough(held)) return toldBy(held)
  const unread = { reading: null, pulls: null, pending: false, kept: false, stale: headStale }
  // A head being read again behind is counted once it is told, not twice.
  if (headStale !== null && last && (last.stats.from ?? first) <= need) return { ...unread, stats: last.stats, kept: head.kept }
  const tooManyWithin = typeof tooMany?.within === 'number' ? tooMany.within : held && 'tooMany' in held ? first : Number.NEGATIVE_INFINITY
  // Move an old-style mark apart before a shorter period's count replaces it.
  if (!tooMany && held && 'tooMany' in held) await store.write(tooManyKey, { within: first }, Date.now())
  // A head moved on is counted as far back as the year last counted was, which
  // costs what is new alone, so no longer period loses it to a shorter one; only
  // as far as the period needs where that is too many.
  const reaches = new Set([last ? Math.min(need, Math.max(first, last.stats.from ?? first)) : need, need])
  for (const back of reaches) {
    if (back <= tooManyWithin) continue
    const [year, read] = await Promise.all([walkTo(back, commits => { progress.commits = commits }), attribution(back)])
    await views.write(mergesKey, read, Date.now())
    if (year.complete) {
      if (pullsReadTo(read) >= back) return { ...unread, stats: last?.stats ?? null, pulls: read.next?.read ?? 0 }
      return { ...unread, stats: await count(year, read, back) }
    }
    if (!year.tooMany) return { ...unread, stats: last?.stats ?? null, reading: year.read }
    await store.write(tooManyKey, { within: back }, Date.now())
  }
  // Commits and lines are kept as one, so they never straddle a push.
  const computing = (err: unknown) => err instanceof StatsPending
  const counted = await keptAnswer(deps, `${repoId}\0pulse-stats`, async () => {
    const [stats, lines] = await Promise.all([repositoryStats(fullName, token), repositoryLines(fullName, token, first)])
    return withLines(stats, lines)
  }, { keepThrough: computing, current, asker, view: true }).catch((err: unknown) => { if (computing(err)) return null; throw err })
  if (counted) return { ...unread, stats: counted.value, kept: counted.kept, stale: counted.stale ? counted.at : headStale }
  return { ...unread, stats: last?.stats ?? null, pending: true }
}

function prebuildBundle(deps: ManagedHttpDeps, id: string) {
  if (!deps.bundleCache || deps.config.serverless) return
  deps.track((async () => {
    const record = await deps.db.getBundle(id)
    if (record?.kind) await deps.bundleCache!.prebuild(record)
  })().catch(err => console.warn('managed: bundle cache build failed:', err)))
}

// How often a risk scan rechecks access between lines, and how long its
// connection may idle before the scan stops.
const REPO_RISK_RECHECK_MS = 10_000
const REPO_RISK_IDLE_MS = 5 * 60_000
// Within the serverless function's 300s (vercel.managed.json); past it the
// last line is `continue` and the page asks again from there.
const REPO_RISK_PART_MS = 270_000

type RiskRepository = SelectedRepo & { paths?: string[] }
// Every connected repository, a team's (within its directories), or one. Null for
// an unknown one, or where both are named.
async function riskRepositories(db: ManagedDb, teamId: string | null, repoId: string | null = null): Promise<RiskRepository[] | null> {
  const connected = await db.listSelectedRepos()
  if (teamId !== null && repoId !== null) return null
  if (repoId !== null) {
    const repo = connected.find(item => String(item.repoId) === repoId)
    return repo ? [repo] : null
  }
  if (teamId === null) return connected
  const team = (await db.listTeams()).find(item => item.id === teamId)
  if (!team) return null
  // Null for the whole repository.
  const paths = new Map<number, string[] | null>()
  for (const { repoId: id, path } of team.repos) {
    const kept = paths.get(id)
    paths.set(id, path === null || kept === null ? null : [...kept ?? [], path])
  }
  return connected.flatMap(repo => {
    const of = paths.get(repo.repoId)
    return of === undefined ? [] : [of === null ? repo : { ...repo, paths: of }]
  })
}

// An admin reads any scope; a manager only a visible team they are a member of
// (its Risk tab). Null once answered.
async function readRiskSession(res: ServerResponse, deps: ManagedHttpDeps, cookie: string | undefined, query: URLSearchParams, given?: UserSession) {
  const s = given ?? await sessionAs('manage', res, deps, cookie)
  if (!s || !requireRole(res, s.user, 'manage')) return null
  if (await mayReadRisk(deps.db, s.user, query)) return s
  sendJson(res, 403, { error: 'forbidden' })
  return null
}

async function mayReadRisk(db: ManagedDb, user: StoredUser, query: URLSearchParams): Promise<boolean> {
  if (user.role === 'admin') return true
  const teamId = query.get('team')
  if (user.role !== 'manage' || teamId === null || query.has('repo')) return false
  const team = (await db.listTeams()).find(item => item.id === teamId)
  return team !== undefined && !team.hidden && team.members.some(member => member.userId === user.id)
}

async function riskRepository(db: ManagedDb, query: URLSearchParams, repoId: number): Promise<RiskRepository | null> {
  return (await riskRepositories(db, query.get('team')))?.find(item => item.repoId === repoId) ?? null
}

// The same builds as a dependency review's (stasisReader). One not built yet is
// asked for with the reader's token at no priority over a review's, never
// waited for; without a token it fails, as a review refuses it.
async function riskStasis(deps: ManagedHttpDeps, repo: { repoId: number; fullName: string }, token: string | null, commit: string, branch: string,
  config: string, headAt?: number): Promise<RiskStasisRead> {
  const reader = stasisReader(deps)
  const read = await reader.read(repo.repoId, commit, config)
  // A scan (not its page) reads it as the branch's head at `headAt`.
  const head = headAt !== undefined && branch !== ''
  if (read.status === 'ready' && head) trackBehind(deps, reader.atTip({ repoId: repo.repoId, commit, config, branch }, headAt).catch(() => {}))
  if (read.status !== 'pending') return read
  if (!token) return { status: 'failed', error: 'github-token-required', transient: false }
  reader.build([{ repo: { repoId: repo.repoId, fullName: repo.fullName }, token, commit, config, ...branch ? { branch } : {}, ...head ? { headAt } : {}, priority: 0 }])
  // Meanwhile, the last build at the branch's head: of this commit too, where only an older read built it.
  const last = branch ? await reader.last(repo.repoId, branch, config) : null
  return last ? { status: 'pending', last } : read
}

// What a Stasis build reaches of other ecosystems than npm's, audited as a
// bundle's (fetchKnownBundleAdvisories): repositories' listings as known, GitHub
// asked behind with the reader's token, or, with `wait`, first for RECHECK_WAIT_MS
// at most; `again` where some weren't known fresh. Each audit is bounded on its
// own and kept as a lockfile's (repository-risk-audit.ts auditAdvised).
function riskAdvisedSource(deps: ManagedHttpDeps, token: string | null) {
  return {
    audits: scanReadStore<Audit>(deps.db, 'advisories', RISK_KEPT_MS, deps.config.debug),
    async advised(packages: Parameters<typeof fetchKnownBundleAdvisories>[0], scanning: AbortSignal, wait: boolean) {
      const signal = AbortSignal.any([scanning, AbortSignal.timeout(advisoriesTimeout(wait))])
      const audited = await fetchKnownBundleAdvisories(packages, signal, { db: deps.db, debug: deps.config.debug, githubToken: () => Promise.resolve(token),
        behind: work => { trackBehind(deps, work) }, wait: wait ? AbortSignal.any([scanning, AbortSignal.timeout(RECHECK_WAIT_MS)]) : undefined })
      if (audited.status === 200) {
        const { cached = [], unknown = [] } = audited.repositories ?? {}
        return { advisories: audited.body, again: cached.length + unknown.length > 0 }
      }
      const { error, detail = error === 'upstream-timeout' ? `No answer from OSV, the registries and GitHub within ${advisoriesTimeout(wait) / 1000} s` : error } = audited.why
      throw new NpmRiskError(error, detail)
    },
  }
}

// The page polls while builds are pending; each poll asks for the build
// again, lest it lapse (stasis-dependencies.ts). Each config built tells the
// advisories of what it reaches of other ecosystems (`advisories`, by path), as a
// scan does; as the page asks no more of it, had once more waiting on GitHub
// where its repositories' listings weren't all known fresh.
const MAX_RISK_STASIS = 50
async function handleRepositoryRiskStasis({ res, deps, cookie, query }: Asked): Promise<void> {
  const s = await readRiskSession(res, deps, cookie, query)
  if (!s) return
  const commit = query.get('commit') ?? '', paths = query.getAll('path'), repoId = askedRepoId(query)
  if (repoId === null || !SHA.test(commit) || paths.length === 0 || paths.length > MAX_RISK_STASIS || new Set(paths).size < paths.length
    || !paths.every(isStasisConfig)) { sendJson(res, 400, { error: 'bad-request' }); return }
  const repo = await riskRepository(deps.db, query, repoId)
  if (!repo) { sendJson(res, 404, { error: 'no-repository' }); return }
  if (!paths.every(path => lockfileOf(path, repo.paths))) { sendJson(res, 403, { error: 'forbidden' }); return }
  // On any close, unlike readerGone: an audit's requests may outlast the answer, and
  // leave the database alone once aborted (upstreamCache).
  const controller = new AbortController()
  res.on('close', () => { controller.abort() })
  try {
    const user = await repositoryBrowserUser(deps, s.user.id)
    const reader = await repositoryBrowser(deps, user).reader(repo)
    const token = reader.readToken()
    const tree = await repositoryTree(repo.fullName, token, commit, commitTreeKept(deps, repoId))
    if (!tree) { sendJson(res, 404, { error: 'no-commit' }); return }
    const files = new Set(tree.files)
    const configs: (StasisConfigRow | { path: string; error: 'no-config' })[] = await Promise.all(paths.map(async path => (files.has(path)
      ? stasisConfigRow(path, await riskStasis(deps, repo, token, commit, reader.defaultBranch, path)) : { path, error: 'no-config' as const })))
    const source = riskAdvisedSource(deps, user.token)
    const advisories = (await Promise.all(configs.map(async config => {
      const told = 'error' in config ? null : await auditAdvised(source, sharedRiskCaches.advisories, controller.signal, advisedOf(config))
      const now = told?.again ? await told.again(controller.signal) : null
      const audit = now?.had ? now.audit : told?.audit
      return audit ? [{ path: config.path, ...Array.isArray(audit) ? { advisories: audit } : audit }] : []
    }))).flat()
    if (controller.signal.aborted) return
    sendJson(res, 200, { configs, ...advisories.length > 0 && { advisories } })
  } catch (err) {
    answerGithubFailure(res, err)
  }
}

// With what its reader takes beside it: a yarn.lock's or npm 6's package.json,
// and Yarn 4's .yarnrc.yml.
const RISK_LOCKFILE = /^(?:(?!\.\.?\/)[^/]+\/)*(?:package-lock\.json|npm-shrinkwrap\.json|pnpm-lock\.yaml|yarn\.lock)$/u
async function handleRepositoryRiskLockfile({ res, deps, cookie, query }: Asked): Promise<void> {
  const s = await readRiskSession(res, deps, cookie, query)
  if (!s) return
  const commit = query.get('commit') ?? '', path = query.get('path') ?? '', repoId = askedRepoId(query)
  if (repoId === null || !SHA.test(commit) || !RISK_LOCKFILE.test(path)) { sendJson(res, 400, { error: 'bad-request' }); return }
  const repo = await riskRepository(deps.db, query, repoId)
  if (!repo) { sendJson(res, 404, { error: 'no-repository' }); return }
  if (!lockfileOf(path, repo.paths)) { sendJson(res, 403, { error: 'forbidden' }); return }
  try {
    const client = createClient({ token: (await repositoryReader(deps, s.user.id, repo)).readToken() })
    const file = (at: string) => upstreamGithub(() => client.getRepoFile({ repo: repo.fullName, path: at, ref: commit }))
    const beside = (name: string) => file(path.replace(/[^/]+$/u, name)).catch((err: unknown) => {
      if (err instanceof GithubApiError && err.status === 404) return null
      throw err
    })
    const yarn = path.endsWith('yarn.lock')
    const [text, manifest] = await Promise.all([file(path), yarn ? beside('package.json') : null])
    const more = yarn ? isYarnBerry(text) && { yarnrc: await beside('.yarnrc.yml') } : isNpmLegacy(text) && { manifest: await beside('package.json') }
    sendJson(res, 200, { text, manifest, ...more })
  } catch (err) {
    answerGithubFailure(res, err)
  }
}

// None where the page gave no scan id.
function scanProgress(deps: ManagedHttpDeps, db: UpstreamCacheStore, key: string, scan: string | null) {
  if (scan === null || !/^[\w-]{1,64}$/u.test(scan)) return undefined
  const kept = scanReadStore<ScanProgress>(db, 'progress', SCAN_READ_KEPT_MS, deps.config.debug)
  return { read: () => kept.read(key), write: (progress: ScanProgress) => kept.write(key, progress, Date.now()) }
}

// Logins that dismissed a Dependabot line's alerts, for the page to name them.
const dismissersOf = (line: RepositoryRiskLine) => line.type === 'dependabot' && 'alerts' in line ? line.alerts.flatMap(alert => alert.dismissed?.by ? [alert.dismissed.by] : []) : []

async function* packedLines(lines: AsyncIterable<object>) {
  const pack = riskLinePacker()
  for await (const line of lines) yield pack(line)
}

// Repositories are read with the reader's own GitHub access, rechecked before
// any of it is told. The reader leaving or losing access, or shutdown, stops
// the scan. `kept=1` first tells what was kept of the reader's last scan;
// `packed=1` sends lines as risk-lines.js packs them, as a page of a build
// before it doesn't read them.
async function handleRepositoryRisk({ res, deps, cookie, query, s }: DataAsked): Promise<void> {
  if (['kept', 'packed'].some(name => !['1', null].includes(query.get(name)))) { sendJson(res, 400, { error: 'bad-request' }); return }
  if (!await readRiskSession(res, deps, cookie, query, s)) return
  const repos = await riskRepositories(deps.db, query.get('team'), query.get('repo'))
  if (!repos) {
    const both = query.has('team') && query.has('repo')
    sendJson(res, both ? 400 : 404, { error: both ? 'bad-scope' : 'no-repository' })
    return
  }
  // On any close, unlike readerGone: a part's lookups may outlast its answer.
  const controller = new AbortController()
  res.on('close', () => { controller.abort() })
  res.setTimeout(REPO_RISK_IDLE_MS, () => res.destroy())
  const user = await repositoryBrowserUser(deps, s.user.id)
  const browser = repositoryBrowser(deps, user)
  // Asked for what is kept of a repository and to read it at once: one reader for both.
  const readers = new Map<number, ReturnType<typeof browser.reader>>()
  const readerOf = (repo: SelectedRepo) => {
    const asked = readers.get(repo.repoId) ?? browser.reader(repo).finally(() => { readers.delete(repo.repoId) })
    readers.set(repo.repoId, asked)
    return asked
  }
  // What the scan reads and keeps, together: its queries take turns on the request's connection.
  const cache = batchedCache(deps.db, error => { if (deps.config.debug) console.warn('managed: risk scan write failed:', error) })
  const scopes = new Map<string, Promise<boolean>>()
  const teamScoped = (name: string) => {
    const scope = npmPackageScope(name)
    if (scope === null) return Promise.resolve(false)
    if (!scopes.has(scope)) scopes.set(scope, deps.db.hasTeamNpmScope(scope))
    return scopes.get(scope)!
  }
  const versions = npmVersionStore(cache, deps.config.debug)
  const stores = { db: cache, npmCache: deps.npmCacheStorage, debug: deps.config.debug }
  const repositoriesGithub = lazyGithubClient(() => Promise.resolve(user.token))
  const lines = repositoryRiskLines({
    // For a scan's next part to go on past the repositories told whole.
    progress: scanProgress(deps, cache, `${s.user.id}\0${query.get('scan')}\0${query.get('team') ?? ''}\0${query.get('repo') ?? ''}`, query.get('scan')),
    repos: () => Promise.resolve(repos),
    async open(repo) {
      const reader = await readerOf(repo)
      // Nothing installs anew from an archived repository.
      if (reader.archived) return { archived: true as const }
      const commit = await reader.commit('')
      const headAt = Date.now()
      const token = reader.readToken()
      const client = createClient({ token })
      return {
        commit,
        lockfiles: async () => (await upstreamGithub(() => client.findRepoLockfiles({ repo: repo.fullName, sha: commit }))).lockfiles,
        file: path => upstreamGithub(() => client.getRepoFile({ repo: repo.fullName, path, ref: commit })),
        recheck: async () => { await reader.recheckAccess() },
        dependabot: () => reader.dependabotAlerts(),
        workflows: () => reader.directory(WORKFLOWS_DIR, commit).then(({ entries }) => entries.filter(entry => entry.type === 'file' && /\.ya?ml$/iu.test(entry.name)).map(entry => entry.path),
          (error: unknown) => { if (error instanceof GithubApiError && error.status === 404) return []; throw error }),
        files: async () => (await repositoryTree(repo.fullName, token, commit, commitTreeKept(deps, repo.repoId, cache)))?.files ?? [],
        stasis: config => riskStasis(deps, repo, token, commit, reader.defaultBranch, config, headAt),
      }
    },
    // The scan only looks; the page asks for the build again (handleRepositoryRiskStasis).
    stasisBuilt: ({ repoId, commit, config }) => stasisReader(deps).read(repoId, commit, config),
    kept: keptRepositories(riskKeptStore<string>(cache, deps.config.debug), s.user),
    written: () => cache.flush(),
    async readable(repo) {
      try { return !(await readerOf(repo)).archived } catch { return false }
    },
    // Advisories are asked as a bundle's `github` packages' are, each bounded on its own.
    actions: { ...githubActionsSource(user.token), async advisories(name, asked, internal) {
      const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(ADVISORIES_TIMEOUT_MS)])
      const packages = [{ ecosystem: 'github' as const, name, versions: asked, internal }]
      const audited = await fetchBundleAdvisories(packages, signal, { debug: deps.config.debug, githubToken: user.token,
        cache: auditCache(deps.config.upstreamCacheDir, cache, signal, deps.config.debug, auditedKeys(packages, false)) })
      if (audited.status !== 200) throw new GithubApiError(502, audited.body.error)
      return audited.body
    } },
    actionFiles: scanReadStore(cache, 'action-files', SCAN_READ_KEPT_MS, deps.config.debug),
    actionLines: scanReadStore(cache, 'actions', RISK_KEPT_MS, deps.config.debug),
    teamScoped,
    // Readied ahead so no assessment waits on npm's downloads API; risk asks
    // none for a team's own packages.
    downloads: {
      async atOnce(names, ready, signal) {
        const asked: string[] = []
        for (const name of names) if (await teamScoped(name)) ready(name); else asked.push(name)
        await npmReadyScanDownloads(asked, ready, stores, signal)
      },
      one: (name, signal) => npmReadyScanDownload(name, stores, signal),
    },
    version: async (name, version, signal) => found(await readNpmVersion(name, version, true, signal, versions)),
    assess: (doc, ownScope, signal) => npmRisk(doc, 'pick', { ...stores, teamScoped: ownScope, privileged: true, signal, spare: true }),
    asKept: ({ name, version, integrity }, ownScope, signal) => npmRiskAsKept(name, version, { ...stores, teamScoped: ownScope, integrity, signal }),
    removed: (name, version, ownScope, signal) => npmRiskRemoved(name, version, { ...stores, teamScoped: ownScope, privileged: true, signal }),
    // Kept for good; one past RISK_KEPT_MS is told at once as stale.
    risks: riskLineStore(cache, Infinity, deps.config.debug),
    // Kept in the database so a scan in parts goes on on whichever instance answers.
    listings: scanReadStore(cache, 'listings', SCAN_READ_KEPT_MS, deps.config.debug),
    lockfiles: scanReadStore(cache, 'lockfiles', SCAN_READ_KEPT_MS, deps.config.debug),
    lockfileKeys: scanReadStore(cache, 'lockfile-keys', SCAN_READ_KEPT_MS, deps.config.debug),
    configLockfiles: scanReadStore(cache, 'config-lockfiles', SCAN_READ_KEPT_MS, deps.config.debug),
    audits: scanReadStore(cache, 'advisories', RISK_KEPT_MS, deps.config.debug),
    // Each lockfile's audit is bounded on its own, so one npm doesn't answer
    // fails alone and the scan carries on.
    async advisories(asked, scanning) {
      const signal = AbortSignal.any([scanning, AbortSignal.timeout(ADVISORIES_TIMEOUT_MS)])
      const packages = asked.map(pkg => ({ ecosystem: 'npm' as const, ...pkg }))
      const audited = await fetchBundleAdvisories(packages, signal,
        { debug: deps.config.debug, cache: auditCache(deps.config.upstreamCacheDir, cache, signal, deps.config.debug, auditedKeys(packages, false)) })
      if (audited.status === 200) return audited.body
      const { error, detail = error === 'upstream-timeout' ? `No answer from npm’s registry and OSV within ${ADVISORIES_TIMEOUT_MS / 1000} s` : error } = audited.why
      throw new NpmRiskError(error, detail)
    },
    advised: riskAdvisedSource(deps, user.token).advised,
    // As known; GitHub is asked behind the scan, or waited on.
    async repositories(asked, scanning, wait) {
      const { packages, unknown } = await versionsRepositories(versions, asked, unread => npmKeptRepositories(unread, stores))
      const known = await fetchKnownRepositoryAdvisories(packages.map(pkg => ({ ecosystem: 'npm' as const, ...pkg })), scanning, { db: cache, github: repositoriesGithub,
        behind: work => { trackBehind(deps, work.finally(() => cache.flush(false))) }, wait: wait ? AbortSignal.any([scanning, AbortSignal.timeout(ADVISORIES_TIMEOUT_MS)]) : undefined, debug: deps.config.debug })
      return { advisories: known.advisories, again: known.again || unknown }
    },
  }, controller.signal, undefined, { partMs: deps.config.serverless ? REPO_RISK_PART_MS : null, kept: query.get('kept') === '1' })
  let checked = Date.now()
  const told = withLineUsers(deps.db, lines, dismissersOf)
  // What a scan left is kept too.
  res.on('close', () => { trackBehind(deps, cache.flush()) })
  await withTaggedReadsIn(taggedReadsIn(cache, deps.config.debug), () => sendLines(res, query.get('packed') === '1' ? packedLines(told) : told, async () => {
    if (deps.isShuttingDown()) return false
    if (Date.now() - checked < REPO_RISK_RECHECK_MS) return true
    const current = await readSession(deps.config, deps.db, cookie, Date.now())
    if (current?.user.id !== s.user.id || !await mayReadRisk(deps.db, current.user, query)) return false
    checked = Date.now()
    return true
  }))
}

// For the viewer to check which source the copy was formatted from.
const prettySource = ({ hash }: PrettyRequest): Record<string, string> => ({ 'x-source-hash': hash })

function sendBundleFailure(res: ServerResponse, err: unknown) {
  sendJson(res, err instanceof PrettyError ? err.status : 422, { error: err instanceof PrettyError ? err.message : 'bundle-unavailable' })
}

// Sends what `work` makes of bundles: already-encoded bytes, or lines. `work` is absent where the
// cache is. A cold build can outlast a session or membership change, so access to every bundle is
// checked before it, and again before the bytes or each line is sent.
async function sendOfBundles(req: IncomingMessage, res: ServerResponse, deps: ManagedHttpDeps, session: ManagedSession, ids: string[],
  work: ((records: ManagedBundle[]) => Promise<OpenedBlob | AsyncIterable<unknown>>) | undefined, headers: Record<string, string> = {}) {
  const access = () => Promise.all(ids.map(id => deps.db.getBundleAccessSnapshot(session.id, Date.now(), id)))
  const readable = async () => {
    const snapshots = await access()
    if (!snapshots.every(Boolean)) { sendJson(res, 401, { error: 'unauthenticated' }); return null }
    const records = snapshots.flatMap(snapshot => snapshot?.bundle ?? [])
    if (records.length < ids.length) { sendJson(res, 404, { error: 'no-bundle' }); return null }
    return records
  }
  const records = await readable()
  if (!records) return
  if (!work) { sendJson(res, 503, { error: 'unavailable' }); return }
  let told
  try { told = await work(records) }
  catch (err) { sendBundleFailure(res, err); return }
  if (!('stream' in told)) await sendLines(res, told, async () => (await access()).every(snapshot => snapshot?.bundle))
  else if (await readable()) await sendEncoded(req, res, told, headers)
  else told.stream.destroy()
}

async function handleBundlesCompared({ req, res, deps, s: { session }, id, part: named, query }: DataAsked): Promise<void> {
  // As its route takes it in any letter case.
  const part = named?.toLowerCase(), { prettyCache } = deps
  const compare = bundlesCompared(part, query), otherId = query.get('other') ?? ''
  if (!compare || !/^[a-f\d-]{36}$/iu.test(otherId)) {
    sendJson(res, 400, { error: part === 'rename-diff' && query.has('path') ? 'bad-file' : 'bad-bundle' }); return
  }
  await sendOfBundles(req, res, deps, session, [id, otherId], prettyCache && (([base, other]) => compare(prettyCache, base!, other!)))
}

// Published dependency advisories require security access, independently of access to
// unpublished dependency findings. Managers retain their normal bundle access.
async function handleBundleAdvisories({ res, deps, s: { session }, id, query }: DataAsked): Promise<void> {
  const entry = query.get('entry') ?? '', reason = query.get('reason') ?? '', teamId = query.get('team')
  const details = query.get('details') === 'true', repoAdvisories = query.get('repoAdvisories') === 'true'
  const authorize = () => readableBundle(res, deps, session, id, teamId)
  const record = await authorize()
  if (!record) return
  if (record.kind !== 'stasis') { sendJson(res, 422, { error: 'unsupported-bundle' }); return }
  if (!deps.bundleCache) { sendJson(res, 503, { error: 'unavailable' }); return }
  let inventory: BundleAdvisoryInventory | null | undefined
  try { inventory = await deps.bundleCache.advisoryInventory(record, reason, entry) }
  catch { sendJson(res, 422, { error: 'bundle-unavailable' }); return }
  if (!(await authorize())) return
  if (inventory === null) { sendJson(res, 413, { error: 'payload-too-large' }); return }
  if (inventory === undefined) { sendJson(res, 400, { error: entry ? 'unknown-entry' : 'unknown-reason' }); return }
  if (Buffer.byteLength(JSON.stringify(inventory)) > MAX_PACKAGE_INVENTORY_BYTES) { sendJson(res, 413, { error: 'payload-too-large' }); return }
  const late = new AbortController(), signal = AbortSignal.any([readerGone(res), late.signal])
  // A TimeoutError, as AbortSignal.timeout gives, tells the deadline from the reader leaving.
  const timer = setTimeout(() => late.abort(new DOMException('advisories took too long', 'TimeoutError')), advisoriesTimeout(repoAdvisories))
  try {
    if (res.destroyed) return
    const needsGithub = inventory.packages.some(pkg => repoAdvisories || pkg.ecosystem === 'github' || pkg.ecosystem === 'soldeer')
    const githubToken = needsGithub ? await ensureUserAccessToken(deps.config, deps.db, session.userId, Date.now(), (url, init) => fetch(url, {
      ...init, signal: init?.signal ? AbortSignal.any([signal, init.signal]) : signal,
    })) : null
    if (res.destroyed || (needsGithub && !(await authorize()))) return
    // Repository advisories as known, GitHub asked behind the answer;
    // `repoAdvisories` (the reader's recheck) asks GitHub first.
    const result = await fetchKnownBundleAdvisories(inventory.packages, signal, {
      debug: deps.config.debug, recheck: repoAdvisories, details, db: deps.db, behind: work => { trackBehind(deps, work) },
      githubToken: async () => githubToken ?? await ensureUserAccessToken(deps.config, deps.db, session.userId, Date.now()),
    })
    if (res.destroyed || !(await authorize())) return
    // Return just inventory and public advisories, never source or report data.
    sendJson(res, result.status, result.status === 200 ? { ...inventory, advisories: result.body, repositories: result.repositories } : result.body)
  } finally { clearTimeout(timer) }
}

// Null once answered 401/404; or 403 where its advisories are asked for, of a team
// (`advisoriesTeamId`) or of any (null), and may not be read.
async function readableBundle(res: ServerResponse, deps: ManagedHttpDeps, session: ManagedSession, id: string, advisoriesTeamId?: string | null) {
  const access = await deps.db.getBundleAccessSnapshot(session.id, Date.now(), id, advisoriesTeamId)
  if (!access) { sendJson(res, 401, { error: 'unauthenticated' }); return null }
  if (!access.bundle) { sendJson(res, 404, { error: 'no-bundle' }); return null }
  if (advisoriesTeamId !== undefined && !access.canReadAdvisories) { sendJson(res, 403, { error: 'security-access-required' }); return null }
  return access.bundle
}

// Sent only while the bundle is still readable and attached where it was read.
async function tellOfBundle(res: ServerResponse, deps: ManagedHttpDeps, session: ManagedSession, id: string, record: ManagedBundle, body: unknown) {
  const now = await readableBundle(res, deps, session, id)
  if (!now) return
  if (now.repoId !== record.repoId || now.repoDirectory !== record.repoDirectory) sendJson(res, 409, { error: 'repository-changed' })
  else sendJson(res, 200, body)
}

// Read like a default branch's, at the commit the bundle's stamp names, from the
// lockfiles installing it. `review: null` without asking GitHub where there is
// nothing to review or the reader may read only part of the repository.
async function handleBundleDependencyReview({ res, deps, cookie, s: { session }, id }: DataAsked): Promise<void> {
  const record = await readableBundle(res, deps, session, id)
  if (!record) return
  const none = () => { sendJson(res, 200, { review: null }) }
  const repoId = record.repoId
  if (record.kind !== 'stasis' || repoId === null || !deps.bundleCache) { none(); return }
  const setting = await deps.db.repoDependencyReview(repoId)
  if (!setting?.enabled) { none(); return }
  const access = await wholeRepositoryAccess(deps, cookie, repoId)
  if ('error' in access) {
    if (PARTIAL_ACCESS.has(access.error)) none()
    else sendRefusal(res, access)
    return
  }
  // Inventory first: building it also keeps the summary.
  let commit: string | undefined, inventory: BundleAdvisoryInventory | null | undefined
  try {
    inventory = await deps.bundleCache.advisoryInventory(record)
    commit = (await deps.bundleCache.summary(record))?.commit
  } catch { sendJson(res, 422, { error: 'bundle-unavailable' }); return }
  if (inventory === null) { sendJson(res, 413, { error: 'payload-too-large' }); return }
  // A skipped directory-installed package means a malformed record.
  if (inventory?.skipped.some(pkg => isDirectoryEcosystem(pkg.ecosystem))) { sendJson(res, 422, { error: 'directory-package-malformed' }); return }
  const bundled = (inventory?.packages ?? []).filter(pkg => pkg.ecosystem === 'npm').flatMap(pkg => pkg.versions.map(version => ({ name: pkg.name, version })))
  if (!commit || !SHA.test(commit) || bundled.length === 0) { none(); return }
  const read = await readWholeRepositoryOf(deps, cookie, access, (fullName, token, user) => bundleDependencyAnswer(deps, fullName, token, user, repoId, setting,
    { commit: commit!, directory: record.repoDirectory, bundled }))
  if ('error' in read) { sendRefusal(res, read); return }
  await tellOfBundle(res, deps, session, id, record, await withAppUsers(deps.db, { ...read.value, ...await withDeltas(deps, [read.value]) }))
}

// None where the review holds to none of the lockfiles installing the bundle.
async function bundleDependencyAnswer(deps: ManagedHttpDeps, fullName: string, token: string, user: StoredUser, repoId: number, setting: RepoDependencyReview,
  { commit, directory, bundled }: { commit: string; directory: string; bundled: BundledVersion[] }): Promise<{ value: object; kept: boolean }> {
  const asked: GithubAsked = { github: false }
  const reads = lockfileKept(deps, repoId)
  const installing = (await lockfilesAt(fullName, token, commit, reads, asked)).map(({ path }) => path).filter(path => installsBundle(path, directory))
  if (!reviewedIn(setting.lockfiles, installing)) return { value: { review: null }, kept: !asked.github }
  const read = await lockedAt(fullName, token, commit, reads, path => installsBundle(path, directory) && heldTo(setting.lockfiles, path), asked)
  const { told: locked, ...bundle } = bundleDependencies(bundled, read, commit)
  const now = await deps.db.repoDependencyReviewState(repoId, user.id, reviewedPackages(locked), setting)
  if (!now) return { value: { review: null }, kept: !asked.github }
  const told = await withPatchFiles(locked, repoId, fullName, token, patchStore(deps.db, deps.config.debug), asked)
  const state = { ...now, lockfiles: setting.lockfiles }
  const reviewed = deps.reviewedDependencies ?? null
  const { baseline, unread: baselineUnread, error } = reviewed ? { baseline: null, unread: [], error: null }
    : await baselineFor(fullName, token, repoId, state, baselineKept(deps), reads, asked)
  const { base: _base, ...answer } = await reviewedDependencies(told, state, { baseline, baselineUnread, baselineError: error, reviewed, user: user.id })
  return { value: { ...answer, ...bundle }, kept: !asked.github }
}

// Own code is checked only for a reader of the whole repository, and told only
// while they still are; see doc/bundles.md#validation.
const VALIDATIONS_AT_ONCE = 2
const VALIDATION_MS = 240_000
const validating = new Map<string, Promise<BundleValidation | Refusal>>()
async function handleBundleValidation({ req, res, deps, cookie, s, id }: DataAsked): Promise<void> {
  const { session } = s
  const run = req.method === 'POST'
  if (run && !mayMutate(req, res, s)) return
  const record = await readableBundle(res, deps, session, id)
  if (!record) return
  if (record.kind !== 'stasis') { sendJson(res, 422, { error: 'unsupported-bundle' }); return }
  const whole = record.repoId === null ? null : await wholeRepositoryAccess(deps, cookie, record.repoId)
  if (whole && 'error' in whole && !PARTIAL_ACCESS.has(whole.error)) { sendRefusal(res, whole); return }
  const access = whole && !('error' in whole) ? whole : null
  const store = bundleValidationStore<BundleValidation>(deps.db, deps.config.debug)
  const keyOf = (own: boolean) => `${record.id}\0${record.integrity}\0${record.repoId ?? ''}\0${record.repoDirectory}\0${own ? 'own' : 'dependencies'}\0${BUNDLE_VALIDATION_READ}`
  // Null while the reader may still be told the repository's own code.
  const lostWhole = async () => {
    if (!access) return null
    const current = await wholeRepositoryAccess(deps, cookie, access.repo.repoId)
    return 'error' in current ? current : sameRepository(current.repo, access.repo) ? null : refusal(409, 'repository-changed')
  }
  if (!run) {
    const read = access ? await store.readFirst([keyOf(true)], [keyOf(false)]) : null
    let kept = read ? [...read.found.values()][0]?.value : (await store.read(keyOf(false)))?.value
    if (read?.first && await lostWhole()) kept = (await store.read(keyOf(false)))?.value
    await tellOfBundle(res, deps, session, id, record, { validation: isObject(kept) && typeof kept.status === 'string' ? kept : null })
    return
  }
  const key = keyOf(access !== null)
  const shared = access ? `${key}\0${access.user.id}` : key
  if (!validating.has(shared) && validating.size >= VALIDATIONS_AT_ONCE) { sendJson(res, 429, { error: 'validation-busy' }); return }
  let validation: BundleValidation | Refusal
  try {
    validation = await sharedRead(validating, shared, async () => {
      const made = await bundleValidation(deps, cookie, record, access)
      if (!('error' in made)) await store.write(key, made, made.validatedAt)
      return made
    })
  } catch (err) {
    if (deps.config.debug) console.warn('managed: bundle validation failed:', err)
    sendJson(res, 502, { error: 'validation-failed' }); return
  }
  if ('error' in validation) { sendRefusal(res, validation); return }
  const lost = validation.own.checked ? await lostWhole() : null
  if (lost) { sendRefusal(res, lost); return }
  await tellOfBundle(res, deps, session, id, record, { validation })
}

// Without whole-repository access or a stamped commit, only its dependencies.
async function bundleValidation(deps: ManagedHttpDeps, cookie: string | undefined, record: ManagedBundle, access: WholeAccess | null) {
  let details
  try { details = await readBundleDetails(record, deps.bundleStore) } catch { return refusal(422, 'bundle-unavailable') }
  const plan = details?.bundle ? validationPlan(details.bundle as PlannedBundle) : null
  if (!plan) return refusal(422, 'bundle-unavailable')
  const stamp = (details!.bundle as { repo?: { commit?: unknown; directory?: unknown } } | undefined)?.repo
  const commit = isSha(stamp?.commit) ? stamp.commit : null
  const directory = stampedDirectory(typeof stamp?.directory === 'string' ? stamp : { directory: record.repoDirectory })
  const options = { deadline: Date.now() + VALIDATION_MS }
  if (!access || !commit) return validateDependencies(plan, access ? 'no-commit' : record.repoId === null ? 'no-repository' : 'no-access', options)
  const read = await readWholeRepositoryOf(deps, cookie, access,
    async (fullName, token) => ({ value: await validateAtCommit(plan, { fullName, token, commit, directory }, options), kept: false }))
  return 'error' in read ? read : read.value
}

async function handleListBundles({ res, deps, s: { session } }: DataAsked): Promise<void> {
  const before = await deps.db.getBundleCatalog(session.id, Date.now())
  const summaries = await bundleSummaries(before.bundles, deps.bundleCache)
  const commits = await bundleCommits(deps.db, before.bundles, summaries)
  // Even cached storage and commit reads may outlast changes to access or locations.
  const catalog = await deps.db.getBundleCatalog(session.id, Date.now())
  sendJson(res, 200, {
    ...catalog,
    bundles: catalog.bundles.map(bundle => ({
      ...bundle, ...(summaries.get(bundle.integrity) ?? { summary: null, summaryRetryAt: null }), commitInfo: commits.commitInfo(bundle),
    })),
    maxBytes: deps.config.maxBundleBytes,
  })
  await backfillBundleSummaries(catalog.bundles, deps.bundleCache)
  await backfillCatalogCommits(deps, session.userId, commits.missing)
}

type UploadedBundle = Pick<ManagedBundle, 'id' | 'slug' | 'integrity' | 'filename' | 'byteSize' | 'repoId' | 'repoDirectory'>
// `reuse` describes a repeated upload/build of an existing row (see reuseBundle).
async function sendUploadedBundle(req: IncomingMessage, res: ServerResponse, deps: ManagedHttpDeps, cookie: string | undefined,
  bundle: UploadedBundle, reuse?: Omit<BundleReuse, 'rename'>): Promise<void> {
  const s = await checkMutation(req, res, deps, cookie, { role: 'manage' })
  if (!s) return
  const deduped = reuse != null
  if (deduped) {
    // Authorized in the same transaction as the rename. A server build labels
    // even a row the caller cannot see: the bytes are this server's own output.
    if (await deps.db.reuseBundleUpload(s.session.id, bundle.id, reuse)) bundle = await deps.db.getBundle(bundle.id) ?? bundle
    if (!(await canAccessBundle(deps, s.user, bundle.id))) { sendJson(res, 409, { error: 'bundle-conflict' }); return }
  }
  const { id, slug, integrity, filename, byteSize, repoId, repoDirectory } = bundle
  // Re-uploading also repairs reports uploaded while the bundle was inaccessible.
  await deps.db.linkReportsToBundle(integrity, id, s.user.role === 'admin' ? undefined : s.user.id)
  prebuildBundle(deps, id)
  sendJson(res, deduped ? 200 : 201, { id, slug, integrity, filename, repoId, repoDirectory, ...(deduped ? { deduped: true } : { byteSize }) })
}

async function handleCreateBundle({ req, res, deps, cookie }: DataAsked): Promise<void> {
  const gone = readerGone(res)
  try {
    let body: unknown
    try { body = await readJsonBody(req, 128 * 1024) } catch { throw new BundleBuildError(400, 'bad-body') }
    const input = parseBundleBuild(body)
    const authorize = async (directory: string) => {
      const session = await checkMutation(req, res, deps, cookie, { role: 'manage' })
      if (!session) return null
      const allowed = repositoryAccessIn(await repositoryGrants(deps, session.user), input.repoId, directory)
      if (!allowed) throw new BundleBuildError(404, 'no-repository')
      if (allowed.virtualEntries !== null) throw new BundleBuildError(403, 'build-scope')
      return { ...session, ...allowed }
    }
    const access = await authorize(input.directory)
    if (!access) return
    await withBundleBuildLease(deps.db, access.user.id, gone, async signal => {
      const reader = await repositoryReader(deps, access.user.id, access.repo)
      signal.throwIfAborted()
      // Catalogs then show the built bundle's commit details from the cache.
      const commitCached = cacheCommitDetails(deps.db, reader, input.repoId, input.commit)
      const built = await buildRepositoryBundle(access.user.id, {
        input, github: access.repo.fullName, token: reader.readToken(), maxBytes: deps.config.maxBundleBytes, scopes: access.scopes,
        cacheDir: deps.config.upstreamCacheDir ?? null,
      }, signal)
      await commitCached
      signal.throwIfAborted()
      await reader.recheckAccess()
      const current = await authorize(built.directory)
      if (!current) return
      if (!sameRepository(current.repo, access.repo)) throw new BundleBuildError(409, 'repository-changed')
      signal.throwIfAborted()
      await storeUploadedBundle(req, res, deps, cookie, current, built.bytes, input.repoId, built.directory, built.filename, 'build',
        bundleIntegrity(built.bytes), input.conditions)
    })
  } catch (error) {
    if (res.destroyed || gone.aborted) return
    if (error instanceof BundleBuildError) { sendJson(res, error.status, { error: error.code }); return }
    answerGithubFailure(res, error)
  }
}

// A Stasis bundle's embedded repository is a default location, used only
// within the uploader's access. Identical bytes (by sha512) dedupe to the
// existing row and rename it, unless the row was built on this server.
async function handleUploadBundle(asked: DataAsked): Promise<void> {
  const uploaded = await uploadedBytes(asked, 'bundles')
  if (!uploaded) return
  const { req, res, deps, cookie } = asked, { bytes } = uploaded
  let { s } = uploaded
  const repo = await resolveUploadRepoId(req, res, deps)
  if (!repo.ok) return
  const filename = sanitizeFilename(firstHeader(req.headers['x-bundle-filename']), 'bundle')
  const kind = bundleKind(filename)
  // Explicit locations override embedded defaults; reuploads keep their stored one.
  const integrity = bundleIntegrity(bytes)
  const existing = await deps.db.getBundleByIntegrity(integrity)
  let inferredLocation = false
  let rawDirectory: unknown
  try { rawDirectory = decodeURIComponent(firstHeader(req.headers['x-repo-directory']) ?? '') }
  catch { sendJson(res, 400, { error: 'bad-directory' }); return }
  if (!existing && repo.repoId == null && kind === 'stasis') {
    const embedded = await bundleRepo(bytes, filename)
    const github = reportRepoGithub({ repo: embedded })
    const embeddedDirectory = normalizeTeamPath(embedded?.directory)
    // Invalid optional metadata must not reject an otherwise unattached bundle.
    // Only repository-wide aliases/direct connections can resolve without a
    // valid directory; do not decode file paths or match directory aliases.
    const location = github == null ? null : embeddedDirectory.ok
      ? await resolveRepositoryImportLocation(deps.db, github, embeddedDirectory.path ?? '', () => bundleFilePrefix(bytes, filename))
      : await deps.db.getRepositoryImportLocation(github, '')
    if (location?.repoId != null) {
      repo.repoId = location.repoId
      if (req.headers['x-repo-directory'] == null) {
        if (!embeddedDirectory.ok) { sendJson(res, 400, { error: 'bad-directory' }); return }
        rawDirectory = location.directory
        inferredLocation = true
      }
    }
    const current = await checkMutation(req, res, deps, cookie, { role: 'manage' })
    if (!current) return
    s = current
  }
  const normalized = normalizeTeamPath(rawDirectory)
  if (!normalized.ok) { sendJson(res, 400, { error: 'bad-directory' }); return }
  let directory = repo.repoId == null ? '' : normalized.path ?? ''
  if (repo.repoId !== null && s.user.role !== 'admin' && !(await deps.db.userCanReadRepoPath(s.user.id, repo.repoId, directory))) {
    if (!inferredLocation) { sendJson(res, 403, { error: 'forbidden' }); return }
    // A bundle's own stamp is a default, not a required destination. Retain
    // it in the archive while letting the uploader assign an allowed location.
    repo.repoId = null
    directory = ''
  }
  await storeUploadedBundle(req, res, deps, cookie, s, bytes, repo.repoId, directory, filename, 'upload', integrity, null, existing === null)
}

// `absent`: the caller just found none of `integrity`; one inserted since hits
// the UNIQUE constraint and is handled as a race.
async function storeUploadedBundle(req: IncomingMessage, res: ServerResponse, deps: ManagedHttpDeps, cookie: string | undefined,
  s: UserSession, bytes: Buffer, repoId: number | null, directory: string, filename: string,
  provenance: BundleProvenance, integrity: string, buildConditions: BundleBuildConditions | null, absent = false): Promise<void> {
  const id = randomUUID(), kind = bundleKind(filename)
  const existing = (absent ? null : await deps.db.getBundleByIntegrity(integrity)) ?? await insertBundleBytes(deps, {
    id, integrity, filename, kind, provenance, buildConditions, uploadedBy: s.user.id, uploadedByLogin: s.user.login, repoId, repoDirectory: directory,
  }, bytes, s.session.id)
  if (existing) { await sendUploadedBundle(req, res, deps, cookie, existing, { provenance, filename, kind, buildConditions }); return }
  const stored = await deps.db.getBundle(id)
  if (!stored) { sendJson(res, 404, { error: 'no-bundle' }); return }
  await sendUploadedBundle(req, res, deps, cookie, stored)
}

// Stores `bytes` as the new bundle `bundle.id`, its insert authorized `by`
// (insertBundle). Answers the bundle an identical upload kept meanwhile, to be
// reused instead, or null.
async function insertBundleBytes(deps: ManagedHttpDeps, bundle: Omit<BundleInput, 'byteSize' | 'dataKey'>, bytes: Buffer,
  by: string | BundleUploader): Promise<ManagedBundle | null> {
  const dataKey = await deps.bundleStore.put(bundle.id, bytes, bundle.kind)
  try {
    await deps.db.insertBundle({ ...bundle, dataKey, byteSize: bytes.length }, Date.now(), by)
  } catch (err) {
    // A concurrent upload of identical bytes is a dedup, not a 500.
    let raced: ManagedBundle | null
    try { raced = await deps.db.resolveBundleUpload(bundle.integrity) }
    catch (lookup) { throw new AggregateError([err, lookup], 'Bundle upload reconciliation failed', { cause: lookup }) }
    // Preserve a committed candidate after a lost acknowledgement. If this
    // read fails too, leave the bytes for later reconciliation.
    if (raced?.id !== bundle.id) await deps.bundleStore.delete(bundle.id).catch(() => {})
    if (err instanceof ManagedMutationError) throw err
    if (!raced) throw err
    // Where our insert committed, as if it had answered.
    if (raced.id !== bundle.id) return raced
  }
  return null
}

// Sourcemaps are stored Brotli-encoded; HTTP decoding restores the uploaded bytes.
async function handleGetBundle({ req, res, deps, s: { session }, id }: DataAsked): Promise<void> {
  const rec = await readableBundle(res, deps, session, id)
  if (!rec) return
  const stored = await deps.bundleStore.open(id, rec.kind)
  if (stored == null) { sendJson(res, 503, { error: 'unavailable' }); return }
  const current = await deps.db.getBundleAccessSnapshot(session.id, Date.now(), id)
  if (!current?.bundle) {
    stored.stream.destroy()
    sendJson(res, current ? 404 : 401, { error: 'no-bundle' }); return
  }
  await sendBlob(req, res, stored, {
    'content-type': 'application/octet-stream', ...(rec.kind === 'sourcemap' ? { 'content-encoding': 'br' } : {}),
    'content-disposition': attachmentDisposition(rec.filename), 'cache-control': 'no-store',
  })
}

// Asked before a delete. Reports the caller can't read are counted, never named.
async function handleBundleUsage({ res, deps, id, s }: DataAsked): Promise<void> {
  const bundle = await deps.db.getBundle(id)
  if (!bundle || (s.user.role !== 'admin' && !await deps.db.userCanReadBundle(s.user.id, id))) { sendJson(res, 404, { error: 'no-bundle' }); return }
  // Readability comes with each report: one statement however many use the bundle.
  const reports: { id: string; filename: string; linked: boolean }[] = []
  let otherReports = 0
  for (const report of await deps.db.listReportsForBundle(id, bundle.integrity, s.user.role === 'admin' ? undefined : s.user.id)) {
    if (report.readable) reports.push({ id: report.id, filename: report.filename, linked: report.bundleId === id })
    else otherReports++
  }
  sendJson(res, 200, { bundleId: id, reports, otherReports })
}

// Reports keep their bundle_integrity (the FK nulls bundle_id), so a re-upload
// re-links them.
async function handleDeleteBundle({ res, deps, id, s }: DataAsked): Promise<void> {
  const { bundle, user } = await deps.db.mutateBundle(s.session.id, id, { type: 'delete' })
  await deps.bundleCache?.delete(id).catch((err) => { console.warn('managed: bundle cache delete failed:', err) })
  await deps.reportSourcesCache?.deleteBundle(id).catch((err) => { console.warn('managed: report sources delete failed:', err) })
  await deps.bundleStore.delete(id).catch((err) => { console.warn('managed: bundle bytes delete failed:', err) })
  await activity(deps, user, 'delete', 'deleted a bundle', { repoId: bundle.repoId, repoDirectory: bundle.repoDirectory, bundleId: id, report: bundle.filename, repo: await repositoryName(deps, bundle.repoId) })
  sendJson(res, 200, { ok: true })
}

// Each team carries its App classification (team-app.ts), so the sidebar's
// first paint already shows App teams collapsed.
// It also carries the landing's counts as last counted (keptProgressFor):
// each team's `progress` and their `progressTotal`, for its first paint.
async function handleMyTeams({ res, deps, s: { session } }: DataAsked): Promise<void> {
  let snapshot = await deps.db.getUserTeamFeedSnapshot(session.id, Date.now())
  if (!snapshot) { sendJson(res, 401, { error: 'unauthenticated' }); return }
  const [summaries, classified, toldOf] = await Promise.all([
    bundleSummaries(snapshot.teams.flatMap(team => team.bundles), deps.bundleCache),
    teamAppStates(deps.db, deps.reportStore, session.id, snapshot.teams),
    toldRows(deps, snapshot.user.id, snapshot.teams),
  ])
  const commits = await bundleCommits(deps.db, snapshot.teams.flatMap(team => team.bundles), summaries)
  const current = await deps.db.getFeedState(session.id, Date.now())
  if (!current) { sendJson(res, 401, { error: 'unauthenticated' }); return }
  // Keep the post-storage authorization fence, but reload the catalog only
  // when a concurrent mutation actually invalidated its consistent snapshot.
  if (current.user.id !== snapshot.user.id || current.user.role !== snapshot.user.role || current.catalog !== snapshot.catalog) {
    snapshot = await deps.db.getUserTeamFeedSnapshot(session.id, Date.now())
    if (!snapshot) { sendJson(res, 401, { error: 'unauthenticated' }); return }
  }
  const { teams, revision } = snapshot
  // The revision sent is the reloaded catalog's, so classify what changed now.
  const apps = await teamAppStates(deps.db, deps.reportStore, session.id, teams, classified)
  const kept = keptProgressFor(snapshot.progress, countedTeams(teams))
  sendJson(res, 200, {
    teams: teams.map(team => ({ ...withWorkspaceSummary(team, apps.get(teamAppKey(team))),
      repos: team.repos.map(repo => ({ ...repo, ...toldOf(repo) })),
      bundles: team.bundles.map(bundle => ({ ...bundle, ...(summaries.get(bundle.integrity) ?? { summary: null, summaryRetryAt: null }),
        commitInfo: commits.commitInfo(bundle) })),
      ...kept?.teams[team.id] ? { progress: kept.teams[team.id] } : {} })),
    revision,
    ...kept?.total ? { progressTotal: kept.total } : {},
  })
  await backfillBundleSummaries(teams.flatMap(team => team.bundles), deps.bundleCache)
  await backfillCatalogCommits(deps, session.userId, commits.missing)
}

// Admins read all reports. Managers read their uploads or reports inside their
// team repository paths, including drafts they may manage. View/triage users
// need a published report in their teams; ownership never overrides role none.
async function canViewReport(deps: ManagedHttpDeps, user: StoredUser, reportId: string): Promise<boolean> {
  if (!roleAtLeast(user.role, 'view')) return false
  const report = await deps.db.getReportView(user.id, reportId)
  if (report == null) return false
  if (user.role === 'admin') return true
  if (user.role === 'manage') return report.uploadedBy === user.id || report.readable
  return report.visible && report.readable
}

// Only the linked bundle's files cited by visible findings are returned; a
// missing or unavailable bundle answers 204.
async function handleReportSources({ req, res, deps, cookie, id, query, s }: DataAsked): Promise<void> {
  const teamId = query.get('team')
  if (!(await canViewReport(deps, s.user, id))) { sendJson(res, 404, { error: 'no-report' }); return }
  const sourcePaths = roleAtLeast(s.user.role, 'manage') ? undefined : await teamSourcePaths(deps.db, deps.reportStore, s.session.id, teamId ?? '', id)
  const report = await deps.db.getReport(id)
  const bundle = report?.bundleId ? await deps.db.getBundle(report.bundleId) : null
  const empty = () => { res.writeHead(204, { 'cache-control': 'private, no-store' }); res.end() }
  if (!report || !bundle || !['stasis', 'sourcemap'].includes(bundle.kind ?? '') || !(await canAccessBundle(deps, s.user, bundle.id))) { empty(); return }
  if (!deps.reportSourcesCache) { sendJson(res, 503, { error: 'unavailable' }); return }
  let cached
  try { cached = await deps.reportSourcesCache.open(report, bundle, { dependencies: true, security: true }, sourcePaths) }
  catch { empty(); return }
  if (!cached) { empty(); return }
  // Cold parsing can outlast role/team changes, report deletion, or relinking.
  const current = await readSession(deps.config, deps.db, cookie, Date.now())
  const latest = await deps.db.getReport(id)
  let latestPaths: Set<string> | undefined
  try { latestPaths = current && !roleAtLeast(current.user.role, 'manage') ? await teamSourcePaths(deps.db, deps.reportStore, current.session.id, teamId ?? '', id) : undefined }
  catch (error) { cached.stream.destroy(); throw error }
  if (!current || current.user.role !== s.user.role || sourcePaths?.size !== latestPaths?.size || [...sourcePaths ?? []].some(path => !latestPaths?.has(path)) || !(await canViewReport(deps, current.user, id)) || !(await canAccessBundle(deps, current.user, bundle.id))
      || latest?.bundleId !== bundle.id || latest.sha256 !== report.sha256
      || latest.repoId !== report.repoId || await repositoryName(deps, latest.repoId) !== cached.repo.github) {
    cached.stream.destroy()
    sendJson(res, current ? 404 : 401, { error: current ? 'no-report' : 'unauthenticated' })
    return
  }
  await sendBlob(req, res, cached, { 'content-type': 'application/json', 'content-encoding': 'gzip' })
}

async function reportIds(data: unknown): Promise<Set<string>> {
  const findings = (reportEntries(data) ?? []).flat().filter(isObject)
  await backfillFindingIds(findings)
  return new Set(findings.flatMap(f => typeof f['id'] === 'string' ? [f['id']] : []))
}

async function handleDeduplication({ req, res, deps, id, s }: DataAsked): Promise<void> {
  const method = req.method ?? 'GET'
  if (!(id ? ['GET', 'PATCH'] : ['GET', 'POST']).includes(method)) { send405(res, id ? 'GET, PATCH' : 'GET, POST'); return }
  if (!(method === 'GET' ? requireRole(res, s.user, 'admin') : mayMutate(req, res, s, 'admin'))) return
  if (method === 'GET') { sendJson(res, 200, id ? await deps.db.getLinkReport(s.session.id, id) : { reports: await deps.db.listLinkReports() }); return }
  if (id) {
    const body = await readBodyFields(req, res, 1024)
    if (!body) return
    const { enabled } = body
    if (typeof enabled !== 'boolean') { sendJson(res, 400, { error: 'bad-enabled' }); return }
    await deps.db.setLinkReportEnabled(s.session.id, id, enabled)
    sendJson(res, 200, { ok: true }); return
  }
  const bytes = await readUploadBody(req, res, deps, s.session, 'links')
  if (!bytes) return
  const filename = sanitizeFilename(firstHeader(req.headers['x-report-filename']), 'report.link.json')
  const result = await deps.db.importLinkReport(s.session.id, filename, bytes.toString('utf8'))
  sendJson(res, result.reused ? 200 : 201, { ...result.report, deduped: result.reused })
}

async function handleRepositoryAliases({ req, res, deps, id, s }: DataAsked): Promise<void> {
  const method = req.method ?? 'GET'
  if (!(id ? ['PATCH', 'DELETE'] : ['GET', 'POST']).includes(method)) { send405(res, id ? 'PATCH, DELETE' : 'GET, POST'); return }
  if (!(method === 'GET' ? requireRole(res, s.user, 'admin') : mayMutate(req, res, s, 'admin'))) return
  if (method === 'GET') {
    sendJson(res, 200, { aliases: await deps.db.listRepositoryAliases(), repos: await deps.db.listAllRepos() }); return
  }
  if (method === 'DELETE') {
    await deps.db.deleteRepositoryAlias(s.session.id, id)
    sendJson(res, 200, { ok: true }); return
  }
  let body
  try { body = await readJsonBody(req, 8192) } catch { sendJson(res, 400, { error: 'bad-body' }); return }
  const alias = await deps.db.saveRepositoryAlias(s.session.id, id || null, body)
  sendJson(res, id ? 200 : 201, alias)
}

// Live suggestions do not mutate archived content or its stored assignment.
// Managers can resolve only destinations their current repository grants cover.
async function handleRepositorySuggestion({ res, deps, cookie, query: params }: DataAsked): Promise<void> {
  const github = reportRepoGithub({ repo: { github: params.get('repo') } })
  const directory = normalizeTeamPath(params.get('directory'))
  const filePrefix = normalizeTeamPath(params.get('filePrefix'))
  if (!github || !directory.ok || !filePrefix.ok) { sendJson(res, 400, { error: 'bad-location' }); return }
  const location = await deps.db.getRepositoryImportLocation(github, directory.path ?? '', filePrefix.path ?? '')
  const repo = location.repoId == null ? null : (await deps.db.listSelectedRepos()).find(row => row.repoId === location.repoId)
  const current = await sessionAs('manage', res, deps, cookie)
  if (!current) return
  const allowed = repo && (current.user.role === 'admin' || await deps.db.userCanReadRepoPath(current.user.id, repo.repoId, location.directory))
  sendJson(res, 200, { location: allowed ? { repoId: repo.repoId, github: repo.fullName, directory: location.directory,
    mapped: github.toLowerCase() !== repo.fullName.toLowerCase() || (directory.path ?? '') !== location.directory } : null })
}

// Resolved through current connections and aliases like bundle metadata.
// `repoId` is set only for an active destination within the user's grants.
async function suggestReportLocation(deps: ManagedHttpDeps, user: StoredUser, data: { repo?: { directory?: unknown } } | null | undefined) {
  const github = findingsRepository(data)
  if (github == null) return null
  // An invalid optional directory is ignored, as for bundle metadata.
  const declared = normalizeTeamPath(data?.repo?.directory)
  const directory = declared.ok ? declared.path : null
  const location = await deps.db.getRepositoryImportLocation(github, directory ?? '', ownFileDirectory(data))
  const repo = location.repoId == null ? null : (await deps.db.listSelectedRepos()).find(row => row.repoId === location.repoId)
  const allowed = repo && (user.role === 'admin' || await deps.db.userCanReadRepoPath(user.id, repo.repoId, location.directory))
  if (!allowed) return { repoId: null, github, directory }
  const mapped = github.toLowerCase() !== repo.fullName.toLowerCase() || (directory ?? '') !== location.directory
  return { repoId: repo.repoId, github: repo.fullName, directory: mapped ? location.directory : directory }
}

// It never changes the stored assignment.
async function handleReportLocationSuggestion({ res, deps, cookie, id, s }: DataAsked): Promise<void> {
  const report = await deps.db.getReport(id)
  if (!report || !(await canViewReport(deps, s.user, id))) { sendJson(res, 404, { error: 'no-report' }); return }
  if (report.repoEmbedded) { sendJson(res, 200, { location: null }); return }
  const bytes = await deps.reportStore.get(id)
  if (bytes == null) { sendJson(res, 503, { error: 'unavailable' }); return }
  const { data } = readManagedReport(bytes.toString('utf8'), report.filename)
  // Storage reads can outlast a session, role or grant change.
  const current = await sessionAs('manage', res, deps, cookie)
  if (!current) return
  if (!(await canViewReport(deps, current.user, id))) { sendJson(res, 404, { error: 'no-report' }); return }
  sendJson(res, 200, { location: await suggestReportLocation(deps, current.user, data) })
}

// Accept: application/json gets parsed, filtered data, others the raw text.
// 404 covers both "no such report" and "not authorized", so neither is probeable.
async function handleViewReport({ req, res, deps, id, s }: DataAsked): Promise<void> {
  const snapshot = await deps.db.getReportAccessSnapshot(s.session.id, Date.now(), [id])
  const access = snapshot?.reports[0]
  if (!snapshot || !access || !roleAtLeast(snapshot.user.role, 'manage')) { sendJson(res, 404, { error: 'no-report' }); return }
  const bytes = await deps.reportStore.get(id)
  if (bytes == null) { sendJson(res, 503, { error: 'unavailable' }); return }
  const metadata = acceptsReportMetadata(req.headers.accept)
  let envelope
  if (metadata) {
    const { data } = readManagedReport(bytes.toString('utf8'), access.filename)
    if (data == null) { sendJson(res, 422, { error: 'unreadable-report' }); return }
    // Its findings on one advisory linked too (common/advisory-links.js), once
    // their IDs are filled in, each where the reader will see it.
    const advised = advisoryLinker(), ids = await reportIds(data)
    const ours = ourRepoSlugs([...await ourRepositoryNames(deps.db), access.repo.github]), shown = withoutStrayRepos(data, ours)
    advised.add(shown, access.repo)
    const links = mergeLinkGroups([...snapshot.linkRevision ? await deps.db.getEnabledLinkGroups(snapshot.linkRevision) : [], ...advised.links()], ids)
    envelope = { data: shown, repo: access.repo, ...(links.length > 0 ? { links } : {}) }
  }
  // Link decryption and finding-ID backfill can outlast access or link changes.
  const current = await deps.db.getReportAccessSnapshot(s.session.id, Date.now(), [id])
  if (!current || current.user.id !== snapshot.user.id || current.user.role !== snapshot.user.role
    || current.linkRevision !== snapshot.linkRevision || JSON.stringify(current.reports) !== JSON.stringify(snapshot.reports)) {
    sendJson(res, 404, { error: 'no-report' }); return
  }
  if (metadata) {
    sendJson(res, 200, envelope, { vary: 'Accept', 'x-content-type-options': 'nosniff' }); return
  }
  res.writeHead(200, {
    'content-type': 'text/plain; charset=utf-8', 'content-length': String(bytes.length),
    'x-content-type-options': 'nosniff', 'cache-control': 'no-store', vary: 'Accept',
  })
  writeResponse(res, bytes)
}

// A read-only POST avoids URL-length limits when a workspace has many reports.
// Authorize every requested id before reading blobs; never return a partial
// workspace, or let one authorized report grant access to another in the batch.
const REPORT_QUERY_CONCURRENCY = 8
const REPORT_QUERY_IN_FLIGHT_BYTES = 64 * 1024 * 1024
async function handleQueryReports({ req, res, deps, s }: DataAsked): Promise<void> {
  const body = await readBodyFields(req, res, 1024 * 1024)
  if (!body) return
  const raw = body['ids']
  if (!Array.isArray(raw) || raw.some(id => typeof id !== 'string' || !id || id.length > 256)) {
    sendJson(res, 400, { error: 'bad-ids' }); return
  }
  const ids = [...new Set(raw as string[])]
  if (ids.length > MAX_REPORT_QUERY_COUNT) { sendJson(res, 413, { error: 'batch-too-large' }); return }
  const snapshot = await deps.db.getReportAccessSnapshot(s.session.id, Date.now(), ids)
  if (!snapshot || snapshot.user.id !== s.user.id) { sendJson(res, 401, { error: 'unauthenticated' }); return }
  if (!roleAtLeast(snapshot.user.role, 'manage')) { sendJson(res, 404, { error: 'no-report' }); return }
  const reports = new Map(snapshot.reports.map(report => [report.id, report]))
  // Findings naming none of our repositories are left out (common/finding-repo.js).
  const selected = await ourRepositoryNames(deps.db)
  if (reports.size !== ids.length) { sendJson(res, 404, { error: 'no-report' }); return }
  const storedBytes = snapshot.reports.reduce((total, report) => total + report.byteSize, 0)
  if (storedBytes > MAX_REPORT_QUERY_BYTES) { sendJson(res, 413, { error: 'batch-too-large' }); return }
  // Overlap remote blob reads, retaining only each report's encoded response
  // after processing. Check actual bytes too if storage and metadata disagree.
  const parts = [Buffer.from('{"reports":[')]
  const findingIds = new Set<string>()
  // Findings on one advisory in reports on one repository and directory, as
  // each reader sees them (common/advisory-links.js).
  const advised = advisoryLinker()
  let inputBytes = 0, outputBytes = parts[0]!.length + 2
  let next = 0, stopped = false
  let inFlightBytes = 0
  let capacity = Promise.withResolvers<void>()
  const fail = (status: number, error: string) => { stopped = true; return { status, error } }
  const workers = await Promise.allSettled(Array.from({ length: Math.min(REPORT_QUERY_CONCURRENCY, ids.length) }, async () => {
    try {
      while (next < ids.length) {
        if (stopped) return
        const index = next
        const id = ids[index]!
        const access = reports.get(id)!
        const reservedBytes = Math.max(1, access.byteSize)
        // Reserve stored bytes before starting remote reads, through encoding.
        // A report larger than the concurrent budget is still allowed alone.
        if (inFlightBytes > 0 && inFlightBytes + reservedBytes > REPORT_QUERY_IN_FLIGHT_BYTES) {
          await capacity.promise
          continue
        }
        next++
        inFlightBytes += reservedBytes
        try {
          const bytes = await deps.reportStore.get(id)
          if (stopped) return
          if (bytes == null) return fail(503, 'unavailable')
          inputBytes += bytes.length
          if (inputBytes > MAX_REPORT_QUERY_BYTES) return fail(413, 'batch-too-large')
          const { data } = readManagedReport(bytes.toString('utf8'), access.filename)
          if (!data) return fail(422, 'unreadable-report')
          for (const findingId of await reportIds(data)) findingIds.add(findingId)
          const ours = ourRepoSlugs([...selected, access.repo.github])
          const filtered = filterReportData(data, access.permissions, access.repo, undefined, ours)
          advised.add(filtered, access.repo)
          const part = Buffer.from(`${index > 0 ? ',' : ''}${JSON.stringify({ id, data: filtered, repo: access.repo })}`)
          outputBytes += part.length
          if (outputBytes > MAX_REPORT_QUERY_BYTES) return fail(413, 'batch-too-large')
          // Completion order may differ from the requested report order.
          parts[index + 1] = part
        } finally {
          inFlightBytes -= reservedBytes
          capacity.resolve()
          capacity = Promise.withResolvers<void>()
        }
      }
    } catch (error) {
      if (stopped) return
      stopped = true
      throw error
    }
    return undefined
  }))
  // Stop scheduling on any failure, and drain already-started reads before
  // responding so none outlive the tracked request or reject unhandled.
  for (const result of workers) {
    if (result.status === 'rejected') throw result.reason
    if (result.value) { sendJson(res, result.value.status, { error: result.value.error }); return }
  }
  const links = mergeLinkGroups([...snapshot.linkRevision ? await deps.db.getEnabledLinkGroups(snapshot.linkRevision) : [], ...advised.links()], findingIds)
  // Access to an earlier report may change while a later blob is fetched.
  // Reject the whole answer if any content/access/assignment snapshot changed.
  const current = await deps.db.getReportAccessSnapshot(s.session.id, Date.now(), ids)
  if (!current || current.user.id !== snapshot.user.id) { sendJson(res, 401, { error: 'unauthenticated' }); return }
  if (current.linkRevision !== snapshot.linkRevision || current.user.role !== snapshot.user.role || current.reports.length !== reports.size
    || current.reports.some(report => JSON.stringify(report) !== JSON.stringify(reports.get(report.id)))) {
    sendJson(res, 404, { error: 'no-report' }); return
  }
  const suffix = Buffer.from(links.length > 0 ? `],"links":${JSON.stringify(links)}}` : ']}')
  outputBytes += suffix.length - 2
  if (outputBytes > MAX_REPORT_QUERY_BYTES) { sendJson(res, 413, { error: 'batch-too-large' }); return }
  parts.push(suffix)
  res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' })
  writeResponseParts(res, parts, outputBytes)
}

// The server selects the complete published workspace for classification; privileged
// hidden-report previews are independently scoped and bounded. File trees are asked for
// separately (graph, Files), and the board asks for reports without findings' detail (`?lite=1`).
async function handleTeamReports({ res, deps, s: { session }, id: teamId, part, query }: DataAsked): Promise<void> {
  const snapshot = await teamSnapshot(deps.db, session.id, teamId, query.get('reportId'))
  const body = await loadTeamReportsResponse(deps.db, deps.reportStore, snapshot, teamResponsePart(part!, query))
  await recheckTeam(deps.db, session.id, snapshot)
  res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' })
  writeResponse(res, body)
}

// Triage requires both a writing role and access to the report itself.
async function canTriageReport(deps: ManagedHttpDeps, user: StoredUser, reportId: string): Promise<boolean> {
  return roleAtLeast(user.role, 'triage') && await canViewReport(deps, user, reportId)
}

// Ordinary users authorize annotations through the complete team's filtered
// workspace. Privileged users retain report-scoped access and the same stable
// ID derivation. Both paths store/read annotations by finding ID alone.
const VISIBLE_IDS_CACHE_MAX = 256
const visibleIdsCaches = perOwner(() => lru<Set<string>>(VISIBLE_IDS_CACHE_MAX))
async function visibleFindingIds(deps: ManagedHttpDeps, user: StoredUser, reportId: string, sessionId: string, teamId: string | null): Promise<Set<string>> {
  if (!roleAtLeast(user.role, 'manage')) {
    if (!teamId) throw new TeamReportsError(404, 'no-team')
    return teamFindingIds(deps.db, deps.reportStore, sessionId, teamId, reportId)
  }
  const rec = await deps.db.getReport(reportId)
  if (rec == null) return new Set()
  return reportFindingIds(deps, rec, await repositoryName(deps, rec.repoId))
}
async function reportFindingIds(deps: ManagedHttpDeps, rec: { id: string; sha256: string; filename: string }, github: string | null): Promise<Set<string>> {
  const key = JSON.stringify([rec.id, rec.sha256, rec.filename, { github }])
  const cache = visibleIdsCaches(deps)
  const hit = cache.get(key)
  if (hit != null) return hit
  const bytes = await deps.reportStore.get(rec.id)
  if (bytes == null) return new Set()
  const { data } = readManagedReport(bytes.toString('utf8'), rec.filename)
  if (data == null) return new Set()
  // The same ids the team workspace derives (teamFindingIds).
  const ids = await reportIds(data)
  ids.delete('')
  cache.set(key, ids)
  return ids
}

// The report's visible findings as the session has them now: reading them, or the
// body before them, can outlive a permission change. Null once answered 404.
async function recheckedFindings(res: ServerResponse, deps: ManagedHttpDeps, cookie: string | undefined, s: UserSession, id: string, teamId: string | null) {
  await visibleFindingIds(deps, s.user, id, s.session.id, teamId)
  const current = await readSession(deps.config, deps.db, cookie, Date.now())
  if (!current || current.user.role !== s.user.role || !(await canViewReport(deps, current.user, id))) { sendJson(res, 404, { error: 'no-report' }); return null }
  return { current, visible: await visibleFindingIds(deps, current.user, id, current.session.id, teamId) }
}

// Entries are shared by finding id across reports, so only findings visible in
// THIS report are sent: an entry must not leak a stripped finding's existence.
// A cleared entry is sent as null, distinct from one never set.
async function handleGetReportTriage({ res, deps, cookie, id, query, s }: DataAsked): Promise<void> {
  const teamId = query.get('team')
  if (!(await canViewReport(deps, s.user, id))) { sendJson(res, 404, { error: 'no-report' }); return }
  const checked = await recheckedFindings(res, deps, cookie, s, id, teamId)
  if (!checked) return
  const entries: Record<string, TriageEntryPatch | null> = {}
  for (const row of await deps.db.listTriage([...checked.visible])) entries[row.findingId] = triageWireEntry(row)
  sendJson(res, 200, { entries })
}

// A stripped or foreign finding id 404s without revealing whether it exists.
// Each event's entry is as written then (null: a clear).
async function handleGetReportTriageHistory({ res, deps, cookie, id, query, s }: DataAsked): Promise<void> {
  const teamId = query.get('team')
  if (!(await canTriageReport(deps, s.user, id))) { sendJson(res, 404, { error: 'no-report' }); return }
  const finding = query.get('finding') ?? ''
  if (finding === '' || finding.length > MAX_FINDING_ID) { sendJson(res, 400, { error: 'bad-request' }); return }
  const checked = await recheckedFindings(res, deps, cookie, s, id, teamId)
  if (!checked) return
  if (!checked.visible.has(finding)) { sendJson(res, 404, { error: 'no-finding' }); return }
  const events = (await deps.db.listTriageHistory(finding, MAX_TRIAGE_HISTORY)).map((row: TriageEventRow) => ({
    seq: row.seq, at: row.at, actorId: row.actorId, actorLogin: row.actorLogin, actorName: row.actorName,
    batchId: row.batchId, entry: triageWireEntry(row, true),
  }))
  // A database read can outlive a role, membership, or visibility change.
  const latest = await readSession(deps.config, deps.db, cookie, Date.now())
  if (!latest || latest.user.role !== s.user.role || !(await canTriageReport(deps, latest.user, id))) { sendJson(res, 404, { error: 'no-report' }); return }
  if (!(await visibleFindingIds(deps, latest.user, id, latest.session.id, teamId)).has(finding)) { sendJson(res, 404, { error: 'no-finding' }); return }
  sendJson(res, 200, { finding, events })
}

// Whole-entry replace, last write wins; null leaves a tombstone so later readers
// adopt the clear. The report is the authorization scope for per-finding rows:
// a stripped or foreign finding id 404s without revealing whether it exists.
async function handleSetReportTriage({ req, res, deps, cookie, id, query, s }: DataAsked): Promise<void> {
  const teamId = query.get('team')
  if (!(await canTriageReport(deps, s.user, id))) { sendJson(res, 404, { error: 'no-report' }); return }
  const body = await readBodyFields(req, res, MAX_TRIAGE_BODY_BYTES)
  if (!body) return
  const raw = body['entries']
  if (!isObject(raw)) { sendJson(res, 400, { error: 'bad-request' }); return }
  const pairs = Object.entries(raw)
  if (pairs.length > MAX_TRIAGE_ENTRIES) { sendJson(res, 400, { error: 'too-many-entries' }); return }
  const parsed: [string, TriageEntryPatch | null][] = []
  for (const [findingId, value] of pairs) {
    const patch = parseTriageEntryPatch(value)
    if (value != null && typeof value === 'object' && Object.hasOwn(value, 'comment')) {
      sendJson(res, 400, { error: 'use-comments-endpoint' }); return
    }
    if (patch === 'invalid' || findingId === '' || findingId.length > MAX_FINDING_ID) {
      sendJson(res, 400, { error: 'bad-entry' }); return
    }
    parsed.push([findingId, patch])
  }
  const checked = await recheckedFindings(res, deps, cookie, s, id, teamId)
  if (!checked) return
  if (parsed.some(([findingId]) => !checked.visible.has(findingId))) { sendJson(res, 404, { error: 'no-finding' }); return }
  await deps.db.setTriageEntries(parsed, s.user.id, s.user.login, Date.now(), id)
  sendJson(res, 200, { ok: true })
}

// GET only: clients match local annotations against these IDs without sending
// their local finding IDs or annotation bodies to discover which reports exist.
async function handleImportFindingIds({ res, deps, cookie, query: search, s }: DataAsked): Promise<void> {
  const after = search.get('after') ?? ''
  if (after && !/^[a-f\d-]{36}$/iu.test(after)) { sendJson(res, 400, { error: 'bad-cursor' }); return }
  const stored = await deps.db.listFindingCatalogReports(after, FINDING_CATALOG_PAGE_COUNT + 1)
  const reports = []
  let bytes = 0, cursor = after, processed = 0
  for (const report of stored) {
    if (processed >= FINDING_CATALOG_PAGE_COUNT || (processed > 0 && bytes + report.byteSize > FINDING_CATALOG_PAGE_BYTES)) break
    bytes += report.byteSize
    processed++
    cursor = report.id
    const findingIds = [...await visibleFindingIds(deps, s.user, report.id, s.session.id, null)]
    if (findingIds.length > 0) reports.push({ id: report.id, findingIds })
  }
  if (await sessionAs('admin', res, deps, cookie) == null) return
  sendJson(res, 200, { reports, nextCursor: processed < stored.length ? cursor : null })
}

// Admin imports compare the exact snapshot shown by the conflict dialog before
// writing. The store commits shared finding triage and imported comments together.
async function handleImportTriage({ req, res, deps, cookie, id, s }: DataAsked): Promise<void> {
  let body: { findingIds?: unknown; entries?: unknown; expected?: unknown }
  try { body = await readJsonBody(req, MAX_TRIAGE_BODY_BYTES) as typeof body }
  catch { sendJson(res, 400, { error: 'bad-body' }); return }
  if (!body || typeof body !== 'object') { sendJson(res, 400, { error: 'bad-body' }); return }
  const reading = body.entries === undefined
  const raw = body.entries
  if (!reading && !isObject(raw)) { sendJson(res, 400, { error: 'bad-entries' }); return }
  const ids = reading ? body.findingIds : Object.keys(raw!)
  if (!Array.isArray(ids) || ids.length > MAX_TRIAGE_ENTRIES || ids.some(value => typeof value !== 'string' || !value || value.length > MAX_FINDING_ID)) {
    sendJson(res, 400, { error: 'bad-finding-ids' }); return
  }
  const parsed: [string, TriageEntryPatch | null][] = []
  const expected = body.expected as Record<string, string> | null
  if (!reading) {
    if (!isObject(expected)) { sendJson(res, 400, { error: 'bad-expected' }); return }
    for (const [findingId, value] of Object.entries(raw!)) {
      const patch = parseTriageEntryPatch(value)
      if (patch === 'invalid' || !/^[a-f\d]{64}$/u.test(expected[findingId] ?? '')) { sendJson(res, 400, { error: 'bad-entry' }); return }
      parsed.push([findingId, patch])
    }
  }
  if (!(await deps.db.getReport(id))) { sendJson(res, 404, { error: 'no-report' }); return }
  const visible = await visibleFindingIds(deps, s.user, id, s.session.id, null)
  if (await sessionAs('admin', res, deps, cookie) == null) return
  if (ids.some(findingId => !visible.has(findingId))) { sendJson(res, 404, { error: 'no-finding' }); return }
  if (reading) { sendJson(res, 200, { snapshots: await deps.db.getImportTriage(ids) }); return }
  const applied = await deps.db.importTriage(parsed, expected!, { id: s.user.id, login: s.user.login }, id, Date.now())
  sendJson(res, applied ? 200 : 409, { ok: applied })
}

// A report grants access to its visible findings; comments themselves are
// shared by finding ID. Author IDs always come from the authenticated session.
async function handleReportComments({ req, res, deps, cookie, id: reportId, part: commentId, query, s }: DataAsked): Promise<void> {
  const teamId = query.get('team')
  const method = req.method ?? 'GET'
  if (commentId == null ? method !== 'GET' && method !== 'POST' : method !== 'PATCH' && method !== 'DELETE') {
    send405(res, commentId == null ? 'GET, POST' : 'PATCH, DELETE'); return
  }
  if (method !== 'GET' && !mayMutate(req, res, s)) return
  const allowed = method === 'GET' ? await canViewReport(deps, s.user, reportId) : await canTriageReport(deps, s.user, reportId)
  if (!allowed) { sendJson(res, 404, { error: 'no-report' }); return }
  const raw = method === 'GET' ? {} : await readBodyFields(req, res, MAX_TRIAGE_BODY_BYTES)
  if (!raw) return
  const checked = await recheckedFindings(res, deps, cookie, s, reportId, teamId)
  if (!checked) return
  const { current: { user }, visible } = checked
  if (method === 'GET') {
    sendJson(res, 200, { comments: await deps.db.listComments([...visible]) }); return
  }
  const body = parseCommentBody(raw['body'])
  if (body == null && method !== 'DELETE') { sendJson(res, 400, { error: 'bad-comment' }); return }
  if (commentId == null) {
    const { findingId } = raw
    if (typeof findingId !== 'string' || !visible.has(findingId)) { sendJson(res, 404, { error: 'no-finding' }); return }
    const comment = await deps.db.createComment({ findingId, body: body!, authorId: user.id, authorLogin: user.login, reportId }, Date.now())
    sendJson(res, 201, { comment }); return
  }
  const current = await deps.db.getComment(commentId)
  if (current == null || !visible.has(current.findingId)) { sendJson(res, 404, { error: 'no-comment' }); return }
  const allowedComment = method === 'DELETE' ? canDeleteComment(current, user) : current.authorId === user.id
  if (!allowedComment) { sendJson(res, 403, { error: 'not-comment-author' }); return }
  const { version } = raw
  if (typeof version !== 'number' || !Number.isSafeInteger(version) || version < 1) { sendJson(res, 400, { error: 'bad-version' }); return }
  const comment = method === 'DELETE'
    ? await deps.db.deleteComment(commentId, user.id, user.login, version, reportId, Date.now())
    : await deps.db.editComment(commentId, user.id, user.login, body!, version, reportId, Date.now())
  if (comment === 'conflict') { sendJson(res, 409, { error: 'comment-changed' }); return }
  if (comment === 'forbidden') { sendJson(res, 403, { error: 'not-comment-author' }); return }
  if (comment == null) { sendJson(res, 404, { error: 'no-comment' }); return }
  if (comment === 'deleted') { res.writeHead(204, { 'cache-control': 'no-store' }); res.end(); return }
  sendJson(res, 200, { comment })
}

// With the pickers the page needs: users, selected repos and permission keys.
async function handleListTeams({ res, deps }: DataAsked): Promise<void> {
  const scopes = await deps.db.listTeamNpmScopes()
  const reviewTeams = new Set(await deps.db.listDependencyReviewEnabledTeams())
  sendJson(res, 200, {
    teams: (await deps.db.listTeams()).map(team => ({ ...team, npmScopes: scopes[team.id] ?? [], dependencyReview: reviewTeams.has(team.id) })),
    users: await deps.db.listUserOptions(),
    repos: selectableRepos(await deps.db.listSelectedRepos()),
    permissions: VISIBILITY_PERMISSIONS,
  })
}

async function handleCreateTeam({ res, deps, cookie, s, body }: Posted): Promise<void> {
  const rawName = body['name']
  const name = typeof rawName === 'string' ? rawName.trim() : ''
  if (name === '' || name.length > MAX_TEAM_NAME) { sendJson(res, 400, { error: 'bad-name' }); return }
  const id = randomUUID()
  if (await sessionAs('admin', res, deps, cookie) == null) return
  if (!(await deps.db.createTeam(id, name, Date.now()))) { sendJson(res, 409, { error: 'name-taken' }); return }
  await activity(deps, s.user, 'access', `created team ${name}`)
  sendJson(res, 201, await deps.db.getTeam(id))
}

async function handleRenameTeam({ res, deps, cookie, s, body }: Posted): Promise<void> {
  const { teamId, name: rawName } = body
  const name = typeof rawName === 'string' ? rawName.trim() : ''
  if (typeof teamId !== 'string' || name === '' || name.length > MAX_TEAM_NAME) { sendJson(res, 400, { error: 'bad-name' }); return }
  const team = await deps.db.getTeam(teamId)
  if (await sessionAs('admin', res, deps, cookie) == null) return
  const result = await deps.db.renameTeam(teamId, name, Date.now())
  if (result === 'not-found') { sendJson(res, 404, { error: 'no-team' }); return }
  if (result === 'name-taken') { sendJson(res, 409, { error: 'name-taken' }); return }
  if (team?.name !== name) await activity(deps, s.user, 'access', `renamed team ${team?.name ?? teamId} to ${name}`)
  sendJson(res, 200, { ok: true, name })
}

// Hidden teams retain their configuration but grant no access or sidebar presence.
async function handleSetTeamHidden({ res, deps, cookie, s, body }: Posted): Promise<void> {
  const { teamId, hidden } = body
  if (typeof teamId !== 'string' || typeof hidden !== 'boolean') { sendJson(res, 400, { error: 'bad-request' }); return }
  const team = await deps.db.getTeam(teamId)
  if (await sessionAs('admin', res, deps, cookie) == null) return
  if (!(await deps.db.setTeamHidden(teamId, hidden, Date.now()))) { sendJson(res, 404, { error: 'no-team' }); return }
  if (team?.hidden !== hidden) await activity(deps, s.user, 'access', `${hidden ? 'hid' : 'restored'} team ${team?.name ?? teamId}`)
  sendJson(res, 200, { ok: true, hidden })
}

// Its links cascade.
async function handleDeleteTeam({ res, deps, cookie, s, body }: Posted): Promise<void> {
  const { teamId } = body
  if (typeof teamId !== 'string') { sendJson(res, 400, { error: 'bad-request' }); return }
  const team = await deps.db.getTeam(teamId)
  if (await sessionAs('admin', res, deps, cookie) == null) return
  if (!(await deps.db.deleteTeam(teamId))) { sendJson(res, 404, { error: 'no-team' }); return }
  await activity(deps, s.user, 'access', `deleted team ${team?.name ?? teamId}`)
  sendJson(res, 200, { ok: true })
}

// An empty path replaces all path links with the whole repository.
async function handleSetTeamRepo({ res, deps, cookie, s, body }: Posted): Promise<void> {
  const { teamId, repoId } = body
  if (typeof teamId !== 'string' || typeof repoId !== 'number' || !Number.isSafeInteger(repoId)) {
    sendJson(res, 400, { error: 'bad-request' }); return
  }
  const path = normalizeTeamPath(body['path'])
  if (!path.ok) { sendJson(res, 400, { error: 'bad-path' }); return }
  const team = (await deps.db.listTeams()).find(row => row.id === teamId)
  if (team == null) { sendJson(res, 404, { error: 'no-team' }); return }
  if (!(await deps.db.listSelectedRepos()).some((r) => r.repoId === repoId)) { sendJson(res, 400, { error: 'repo-not-selected' }); return }
  if (await sessionAs('admin', res, deps, cookie) == null) return
  await deps.db.setTeamRepo(teamId, repoId, path.path)
  if (!team.repos.some(repo => repo.repoId === repoId && (!repo.path || repo.path === (path.path ?? '')))) {
    await activity(deps, s.user, 'access', `granted team ${team.name} access to ${path.path || '/'}`, { repo: await repositoryName(deps, repoId) })
  }
  sendJson(res, 200, { ok: true })
}

// Omitting the path keeps the legacy remove-all behavior.
async function handleRemoveTeamRepo({ res, deps, cookie, s, body }: Posted): Promise<void> {
  const { teamId, repoId, path: rawPath } = body
  if (typeof teamId !== 'string' || typeof repoId !== 'number' || !Number.isSafeInteger(repoId)) { sendJson(res, 400, { error: 'bad-request' }); return }
  if (rawPath !== undefined && rawPath !== null && typeof rawPath !== 'string') { sendJson(res, 400, { error: 'bad-path' }); return }
  const path = normalizeTeamPath(rawPath)
  if (!path.ok) { sendJson(res, 400, { error: 'bad-path' }); return }
  if (await sessionAs('admin', res, deps, cookie) == null) return
  if (!(await deps.db.removeTeamRepo(teamId, repoId, rawPath === undefined ? undefined : path.path))) { sendJson(res, 404, { error: 'not-linked' }); return }
  await activity(deps, s.user, 'access', `removed team ${(await deps.db.getTeam(teamId))?.name ?? teamId}'s access to ${rawPath === undefined ? 'all paths' : path.path || '/'}`, { repo: await repositoryName(deps, repoId) })
  sendJson(res, 200, { ok: true })
}

async function handleSetTeamMember({ res, deps, cookie, s, body }: Posted): Promise<void> {
  const { teamId, userId } = body
  if (typeof teamId !== 'string' || typeof userId !== 'string') { sendJson(res, 400, { error: 'bad-request' }); return }
  const team = (await deps.db.listTeams()).find(row => row.id === teamId)
  if (team == null) { sendJson(res, 404, { error: 'no-team' }); return }
  const user = await deps.db.getUser(userId)
  if (user == null) { sendJson(res, 404, { error: 'no-user' }); return }
  const permissions = parseTeamUserPermissions(body)
  const member = team.members.find(row => row.userId === userId)
  if (await sessionAs('admin', res, deps, cookie) == null) return
  await deps.db.setTeamMember(teamId, userId, permissions)
  if (!member || member.dependencies !== permissions.dependencies || member.security !== permissions.security) {
    await activity(deps, s.user, 'access', `set ${user.login}'s membership in ${team.name} (dependencies: ${permissions.dependencies ? 'on' : 'off'}, security: ${permissions.security ? 'on' : 'off'})`)
  }
  sendJson(res, 200, { ok: true })
}

async function handleRemoveTeamMember({ res, deps, cookie, s, body }: Posted): Promise<void> {
  const { teamId, userId } = body
  if (typeof teamId !== 'string' || typeof userId !== 'string') { sendJson(res, 400, { error: 'bad-request' }); return }
  if (await sessionAs('admin', res, deps, cookie) == null) return
  if (!(await deps.db.removeTeamMember(teamId, userId))) { sendJson(res, 404, { error: 'not-member' }); return }
  const team = await deps.db.getTeam(teamId)
  const user = await deps.db.getUser(userId)
  await activity(deps, s.user, 'access', `removed ${user?.login ?? userId} from team ${team?.name ?? teamId}`)
  sendJson(res, 200, { ok: true })
}

async function handleSetTeamDependencyReview({ res, deps, s, body }: Posted): Promise<void> {
  const { teamId, enabled } = body
  if (typeof teamId !== 'string' || typeof enabled !== 'boolean') { sendJson(res, 400, { error: 'bad-request' }); return }
  if (!await deps.db.setTeamDependencyReview(s.session.id, teamId, enabled)) { sendJson(res, 404, { error: 'no-team' }); return }
  sendJson(res, 200, { ok: true })
}

// The scopes whose private packages the team's members may read.
async function handleSetTeamNpmScopes({ res, deps, s, body }: Posted): Promise<void> {
  const { teamId } = body
  if (typeof teamId !== 'string') { sendJson(res, 400, { error: 'bad-request' }); return }
  const team = await deps.db.getTeam(teamId)
  const changed = await deps.db.setTeamNpmScopes(s.session.id, teamId, body['scopes'])
  if (changed == null) { sendJson(res, 404, { error: 'no-team' }); return }
  const parts = [changed.added.length > 0 ? `added ${changed.added.join(', ')}` : '', changed.removed.length > 0 ? `removed ${changed.removed.join(', ')}` : ''].filter(Boolean)
  if (parts.length > 0) await activity(deps, s.user, 'access', `changed team ${team?.name ?? teamId}'s npm scopes: ${parts.join('; ')}`)
  sendJson(res, 200, { ok: true, scopes: (await deps.db.listTeamNpmScopes())[teamId] ?? [] })
}

async function teamIconRepos(deps: ManagedHttpDeps, team: AdminTeam): Promise<SelectedRepo[]> {
  const linked = new Set(team.repos.map(link => link.repoId))
  return (await deps.db.listAllRepos()).filter(repo => linked.has(repo.repoId))
}

async function handleTeamIcons({ res, deps, query, s }: DataAsked): Promise<void> {
  const teamId = query.get('teamId')
  if (!requireRole(res, s.user, 'admin')) return
  if (!teamId || teamId.length > 100) { sendJson(res, 400, { error: 'bad-request' }); return }
  const team = (await deps.db.listTeams()).find(row => row.id === teamId)
  if (team == null) { sendJson(res, 404, { error: 'no-team' }); return }
  sendJson(res, 200, await teamOrganizations(deps.config, await teamIconRepos(deps, team), globalThis.fetch))
}

// The organization must own one of the team's repositories as GitHub tells it
// now; null restores the default icon.
async function handleSetTeamIcon({ res, deps, cookie, s, body }: Posted): Promise<void> {
  const { teamId, organization } = body
  if (typeof teamId !== 'string' || (organization !== null && !isOrganizationLogin(organization))) { sendJson(res, 400, { error: 'bad-request' }); return }
  const team = (await deps.db.listTeams()).find(row => row.id === teamId)
  if (team == null) { sendJson(res, 404, { error: 'no-team' }); return }
  let icon = null
  if (organization !== null) {
    const choices = await teamOrganizations(deps.config, await teamIconRepos(deps, team), globalThis.fetch)
    icon = choices.organizations.find(choice => choice.login.toLowerCase() === organization.toLowerCase()) ?? null
    if (icon == null) {
      if (choices.unchecked.length > 0) sendJson(res, 502, { error: 'github-unavailable' })
      else sendJson(res, 400, { error: 'not-team-organization' })
      return
    }
    await keepGithubAvatar(deps.avatarStore, 'user', icon.id)
  }
  if (await sessionAs('admin', res, deps, cookie) == null) return
  if (!(await deps.db.setTeamIcon(teamId, icon, Date.now()))) { sendJson(res, 404, { error: 'no-team' }); return }
  if (team.icon?.id !== icon?.id) {
    await activity(deps, s.user, 'access', icon ? `set team ${team.name}'s icon to ${icon.login}` : `reset team ${team.name}'s icon`)
  }
  sendJson(res, 200, { ok: true, icon })
}

// The reader's npm scopes are read only where they count for `names`
// (npmScopesCount). Null without workspace access.
async function npmReader(deps: ManagedHttpDeps, cookie: string | undefined, names: readonly string[]): Promise<NpmReader | null> {
  const s = await readSession(deps.config, deps.db, cookie, Date.now())
  return s == null ? null : npmReaderOf(deps, s.user, names)
}
// With all their scopes and whether they read the team's reviews, in one statement.
async function npmReviewReader(deps: ManagedHttpDeps, cookie: string | undefined, teamId: string): Promise<(NpmReader & { readsTeam: boolean }) | null> {
  const ids = sessionIds(deps.config, cookie)
  const reader = ids && await deps.db.getNpmReviewReader(ids.id, ids.viewer, Date.now(), teamId)
  return reader && roleAtLeast(reader.role, 'view') ? { role: reader.role, scopes: new Set(reader.scopes), userId: reader.id, readsTeam: reader.readsTeam } : null
}
async function npmReaderOf(deps: ManagedHttpDeps, user: { id: string; role: NpmReader['role'] }, names: readonly string[]): Promise<NpmReader | null> {
  if (!roleAtLeast(user.role, 'view')) return null
  return { role: user.role, scopes: new Set(npmScopesCount(user.role, names) ? await deps.db.listUserNpmScopes(user.id) : []), userId: user.id }
}

// handleNpm's catch answers the thrown 404.
function found<T>(value: T | null | undefined): T {
  if (value == null) throw new NpmPackageError(404, 'package-not-found')
  return value
}

// Null for the first page.
function reviewCursor(query: URLSearchParams): { time: number; id: string } | null | 'invalid' {
  const id = query.get('beforeId'), time = query.get('beforeTime')
  if (time === null && id === null) return null
  if (time === null || !/^\d+$/u.test(time) || !Number.isSafeInteger(Number(time)) || !id || id.length > 100) return 'invalid'
  return { time: Number(time), id }
}

// npm-packages.ts refuses more than 32 version documents held at once.
const REVIEW_READS_AT_ONCE = 8

// Lists enforce the same target and base access as the review itself, including
// permission changes while registry reads are in flight. A team's list only to
// one who still reads its reviews there.
async function readableNpmReviews<T extends ReviewContext>(res: ServerResponse, deps: ManagedHttpDeps, cookie: string | undefined, user: string, reviews: T[],
  session: { id: string; role: NpmReader['role'] }, teamId?: string): Promise<T[] | null> {
  const gone = readerGone(res)
  try {
    const reader = await npmReaderOf(deps, session, reviewedNames(reviews))
    if (!reader || reader.userId !== user) { sendJson(res, 401, { error: 'unauthenticated' }); return null }
    // Kept documents are read from the database at once; npm is asked only for the rest.
    const versionsOf = (review: T) => [[review.package, review.version], ...review.basePackage ? [[review.basePackage, review.baseVersion!]] : []] as [string, string][]
    const asked = new Map(reviews.flatMap(versionsOf).map(([name, version]) => [`${name}\0${version}`, [name, version] as const]))
    const kept = reviewedKept(deps, reviews)
    const read = await eachOf([...asked], REVIEW_READS_AT_ONCE, ([, [name, version]]) => readNpmVersion(name, version, canReadPrivateNpm(reader, name), gone, kept))
    const documents = new Map([...asked.keys()].map((key, at) => [key, read[at] ?? null]))
    const packages = reviews.map(review => versionsOf(review).map(([name, version]) => documents.get(`${name}\0${version}`) ?? null))
    const current = teamId === undefined ? await npmReader(deps, cookie, privateNames(packages.flat()))
      : await npmReviewReader(deps, cookie, teamId)
    if (!current || current.userId !== user) { sendJson(res, 401, { error: 'unauthenticated' }); return null }
    if ('readsTeam' in current && !current.readsTeam) { sendJson(res, 404, { error: 'no-team' }); return null }
    return reviews.filter((_, index) => packages[index]!.every(doc => doc && (!doc.private || canReadPrivateNpm(current, doc.name))))
  } catch (error) {
    if (gone.aborted) return null
    if (error instanceof NpmPackageError) { sendJson(res, error.status, { error: error.message }); return null }
    throw error
  }
}

const githubRepoOf = (doc: NpmVersionDocument) => (doc.manifest['github'] as { github?: string } | undefined)?.github ?? null

function npmAdvisoryOptions(deps: ManagedHttpDeps, githubToken: NpmAdvisoryOptions['githubToken'], latestDoc: () => Promise<NpmVersionDocument | null>): NpmAdvisoryOptions {
  return {
    githubToken,
    repo: async () => { const doc = await latestDoc(); return doc && githubRepoOf(doc) },
    cache: signal => auditCache(deps.config.upstreamCacheDir, deps.db, signal, deps.config.debug),
    lastListing: repo => lastListing(deps.db, repo, deps.config.debug),
    debug: deps.config.debug,
  }
}

// The same target-version evidence as the viewer; missing upstream reports
// impose no restriction. Of risk's findings only malware limits a verdict, so no
// tarball is read. Its advisories are those the viewer kept where they are
// (keptNpmAdvisories); the packument is read only where they aren't, once, in its
// turn (`inTurn`), within npm's document budget.
async function npmReviewPublicationLimit(deps: ManagedHttpDeps, reader: NpmReader, doc: NpmVersionDocument, signal: AbortSignal, inTurn: Turn = untimed) {
  if (npmTakenDown({ npm: doc })) return 'reject' as const
  const privileged = canReadPrivateNpm(reader, doc.name)
  let read: Promise<Record<string, unknown> | null> | undefined
  const packument = () => read ??= inTurn(() => readNpmPackument(doc.name, privileged, signal))
  const advisories = async () => {
    const kept = keptNpmAdvisories(doc.name, doc.version)
    if (kept) return kept
    const json = await packument()
    if (!json) return null
    return npmAdvisories(doc.name, npmListedVersions(doc.name, json), npmAdvisoryOptions(deps,
      () => ensureUserAccessToken(deps.config, deps.db, reader.userId, Date.now()).catch(() => null),
      () => readNpmVersion(doc.name, 'latest', privileged, signal)))
  }
  // Advisories that can't be had count for none, but where npm is too busy for them, asked again (notBusy) rather than let pass.
  const [list, socket, malware] = await Promise.all([advisories().catch((err: unknown) => { if (isBusy(err)) throw err; return null }),
    doc.private ? null : npmSocketReport(doc.name, doc.version).catch(() => null),
    npmRiskMalware(doc, { db: deps.db, npmCache: deps.npmCacheStorage, debug: deps.config.debug, privileged, signal, packument })])
  return npmReviewVerdictLimit(doc, list, socket, { findings: malware ? [malware] : [] })
}

// A string is the 400's error code.
function reviewChange(body: Record<string, unknown>): ReviewChange | string {
  const action = body['action'], reviewId = body['reviewId'] ?? null, revision = body['revision'] ?? null
  if (typeof action !== 'string' || !['start', 'save', 'publish', 'continue', 'revoke'].includes(action)
    || (reviewId !== null && (typeof reviewId !== 'string' || reviewId.length === 0 || reviewId.length > 100 || !Number.isSafeInteger(revision) || Number(revision) < 1))
    || (!['save', 'start'].includes(action) && reviewId === null) || (action === 'start' && reviewId !== null)) return 'bad-review'
  if (action === 'start') return { action, reviewId: null, revision: null }
  if (action === 'publish') {
    const teamIds = body['teamIds']
    if (!Array.isArray(teamIds) || teamIds.length === 0 || teamIds.length > 100 || teamIds.some(id => typeof id !== 'string' || id.length > 100)) return 'bad-review-teams'
    const finalComment = body['finalComment'] ?? '', finalStatus = body['finalStatus'] ?? null
    if (typeof finalComment !== 'string' || finalComment.length > 20000 || finalStatus !== null
      && (typeof finalStatus !== 'string' || !Object.hasOwn(REVIEW_VERDICTS, finalStatus))) return 'bad-final-verdict'
    return { action, reviewId: reviewId as string, revision: revision as number, teamIds, files: [], nonTextFiles: [],
      final: finalStatus === null ? null : { status: finalStatus as ReviewInput['status'] & string, comment: finalComment } }
  }
  if (action === 'continue' || action === 'revoke') return { action, reviewId: reviewId as string, revision: revision as number }
  const file = body['file']
  const comment = body['comment']
  const status = body['status'] ?? null
  const entryId = body['entryId'] ?? null
  if (typeof file !== 'string' || !file || file.length > 4096 || file.includes('\0')
    || (entryId !== null && (typeof entryId !== 'string' || entryId.length === 0 || entryId.length > 100))
    || typeof comment !== 'string' || comment.length > 20000
    || (status !== null && (typeof status !== 'string' || !Object.hasOwn(REVIEW_VERDICTS, status))) || (status === null && entryId === null)) return 'bad-review'
  return { action: 'save', reviewId: reviewId as string | null, revision: revision as number | null, entryId: entryId as string | null,
    entry: { file, comment, status: status as ReviewInput['status'] } }
}

function npmRefusal(err: unknown): Refusal {
  if (err instanceof NpmPackageError) return refusal(err.status, err.message)
  if (err instanceof NpmRiskError) return riskRefusal(err)
  throw err
}

// `field` reads a body's or a query's fields. Null where any is invalid.
type ReviewAsked = { context: ReviewContext; patch: RequestedPatch | null }
function reviewContextOf(field: (key: string) => unknown): ReviewAsked | null {
  const name = field('package')
  const version = field('version')
  const integrity = field('integrity')
  const basePackage = field('basePackage') ?? null
  const baseVersion = field('baseVersion') ?? null
  const baseIntegrity = field('baseIntegrity') ?? null
  const patchHash = field('patchHash') ?? null
  const basePatchHash = field('basePatchHash') ?? null
  const patch = patchFields(field)
  const validIntegrity = (value: unknown): value is string => typeof value === 'string' && value.length > 0 && value.length <= 1024
  if (field('ecosystem') !== 'npm' || !isNpmPackageName(name) || !isNpmPackageSpec(version) || !validIntegrity(integrity)
    || (basePackage !== null || baseVersion !== null || baseIntegrity !== null)
      && (!isNpmPackageName(basePackage) || !isNpmPackageSpec(baseVersion) || !validIntegrity(baseIntegrity))
    || (patchHash !== null && !isPatchHash(patchHash)) || patch === 'invalid' || (basePatchHash !== null && (!isPatchHash(basePatchHash) || basePackage === null))) return null
  return { patch, context: { ecosystem: 'npm', package: name, version, integrity, patchHash: patchHash as string | null,
    basePackage: basePackage as string | null, baseVersion: baseVersion as string | null, baseIntegrity: baseIntegrity as string | null,
    basePatchHash: basePatchHash as string | null } }
}
// Each change but a revocation reads a patched version's patch, so a patch
// named by its hash alone, without its location, is invalid.
type AskedChange = ReviewAsked & { change: ReviewChange }
function askedChange(fields: Record<string, unknown>): AskedChange | string {
  const asked = reviewContextOf(key => fields[key])
  if (!asked) return 'bad-review-context'
  const change = reviewChange(fields)
  if (typeof change === 'string') return change
  return asked.context.patchHash !== null && change.action !== 'revoke' && !asked.patch ? 'bad-review-context' : { ...asked, change }
}
const reviewedNames = (contexts: ReviewContext[]) => [...new Set(contexts.flatMap(context => [context.package, ...context.basePackage ? [context.basePackage] : []]))]
const reviewedKept = (deps: ManagedHttpDeps, contexts: ReviewContext[]) => readTogether(npmVersionStore(deps.db, deps.config.debug),
  contexts.flatMap(({ package: name, version, basePackage, baseVersion }) => [{ name, version }, ...basePackage ? [{ name: basePackage, version: baseVersion! }] : []]))
const privateNames = (docs: (NpmVersionDocument | null)[]) => docs.flatMap(doc => doc?.private ? [doc.name] : [])

// Each must still be at the integrity the review names.
async function reviewedVersions(reader: NpmReader, context: ReviewContext, kept: NpmVersionStore, signal: AbortSignal):
  Promise<{ doc: NpmVersionDocument; base: NpmVersionDocument | null } | Refusal> {
  const { package: name, version, integrity, basePackage, baseVersion, baseIntegrity } = context
  const read = (pkg: string, spec: string) => readNpmVersion(pkg, spec, canReadPrivateNpm(reader, pkg), signal, kept)
  const [doc, base] = await Promise.all([read(name, version), basePackage ? read(basePackage, baseVersion!) : null])
  if (!doc || (basePackage && !base)) return refusal(404, 'package-not-found')
  if (doc.version !== version || doc.dist.integrity !== integrity || (base && (base.version !== baseVersion || base.dist.integrity !== baseIntegrity))) {
    return refusal(409, 'review-content-changed')
  }
  return { doc, base: base ?? null }
}

// Reviews are scoped to the bytes actually displayed, including the base, so
// each change but a revocation loads both versions' files as their patches
// change them. Each part runs in its turn (`turns`); `commit` rechecks access.
type PreparedChange = { privates: string[]; commit(sessionId: string, current: NpmReader): Promise<Refusal | { review: DependencyReview }> }
// The paths a review's versions change (as patched), each with whether it is text both sides,
// worked out once for all reviews of the pair and kept by both sides' integrities, shasums and
// patch hashes (reviewChangesStore). Bump CHANGES_COUNTED when what counts as a change does.
type ChangedFile = { path: string; text: boolean }
const CHANGES_COUNTED = 2
const changesKey = (doc: NpmVersionDocument, base: NpmVersionDocument | null, { patchHash, basePatchHash }: ReviewContext) =>
  JSON.stringify([CHANGES_COUNTED, doc.dist.integrity, doc.dist.shasum, patchHash, base?.dist.integrity ?? null, base?.dist.shasum ?? null, basePatchHash])
const changedFilesOf = (kept: unknown) => Array.isArray(kept) && kept.every(file => isObject(file) && typeof file['path'] === 'string' && typeof file['text'] === 'boolean')
  ? kept as ChangedFile[] : null
type Turn = <T>(work: () => Promise<T>) => Promise<T>
interface Turns { read: Turn; limit: Turn; packument: Turn; heavy: Turn }
const untimed: Turn = work => work()
const INTERACTIVE_BUSY_RETRIES = 3
const aloneTurns = (signal: AbortSignal): Turns => ({ read: untimed, limit: work => notBusy(work, signal, INTERACTIVE_BUSY_RETRIES), packument: untimed,
  heavy: work => notBusy(work, signal, INTERACTIVE_BUSY_RETRIES) })
async function preparedReviewChange(deps: ManagedHttpDeps, cookie: string | undefined, reader: NpmReader, { context, patch, change }: AskedChange,
  kept: NpmVersionStore, signal: AbortSignal, turns: Turns = aloneTurns(signal)): Promise<PreparedChange | Refusal> {
  // Aborts outstanding work when refused early.
  const own = new AbortController()
  const asking = AbortSignal.any([signal, own.signal])
  let prepared = false
  try {
    const versions = await turns.read(() => reviewedVersions(reader, context, kept, asking))
    if ('error' in versions) return versions
    const { doc, base } = versions
    const docs = [doc, ...base ? [base] : []]
    const limiting = change.action === 'publish' && change.final && change.final.status !== 'reject'
      ? turns.limit(() => npmReviewPublicationLimit(deps, reader, doc, asking, turns.packument)) : Promise.resolve('accept' as const)
    limiting.catch(() => {})
    const reading = change.action !== 'revoke'
    const [patchRead, basePatchRead] = await Promise.all([reading && patch ? npmPatchOf(deps, cookie, patch) : null,
      reading && context.basePatchHash ? npmPatchOf(deps, cookie, { hash: context.basePatchHash }) : null])
    if (patchRead && 'error' in patchRead) return patchRead
    if (basePatchRead && 'error' in basePatchRead) return basePatchRead
    const pair = () => withNpmFiles(docs, (...unpatched): ChangedFile[] => {
      const lists = unpatched.map((list, at) => {
        const read = [patchRead, basePatchRead][at]
        return read ? patchedFiles(list, read.files) : list
      })
      const maps = lists.map(list => new Map<string, unknown>(npmFileRows(list).map(([path, size, text, digest]) => [path, text ?? { format: 'digest', size, digest }])))
      // A file made executable or not is one changed, as Compare shows it.
      const modes = lists.map(list => bundleFileMeta({ npmExecutable: new Set(npmExecutablePaths(list)) }))
      const after = maps[0]!, before = maps[1] ?? new Map<string, unknown>()
      const { files } = computeBundleDiff(before, after, () => '.', undefined, [modes[1] ?? null, modes[0]!])
      // An added path may be the base's too, its contents renamed away: it has no base side.
      const added = new Set<object>(files.onlyOther)
      const changed: { path: string; basePath?: string }[] = [...files.onlyBase, ...files.onlyOther, ...files.changed]
      return changed.map(file => ({ path: file.path, text: isReviewableFile(added.has(file) ? undefined : before.get(file.basePath ?? file.path), after.get(file.path)) }))
    })
    // Kept, they take none of the server's loads.
    let changed: ChangedFile[] = []
    if (reading) {
      const key = changesKey(doc, base, context), store = reviewChangesStore<ChangedFile[]>(deps.db, deps.config.debug)
      const stored = changedFilesOf((await store.read(key))?.value)
      if (stored) changed = stored
      else await store.write(key, changed = await turns.heavy(pair), Date.now())
    }
    if (change.action === 'save') {
      const file = changed.find(each => each.path === change.entry.file)
      if (!file) return refusal(400, 'unknown-review-file')
      if (change.entry.status !== null && !file.text) return refusal(400, 'non-text-review-file')
    }
    if (change.action === 'publish') {
      change.files = changed.map(file => file.path)
      change.nonTextFiles = changed.flatMap(file => file.text ? [] : [file.path])
    }
    const tarballs: ReviewedTarballs | undefined = reading ? { shasum: doc.dist.shasum, baseShasum: base?.dist.shasum ?? null, ...patchRead ? { patch: patchRead.source } : {} }
      : undefined
    const limit = await limiting
    const privates = privateNames(docs)
    prepared = true
    return {
      privates,
      async commit(sessionId, current) {
        if (current.userId !== reader.userId || !roleAtLeast(current.role, 'triage')) return refusal(403, 'forbidden')
        if (privates.some(name => !canReadPrivateNpm(current, name))) return refusal(404, 'package-not-found')
        if (change.action === 'publish' && change.final && !allowedReviewVerdicts([], limit).includes(change.final.status)) {
          return refusal(400, limit === 'reject' ? 'review-malware' : 'review-critical-vulnerability')
        }
        try { return { review: await deps.db.changeDependencyReview(context, sessionId, change, Date.now(), tarballs) } }
        catch (err) {
          if (err instanceof ManagedMutationError) return refusal(err.status, err.message)
          throw err
        }
      },
    }
  } catch (err) { return npmRefusal(err) }
  finally { if (!prepared) own.abort() }
}

// Access to both versions is rechecked before returning or saving.
async function handleNpmReviews({ req, res, deps, cookie, query: params, s }: DataAsked): Promise<void> {
  const method = req.method ?? 'GET'
  if (!['GET', 'POST'].includes(method)) { send405(res, 'GET, POST'); return }
  const mutation = method !== 'GET'
  if (mutation && !mayMutate(req, res, s, 'triage')) return
  const body: Record<string, unknown> | null = mutation ? await readBodyObject(req, res, 128 * 1024) : {}
  if (!body) return
  const asked: AskedChange | (ReviewAsked & { change?: undefined }) | string = mutation ? askedChange(body) : reviewContextOf(key => params.get(key)) ?? 'bad-review-context'
  if (typeof asked === 'string') { sendJson(res, 400, { error: asked }); return }
  const { context } = asked
  const gone = readerGone(res)
  try {
    const reader = (await npmReaderOf(deps, s.user, reviewedNames([context])))!
    const kept = reviewedKept(deps, [context])
    if (asked.change) {
      const prepared = await preparedReviewChange(deps, cookie, reader, asked, kept, gone)
      if (gone.aborted) return
      if ('error' in prepared) { sendRefusal(res, prepared); return }
      const checked = await checkMutation(req, res, deps, cookie)
      if (!checked) return
      const current = await npmReaderOf(deps, checked.user, prepared.privates)
      if (!current) { sendJson(res, 401, { error: 'unauthenticated' }); return }
      const done = await prepared.commit(checked.session.id, current)
      if ('error' in done) sendRefusal(res, done)
      else sendJson(res, 200, { review: (await withFormatted(deps.reviewedDependencies ?? null, current.userId, [done.review]))[0] })
      return
    }
    const versions = await reviewedVersions(reader, context, kept, gone).catch(npmRefusal)
    if ('error' in versions) { if (!gone.aborted) sendRefusal(res, versions); return }
    // Access may have been taken while npm was read.
    const privates = privateNames([versions.doc, versions.base])
    const current = await npmReader(deps, cookie, privates)
    if (!current || current.userId !== s.user.id) { sendJson(res, 401, { error: 'unauthenticated' }); return }
    if (privates.some(name => !canReadPrivateNpm(current, name))) { sendJson(res, 404, { error: 'package-not-found' }); return }
    const allBases = params.get('allBases') === 'true'
    const rows = await deps.db.listDependencyReviews(context, current.userId, allBases)
    const reviews = allBases ? await readableNpmReviews(res, deps, cookie, current.userId, rows, { id: current.userId, role: current.role }) : rows
    if (reviews) sendJson(res, 200, { reviews: await withFormatted(deps.reviewedDependencies ?? null, current.userId, reviews), teams: await deps.db.listDependencyReviewTeams(current.userId) })
  } catch (err) {
    if (!gone.aborted) throw err
  }
}

// One refusal refuses none of the others, but an invalid item refuses them all
// (400, `at` its place). With `pullRequest`, the pull's dependencies are read
// again while the results are formatted, and the answer is lines of JSON
// (openLines): `{ results }` at once, then `{ pull }` once read, so the client
// needn't ask for them and what was published isn't held back by them.
const PREPARED_AT_ONCE = 8
// The server holds few loaded files at once (npm-loads.ts).
const HEAVY_AT_ONCE = 2
// Half of npm's document budget, the rest left to other readers.
const PACKUMENTS_AT_ONCE = 2
async function handlePublishNpmReviews({ req, res, deps, cookie, s }: DataAsked): Promise<void> {
  const body = await readBodyObject(req, res, 8 * 1024 * 1024)
  if (!body) return
  const listed = body['reviews']
  if (!Array.isArray(listed) || listed.length === 0 || listed.length > MAX_PUBLISHED_REVIEWS) { sendJson(res, 400, { error: 'bad-review' }); return }
  const pull = body['pullRequest'] === undefined ? null : pullRequestOf(body['pullRequest'])
  if (pull === 'bad') { sendJson(res, 400, { error: 'bad-pull-request' }); return }
  const asked: AskedChange[] = []
  for (const [at, item] of listed.entries()) {
    const one = isObject(item) ? askedChange({ ...item, action: 'publish' }) : 'bad-review-context'
    if (typeof one === 'string') { sendJson(res, 400, { error: one, at }); return }
    asked.push(one)
  }
  const gone = readerGone(res)
  try {
    const contexts = asked.map(one => one.context)
    const reader = (await npmReaderOf(deps, s.user, reviewedNames(contexts)))!
    const kept = reviewedKept(deps, contexts)
    const inTurn = inTurns(HEAVY_AT_ONCE)
    const turns: Turns = { read: work => notBusy(work, gone), limit: work => notBusy(work, gone),
      packument: inTurns(PACKUMENTS_AT_ONCE), heavy: work => notBusy(() => inTurn(work), gone) }
    const prepared = await eachOf(asked, PREPARED_AT_ONCE, one => preparedReviewChange(deps, cookie, reader, one, kept, gone, turns))
    if (gone.aborted) return
    const checked = await checkMutation(req, res, deps, cookie)
    if (!checked) return
    const current = await npmReaderOf(deps, checked.user, prepared.flatMap(one => 'error' in one ? [] : one.privates))
    if (!current) { sendJson(res, 401, { error: 'unauthenticated' }); return }
    const done: (Refusal | { review: DependencyReview })[] = []
    for (const one of prepared) done.push('error' in one ? one : await one.commit(checked.session.id, current))
    const published = done.flatMap(one => 'error' in one ? [] : [one.review])
    const reading = pull && published.length > 0 ? publishedPull(deps, cookie, pull) : null
    const formatted = await withFormatted(deps.reviewedDependencies ?? null, current.userId, published)
    if (gone.aborted) return
    let next = 0
    const results = done.map(one => 'error' in one ? { error: one.error, status: one.status } : { review: formatted[next++] })
    if (!reading) { sendJson(res, 200, { results }); return }
    await sendLines(res, (async function* () {
      yield { results }
      const read = await reading
      if (read) yield { pull: read }
    })(), () => Promise.resolve(true))
  } catch (err) {
    if (!gone.aborted) throw err
  }
}

interface PublishedPull { repoId: number; number: number; remaining: boolean }
function pullRequestOf(value: unknown): PublishedPull | 'bad' {
  if (!isObject(value)) return 'bad'
  const { repoId, number, remaining = false } = value
  return isId(repoId) && itemNumber(String(number)) === number && typeof remaining === 'boolean'
    ? { repoId, number: number as number, remaining } : 'bad'
}

// As GET pull-dependencies?review=1 answers, with whole-repository access
// rechecked before and after. Null on any failure: the client asks again.
async function publishedPull(deps: ManagedHttpDeps, cookie: string | undefined, { repoId, number, remaining }: PublishedPull): Promise<object | null> {
  try {
    const access = await wholeRepositoryAccess(deps, cookie, repoId)
    if ('error' in access) return null
    const read = await readWholeRepositoryOf(deps, cookie, access,
      (fullName, token, user) => pullDependencyAnswer(deps, fullName, token, user, repoId, number, true, undefined, undefined, remaining))
    return 'error' in read ? null : await withAppUsers(deps.db, read.value)
  } catch (err) {
    console.warn('dependency reviews: failed to read the pull request published of again', err instanceof Error ? err.message : err)
    return null
  }
}

// Streamed as ndjson. Access is rechecked once each delta is counted. Each is
// also kept by version names (and patch hash) so a team's Dependencies can
// show it without asking npm (withDeltas).
const MAX_ASKED_DELTAS = 50
const DELTAS_AT_ONCE = 2
const deltaSide = (doc: NpmVersionDocument, npm?: CacheStorage) => ({ integrity: doc.dist.integrity, copies: npm ? npmCopies(npm, doc) : null,
  files: () => withNpmFiles([doc], files => files) })
async function handleNpmDeltas({ res, deps, cookie, query: params, s }: DataAsked): Promise<void> {
  let asked: unknown = null
  try { asked = JSON.parse(params.get('versions') ?? '') } catch {}
  const patchOf = (item: unknown[]) => item[3] == null && item.length !== 4 ? null : isObject(item[3]) ? requestedPatch(item[3] as { hash: unknown }) : 'invalid'
  if (!Array.isArray(asked) || asked.length === 0 || asked.length > MAX_ASKED_DELTAS || !asked.every(item => Array.isArray(item) && item.length >= 3 && item.length <= 5
    && isNpmPackageName(item[0]) && isNpmPackageSpec(item[1]) && (item[2] === '(empty)' || isNpmPackageSpec(item[2])) && patchOf(item) !== 'invalid'
    && (item.length < 5 || (isNpmPackageName(item[4]) && item[2] !== '(empty)')))) {
    sendJson(res, 400, { error: 'bad-package' }); return
  }
  const versions = (asked as unknown[][]).map(item => [...item.slice(0, 3), patchOf(item), item[4] ?? item[0]] as [string, string, string, RequestedPatch | null, string])
  // Each patch read once, by its hash.
  const patches = new Map<string, Promise<ReadPatch | Refusal>>()
  const reader = await npmReaderOf(deps, s.user, [...new Set(versions.flatMap(([name, , , , otherName]) => [name, otherName]))])
  if (reader == null) { sendJson(res, 401, { error: 'unauthenticated' }); return }
  const gone = readerGone(res)
  dropIdle(res)
  const kept = npmDeltaStore<NpmDelta>(deps.db, deps.config.debug), keptVersions = npmVersionStore(deps.db, deps.config.debug)
  const byVersions = npmVersionDeltaStore<NpmDelta>(deps.db, deps.config.debug), privately = privateVersionDeltaStore<NpmDelta>(deps.db, deps.config.debug)
  const out = openLines(res)
  let stopped = false
  await eachOf(versions, DELTAS_AT_ONCE, async ([name, version, otherVersion, patch, otherName]) => {
    if (stopped || gone.aborted) return
    const asOne = { name, version, otherVersion, ...otherName === name ? {} : { otherName }, ...patch ? { patchHash: patch.hash } : {} }
    let isPrivate = false, line: Record<string, unknown>, oldPrivate = false
    try {
      const together = otherVersion === '(empty)' ? keptVersions : readTogether(keptVersions, [{ name, version }, { name: otherName, version: otherVersion }])
      const [doc, old] = await Promise.all([readNpmVersion(name, version, canReadPrivateNpm(reader, name), gone, together).then(found),
        otherVersion === '(empty)' ? null : readNpmVersion(otherName, otherVersion, canReadPrivateNpm(reader, otherName), gone, together).then(found)])
      isPrivate = doc.private
      oldPrivate = old?.private === true
      const patched = patch && await (patches.get(patch.hash) ?? patches.set(patch.hash, npmPatchOf(deps, cookie, patch)).get(patch.hash)!)
      const side = deltaSide(doc, deps.npmCacheStorage)
      if (patched && 'error' in patched) line = { ...asOne, error: patched.error, status: patched.status }
      else {
        const delta = await npmDelta(old ? deltaSide(old, deps.npmCacheStorage) : null,
          patched ? { integrity: `${side.integrity} patch:${patch.hash}`, files: async () => patchedFiles(await side.files(), patched.files) } : side, kept,
          !patched && otherName === name)
        if (!delta.partial) {
          await (doc.private || old?.private ? privately : byVersions).write(versionDeltaKey(doc.name, doc.version, old?.name ?? name, old?.version ?? '(empty)',
            patch && patched ? patch.hash : null), delta, Date.now())
        }
        line = { ...asOne, ...delta }
      }
    } catch (err) {
      if (gone.aborted) return
      if (!(err instanceof NpmPackageError)) console.warn('managed: a package delta failed:', err)
      line = err instanceof NpmPackageError ? { ...asOne, error: err.message, status: err.status } : { ...asOne, error: 'delta-failed', status: 500 }
    }
    // Session or private access may have been lost while it was counted.
    const current = await npmReader(deps, cookie, [...isPrivate ? [name] : [], ...oldPrivate ? [otherName] : []])
    if (current == null) { stopped = true; out.cut(); return }
    if ((isPrivate && !canReadPrivateNpm(current, name)) || (oldPrivate && !canReadPrivateNpm(current, otherName))) line = { ...asOne, error: 'package-not-found', status: 404 }
    if (!stopped && !await out.write(line)) stopped = true
  })
  if (!stopped) await out.end()
}

// Only readers with private access are answered with the server's npm token; the
// rest get the registry's anonymous answer. Access is rechecked after it answers.
async function handleNpm({ req, res, deps, cookie, path, query: params, s }: DataAsked): Promise<void> {
  const name = params.get('name'), spec = params.get('version') ?? 'latest'
  // All but the package-level routes are a version's.
  const versioned = path !== NPM_VERSIONS_PATH && path !== NPM_STATS_PATH && path !== NPM_ADVISORIES_PATH
  const otherSpec = params.get('otherVersion') ?? ''
  // Review compares a replaced dependency against another package.
  const otherName = path === NPM_COMPARISON_PATH ? params.get('otherName') ?? name : name
  const unversioned = NPM_OTHER_VERSIONS[path]
  const against = unversioned !== undefined && isNpmPackageSpec(otherSpec)
  if (!isNpmPackageName(name) || !isNpmPackageName(otherName) || (versioned && !isNpmPackageSpec(spec)) || (unversioned && !against && !unversioned.includes(otherSpec))) {
    sendJson(res, 400, { error: 'bad-package' }); return
  }
  const diffed = path === NPM_RENAME_DIFF_PATH && params.has('path') ? renameDiffRequest(params) : null
  if (path === NPM_RENAME_DIFF_PATH && params.has('path') && !diffed) { sendJson(res, 400, { error: 'bad-file' }); return }
  // The other side's patch is named by its hash alone, as kept.
  const patch = patchFields(key => params.get(key))
  const otherPatch = params.has('otherPatchHash') ? requestedPatch({ hash: params.get('otherPatchHash') }) : null
  if (patch === 'invalid' || (patch && path !== NPM_PACKAGE_PATH && path !== NPM_COMPARISON_PATH)
    || otherPatch === 'invalid' || (otherPatch && (path !== NPM_COMPARISON_PATH || otherSpec === '(empty)'))) {
    sendJson(res, 400, { error: 'bad-patch' }); return
  }
  const reader = await npmReaderOf(deps, s.user, otherName === name ? [name] : [name, otherName])
  if (reader == null) { sendJson(res, 401, { error: 'unauthenticated' }); return }
  const gone = readerGone(res)
  // Session or private access may have been lost while the registry was asked.
  const recheck = async (isPrivate: boolean, otherPrivate = false) => {
    const privates = [...isPrivate ? [name] : [], ...otherPrivate ? [otherName] : []]
    const current = await npmReader(deps, cookie, privates)
    if (current == null) { sendJson(res, 401, { error: 'unauthenticated' }); return false }
    if (privates.some(each => !canReadPrivateNpm(current, each))) { sendJson(res, 404, { error: 'package-not-found' }); return false }
    return !res.destroyed
  }
  const reply = async (isPrivate: boolean, body: Record<string, unknown>) => { if (await recheck(isPrivate)) sendJson(res, 200, body) }
  const replyEncoded = async (blob: OpenedBlob, isPrivate: boolean, otherPrivate = false, headers: Record<string, string> = {}) => {
    if (await recheck(isPrivate, otherPrivate)) await sendEncoded(req, res, blob, headers)
    else blob.stream.destroy()
  }
  // The reader's GitHub token is for rate limits only, never for what is shown.
  let token: Promise<string | null> | undefined
  const githubToken = () => token ??= ensureUserAccessToken(deps.config, deps.db, reader.userId, Date.now()).catch(() => null)
  const privileged = canReadPrivateNpm(reader, name)
  // Public version documents are asked of npm once a day (npm-kept.ts).
  const keptVersions = npmVersionStore(deps.db, deps.config.debug)
  // The package's figures and advisories go by the repository its latest version names.
  let latest: Promise<NpmVersionDocument | null> | undefined
  const latestDoc = () => latest ??= readNpmVersion(name, 'latest', privileged, gone, keptVersions)
  const advisoryOptions = npmAdvisoryOptions(deps, githubToken, latestDoc)
  // Also notes the repository for npmKnown.
  const githubFigures = (doc: NpmVersionDocument) => {
    const repo = githubRepoOf(doc)
    npmLatestRepo(name, repo)
    return repo === null ? null : npmGithubStats(repo, githubToken).catch(() => null)
  }
  try {
    // A team's own scope's releases aren't flagged as just published (`teamScoped`).
    if (path === NPM_VERSIONS_PATH) {
      const scope = npmPackageScope(name)
      const [versions, teamScoped] = await Promise.all([readNpmVersions(name, privileged, gone, { times: true }),
        scope !== null && deps.db.hasTeamNpmScope(scope)])
      await reply(found(versions).private, { ...versions, teamScoped })
      return
    }
    // Each advisory's `affected` indexes the version list.
    if (path === NPM_ADVISORIES_PATH) {
      const versions = found(await readNpmVersions(name, privileged, gone))
      await reply(versions.private, { name, ...await npmAdvisories(name, versions.versions, advisoryOptions) })
      return
    }
    if (path === NPM_STATS_PATH) {
      // Downloads need nothing of the version, so are asked at once.
      const downloadsAsked = npmDownloads(name).catch(() => null)
      const doc = found(await latestDoc())
      const [downloads, github] = await Promise.all([downloadsAsked, githubFigures(doc)])
      await reply(doc.private, { name, downloads, github })
      return
    }
    // The version compared with, read alongside it from the kept documents.
    const both = against && !(path === NPM_PRETTY_PATH && params.has('path'))
    const keptTogether = both ? readTogether(keptVersions, [{ name, version: spec }, { name: otherName, version: otherSpec }]) : keptVersions
    const otherAsked = both ? readNpmVersion(otherName, otherSpec, canReadPrivateNpm(reader, otherName), gone, keptTogether) : null
    otherAsked?.catch(() => {})
    const otherDoc = async () => otherAsked && found(await otherAsked)
    const doc = found(await readNpmVersion(name, spec, privileged, gone, keptTogether))
    if (spec === 'latest') latest = Promise.resolve(doc)
    const repo = githubRepoOf(doc), sha = bundleCommitHash(doc.manifest['gitHead'])
    // A private package's name never leaves for Socket or npm's provenance.
    const tagsOf = () => repo === null || sha === null ? Promise.resolve([]) : npmCommitTags(repo, sha, doc.version, githubToken)
    const socketOf = () => doc.private ? Promise.resolve(null) : npmSocketReport(name, doc.version)
    const provenanceOf = () => doc.private || doc.manifest['provenance'] !== true ? Promise.resolve(null) : npmProvenance(name, doc.version, doc.dist.integrity)
    // A provenance failure is answered as one, so the viewer asks again.
    if (path === NPM_TAGS_PATH) { await reply(doc.private, { name, version: doc.version, tags: await tagsOf().catch(() => []) }); return }
    if (path === NPM_SOCKET_PATH) { await reply(doc.private, { name, version: doc.version, socket: await socketOf().catch(() => null) }); return }
    // Against `otherVersion` (Compare) or one risk picks (Overview). A team's own
    // scope's packages are trusted however new or little downloaded.
    if (path === NPM_RISK_PATH) {
      const old = await otherDoc()
      const scope = npmPackageScope(name)
      const teamScoped = scope !== null && await deps.db.hasTeamNpmScope(scope)
      // A stale listing is waited on for half an audit's time at most, then the
      // last kept one is used (known-listings.ts `wait`).
      const github = lazyGithubClient(githubToken)
      const upstream = knownListings(deps.db, gone, { github, behind: work => { trackBehind(deps, work) },
        wait: AbortSignal.any([gone, AbortSignal.timeout(ADVISORIES_TIMEOUT_MS / 2)]) })
      const assessment = await npmRisk(doc, otherSpec === '' ? 'pick' : old, { db: deps.db, npmCache: deps.npmCacheStorage, debug: deps.config.debug, teamScoped, fromEmpty: otherSpec === '(empty)',
        ownScope: listed => deps.db.hasTeamNpmScope(listed), privileged, signal: gone, github, upstream })
      dropIdle(res)
      await reply(doc.private || old?.private === true, { ...assessment })
      return
    }
    if (path === NPM_PROVENANCE_PATH) { await reply(doc.private, { name, version: doc.version, provenance: await provenanceOf() }); return }
    if (path === NPM_DELTA_PATH) {
      const old = await otherDoc()
      dropIdle(res)
      const delta = await npmDelta(old ? deltaSide(old, deps.npmCacheStorage) : null, deltaSide(doc, deps.npmCacheStorage), npmDeltaStore<NpmDelta>(deps.db, deps.config.debug))
      await reply(doc.private || old?.private === true, { name, version: doc.version, otherVersion: old?.version ?? null, ...delta })
      return
    }
    // Both packages' access is rechecked once the comparison is worked out.
    if (path === NPM_COMPARISON_PATH) {
      const old = await otherDoc()
      const patched = patch ? await npmPatchOf(deps, cookie, patch) : null
      if (patched && 'error' in patched) { sendRefusal(res, patched); return }
      const oldPatched = otherPatch ? await npmPatchOf(deps, cookie, otherPatch) : null
      if (oldPatched && 'error' in oldPatched) { sendRefusal(res, oldPatched); return }
      dropIdle(res)
      const body = await withNpmFiles([doc, ...old ? [old] : []], (files, oldFiles) => comparisonBody(
        old ? npmComparedSide(old.dist.integrity, oldPatched ? patchedFiles(oldFiles, oldPatched.files) : oldFiles) : emptySide(),
        npmComparedSide(doc.dist.integrity, patched ? patchedFiles(files, patched.files) : files)))
      await replyEncoded(body, doc.private, old?.private)
      return
    }
    if (path === NPM_PRETTY_PATH && params.has('path')) {
      const file = prettyRequest(params)
      if (!file) { sendJson(res, 400, { error: 'bad-file' }); return }
      if (!deps.prettyCache) { sendJson(res, 503, { error: 'unavailable' }); return }
      const copy = await deps.prettyCache.npm(doc, file)
      await replyEncoded(copy, doc.private, false, prettySource(file))
      return
    }
    // Streamed a line each; a reader who loses access meanwhile has the rest cut short.
    if (path === NPM_PRETTY_PATH || path === NPM_TYPE_ONLY_PATH || (path === NPM_RENAME_DIFF_PATH && !diffed)) {
      if (!deps.prettyCache) { sendJson(res, 503, { error: 'unavailable' }); return }
      const empty = path === NPM_TYPE_ONLY_PATH && otherSpec === '(empty)'
      const other = await otherDoc()
      const sides = empty ? await deps.prettyCache.npmSides(null, doc) : other && await deps.prettyCache.npmSides(doc, other)
      const lines = path === NPM_RENAME_DIFF_PATH ? renamedPairs(sides!, !doc.private && !other!.private)
        : path === NPM_TYPE_ONLY_PATH ? typeOnlyFiles(sides!, runsAsked(params)) : sides ? compared(sides) : await deps.prettyCache.npmAll(doc)
      const isPrivate = doc.private || other?.private === true
      if (!(await recheck(isPrivate))) return
      dropIdle(res)
      await sendLines(res, lines, async () => {
        const current = await npmReader(deps, cookie, isPrivate ? [name] : [])
        return current != null && (!isPrivate || canReadPrivateNpm(current, name))
      })
      return
    }
    if (diffed) {
      const { prettyCache } = deps
      if (!prettyCache) { sendJson(res, 503, { error: 'unavailable' }); return }
      const other = (await otherDoc())!
      const diff = await renameDiffOf(diffed, async () => [await prettyText(await prettyCache.npm(doc, diffed.base)),
        await prettyText(await prettyCache.npm(other, diffed.other))], !doc.private && !other.private)
      dropIdle(res)
      await replyEncoded(diff, doc.private, other.private)
      return
    }
    if (patch) {
      const patched = await npmPatchOf(deps, cookie, patch)
      if ('error' in patched) { sendRefusal(res, patched); return }
      const body = await withNpmFiles([doc], files => patchedVersionBody(doc, { hash: patch.hash, ...patched.source }, patchedFiles(files, patched.files)))
      dropIdle(res)
      await replyEncoded(body, doc.private)
      return
    }
    // The load is released on close, so a response already gone must take none.
    if (res.destroyed) return
    const download = path === NPM_DOWNLOAD_PATH
    // Files take longest to load, so what the viewer asks for beside them is
    // warmed meanwhile and comes with them where ready (npmKnown). Failures are
    // left for the viewer's own requests; the packument is read only with spare room.
    const published = download ? undefined : npmPublishTime(doc, npmPublishTimeStore(deps.db, deps.config.debug))
    if (published) {
      const quiet = (asked: Promise<unknown>) => { asked.catch(() => {}) }
      quiet(npmDownloads(name))
      quiet(latestDoc().then(newest => newest && githubFigures(newest)))
      quiet(readNpmVersions(name, privileged, gone, { times: true, spare: true })
        .then(versions => versions && Promise.all([published.keep(), npmAdvisories(name, versions.versions, advisoryOptions)])))
      quiet(tagsOf())
      quiet(socketOf())
      quiet(provenanceOf())
    }
    const load = published ? loadNpmPackageBody(doc, () => npmKnown(name, doc.version, doc.private, repo, sha), published.read) : loadNpmTarball(doc)
    res.once('close', load.release)
    const bytes = await load.result
    if (!(await recheck(doc.private))) return
    sendBytes(res, Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength), download
      ? { 'content-type': 'application/gzip', 'content-disposition': attachmentDisposition(npmTarballFilename(doc.name, doc.version)) } : BROTLI_JSON)
  } catch (err) {
    if (err instanceof NpmPackageError || err instanceof PrettyError) { if (!res.headersSent && !res.destroyed) sendJson(res, err.status, { error: err.message }); return }
    if (err instanceof NpmRiskError) { if (!res.headersSent && !res.destroyed) sendRefusal(res, riskRefusal(err)); return }
    if (gone.aborted) return
    throw err
  }
}

async function handleWorkspaceShare({ req, res, deps, id: teamId, part: id, s }: DataAsked): Promise<void> {
  if (!deps.config.allowShare) { sendJson(res, 404, { error: 'sharing-disabled' }); return }
  const method = req.method ?? 'GET'
  const allowed = id ? ['PATCH', 'DELETE'] : ['GET', 'POST', 'DELETE']
  if (!allowed.includes(method)) { send405(res, allowed.join(', ')); return }
  if (!(method === 'GET' ? requireRole(res, s.user, 'manage') : mayMutate(req, res, s, 'manage'))) return
  const { db } = deps
  if (method === 'GET') {
    const shares = await db.listWorkspaceShares(s.session.id, Date.now(), teamId)
    sendJson(res, shares ? 200 : 404, shares ? { shares } : { error: 'no-team' }); return
  }
  const body = method === 'DELETE' ? {} : await readBodyFields(req, res)
  if (!body) return
  const permissions = parseTeamUserPermissions(body), token = method === 'POST' ? randomToken() : ''
  const shareId = id ?? hashToken(token)
  const ok = method === 'POST' ? await db.createWorkspaceShare(s.session.id, Date.now(), teamId, shareId, permissions)
    : method === 'PATCH' ? await db.updateWorkspaceShare(s.session.id, Date.now(), teamId, shareId, permissions)
    : await db.revokeWorkspaceShares(s.session.id, Date.now(), teamId, id)
  if (!ok) { sendJson(res, 404, { error: 'no-share' }); return }
  const team = await db.getTeam(teamId)
  if (!team) { sendJson(res, 404, { error: 'no-team' }); return }
  const action = method === 'POST' ? 'created a public link' : method === 'PATCH' ? 'updated a public link' : id ? 'revoked a public link' : 'revoked public links'
  const access = method === 'DELETE' ? '' : ` (dependencies: ${permissions.dependencies ? 'on' : 'off'}, security: ${permissions.security ? 'on' : 'off'})`
  await activity(deps, s.user, 'access', `${action} for team ${team.name}${access}`)
  sendJson(res, 200, method === 'POST' ? { id: shareId, path: `/team/${team.slug}#public=${shareId.slice(0, 8)}.${token}` } : { ok: true })
}

// Also sends the session, sparing a GET /api/auth/session: null signed out.
// A failed session read never fails the probe; `session` is then absent.
async function handleConfig({ res, deps, cookie }: Asked): Promise<void> {
  const { config, db } = deps
  const info = deps.serverInfo ?? { mode: 'managed', managed: { loginPath: LOGIN_PATH, cookieName: config.sessionCookieName } }
  const current = await currentSession(config, db, cookie).catch((err) => { console.warn('managed: config session read failed:', err); return null })
  sendJson(res, 200, { ...info, ...(config.githubNewIssueLabels ? { githubNewIssueLabels: config.githubNewIssueLabels } : {}),
    managed: { ...info.managed, ...(config.allowShare ? { allowShare: true } : {}), ...(deps.uploadStore ? {
      uploadChunkBytes: UPLOAD_CHUNK_BYTES, uploadMaxBytes: { reports: config.maxReportBytes, bundles: config.maxBundleBytes },
    } : {}) }, ...(current ? { session: current.body } : {}) }, current?.headers)
}

function handleLogin({ res, deps }: Asked): void {
  const { location, setCookie } = buildLoginRedirect(deps.config)
  sendRedirect(res, location, setCookie)
}

async function handleOAuthCallback({ res, deps, cookie, query }: Asked): Promise<void> {
  const { config, db, avatarStore } = deps
  const viewing = viewToken(config, cookie) != null
  try {
    const linking = isLinkOAuthCallback(config, query, cookie)
    if (linking || isIssueOAuthCallback(config, query, cookie)) {
      if (viewing) { sendViewOnly(res); return }
      const s = await sessionAs('view', res, deps, cookie)
      if (!s) return
      if (!linking) {
        const result = await issueOAuthCallback(config, db, s.session, query, cookie)
        sendRedirect(res, result.location, result.setCookie); return
      }
      const result = await linkOAuthCallback(config, db, s.session, query, cookie, { avatarStore })
      if (result.linked != null) await activity(deps, s.user, 'access', `linked GitHub account @${result.linked}`)
      sendRedirect(res, result.location, result.setCookie); return
    }
    const result = await handleCallback(query, cookie, { config, db, avatarStore })
    // A new sign-in never resumes an earlier view.
    sendRedirect(res, result.location, viewing ? [...result.setCookies, clearViewCookie(config)] : result.setCookies)
  } catch (err) {
    if (err instanceof OAuthError) sendJson(res, err.status, { error: err.message })
    else throw err
  }
}

async function handleAccountLogin({ res, deps, cookie, path }: Asked): Promise<void> {
  const s = await sessionAs('view', res, deps, cookie)
  if (!s) return
  const result = path === ISSUE_LOGIN_PATH ? issueLoginRedirect(deps.config, s.session) : linkLoginRedirect(deps.config, s.session)
  sendRedirect(res, result.location, result.setCookie)
}

async function handleSession({ res, deps, cookie }: Asked): Promise<void> {
  const { body, headers } = await currentSession(deps.config, deps.db, cookie)
  if (body == null) sendJson(res, 401, { error: 'unauthenticated' }, headers)
  else sendJson(res, 200, body, headers)
}

async function handleListShares({ req, res, deps, s }: DataAsked): Promise<void> {
  if (!deps.config.allowShare) { sendJson(res, 404, { error: 'sharing-disabled' }); return }
  if (req.method !== 'GET') { send405(res, 'GET'); return }
  if (!requireRole(res, s.user, 'manage')) return
  const shares = await deps.db.listManagedWorkspaceShares(s.session.id, Date.now())
  sendJson(res, shares ? 200 : 403, shares ? { shares } : { error: 'forbidden' })
}

// Served same-origin since the page CSP forbids GitHub's CDN. The id in the
// path keys the browser cache per user, so a user switch never shows a stale
// avatar. `own` asks for the sign-in account's rather than the profile's choice.
async function handleAvatar({ req, res, deps: { db, avatarStore }, s: { user }, id, query }: DataAsked): Promise<void> {
  const agent = AGENT_AVATARS.has(id) ? AGENT_AVATAR.exec(id) : null
  if (agent) { await serveGithubAvatar(req, res, avatarStore, agent[1] as GithubAvatar, agent[2]!, AGENT_AVATAR_CACHE); return }
  // Admins choose team icons, so may see any organization's.
  const organization = Number(ORGANIZATION_AVATAR.exec(id)?.[1])
  if (organization && (user.role === 'admin' || await db.userCanReadTeamIcon(user.id, organization))) {
    await serveGithubAvatar(req, res, avatarStore, 'user', organization, USER_AVATAR_CACHE); return
  }
  if (!USER_AVATAR.test(id)) { sendJson(res, 404, { error: 'no-avatar' }); return }
  await serveAvatar(req, res, avatarStore, id, query.has('own') ? id : await db.getAvatarKey(id))
}

async function handleListUsers({ res, deps }: DataAsked): Promise<void> {
  sendJson(res, 200, { users: await deps.db.listUsers() })
}

async function handleBundlePart({ req, res, deps, s: { session }, id, part }: DataAsked): Promise<void> {
  const { bundleCache } = deps
  await sendOfBundles(req, res, deps, session, [id], bundleCache && (([rec]) => bundleCache.open(rec!, part as BundleCachePart)))
}

async function handleBundlePretty(asked: DataAsked): Promise<void> {
  const { req, res, deps, s: { session }, id, query } = asked, { prettyCache } = deps
  if (query.has('other')) { await answerRoute({ GET: handleBundlesCompared }, asked); return }
  if (req.method !== 'GET' && req.method !== 'HEAD') { send405(res, 'GET, HEAD'); return }
  const file = prettyRequest(query)
  if (!file) { sendJson(res, 400, { error: 'bad-file' }); return }
  await sendOfBundles(req, res, deps, session, [id], prettyCache && (([rec]) => prettyCache.bundle(rec!, file)), prettySource(file))
}

async function handleTeamFeed({ res, deps, s, id: teamId, query }: DataAsked): Promise<void> {
  const reportId = query.get('reportId')
  if (teamId) await teamSnapshot(deps.db, s.session.id, teamId, reportId)
  await serveUserTeamFeed(res, deps, s.session.id, s.user, teamId || null, { reportId })
}

async function handleTeamAnnotations({ res, deps: { db, reportStore }, s: { session }, id, query }: DataAsked): Promise<void> {
  const reportId = query.get('reportId'), snapshot = await teamSnapshot(db, session.id, id, reportId)
  const annotations = await loadTeamAnnotations(db, reportStore, snapshot, reportId)
  await recheckTeam(db, session.id, snapshot)
  sendJson(res, 200, annotations)
}

async function handleLatestNpmReview({ res, deps, cookie, s: { user }, query }: DataAsked): Promise<void> {
  const integrity = query.get('integrity'), name = query.get('package'), version = query.get('version')
  const patchHash = query.get('patchHash')
  if (!isNpmPackageName(name) || !isNpmPackageSpec(version) || !integrity || integrity.length > 1024
    || (patchHash !== null && !isPatchHash(patchHash))) {
    sendJson(res, 400, { error: 'bad-review-context' }); return
  }
  const review = await deps.db.getLatestOwnDependencyReview(user.id, { ecosystem: 'npm', package: name, version, integrity, patchHash })
  const visible = await readableNpmReviews(res, deps, cookie, user.id, review ? [review] : [], user)
  if (visible) sendJson(res, 200, { review: (await withFormatted(deps.reviewedDependencies ?? null, user.id, visible))[0] ?? null })
}

async function handleDiscardNpmReview({ req, res, deps, s }: DataAsked): Promise<void> {
  const body = await readBodyObject(req, res)
  if (!body) return
  const id = body['reviewId'], revision = body['revision']
  if (typeof id !== 'string' || !id || id.length > 100 || !Number.isSafeInteger(revision) || Number(revision) < 1) {
    sendJson(res, 400, { error: 'bad-review' }); return
  }
  await deps.db.discardDependencyReview(s.session.id, id, revision as number)
  sendJson(res, 200, { ok: true })
}

async function handleOwnNpmReviews({ res, deps, cookie, s: { user }, query }: DataAsked): Promise<void> {
  const cursor = reviewCursor(query)
  if (cursor === 'invalid') { sendJson(res, 400, { error: 'bad-review-cursor' }); return }
  const page = await deps.db.listOwnDependencyReviews(user.id, cursor)
  const reviews = await readableNpmReviews(res, deps, cookie, user.id, page.reviews, user)
  if (reviews) sendJson(res, 200, { ...page, reviews: await withFormatted(deps.reviewedDependencies ?? null, user.id, reviews) })
}

async function handleTeamNpmReviews({ res, deps, cookie, s: { user }, query }: DataAsked): Promise<void> {
  const teamId = query.get('teamId')
  if (!teamId || teamId.length > 100) { sendJson(res, 400, { error: 'bad-team' }); return }
  const cursor = reviewCursor(query)
  if (cursor === 'invalid') { sendJson(res, 400, { error: 'bad-review-cursor' }); return }
  const page = await deps.db.listTeamDependencyReviews(teamId, user.id, cursor)
  if (!page) { sendJson(res, 404, { error: 'no-team' }); return }
  const reviews = await readableNpmReviews(res, deps, cookie, user.id, page.reviews, user, teamId)
  if (reviews) sendJson(res, 200, { ...page, reviews })
}

const AUTH_ROUTES = new Map<string, Route<Asked>>([
  [CONFIG_PATH, { GET: handleConfig }],
  [LOGIN_PATH, { GET: handleLogin }],
  [CALLBACK_PATH, { GET: handleOAuthCallback }],
  [ISSUE_LOGIN_PATH, { GET: handleAccountLogin }],
  [LINK_LOGIN_PATH, { GET: handleAccountLogin }],
  ['/api/auth/profile', { GET: handleProfile, ...posts('view', handleSetProfile) }],
  ['/api/auth/session', { GET: handleSession }],
  [VIEW_AS_PATH, { ...posts('admin', handleViewAs), DELETE: handleEndView }],
  [LOGOUT_PATH, { POST: handleLogout }],
])
// All under MANAGED_DATA_PREFIXES.
const DATA_ROUTES = new Map<string, Route<DataAsked>>([
  ['/api/admin/repositories/resolve', { GET: readAs('manage', handleRepositorySuggestion) }],
  ['/api/admin/links', handleListShares],
  ['/api/admin/uploads/key', { GET: handleUploadKey }],
  ['/api/admin/history', { GET: readAs('manage', handleHistory) }],
  ['/api/admin/users', { GET: readAs('admin', handleListUsers) }],
  ['/api/admin/scan/models', { GET: readAs('manage', handleListModels) }],
  ['/api/admin/set-role', posts('admin', handleSetRole)],
  ['/api/admin/repositories/impact', { GET: readAs('admin', handleRepositoryImpact) }],
  ['/api/admin/repositories/remove', posts('admin', handleRemoveRepository)],
  ['/api/admin/repositories/risk', { GET: handleRepositoryRisk }],
  ['/api/admin/repositories/risk/stasis', { GET: handleRepositoryRiskStasis }],
  ['/api/admin/repositories/risk/lockfile', { GET: handleRepositoryRiskLockfile }],
  ['/api/admin/repositories/code', { GET: handleRepositoryCode }],
  ['/api/admin/repositories/history', { GET: handleRepositoryHistory }],
  ['/api/admin/repositories/last-commit', { GET: handleRepositoryLastCommit }],
  ['/api/admin/repositories/commit-weeks', { GET: handleRepositoryCommitWeeks }],
  ['/api/admin/repositories/stasis-configs', { GET: handleRepositoryStasisConfigs }],
  ['/api/admin/repositories/changes', { GET: handleRepositoryChanges }],
  ['/api/admin/repositories/tree', { GET: handleRepositoryTree }],
  ['/api/admin/repositories/issues', { GET: handleRepositoryIssues }],
  ['/api/admin/repositories/agents', { GET: handleRepositoryAgents }],
  ['/api/admin/repositories/item', { GET: handleRepositoryItem }],
  ['/api/admin/repositories/pull', { GET: handleRepositoryPull }],
  ['/api/admin/repositories/pull-dependencies', { GET: handleRepositoryPullDependencies }],
  ['/api/admin/repositories/branch-dependencies', { GET: handleRepositoryBranchDependencies }],
  ['/api/admin/repositories/lockfiles', { GET: handleRepositoryLockfiles }],
  ['/api/admin/repositories/pulse', { GET: handleRepositoryPulse }],
  ['/api/admin/repositories/pulse/items', { GET: handleRepositoryPulseItems }],
  ['/api/admin/scan-schedules/lockfiles', { GET: handleScanScheduleLockfiles }],
  ['/api/admin/repositories/browsable', { GET: handleBrowsableRepositories }],
  ['/api/admin/repositories/refs', { GET: handleRepositoryBrowser }],
  ['/api/admin/repositories/contents', { GET: handleRepositoryBrowser }],
  ['/api/admin/repositories/select', posts('admin', handleSelectRepository)],
  ['/api/admin/repositories/dependency-review', posts('admin', handleRepositoryDependencyReview)],
  ['/api/admin/repositories/add-public', { POST: writeAs('admin', handleAddPublicRepository) }],
  ['/api/admin/repositories/connect-app', posts('admin', handleConnectRepositoryApp)],
  ['/api/admin/reports', { GET: handleListReports, POST: writeAs('manage', handleUploadReport) }],
  ['/api/admin/reports/set-repo', posts('manage', handleSetReportRepo)],
  ['/api/admin/reports/set-visible', posts('manage', handleSetReportVisible)],
  ['/api/admin/reports/set-opening', posts('manage', handleSetReportOpening)],
  ['/api/admin/reports/finding-ids', { GET: readAs('admin', handleImportFindingIds) }],
  ['/api/admin/bundles', { GET: handleListBundles, POST: writeAs('manage', handleUploadBundle) }],
  ['/api/admin/bundles/create', { POST: writeAs('manage', handleCreateBundle) }],
  ['/api/admin/bundles/set-repo', posts('manage', handleSetBundleRepo)],
  ['/api/admin/bundles/set-visible', posts('manage', handleSetBundleVisible)],
  [REPORT_QUERY_PATH, { POST: readAs('manage', handleQueryReports) }],
  ['/api/teams', { GET: handleMyTeams }],
  ['/api/teams/progress', { GET: handleTeamProgress }],
  ['/api/teams/feed', { GET: handleTeamFeed }],
  ['/api/admin/teams', { GET: readAs('admin', handleListTeams), ...posts('admin', handleCreateTeam) }],
  ['/api/admin/teams/delete', posts('admin', handleDeleteTeam)],
  ['/api/admin/teams/rename', posts('admin', handleRenameTeam)],
  ['/api/admin/teams/set-hidden', posts('admin', handleSetTeamHidden)],
  ['/api/admin/teams/set-repo', posts('admin', handleSetTeamRepo)],
  ['/api/admin/teams/remove-repo', posts('admin', handleRemoveTeamRepo)],
  ['/api/admin/teams/set-member', posts('admin', handleSetTeamMember)],
  ['/api/admin/teams/remove-member', posts('admin', handleRemoveTeamMember)],
  ['/api/admin/teams/set-dependency-review', posts('admin', handleSetTeamDependencyReview)],
  ['/api/admin/teams/set-npm-scopes', posts('admin', handleSetTeamNpmScopes)],
  ['/api/admin/teams/icons', { GET: handleTeamIcons }],
  ['/api/admin/teams/set-icon', posts('admin', handleSetTeamIcon)],
  ['/api/npm/reviews', handleNpmReviews],
  ['/api/npm/reviews/latest', { GET: handleLatestNpmReview }],
  ['/api/npm/reviews/discard', { POST: writeAs('view', handleDiscardNpmReview) }],
  ['/api/npm/reviews/mine', { GET: handleOwnNpmReviews }],
  ['/api/npm/reviews/team', { GET: handleTeamNpmReviews }],
  ['/api/npm/reviews/publish', { POST: writeAs('triage', handlePublishNpmReviews) }],
  ['/api/npm/deltas', { GET: handleNpmDeltas }],
  ...NPM_PATHS.map((path): [string, Route<DataAsked>] => [path, { GET: handleNpm }]),
])
// Tried in order where no exact path matches, so a longer path stands before the `(.*)` that would take it.
const DATA_PATTERNS: [RegExp, Route<DataAsked>][] = [
  [/^\/api\/teams\/([^/]+)\/issues$/u, handleWorkspaceIssue],
  [/^\/api\/admin\/deduplication(?:\/([a-f\d-]{36}))?$/iu, handleDeduplication],
  [/^\/api\/admin\/repositories\/aliases(?:\/([a-f\d-]{36}))?$/iu, handleRepositoryAliases],
  [/^\/api\/admin\/scan-schedules(?:\/([a-f\d-]{36}))?$/iu, handleScanSchedules],
  [/^\/api\/teams\/([^/]+)\/share(?:\/([A-Za-z0-9_-]{43}))?$/u, handleWorkspaceShare],
  [/^\/api\/admin\/uploads\//u, handleUploadPart],
  [/^\/api\/avatar\/(.*)$/u, { GET: handleAvatar }],
  [/^\/api\/admin\/reports\/([a-f\d-]{36})\/import-triage$/iu, { POST: writeAs('admin', handleImportTriage) }],
  [/^\/api\/admin\/reports\/([a-f\d-]{36})\/location$/iu, { GET: readAs('manage', handleReportLocationSuggestion) }],
  [/^\/api\/admin\/reports\/(.*)$/u, { GET: readAs('manage', handleGetReport), DELETE: writeAs('manage', handleDeleteReport) }],
  [/^\/api\/bundles\/([a-f\d-]{36})\/advisories$/iu, { GET: handleBundleAdvisories }],
  [/^\/api\/bundles\/([a-f\d-]{36})\/validation$/iu, { GET: handleBundleValidation, POST: handleBundleValidation }],
  [/^\/api\/bundles\/([a-f\d-]{36})\/dependency-review$/iu, { GET: handleBundleDependencyReview }],
  [/^\/api\/bundles\/([a-f\d-]{36})\/comparison$/iu, { GET: asked => handleBundlesCompared({ ...asked, part: 'comparison' }) }],
  [/^\/api\/bundles\/([a-f\d-]{36})\/(rename-diff|type-only)$/iu, { GET: handleBundlesCompared }],
  [/^\/api\/bundles\/([a-f\d-]{36})\/(pretty)$/iu, handleBundlePretty],
  [/^\/api\/bundles\/([a-f\d-]{36})\/download$/iu, { GET: handleGetBundle, HEAD: handleGetBundle }],
  [/^\/api\/bundles\/([a-f\d-]{36})\/(metadata|contents)$/iu, { GET: handleBundlePart, HEAD: handleBundlePart }],
  [/^\/api\/admin\/bundles\/([a-f\d-]{36})\/usage$/iu, { GET: readAs('manage', handleBundleUsage) }],
  [/^\/api\/admin\/bundles\/(.*)$/u, { GET: handleGetBundle, DELETE: writeAs('manage', handleDeleteBundle) }],
  [/^\/api\/teams\/([^/]+)\/feed$/u, { GET: handleTeamFeed }],
  [/^\/api\/teams\/([^/]+)\/dependencies$/u, { GET: handleTeamDependencies }],
  [TEAM_REVIEW_CHANGES, { POST: handleTeamReviewChanges }],
  [/^\/api\/teams\/([^/]+)\/fixes$/u, { GET: handleWorkspaceFixes }],
  [/^\/api\/teams\/([^/]+)\/annotations$/u, { GET: handleTeamAnnotations }],
  [/^\/api\/teams\/([^/]+)\/(reports|trees)$/u, { GET: handleTeamReports }],
  [/^\/api\/reports\/([^/]+)\/sources$/u, { GET: handleReportSources, HEAD: handleReportSources }],
  [/^\/api\/reports\/([^/]+)\/comments(?:\/([^/]+))?$/u, handleReportComments],
  [/^\/api\/reports(?:\/(.*))?\/triage\/history$/u, { GET: handleGetReportTriageHistory }],
  [/^\/api\/reports(?:\/(.*))?\/triage$/u, { GET: handleGetReportTriage, POST: writeAs('view', handleSetReportTriage) }],
  [/^\/api\/reports\/(.*)$/u, { GET: readAs('manage', handleViewReport) }],
]
function dataRoute(path: string): { route: Route<DataAsked>; id: string; part: string | undefined } | null {
  const route = DATA_ROUTES.get(path)
  if (route) return { route, id: '', part: undefined }
  for (const [pattern, matched] of DATA_PATTERNS) {
    const match = pattern.exec(path)
    if (match) return { route: matched, id: match[1] ?? '', part: match[2] }
  }
  return null
}

function taggedReadsIn(db: UpstreamCacheStore, debug: boolean | undefined): TaggedStore {
  const tags = githubTagStore<TaggedRead>(db, debug)
  return { read: async key => (await tags.read(key))?.value ?? null, write: (key, read) => tags.write(key, read, Date.now()) }
}

export function createManagedRequestHandler(deps: ManagedHttpDeps): Handler {
  const { config, db, isShuttingDown, track } = deps
  const repositoryDiscovery = new RepositoryDiscovery(config)
  // Tracked so the database outlives them, and on serverless they outlive the answer.
  ownKeptPrunes(db, prune => { trackBehind(deps, prune) })
  if (deps.teamWorkspaceStorage) shareTeamWorkspaces(db, deps.teamWorkspaceStorage, write => { trackBehind(deps, write) })
  // Persisted so a fresh instance can still ask If-None-Match (github-requests.ts).
  keepTaggedReadsIn(taggedReadsIn(db, config.debug))

  async function route(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = new URL(req.url ?? '/', 'http://localhost')
    const { pathname: path, searchParams: query } = url, { cookie } = req.headers
    if (req.headers['x-deepview-share'] !== undefined || path.startsWith('/api/shares/')) {
      await handlePublicWorkspace(req, res, deps, url); return
    }
    if (viewToken(config, cookie) != null && underPrefix(path, VIEW_PREFIXES) && !viewAllows(req.method ?? 'GET', path)) { sendViewOnly(res); return }
    const asked: Asked = { req, res, deps, cookie, path, query, id: '', part: undefined }
    const auth = AUTH_ROUTES.get(path)
    if (auth) { await answerRoute(auth, asked); return }
    const unlink = /^\/api\/auth\/profile\/accounts\/([a-f\d-]{36})$/iu.exec(path)
    if (unlink) { await answerRoute({ DELETE: handleUnlinkAccount }, { ...asked, id: unlink[1]! }); return }
    // Authentication is not workspace access. Keep bootstrap/session/logout
    // available so blocked accounts can see their role and sign out, but deny
    // every managed data route before reading bodies or looking up resources.
    if (underPrefix(path, MANAGED_DATA_PREFIXES)) {
      const s = await sessionAs('view', res, deps, cookie)
      if (!s) return
      if (path === '/api/admin/repositories') { await handleListRepositories(req, res, deps, s, repositoryDiscovery); return }
      const data = dataRoute(path)
      if (data) { await answerRoute(data.route, { ...asked, s, id: data.id, part: data.part }); return }
    }
    if (deps.serveStatic?.(req, res)) return
    if (deps.next) { deps.next(req, res); return }
    sendJson(res, 404, { error: 'not-found' }, { connection: 'close' })
  }

  return (req, res) => runTimed(res, () => {
    if (isShuttingDown()) { sendJson(res, 503, { error: 'shutting-down' }, { connection: 'close' }); return }
    if (!deps.originGate.isOriginAllowed(req)) { sendJson(res, 403, { error: 'origin-denied' }); return }
    // Feeds lease a connection per poll, never across streaming sleeps (public
    // workspace feeds included); streamed dependencies and deltas lease one per statement, as does
    // what waits for GitHub, asked for again (askerOf).
    const feed = /^\/api\/teams(?:\/[^/?]+)?\/feed(?:\?|$)/u.test(req.url ?? '') || /^\/api\/(?:teams\/[^/?]+\/dependencies|npm\/deltas)(?:\?|$)/u.test(req.url ?? '')
      || /^\/api\/admin\/repositories\/[^?]*\?(?:.*&)?again=1(?:&|$)/u.test(req.url ?? '')
    const serve = () => runRequestPresence(() => db.withRequest && !feed ? db.withRequest(() => route(req, res)) : route(req, res))
    const work = runViewing(viewToken(config, req.headers.cookie) != null, serve).catch((err) => {
      if ((err instanceof TeamReportsError || err instanceof IssueError || err instanceof OAuthError || err instanceof ManagedMutationError) && !res.headersSent) { sendJson(res, err.status, { error: err.message }); return }
      console.warn('managed: request handler error:', err)
      if (res.headersSent) { try { res.destroy() } catch {} }
      else sendJson(res, 500, { error: 'internal' })
    })
    track(work)
    return work
  })
}
