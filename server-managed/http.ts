// HTTP router for the managed auth server. Mounts the GitHub OAuth flow plus
// the session endpoints + the mode probe; there is NO api/sync here (a managed
// server doesn't speak the e2e sync protocol yet). Every handler is async; the
// boot's `track()` keeps in-flight requests drainable on shutdown.
//
//   GET  /api/config             → { mode:'managed', managed:{ loginPath, cookieName }, session }  (public;
//        `session` is /api/auth/session's answer, null signed out, absent when it could not be read)
//   GET  /api/oauth/github/login → 302 to GitHub (+ state cookie)
//   GET  /api/oauth/github/callback → the OAuth hook (see github-oauth.ts)
//   GET  /api/auth/session       → { user, csrfToken } | 401
//   GET  /api/auth/profile       → { profile: { login, name, githubName, nameAccount, avatarAccount, accounts } }, the
//        GitHub accounts linked to the user's and which of them the displayed name and avatar come from | 401/403
//   POST /api/auth/profile       → CSRF, chooses those ({ name?, avatar? }: a linked account's id, null the sign-in one) | 400/401/403/404
//   DELETE /api/auth/profile/accounts/<id> → CSRF, unlinks a linked GitHub account | 401/403/404
//   GET  /api/oauth/github/link  → 302 to GitHub to link another account (+ state cookie); the callback lands on /my/profile
//   GET  /api/teams              → the current user's teams + their reports and bundles | 401
//   GET  /api/teams/progress     → each of the user's teams' findings In progress and Fixed and the GitHub issues (open,
//        closed) and pull requests (open, merged) linked to them, by their cached status, GitHub not asked; and all of them
//        together, each counted once (team-progress.ts) | 401
//   GET  /api/teams/<id>/fixes → PR/issue metadata from visible findings' stored Fix links
//   GET  /api/teams/<id>/reports → all reports and links filtered through this team | 401/404
//   GET  /api/teams/<id>/feed    → SSE notifications for visible triage and comments | 401/404
//   GET  /api/reports/<id>       → admin/manager report preview | 401/403/404
//   POST /api/reports/query      → admin/manager batch preview, with repository metadata | 400/401/403/404/503
//   GET  /api/reports/<id>/triage → triage entries (by finding id, shared across reports) for a viewable report's findings | 401/404
//   POST /api/reports/<id>/triage → write triage entries: admin, or ≥triage role + membership | 401/403/404
//   GET  /api/reports/<id>/triage/history?finding=<fid> → one visible finding's triage trail, newest first | 400/401/404
//   GET  /api/avatar/<id>[?own]  → cached avatar bytes by user id, of the account chosen on their profile (`own`: the
//        sign-in account's), or by linked account id; `app-<id>` or `user-<id>`, an agent's GitHub App's or account's (GITHUB_AGENTS);
//        `org-<id>`, a GitHub organization's a team shows as its icon, for an admin or a member of that team (team-icons.ts) | 401/404
//   GET  /api/admin/users        → admin-only user list | 401/403
//   GET  /api/admin/history      → paginated activity (admin), team content activity (manage) | 401/403
//   POST /api/admin/set-role     → admin sets another user's role | 401/403/404
//   GET  /api/admin/repositories → admin repo list (each flagged selected) | 401/403
//   POST /api/admin/repositories/select → admin selects/deactivates a repo | 401/403
//   POST /api/admin/repositories/dependency-review → admin sets a repo's dependency review: enabled, the reviews each
//        version needs, and the commit its lockfiles' versions need none since | 400/401/403/404
//   GET /api/admin/repositories/impact → admin attached data summary
//   GET /api/admin/repositories/{browsable,refs,contents} → view or above, within the reader's team grants, + GitHub read access
//        (browsable: the names alone; these and the reads below are the code viewer's, open to every team member)
//   GET /api/admin/repositories/code?repoId=&ref=&path= → the files of a directory at a revision, within the reader's grants,
//        Brotli-encoded | 400/401/403/404/409/413/429/502
//   GET /api/admin/repositories/history?repoId=&ref=&path=&page=[&all=true[&from=]] → the commits a revision reaches, a page at a time,
//        or across the most recently updated branches, with the branches and tags naming them, then on from the commits `from`
//        names | 400/401/403/404/409/429/502
//   GET /api/admin/repositories/changes?repoId=&path=&shas= → the files each of the commits `shas` names (fifty at most)
//        adds, modifies, removes and renames within `path`, as `git log --name-status` lists them | 400/401/403/404/409/429/502
//   GET /api/admin/repositories/tree?repoId=&path=&commit= → the files commit `commit` holds within `path`, as many as
//        75,000, for Replay to start from | 400/401/403/404/409/429/502
//   GET /api/admin/repositories/issues?repoId=&kind=issues|pulls&state=open|closed[&after=] → a page of the repository's issues
//        or pull requests, the most recently updated first, with how many are open and closed | 400/401/403/404/409/429/502
//   GET /api/admin/repositories/agents?repoId=[&pulls=&commits=] → a page of what agents left: pull requests and commits to
//        the default branch no pull request merged, with issues, agents' branches and the app agents first | 400/401/403/404/409/429/502
//   GET /api/admin/repositories/item?repoId=&number= → an issue or pull request, as its popup shows it, with its
//        description's Markdown | 400/401/403/404/409/429/502
//   GET /api/admin/repositories/pull?repoId=&number= → a pull request as its diff page shows it: its title, state, author
//        and branches, and the commits its changes read between, its merge base and its head | 400/401/403/404/409/429/502
//   GET /api/admin/repositories/pull-dependencies?repoId=&number= → the package versions a pull request's npm, pnpm and
//        Yarn 1 lockfiles lock that they didn't at its merge base, an update's with those it was, by directory; with review=1, each's
//        review, where its repository reviews dependencies, with the reader's own draft of it; with review=1&remaining=1, those the
//        reader reviewed left out, of what each adds and of how many want reviews; with numbers=1,2,3 (twenty at most) in place
//        of number, those of each, { pulls }, one GitHub fails told { number, error } | 400/401/403/404/409/429/502
//   GET /api/admin/repositories/branch-dependencies?repoId= → the versions the default branch's lockfiles lock that want review, where
//        its review is in effect for the reader, GitHub not asked where it reviews none | 400/401/403/404/409/429/502
//   GET /api/admin/repositories/lockfiles?repoId= → the lockfiles of the default branch its dependency review reads, and its stasis.config.json files, by their
//        paths, for its settings to name | 400/401/403/404/409/429/502
//   GET /api/admin/repositories/pulse?repoId=&weeks=1|4|13|52 → the default branch's commits and lines a week and a day over
//        the last year, its contributors and when in the period they commit, counted from its commits as Commits keeps them (how many are
//        read while they are), and the pull requests
//        merged and opened and the issues closed and opened in the last `weeks` weeks and the same days a period earlier | 400/401/403/404/409/429/502
//   GET /api/admin/repositories/pulse/items?repoId=&weeks=&from=[&to=&authors=] → those pull requests and issues of the days
//        `from` to `to` (YYYY-MM-DD, UTC; no `to`, on), and of any of `authors` (GitHub logins, comma-separated) | 400/401/403/404/409/429/502
//        History, issues, item, agents and pulse each carry `users`: the app's users and agents the GitHub accounts they
//        name are (github-users.ts), by login
//   POST /api/admin/repositories/remove → admin permanently removes a repo
//   GET  /api/admin/repositories/risk[?team=|?repo=] → admin: each connected repo's npm lockfiles, or a team's or one repo's,
//        their packages and what risk tells of each, Brotli-encoded ndjson as each is found; the reader leaving stops it; a manager:
//        a team's they are a member of alone (readRiskSession) | 400/401/403/404
//   GET  /api/admin/repositories/risk/stasis?repoId=&commit=&path=…[&team=] → admin, or a manager of `team`: what Stasis reaches
//        of a repo's stasis.config.json files at a commit, each built as its dependency review builds it, a build still to be made
//        asked for again; with `team`, of its repos and directories alone | 400/401/403/404
//   GET  /api/admin/repositories/risk/lockfile?repoId=&commit=&path=[&team=] → admin, or a manager of `team`: an npm lockfile of
//        a repo at a commit, as a scan read it, and the package.json beside a yarn.lock or npm 6's package-lock.json (and Yarn 4's
//        .yarnrc.yml), for what depends on a package it locks; with `team`, of its repos and directories alone | 400/401/403/404/429/502
//   GET  /api/admin/reports      → admin|manage list of uploaded reports | 401/403
//   POST /api/admin/reports      → admin|manage uploads a report (raw body) | 401/403/413
//   GET  /api/admin/reports/<id> → admin|manage downloads a stored report | 401/403/404
//   DELETE /api/admin/reports/<id> → admin|manage deletes a report | 401/403/404
//   POST /api/admin/reports/set-repo → admin|manage attaches/detaches a report's repo | 401/403/404
//   POST /api/admin/reports/set-opening → admin|manage switches a report to open on Confirmed, where it offers that | 401/403/404/409/503
//   GET  /api/admin/reports/<id>/location → admin|manage live location suggestion | 401/403/404/503
//   GET  /api/bundles/<id>/{metadata,contents} → authorized encoded bytes | 401/404/422
//   GET  /api/bundles/<id>/advisories → published dependency advisories (security access), of one ?reason= or ?entry= point where given | 400/401/403/404
//   GET  /api/bundles/<id>/dependency-review → what the npm versions it bundles want of review, as the lockfiles installing it lock
//        them at the commit it was built from, where its repository's review is in effect for a reader of all of it | 401/404/409/413/422/429/502
//   GET  /api/bundles/<id>/validation → its last validation the reader may see, else none; POST validates it anew: its own code
//        as GitHub has it at its commit, its dependencies as upstream's packages have them, those covering every file | 401/403/404/409/422/429/502
//   GET  /api/bundles/<id>/download → authorized original upload | 401/404
//   GET  /api/bundles/<id>/pretty?path=&hash= → one of its files pretty-printed, `{ text, blank }` (its layout blank lines),
//        Brotli-encoded JSON | 400/401/404/409/413/422/429
//   GET  /api/bundles/<id>/pretty?other= → the files that changed between it and another bundle, both sides' pretty-printed,
//        Brotli-encoded ndjson | 400/401/404/422/503
//   GET  /api/bundles/<id>/rename-diff?path=&hash=&other=&otherPath=&otherHash= → a JavaScript file diffed with another
//        bundle's, both pretty-printed, renamed names hidden, whitespace changes shown and hidden | 400/401/404/409/413/422/429/504
//   GET  /api/bundles/<id>/rename-diff?other=&scope= → every pair of its JavaScript files and another bundle's the viewer
//        diffs so, within a reason scope where given, Brotli-encoded ndjson | 400/401/404/422/503
//   GET  /api/bundles/<id>/type-only?other=&scope=&runs= → the files that changed between it and another bundle in types alone, as
//        @preventive/compare proves them, within a reason scope where given, and with runs=1 those in types alone but for
//        what runs, with the lines that hold it, Brotli-encoded ndjson | 400/401/404/422/501/503
//   GET  /api/admin/bundles      → admin all bundles; managers own/team bundles | 401/403
//   POST /api/admin/bundles      → admin|manage uploads a bundle (raw body) | 401/403/413
//   GET  /api/admin/bundles/<id> → admin|manage downloads a stored bundle | 401/403/404
//   GET  /api/admin/bundles/<id>/usage → admin|manage the reports linked to it or declaring it, asked before a delete | 401/403/404
//   DELETE /api/admin/bundles/<id> → admin|manage deletes a bundle | 401/403/404
//   POST /api/admin/bundles/set-repo → admin|manage attaches/detaches a bundle's repo | 401/403/404
//   GET  /api/admin/uploads/key  → admin|manage public key for sealed upload bodies | 401/403
//   GET  /api/admin/teams        → admin teams (+ members/repos) + pickers | 401/403
//   POST /api/admin/teams        → admin creates a team | 401/403/409
//   POST /api/admin/teams/rename → admin renames a team | 401/403/404/409
//   POST /api/admin/teams/set-hidden → admin hides/restores a team | 401/403/404
//   POST /api/admin/teams/delete → admin deletes a team | 401/403/404
//   POST /api/admin/teams/{set,remove}-repo   → admin links/unlinks a repo (+path) | 401/403/404
//   POST /api/admin/teams/{set,remove}-member → admin links/unlinks a user (+perms) | 401/403/404
//   POST /api/admin/teams/set-dependency-review → admin toggles dependency review publication for a team | 400/401/403/404
//   POST /api/admin/teams/set-npm-scopes → admin replaces a team's npm scopes | 400/401/403/404
//   GET  /api/admin/teams/icons?teamId= → admin: the GitHub organizations owning a team's repositories, its icon's choices,
//        and the owners GitHub could not be asked about | 400/401/403/404
//   POST /api/admin/teams/set-icon → admin sets a team's icon to one of those organizations ({ teamId, organization: login }),
//        or the default icon (organization null) | 400/401/403/404/502
//   GET/POST /api/npm/reviews → read private/team reviews; save, publish, revoke or continue a set; a patched version's
//        (patchHash) changed with where its patch is (patchRepoId, patchCommit, patchPath) | 400/401/403/404/409/422
//   POST /api/npm/reviews/publish → publish several drafts at once, `{ reviews: [{ …context, reviewId, revision, teamIds,
//        finalStatus, finalComment }], pullRequest?: { repoId, number, remaining? } }`, each answered in `results` as POST
//        /api/npm/reviews would, and, once one is published, the pull request's dependencies read again (`pull`), as GET
//        pull-dependencies with review=1 (and remaining=1, where `remaining`) tells them, its copy button's reviews with them | 200/400/401/403
//   POST /api/npm/reviews/discard → author discards an unpublished review and its file rows | 400/401/403/409
//   GET /api/npm/reviews/latest → latest own review for exact target bytes, across all bases | 400/401/403
//   GET /api/npm/reviews/team?teamId=&beforeTime=&beforeId= → the reviews published to a team, the latest first, for one who
//        reads them there | 400/401/404
//   GET  /api/npm/package?name=&version= → a published version's manifest and files | 400/401/404/413/429/502
//   GET  /api/npm/package?name=&version=&patchHash=&patchRepoId=&patchCommit=&patchPath= → its files as a pnpm patch of a
//        repository the reader reads all of changes them, its path looked for where left out, as kept where all three are | 400/401/403/404/409/413/422/429/502
//   GET  /api/npm/versions?name= → its dist-tags, versions, when each was published and its first was, and whether a team lists its scope | 400/401/404/429/502
//   GET  /api/npm/download?name=&version= → its tarball | 400/401/404/413/429/502
//   GET  /api/npm/stats?name= → its downloads over the last year and its GitHub repository's figures | 400/401/404/429/502
//   GET  /api/npm/advisories?name= → its advisories across every published version, npm's and its repository's | 400/401/404/429/502
//   GET  /api/npm/tags?name=&version= → the tags pointing to its publish commit | 400/401/404/429/502
//   GET  /api/npm/socket?name=&version= → Socket's scores and alerts for a public version | 400/401/404/429/502
//   GET  /api/npm/provenance?name=&version= → npm's provenance for a public version | 400/401/404/429/502
//   GET  /api/npm/pretty?name=&version= → every one of its files that needs it pretty-printed, Brotli-encoded ndjson | 400/401/404/413/429/502/503
//   GET  /api/npm/pretty?name=&version=&otherVersion= → the files that changed between it and another version, both sides'
//        pretty-printed, Brotli-encoded ndjson | 400/401/404/413/429/502/503
//   GET  /api/npm/pretty?name=&version=&path=&hash= → one of its files pretty-printed, as a bundle's is, Brotli-encoded JSON | 400/401/404/409/413/422/429/502/503
//   GET  /api/npm/rename-diff?name=&version=&path=&hash=&otherVersion=&otherPath=&otherHash= → a JavaScript file diffed with
//        another version's, both pretty-printed, renamed names hidden, whitespace changes shown and hidden | 400/401/404/409/413/422/429/502/503/504
//   GET  /api/npm/rename-diff?name=&version=&otherVersion= → every pair of their JavaScript files the viewer diffs so,
//        Brotli-encoded ndjson | 400/401/404/413/429/502/503
//   GET  /api/npm/type-only?name=&version=&otherVersion=&runs= → the files that changed between two versions in types alone,
//        or with otherVersion (empty) of the version against no files, each added, as Review reads one with no base; and
//        with runs=1 those in types alone but for what runs, Brotli-encoded ndjson | 400/401/404/413/429/501/502/503
//   GET  /api/npm/delta?name=&version=&otherVersion= → the lines a version adds and removes against another, or `(empty)`, and
//        those of each file as Compare draws it with the fewest (`best`), and whether binary files changed
//        | 400/401/404/413/422/429/502/503/504
//   GET  /api/npm/risk?name=&version=&otherVersion= → what calls for a look at a version, as risk tells it, against another where given | 400/401/404/413/429/502
//   POST /api/auth/logout        → same-origin + CSRF, drops the session (and any view)
//   POST /api/auth/view-as       → admin opens a read-only view as another user | 400/401/403/404
//   DELETE /api/auth/view-as     → ends the view (the view's CSRF token)
import { mergeLinkGroups } from './link-reports.ts'
import { backfillFindingIds, reportEntries } from '@preventive/report'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { pipeline } from 'node:stream/promises'
import { setTimeout as delay } from 'node:timers/promises'
import { type KeptStore, REPOSITORY_READ_KEPT_MS, authoredCommitStore, branchTipStore, bundleValidationStore, codeHeadStore, codeTreeStore, commitPullStore, githubTagStore, historyChangeStore, historyPageStore, historySquashStore, historyTreeStore,
  issueListStore, lockfileReadStore,
  npmDeltaStore, npmPublishTimeStore, npmVersionDeltaStore, npmVersionStore, ownKeptPrunes, patchStore, privateVersionDeltaStore, pullDependencyStore, pullListStore, pulseWalkStore, repositoryReadStore,
  reviewBaselineStore, riskKeptStore, riskLineStore,
  scanReadStore, stasisDependencyStore, teamDependencyStore } from './npm-kept.ts'
import { plainObject } from './npm-manifest.ts'
import { type NpmDelta, countedDeltas, npmDelta, versionDeltaKey } from './npm-delta.ts'
import { ADVISORIES_TIMEOUT_MS, advisoriesTimeout, fetchBundleAdvisories, fetchKnownBundleAdvisories, fetchKnownRepositoryAdvisories, lazyGithubClient, versionsRepositories } from './bundle-advisories.ts'
import { knownListings } from './known-listings.ts'
import { auditCache, auditedKeys, lastListing } from './upstream-cache.ts'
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
import type { AdminTeam, BundleBuildConditions, BundleProvenance, BundleReuse, ManagedBundle, ManagedDb, ManagedSession, ReportRecord, SelectedRepo, StoredUser, TriageEventRow } from './db.ts'
import type { OriginGate } from '../server-common/origin.ts'
import { isRole, roleAtLeast } from '../common/managed/roles.ts'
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
import { normalizeTeamPath } from './repo-path.ts'
import { DEFAULT_MANAGED_SCAN_MODEL, MANAGED_SCAN_MODELS } from '../common/managed/scan-models.ts'
import { CONFIG_PATH, type ManagedSessionInfo, type ServerInfo } from '../common/server-info.ts'
import { bundleCommitHash } from '../common/bundle-commit.js'
import { collectRepos, fetchPublicRepository, installUrl, publicRepositoryName, repositoryInstallation } from './github-app.ts'
import { type TaggedRead, keepTaggedReadsIn } from './github-requests.ts'
import { SHA, timeOf } from './github-values.ts'
import { ORGANIZATION_AVATAR, isOrganizationLogin, teamOrganizations } from './team-icons.ts'
import { GithubApiError, upstreamGithub } from './github-errors.ts'
import { STASIS_CONFIG } from './stasis-config.ts'
import { createClient } from '@preventive/upstream/github.js'
import type { ConnectedRepo } from './github-app.ts'
import { canAddAnyPublicRepository, canAddRepositories, passesPublicRepositorySafeguard } from './repository-policy.ts'
import { RepositoryDiscovery } from './repository-discovery.ts'
import { RISK_KEPT_MS, type RepositoryRiskLine, SCAN_READ_KEPT_MS, type ScanProgress, repositoryRiskLines } from './repository-risk.ts'
import { keptRepositories } from './repository-risk-kept.ts'
import { type RiskStasisRead, lockfileOf, stasisConfigRow } from './repository-risk-read.ts'
import { isNpmLegacy, isYarnBerry } from './locked-packages.ts'
import { WORKFLOWS_DIR } from './repository-actions.ts'
import { githubActionsSource } from './github-actions.ts'
import { type KeptWalk, keptWalk } from './pulse-walk.ts'
import { type RepositoryEntry, createRepositoryBrowser, repositoryTreeFiles, scopedDirectory } from './repository-browser.ts'
import { type Lru, lru } from './lru.ts'
import { CALLBACK_PATH, LOGIN_PATH, OAuthError, buildLoginRedirect, cacheAvatar, ensureUserAccessToken, handleCallback } from './github-oauth.ts'
import { clearCookie, endSession, handOverSession, readSession, runRequestPresence, sessionIds } from './session.ts'
import { runTimed } from './request-timing.ts'
import { VIEW_AS_PATH, VIEW_ONLY_ERROR, clearViewCookie, endViewSession, runViewing, startViewSession, viewToken } from './view-as.ts'
import type { ActivityContext, ActivityInput } from './activity.ts'
import { acceptsReportMetadata } from './report-response.ts'
import { TeamReportsError, type TeamResponsePart, loadTeamAnnotations, loadTeamReportsResponse, recheckTeam, teamFindingIds, teamResponsePart, teamSnapshot, teamSourcePaths, teamWorkspaceFindingIds } from './team-reports.ts'
import { FINDING_CATALOG_PAGE_BYTES, FINDING_CATALOG_PAGE_COUNT, MAX_REPORT_QUERY_BYTES, MAX_REPORT_QUERY_COUNT } from './report-query.ts'
import { lookupFixes, storedFixUrls, workspaceFixUrls } from './github-pulls.ts'
import { teamProgress } from './team-progress.ts'
import { lookupIssueLinks } from './github-issue-links.ts'
import { visibleManagedIssues } from './managed-issues.ts'
import { IssueError, MAX_ISSUE_BODY_BYTES, createGithubIssue, parseIssueContext, prepareGithubIssue } from './github-issues.ts'
import { ISSUE_LOGIN_PATH, isIssueOAuthCallback, issueLoginRedirect, issueOAuthCallback } from './github-issue-oauth.ts'
import { LINK_LOGIN_PATH, isLinkOAuthCallback, linkLoginRedirect, linkOAuthCallback } from './github-link-oauth.ts'
import type { ProfileChoice } from './github-links.ts'
import { withAppUsers, withLineUsers } from './github-users.ts'
import { isBlobId } from './object-storage.ts'
import { attachmentDisposition, openLines, sendJson, sendLines, writeResponse, writeResponseParts } from './http-response.ts'
import { triageWireEntry } from './triage-response.ts'
import { handlePublicWorkspace } from './public-workspace.ts'
import { serveUserTeamFeed } from './team-feed.ts'
import { teamAppKey, teamAppStates, withWorkspaceSummary } from './team-app.ts'
import { hashToken, randomToken, safeEqual } from './crypto.ts'
import { canDeleteComment, parseCommentBody } from '../common/managed/comments.ts'
import { ManagedMutationError, reportReferenceSnapshot } from './management.ts'
import { confirmedDefaultOffered, readConfirmedOffered, withConfirmedOffered } from './report-opening.ts'
import { BundleBuildError, buildRepositoryBundle, buildRepositoryLockfile, parseBundleBuild, withBundleBuildLease } from './bundle-build.ts'
import { NpmPackageError, type NpmReader, type NpmVersionDocument, type NpmVersionStore, canReadPrivateNpm, npmExecutablePaths, npmFileRows, npmListedVersions, npmPublishTime, npmScopesCount, npmTarballFilename, readNpmPackument, readNpmVersion, readNpmVersions, readTogether } from './npm-packages.ts'
import { loadNpmFiles, loadNpmPackageBody, loadNpmTarball } from './npm-loads.ts'
import { type ReadPatch, type RequestedPatch, foundPatch, keptPatch, patchedFiles, readPatch, requestedPatch, withPatchFiles } from './npm-patch.ts'
import { type RepositoryCodeKept, loadRepositoryCodeBody, repositoryCodeFits, repositoryCodeKept } from './repository-code.ts'
import { type ChangesStore, type CommitChanges, type CommitTree, TREES_READ, changesAsked, changesWithin, directoryFiles, repositoryChanges, repositoryTree } from './repository-changes.ts'
import { COAUTHORS_READ, coauthorsOf } from './commit-coauthors.ts'
import { type AllHeads, type HistoryCommit, type HistoryPages, MAX_HISTORY_PAGE, historyFrom, historyStarts, openPullHeads,
  repositoryAllHeads, repositoryAllHistory, repositoryHistory, repositoryRefTips } from './repository-history.ts'
import { type KnownMerges, type SquashedPull, type Squashes, squashedPulls } from './repository-squashes.ts'
import { AGENTS_READ_VERSION, type AuthoredCommit, type BranchTip, type BranchTips, COMMITS_CURSOR, type CommitPulls, repositoryAgents } from './repository-agents.ts'
import { DEPENDENCIES_LABEL, ISSUES_CURSOR, ISSUES_READ_VERSION, OPEN_PULLS_READ, OPEN_PULLS_SIZES, repositoryIssues, repositoryItem, repositoryLabel, repositoryOpenPulls } from './repository-issues.ts'
import { repositoryPull } from './repository-pull.ts'
import { type DirectoryDependencies, type GithubAsked, type ListedLockfile, type LockfileRead, type LockfileStore, MAX_LOCKED, PULL_DEPENDENCIES_READ, type PullCommits,
  type PullDependencies,
  type PullDependencyStore, type PullRefs, lockfileFormat, pullDependenciesAt, pullKey, pullRefs } from './pull-dependencies.ts'
import { eachOf, inTurns } from './queue.ts'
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
import { STAMP_READ, repositoryStamp } from './repository-stamp.ts'
import { ISSUES_LIST_READ_VERSION, type IssueList, type Listed, PULLS_READ_VERSION, type PullList, pullsReadTo, readIssues, readPulls } from './repository-pulls.ts'
import { AGENT_MARKS_READ } from './app-agents.ts'
import { releaseCommits } from './release-commits.ts'
import { bundleFileMeta, computeBundleDiff } from '../common/bundle-compare-diff.js'
import type { DependencyReview, ReviewChange, ReviewContext, ReviewInput, ReviewedTarballs } from './dependency-reviews.ts'
import { MAX_PUBLISHED_REVIEWS, allowedReviewVerdicts, isReviewableFile, npmReviewVerdictLimit, npmTakenDown } from '../common/dependency-reviews.js'
import { type NpmAdvisoryOptions, npmAdvisories, npmCommitTags, npmDownloads, npmGithubStats, npmKnown, npmLatestRepo, npmSocketReport } from './npm-insights.ts'
import { npmProvenance } from './npm-provenance.ts'
import { npmReadyScanDownload, npmReadyScanDownloads, npmRisk, npmRiskMalware, npmRiskRemoved } from './npm-risk.ts'
import { NpmRiskError } from '../risk/index.js'
import { type ComparedSide, type PrettyCache, PrettyError, type PrettyRequest, compared, prettyRequest, prettyText } from './pretty-print.ts'
import { npmCopies } from './pretty-copies.ts'
import { renameDiffOf, renameDiffRequest, renamedPairs } from './rename-diff.ts'
import { runsAsked, typeOnlyFiles } from './type-only.ts'
import { comparisonBody, emptySide, npmComparedSide, patchedVersionBody } from './comparison.ts'
import { isNpmPackageName, isNpmPackageSpec, isPatchHash, npmPackageScope } from '../common/managed/npm-packages.js'

const SESSION_PATH = '/api/auth/session'
const PROFILE_PATH = '/api/auth/profile'
const AVATAR_PREFIX = '/api/avatar/'
const LOGOUT_PATH = '/api/auth/logout'
const ADMIN_USERS_PATH = '/api/admin/users'
const ADMIN_HISTORY_PATH = '/api/admin/history'
const ADMIN_SCAN_MODELS_PATH = '/api/admin/scan/models'
const SET_ROLE_PATH = '/api/admin/set-role'
const ADMIN_REPOS_PATH = '/api/admin/repositories'
const BROWSABLE_REPOS_PATH = '/api/admin/repositories/browsable'
const REPO_REFS_PATH = '/api/admin/repositories/refs'
const REPO_CONTENTS_PATH = '/api/admin/repositories/contents'
const REPO_CODE_PATH = '/api/admin/repositories/code'
const REPO_HISTORY_PATH = '/api/admin/repositories/history'
const REPO_CHANGES_PATH = '/api/admin/repositories/changes'
const REPO_TREE_PATH = '/api/admin/repositories/tree'
const REPO_ISSUES_PATH = '/api/admin/repositories/issues'
const REPO_AGENTS_PATH = '/api/admin/repositories/agents'
const REPO_ITEM_PATH = '/api/admin/repositories/item'
const REPO_PULL_PATH = '/api/admin/repositories/pull'
const REPO_PULL_DEPENDENCIES_PATH = '/api/admin/repositories/pull-dependencies'
const REPO_BRANCH_DEPENDENCIES_PATH = '/api/admin/repositories/branch-dependencies'
const REPO_LOCKFILES_PATH = '/api/admin/repositories/lockfiles'
const REPO_PULSE_PATH = '/api/admin/repositories/pulse'
const REPO_PULSE_ITEMS_PATH = '/api/admin/repositories/pulse/items'
const SELECT_REPO_PATH = '/api/admin/repositories/select'
const REPO_DEPENDENCY_REVIEW_PATH = '/api/admin/repositories/dependency-review'
const ADD_PUBLIC_REPO_PATH = '/api/admin/repositories/add-public'
const CONNECT_REPO_APP_PATH = '/api/admin/repositories/connect-app'
const REPO_IMPACT_PATH = '/api/admin/repositories/impact'
const REMOVE_REPO_PATH = '/api/admin/repositories/remove'
const REPO_RISK_PATH = '/api/admin/repositories/risk'
const REPO_RISK_STASIS_PATH = '/api/admin/repositories/risk/stasis'
const REPO_RISK_LOCKFILE_PATH = '/api/admin/repositories/risk/lockfile'
const ADMIN_REPORTS_PATH = '/api/admin/reports'
const REPORT_SET_REPO_PATH = '/api/admin/reports/set-repo'
const REPORT_SET_VISIBLE_PATH = '/api/admin/reports/set-visible'
const REPORT_SET_OPENING_PATH = '/api/admin/reports/set-opening'
const REPORT_PREFIX = '/api/admin/reports/'
const ADMIN_BUNDLES_PATH = '/api/admin/bundles'
const BUNDLE_CREATE_PATH = '/api/admin/bundles/create'
const BUNDLE_SET_REPO_PATH = '/api/admin/bundles/set-repo'
const BUNDLE_SET_VISIBLE_PATH = '/api/admin/bundles/set-visible'
const BUNDLE_PREFIX = '/api/admin/bundles/'
const MY_TEAMS_PATH = '/api/teams'
const MY_TEAM_PROGRESS_PATH = '/api/teams/progress'
const MY_REPORT_PREFIX = '/api/reports/'
const REPORT_QUERY_PATH = '/api/reports/query'
const MY_REPORT_TRIAGE_SUFFIX = '/triage'
const MY_REPORT_TRIAGE_HISTORY_SUFFIX = '/triage/history'
const ADMIN_TEAMS_PATH = '/api/admin/teams'
const TEAM_DELETE_PATH = '/api/admin/teams/delete'
const TEAM_RENAME_PATH = '/api/admin/teams/rename'
const TEAM_SET_HIDDEN_PATH = '/api/admin/teams/set-hidden'
const TEAM_SET_REPO_PATH = '/api/admin/teams/set-repo'
const TEAM_REMOVE_REPO_PATH = '/api/admin/teams/remove-repo'
const TEAM_SET_MEMBER_PATH = '/api/admin/teams/set-member'
const TEAM_REMOVE_MEMBER_PATH = '/api/admin/teams/remove-member'
const TEAM_SET_NPM_SCOPES_PATH = '/api/admin/teams/set-npm-scopes'
const TEAM_ICONS_PATH = '/api/admin/teams/icons'
const TEAM_SET_ICON_PATH = '/api/admin/teams/set-icon'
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
const NPM_DELTAS_PATH = '/api/npm/deltas'
// What risk's errors (risk/npm/registry.js NpmRiskError) are answered as: npm
// having no such package or version, a tarball unpacking past risk's bounds,
// or one installers would install other than one set of files from, as the
// viewer refuses it (npm-packages.ts readNpmTar); npm failing otherwise a 502.
const NPM_RISK_STATUS: Partial<Record<string, number>> = { 'package-not-found': 404, 'version-not-found': 404, 'package-too-large': 413, 'tarball-conflict': 422 }
// A risk failure answered with its code alone, as risk's status for it (NPM_RISK_STATUS, else 502), its cause
// logged where it is the server's or npm's, not the reader's (a 5xx), for the logs to say why.
function riskRefusal(err: NpmRiskError): Refusal {
  const status = NPM_RISK_STATUS[err.code] ?? 502
  if (status >= 500) console.error(`managed: npm risk failed (${err.code}):`, err.message)
  return refusal(status, err.code)
}
const NPM_PATHS = new Set([NPM_PACKAGE_PATH, NPM_VERSIONS_PATH, NPM_DOWNLOAD_PATH, NPM_STATS_PATH, NPM_ADVISORIES_PATH, NPM_TAGS_PATH, NPM_SOCKET_PATH, NPM_PROVENANCE_PATH, NPM_PRETTY_PATH,
  NPM_RENAME_DIFF_PATH, NPM_TYPE_ONLY_PATH, NPM_RISK_PATH, NPM_COMPARISON_PATH, NPM_DELTA_PATH])
// How long an npm response may go unread before its connection is dropped.
const NPM_RESPONSE_IDLE_MS = 60_000
// `res`'s connection dropped once the response goes NPM_RESPONSE_IDLE_MS unread.
function dropIdle(res: ServerResponse): void { res.setTimeout(NPM_RESPONSE_IDLE_MS, () => res.destroy()) }
const MAX_TEAM_NAME = 100
// Managed data routes, and with them the authentication routes, which an
// admin's view as another user covers. Other paths fall through to a combined
// e2e server, whose own authentication a view never touches.
const MANAGED_DATA_PREFIXES = ['/api/admin', '/api/reports', '/api/bundles', '/api/teams', '/api/avatar', '/api/github', '/api/npm']
const VIEW_PREFIXES = [...MANAGED_DATA_PREFIXES, '/api/auth', '/api/oauth']
const underPrefix = (path: string, prefixes: readonly string[]) => prefixes.some(prefix => path === prefix || path.startsWith(prefix + '/'))

// GET /api/teams/progress: the landing's counts of the user's teams.
async function handleTeamProgress(res: ServerResponse, deps: ManagedHttpDeps, session: ManagedSession): Promise<void> {
  const snapshot = await deps.db.getUserTeamFeedSnapshot(session.id, Date.now())
  if (!snapshot) { sendJson(res, 401, { error: 'unauthenticated' }); return }
  // A team of no reports has no findings to count.
  const teamIds = snapshot.teams.filter(team => team.reports.length > 0).map(team => team.id)
  sendJson(res, 200, await teamProgress(deps.db, deps.reportStore, session.id, teamIds))
}

async function handleWorkspaceFixes(res: ServerResponse, deps: ManagedHttpDeps, cookie: string | undefined, teamId: string, reportId: string | null): Promise<void> {
  const s = await readWorkspaceSession(res, deps, cookie, { handed: true })
  if (!s) return
  const snapshot = await teamSnapshot(deps.db, s.session.id, teamId, reportId)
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
  if (await readWorkspaceSession(res, deps, cookie) == null) return
  await recheckTeam(deps.db, s.session.id, snapshot)
  if (JSON.stringify(currentUrls) !== JSON.stringify(manualUrls)
    || (result.updates.length > 0 && !await deps.db.applyManagedIssueFixes(s.session.id, snapshot, result.updates))) {
    sendJson(res, 404, { error: 'workspace-changed' }); return
  }
  sendJson(res, 200, { fixes: result.fixes })
}

async function handleWorkspaceIssue(req: IncomingMessage, res: ServerResponse, deps: ManagedHttpDeps,
  cookie: string | undefined, teamId: string, query: URLSearchParams): Promise<void> {
  if (req.method !== 'GET' && req.method !== 'POST') { send405(res, 'GET, POST'); return }
  const s = req.method === 'GET' ? await readWorkspaceSession(res, deps, cookie, { handed: true }) : await checkMutation(req, res, deps, cookie, { handed: true })
  if (!s) return
  if (!roleAtLeast(s.user.role, 'view')) { sendJson(res, 403, { error: 'forbidden' }); return }
  let body: unknown = Object.fromEntries(query)
  if (req.method === 'POST') {
    try { body = await readJsonBody(req, MAX_ISSUE_BODY_BYTES) }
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
async function handleHistory(res: ServerResponse, deps: ManagedHttpDeps, cookie: string | undefined, query: URLSearchParams): Promise<void> {
  const s = await readManageSession(res, deps, cookie, { handed: true })
  if (s == null) return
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
  uploadStore?: BlobStore
  originGate: OriginGate
  isShuttingDown: () => boolean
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

// A redirect, never kept, setting `setCookie`.
function sendRedirect(res: ServerResponse, location: string, setCookie: string | string[]): void {
  res.writeHead(302, { location, 'set-cookie': setCookie, 'cache-control': 'no-store' })
  res.end()
}

function firstHeader(v: string | string[] | undefined): string | null {
  if (typeof v === 'string') return v
  if (Array.isArray(v) && v.length > 0) return v[0] ?? null
  return null
}

// A user's avatar, drawn on every tile, comment and review by them: kept by
// the browser five minutes, then shown as kept for a day while the browser
// asks again behind it, its image named by its ETag, so that an unchanged one
// answers with none (304). One changed on another's profile shows within
// minutes; a user's own change, at once, as their page asks for it again
// (ui/view/github-users.js refreshAvatar).
const USER_AVATAR_CACHE = 'private, max-age=300, stale-while-revalidate=86400'

// `key` is the image chosen for `id`; one not cached falls back to `id`'s own.
async function serveAvatar(req: IncomingMessage, res: ServerResponse, avatarStore: AvatarStore, id: string, key: string, cacheControl = USER_AVATAR_CACHE): Promise<void> {
  sendAvatar(req, res, await avatarStore.get(key) ?? (key === id ? null : await avatarStore.get(id)), cacheControl)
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

// The avatars `/api/avatar/app-<id>` and `/api/avatar/user-<id>` serve, these
// alone: those the app draws agents by (GITHUB_AGENTS), on the Agents tab and
// wherever their work shows. Each is fetched from GitHub once and kept
// (githubAvatarKey).
const AGENT_AVATARS: ReadonlySet<string> = new Set(Object.values(GITHUB_AGENTS).flatMap(agent => 'avatar' in agent ? [agent.avatar] : []))
const AGENT_AVATAR = /^(app|user)-([1-9]\d{0,11})$/u
// An agent's mark is a public GitHub image that never changes with anyone's
// profile, drawn on every tile and comment by it: kept by the browser a day,
// for it alone.
const AGENT_AVATAR_CACHE = 'private, max-age=86400'

// Keep the avatar GitHub serves of account `id` now, replacing what was
// kept; a failure is told the operator, never thrown.
function keepGithubAvatar(avatarStore: AvatarStore, kind: GithubAvatar, id: number | string): Promise<void> {
  return cacheAvatar(avatarStore, githubAvatarKey(kind, id), githubAvatarUrl(kind, id), globalThis.fetch)
    .catch((err) => { console.warn(`managed: ${kind} ${id} avatar caching failed:`, err) })
}

// Account `id`'s avatar, as kept, else fetched from GitHub and kept then.
async function serveGithubAvatar(req: IncomingMessage, res: ServerResponse, avatarStore: AvatarStore, kind: GithubAvatar, id: number | string, cacheControl: string): Promise<void> {
  const key = githubAvatarKey(kind, id)
  sendAvatar(req, res, await avatarStore.get(key) ?? await keepGithubAvatar(avatarStore, kind, id).then(() => avatarStore.get(key)), cacheControl)
}

// What the generic path serves: a user's id, or a linked account's, each a v4
// UUID (randomUUID); never a GitHub account's kept avatar, served by its own
// path alone, an organization's to those whose team shows it.
const USER_AVATAR = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u

const MAX_JSON_BODY_BYTES = 4096

// Buffer the request body, aborting (and throwing 'too-large') once it exceeds
// `maxBytes` — bounds memory on the JSON mutations (small) and the report
// upload (config.maxReportBytes) alike.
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

// A file upload's content, opening a body the browser sealed to this session
// (common/managed/upload-seal.ts). Link reports are never sent in parts; the
// parts of one sent in them are deleted behind its answer. Null, answered,
// where it can't be read: 413 past its size, else 400.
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

// GET /api/admin/uploads/key — the session's upload public key, created on
// first use. Only this session's server-side private key opens what is sealed to it.
async function handleUploadKey(req: IncomingMessage, res: ServerResponse, deps: ManagedHttpDeps, cookie: string | undefined): Promise<void> {
  if (req.method !== 'GET') { send405(res, 'GET'); return }
  const s = await readManageSession(res, deps, cookie, { handed: true })
  if (!s) return
  const key = s.session.uploadKey ?? await deps.db.ensureSessionUploadKey(s.session.id, newUploadKey())
  if (!key) { sendJson(res, 401, { error: 'unauthenticated' }); return }
  sendJson(res, 200, { key: uploadPublicKey(key) })
}

async function handleUploadPart(req: IncomingMessage, res: ServerResponse, deps: ManagedHttpDeps, cookie: string | undefined, path: string) {
  const cancel = req.method === 'DELETE'
  if (req.method !== 'POST' && !cancel) { send405(res, 'POST, DELETE'); return }
  const s = await manageMutation(req, res, deps, cookie, { handed: true })
  if (!s) return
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
  if (await manageMutation(req, res, deps, cookie) == null) return
  await putUploadPart(deps.uploadStore, s.session.id, kind, id, index, bytes)
  sendJson(res, 200, { ok: true })
}

// `maxBytes` overrides the small default for the one endpoint whose JSON body
// legitimately grows (triage entry batches).
async function readJsonBody(req: IncomingMessage, maxBytes = MAX_JSON_BODY_BYTES): Promise<unknown> {
  const buf = await readBodyBytes(req, maxBytes)
  return JSON.parse(buf.toString('utf8') || 'null')
}

// A mutation's JSON body (readJsonBody), for the fields it names to be read:
// none of one that is no object (null, `false`, `0`, `""`, an array), which
// is answered as one naming none. Null, answered 400, where it can't be read.
async function readBodyFields(req: IncomingMessage, res: ServerResponse, maxBytes?: number): Promise<Record<string, unknown> | null> {
  let body: unknown
  try { body = await readJsonBody(req, maxBytes) } catch { sendJson(res, 400, { error: 'bad-body' }); return null }
  return plainObject(body) ? body : {}
}

// A JSON body (readJsonBody) that is an object; null, answered 400, where it
// is none.
async function readBodyObject(req: IncomingMessage, res: ServerResponse, maxBytes?: number): Promise<Record<string, unknown> | null> {
  const body = await readJsonBody(req, maxBytes).catch(() => null)
  if (plainObject(body)) return body
  sendJson(res, 400, { error: 'bad-body' })
  return null
}

// The router enforces same-origin for every request. A mutation also needs an
// authenticated session whose CSRF token matches the X-CSRF-Token header.
// Returns the session, or null after having already sent the 401/403. An
// admin's view as another user writes nothing; `view` admits only the
// endpoints that end it.
async function checkMutation(req: IncomingMessage, res: ServerResponse, deps: ManagedHttpDeps, cookie: string | undefined, { view = false, handed = false } = {}): Promise<{ session: ManagedSession; user: StoredUser } | null> {
  const s = await readSession(deps.config, deps.db, cookie, Date.now(), { handed })
  if (s == null) { sendJson(res, 401, { error: 'unauthenticated' }); return null }
  const csrf = firstHeader(req.headers['x-csrf-token'])
  if (csrf == null) { sendJson(res, 403, { error: 'csrf-missing' }); return null }
  if (!safeEqual(csrf, s.session.csrfToken)) { sendJson(res, 403, { error: 'csrf-mismatch' }); return null }
  if (s.session.viewer && !view) { sendViewOnly(res); return null }
  return s
}

function sendViewOnly(res: ServerResponse): void {
  sendJson(res, 403, { error: VIEW_ONLY_ERROR })
}

// Reads stay available while an admin views as another user. Everything else
// is refused before dispatch, except ending the view or signing out, and the
// batch report preview, a POST without effects. Issue authorization would
// grant GitHub access on the viewed user's behalf, and linking an account
// would link it to the viewed user.
function viewAllows(method: string, path: string): boolean {
  if (method === 'GET' || method === 'HEAD') return path !== ISSUE_LOGIN_PATH && path !== LINK_LOGIN_PATH
  return (method === 'DELETE' && path === VIEW_AS_PATH) || (method === 'POST' && (path === LOGOUT_PATH || path === REPORT_QUERY_PATH || TEAM_REVIEW_CHANGES.test(path)))
}
// Where a team's Dependencies tab asks which versions' reviews changed (handleTeamReviewChanges).
const TEAM_REVIEW_CHANGES = /^\/api\/teams\/([^/]+)\/dependency-reviews\/changed$/u

// POST /api/auth/logout — drop the session (same-origin + CSRF), which also
// ends a view opened from it.
async function handleLogout(req: IncomingMessage, res: ServerResponse, deps: ManagedHttpDeps, cookie: string | undefined): Promise<void> {
  if ((req.method ?? 'GET') !== 'POST') { send405(res, 'POST'); return }
  const s = await checkMutation(req, res, deps, cookie, { view: true })
  if (s == null) return
  await endSession(deps.config, deps.db, cookie)
  const cleared = clearCookie(deps.config.sessionCookieName, deps.config.cookieSecure)
  res.writeHead(204, { 'set-cookie': s.session.viewer ? [cleared, clearViewCookie(deps.config)] : cleared, 'cache-control': 'no-store' })
  res.end()
}

// POST /api/auth/view-as — an admin opens a read-only view as another user
// (body { userId }); DELETE ends it. Viewing as oneself is refused.
async function handleViewAs(req: IncomingMessage, res: ServerResponse, deps: ManagedHttpDeps, cookie: string | undefined): Promise<void> {
  const method = req.method ?? 'GET'
  if (method === 'DELETE') {
    if (await checkMutation(req, res, deps, cookie, { view: true }) == null) return
    await endViewSession(deps.config, deps.db, cookie)
    res.writeHead(204, { 'set-cookie': clearViewCookie(deps.config), 'cache-control': 'no-store' })
    res.end(); return
  }
  if (method !== 'POST') { send405(res, 'POST, DELETE'); return }
  const s = await adminMutation(req, res, deps, cookie)
  if (s == null) return
  const body = await readBodyFields(req, res)
  if (!body) return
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

// GET /api/auth/profile — the user's profile (github-links.ts). POST chooses
// the accounts their displayed name and avatar come from. Workspace access is
// required: the accounts a user links are reserved for them.
async function handleProfile(req: IncomingMessage, res: ServerResponse, deps: ManagedHttpDeps, cookie: string | undefined): Promise<void> {
  const method = req.method ?? 'GET'
  if (method === 'GET') {
    const s = await readWorkspaceSession(res, deps, cookie)
    if (s) await sendProfile(res, deps, s.user.id)
    return
  }
  if (method !== 'POST') { send405(res, 'GET, POST'); return }
  const s = await profileMutation(req, res, deps, cookie)
  if (s == null) return
  const body = await readBodyFields(req, res)
  if (!body) return
  const choice = parseProfileChoice(body)
  if (choice == null) { sendJson(res, 400, { error: 'bad-request' }); return }
  await deps.db.setProfileChoice(s.session.id, choice, Date.now())
  await sendProfile(res, deps, s.user.id)
}

// DELETE /api/auth/profile/accounts/<id> — unlink one of the user's linked
// GitHub accounts, which may then sign in or register again.
async function handleUnlinkAccount(req: IncomingMessage, res: ServerResponse, deps: ManagedHttpDeps, cookie: string | undefined, id: string): Promise<void> {
  if ((req.method ?? 'GET') !== 'DELETE') { send405(res, 'DELETE'); return }
  const s = await profileMutation(req, res, deps, cookie)
  if (s == null) return
  const link = await deps.db.unlinkGithubAccount(s.session.id, id, Date.now())
  if (link == null) { sendJson(res, 404, { error: 'no-account' }); return }
  await deps.avatarStore.delete(link.id).catch((err) => { console.warn('managed: linked avatar removal failed:', err) })
  await activity(deps, s.user, 'access', `unlinked GitHub account @${link.login}`)
  await sendProfile(res, deps, s.user.id)
}

async function profileMutation(req: IncomingMessage, res: ServerResponse, deps: ManagedHttpDeps, cookie: string | undefined): Promise<{ session: ManagedSession; user: StoredUser } | null> {
  const s = await checkMutation(req, res, deps, cookie)
  if (s != null && !roleAtLeast(s.user.role, 'view')) { sendJson(res, 403, { error: 'forbidden' }); return null }
  return s
}

async function sendProfile(res: ServerResponse, deps: ManagedHttpDeps, userId: string): Promise<void> {
  const profile = await deps.db.getProfile(userId)
  if (profile == null) { sendJson(res, 401, { error: 'unauthenticated' }); return }
  sendJson(res, 200, { profile })
}

// { name?, avatar? }, each a linked account's id or null; at least one.
function parseProfileChoice(body: unknown): ProfileChoice | null {
  if (!plainObject(body)) return null
  const choice: ProfileChoice = {}
  for (const key of ['name', 'avatar'] as const) {
    if (!Object.hasOwn(body, key)) continue
    const value = body[key]
    if (value !== null && (typeof value !== 'string' || !isBlobId(value))) return null
    choice[key] = value
  }
  return Object.keys(choice).length > 0 ? choice : null
}

// POST /api/admin/set-role — an admin sets ANOTHER user's role. Admin-only, and
// refused for the caller's own id so an admin can't drop their own admin (keeps
// at least one admin).
async function handleSetRole(req: IncomingMessage, res: ServerResponse, deps: ManagedHttpDeps, cookie: string | undefined): Promise<void> {
  if ((req.method ?? 'GET') !== 'POST') { send405(res, 'POST'); return }
  const s = await adminMutation(req, res, deps, cookie, { handed: true })
  if (s == null) return
  const body = await readBodyFields(req, res)
  if (!body) return
  const { userId, role } = body
  if (typeof userId !== 'string' || !isRole(role)) { sendJson(res, 400, { error: 'bad-request' }); return }
  if (userId === s.user.id) { sendJson(res, 403, { error: 'cannot-change-own-role' }); return }
  const target = await deps.db.getUser(userId)
  // A caller can hold the body open while their admin access is revoked.
  if (await readAdminSession(res, deps, cookie) == null) return
  const ok = await deps.db.setUserRole(userId, role)
  if (!ok) { sendJson(res, 404, { error: 'not-found' }); return }
  if (target?.role !== role) await activity(deps, s.user, 'access', `changed ${target?.login ?? userId}'s role to ${role}`)
  sendJson(res, 200, { ok: true })
}

// admin OR manage — the roles allowed into the management pages (repositories,
// reports), matching the sidebar account-menu gate. Sends 403 + returns false
// otherwise.
function requireManageRole(res: ServerResponse, user: StoredUser): boolean {
  if (user.role === 'admin' || user.role === 'manage') return true
  sendJson(res, 403, { error: 'forbidden' })
  return false
}

// A read endpoint open to admin|manage: resolve the session (401 if absent),
// then gate on the role (403). Returns the session, or null after the response
// was already sent. No CSRF — reads aren't mutations (cf. /api/admin/users).
async function readManageSession(res: ServerResponse, deps: ManagedHttpDeps, cookie: string | undefined, { handed = false } = {}): Promise<{ session: ManagedSession; user: StoredUser } | null> {
  const s = await readSession(deps.config, deps.db, cookie, Date.now(), { handed })
  if (s == null) { sendJson(res, 401, { error: 'unauthenticated' }); return null }
  if (!requireManageRole(res, s.user)) return null
  return s
}

async function readAdminSession(res: ServerResponse, deps: ManagedHttpDeps, cookie: string | undefined, { handed = false } = {}): Promise<{ session: ManagedSession; user: StoredUser } | null> {
  const s = await readSession(deps.config, deps.db, cookie, Date.now(), { handed })
  if (s == null) { sendJson(res, 401, { error: 'unauthenticated' }); return null }
  if (s.user.role !== 'admin') { sendJson(res, 403, { error: 'forbidden' }); return null }
  return s
}

async function readWorkspaceSession(res: ServerResponse, deps: ManagedHttpDeps, cookie: string | undefined, { handed = false } = {}): Promise<{ session: ManagedSession; user: StoredUser } | null> {
  const s = await readSession(deps.config, deps.db, cookie, Date.now(), { handed })
  if (s == null) { sendJson(res, 401, { error: 'unauthenticated' }); return null }
  if (!roleAtLeast(s.user.role, 'view')) { sendJson(res, 403, { error: 'forbidden' }); return null }
  return s
}

// Who am I? While an admin views as another user, that user, plus the admin
// as `viewer`. A view that has ended (with the admin's session or role, or the
// viewed account) is cleared, returning to the own session. Null signed out.
// `dependencyReview` where they publish dependency reviews to some team.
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

// GET /api/admin/scan/models — the server's canonical scan model ids and effort
// levels. Names are intentionally absent; the client derives them from ids.
async function handleListModels(res: ServerResponse, deps: ManagedHttpDeps, cookie: string | undefined): Promise<void> {
  const s = await readManageSession(res, deps, cookie, { handed: true })
  if (s == null) return
  sendJson(res, 200, { models: MANAGED_SCAN_MODELS, defaultModel: DEFAULT_MANAGED_SCAN_MODEL })
}

// A repository GitHub lists, as the repository list shows it: `selected`
// where it is among those connected.
const listedRepository = (repo: ConnectedRepo, selected: ReadonlySet<number>) => ({
  id: repo.id, fullName: repo.fullName, private: repo.private, visibility: repo.visibility, htmlUrl: repo.htmlUrl,
  installed: repo.installationId != null, selected: selected.has(repo.id),
})

// GET /api/admin/repositories — the connected repositories by default. The
// potentially large GitHub discovery lists are opt-in (`scope=installed` or
// `scope=public`). Return the complete catalogue for local search and organization
// filtering. Admin-only. No CSRF.
async function handleListRepositories(req: IncomingMessage, res: ServerResponse, deps: ManagedHttpDeps, cookie: string | undefined, discovery: RepositoryDiscovery): Promise<void> {
  if ((req.method ?? 'GET') !== 'GET') { send405(res, 'GET'); return }
  const s = await readAdminSession(res, deps, cookie, { handed: true })
  if (s == null) return
  const url = new URL(req.url ?? '/', 'http://localhost')
  // Keep the original unparameterized response shape for older clients. The
  // admin UI always sends an explicit scope, which opts into the connected-first
  // discovery flow below.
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
    // The teams each repository is in, whole or by a directory, by name and
    // with their icons, as the sidebar shows them: but a hidden one, which grants nothing.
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

// The select half of the toggle: re-list the caller's reachable repos to VERIFY
// access (never trust a client-supplied id) and capture the server-derived read
// context (installation id, default branch). A PRIVATE repo with no installation
// can't be read server-side → 409. Stores via selectRepo (upsert).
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
  if (await readAdminSession(res, deps, cookie) == null) return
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
async function handleAddPublicRepository(req: IncomingMessage, res: ServerResponse, deps: ManagedHttpDeps, cookie: string | undefined): Promise<void> {
  if ((req.method ?? 'GET') !== 'POST') { send405(res, 'POST'); return }
  const s = await adminMutation(req, res, deps, cookie, { handed: true })
  if (s == null) return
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
  if (await readAdminSession(res, deps, cookie) == null) return
  // Only public access was verified. Keep its null installation context rather
  // than restoring a stored App installation that may no longer cover this repo.
  await connectRepository(res, deps, s.user, repo)
}

// Associate an existing connection with this App without changing its active
// state, ownership, team grants, or stored data. GitHub grants remain separate
// from the per-user checks required for browsing source.
async function handleConnectRepositoryApp(req: IncomingMessage, res: ServerResponse, deps: ManagedHttpDeps, cookie: string | undefined): Promise<void> {
  if ((req.method ?? 'GET') !== 'POST') { send405(res, 'POST'); return }
  const s = await adminMutation(req, res, deps, cookie, { handed: true })
  if (s == null) return
  const body = await readBodyFields(req, res)
  if (!body) return
  const { repoId } = body
  if (typeof repoId !== 'number' || !Number.isSafeInteger(repoId) || repoId <= 0) { sendJson(res, 400, { error: 'bad-request' }); return }
  const repo = (await deps.db.listAllRepos()).find(row => row.repoId === repoId)
  if (repo == null) { sendJson(res, 404, { error: 'repo-not-connected' }); return }
  if (repo.installationId != null) { sendJson(res, 200, { connected: true }); return }
  let installationId
  try { installationId = await repositoryInstallation(deps.config, repo.repoId, repo.fullName) } catch (err) {
    if (!(err instanceof GithubApiError)) throw err
    // These credentials belong to the server App, not the user's session.
    sendJson(res, err.status === 401 ? 502 : err.status, { error: err.message }); return
  }
  if (await readAdminSession(res, deps, cookie) == null) return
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

// POST /api/admin/repositories/select — an admin toggles whether a repo is
// active in the operate-on set. Mutation: same-origin + CSRF. Body { repoId,
// selected }. selected:true verifies + records the read context; selected:false
// deactivates the row while retaining its reports, bundles, and metadata, but
// for the code the code viewer kept of it, which no one reads meanwhile
// (removeKeptCode).
async function handleSelectRepository(req: IncomingMessage, res: ServerResponse, deps: ManagedHttpDeps, cookie: string | undefined): Promise<void> {
  if ((req.method ?? 'GET') !== 'POST') { send405(res, 'POST'); return }
  const s = await adminMutation(req, res, deps, cookie, { handed: true })
  if (s == null) return
  const body = await readBodyFields(req, res)
  if (!body) return
  const { repoId, selected } = body
  if (typeof repoId !== 'number' || !Number.isSafeInteger(repoId) || typeof selected !== 'boolean') {
    sendJson(res, 400, { error: 'bad-request' }); return
  }
  if (!selected) {
    const repo = (await deps.db.listSelectedRepos()).find(row => row.repoId === repoId)
    if (await readAdminSession(res, deps, cookie) == null) return
    await deps.db.deactivateRepo(repoId)
    await removeKeptCode(deps, repoId)
    if (repo) await activity(deps, s.user, 'repository', 'deactivated a repository', { repo: repo.fullName })
    sendJson(res, 200, { ok: true, selected: false }); return
  }
  await selectRepository(res, deps, s.user, repoId, cookie)
}

// POST /api/admin/repositories/dependency-review — a repository's dependency
// review (repository-dependency-reviews.ts): `enabled`, the published reviews
// each version its pull requests' lockfiles lock needs (`required`, 1 to
// MAX_REQUIRED_REVIEWS), and the commit whose lockfiles' versions need none
// (`since`, a full commit id, or null; where the host registered reviewed
// dependencies, which replace it, none, `400 since-unsupported`, the one
// stored kept as it is). Answers the setting then. Admin, CSRF.
async function handleRepositoryDependencyReview(req: IncomingMessage, res: ServerResponse, deps: ManagedHttpDeps, cookie: string | undefined): Promise<void> {
  if ((req.method ?? 'GET') !== 'POST') { send405(res, 'POST'); return }
  const s = await adminMutation(req, res, deps, cookie, { handed: true })
  if (s == null) return
  const body = await readBodyFields(req, res)
  if (!body) return
  const { repoId, enabled, required } = body
  const since = body['since'] ?? null
  // The lockfiles it holds to, kept as they are where none is sent.
  const lockfiles = body['lockfiles'] === undefined ? undefined : scopeOf(body['lockfiles'])
  if (typeof repoId !== 'number' || !Number.isSafeInteger(repoId) || typeof enabled !== 'boolean'
    || typeof required !== 'number' || !Number.isSafeInteger(required) || required < 1 || required > MAX_REQUIRED_REVIEWS
    || (since !== null && (typeof since !== 'string' || !SHA.test(since))) || lockfiles === null) {
    sendJson(res, 400, { error: 'bad-request' }); return
  }
  if (since !== null && deps.reviewedDependencies) { sendJson(res, 400, { error: 'since-unsupported' }); return }
  const repo = (await deps.db.listAllRepos()).find(row => row.repoId === repoId)
  const setting = repo ? await deps.db.setRepoDependencyReview(repoId, { enabled, required, ...deps.reviewedDependencies ? {} : { since: since as string | null },
    ...lockfiles ? { lockfiles } : {} }) : null
  if (!repo || !setting) { sendJson(res, 404, { error: 'no-repository' }); return }
  await activity(deps, s.user, 'repository', enabled ? 'enabled dependency review' : 'disabled dependency review', { repo: repo.fullName })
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
  const triageIds = await repositoryExclusiveTriageIds(deps, reports, allReports.filter((report) => report.repoId !== repoId))
  return {
    reports: reports.map((report) => ({ id: report.id, filename: report.filename, repoDirectory: report.repoDirectory })),
    bundles,
    triageCount: triageIds.length,
  }
}

async function repositoryExclusiveTriageIds(deps: ManagedHttpDeps, reports: { id: string, filename: string }[], otherReports: { id: string, filename: string }[], annotationsOnly = true): Promise<string[]> {
  const targetIds = await repositoryFindingIds(deps, reports)
  const triage = annotationsOnly ? await deps.db.listTriage([...targetIds]) : []
  const commentIds = annotationsOnly ? await deps.db.listCommentedFindingIds([...targetIds]) : []
  // Removal includes every exclusive finding, including annotations created
  // during the blob scan; impact only needs the currently annotated subset.
  const annotatedIds = annotationsOnly ? new Set([...triage.map(entry => entry.findingId), ...commentIds]) : targetIds
  if (annotatedIds.size === 0) return []
  // Impact can skip unannotated findings; deletion must also cover new writes.
  // TODO(managed): Persist finding IDs per report at upload time and maintain
  // the index on report deletion. Use it for repository impact and triage
  // cleanup so overlap checks do not fetch and parse every other report blob.
  // Deferred for production; the preview still performs the blob scan below.
  const otherIds = await repositoryFindingIds(deps, otherReports)
  return [...annotatedIds].filter((id) => !otherIds.has(id))
}

// GET /api/admin/repositories/impact — show the data a permanent repository
// removal would destroy. This is intentionally separate from the repository
// list so the normal page stays cheap even with many reports.
async function handleRepositoryImpact(req: IncomingMessage, res: ServerResponse, deps: ManagedHttpDeps, cookie: string | undefined): Promise<void> {
  const s = await readAdminSession(res, deps, cookie, { handed: true })
  if (s == null) return
  const repoId = Number(new URL(req.url ?? '/', 'http://localhost').searchParams.get('repoId'))
  if (!Number.isSafeInteger(repoId)) { sendJson(res, 400, { error: 'bad-repo' }); return }
  const repo = (await deps.db.listAllRepos()).find((candidate) => candidate.repoId === repoId)
  if (repo == null) { sendJson(res, 404, { error: 'no-repo' }); return }
  sendJson(res, 200, { repoId, fullName: repo.fullName, ...await repositoryImpact(deps, repoId) })
}

// POST /api/admin/repositories/remove — permanently remove a repository and
// attached reports/bundles. The exact name + explicit acknowledgement are
// checked server-side too; the UI's dialog is a usability guard, not the policy.
async function handleRemoveRepository(req: IncomingMessage, res: ServerResponse, deps: ManagedHttpDeps, cookie: string | undefined): Promise<void> {
  const s = await adminMutation(req, res, deps, cookie, { handed: true })
  if (s == null) return
  const body = await readBodyFields(req, res)
  if (!body) return
  const { repoId, fullName, acknowledge, deleteTriage } = body
  if (typeof repoId !== 'number' || !Number.isSafeInteger(repoId) || typeof fullName !== 'string' || acknowledge !== true || typeof deleteTriage !== 'boolean') {
    sendJson(res, 400, { error: 'confirmation-required' }); return
  }
  const repo = (await deps.db.listAllRepos()).find((candidate) => candidate.repoId === repoId)
  if (repo == null) { sendJson(res, 404, { error: 'no-repo' }); return }
  if (repo.fullName !== fullName) { sendJson(res, 400, { error: 'repo-name-mismatch' }); return }
  const allReports = deleteTriage ? await deps.db.listReports() : []
  const triageIds = deleteTriage
    ? await repositoryExclusiveTriageIds(deps, allReports.filter(report => report.repoId === repoId), allReports.filter(report => report.repoId !== repoId), false)
    : []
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

// The code the code viewer kept of a repository no longer read, its
// directories' files (repositoryCodeKeptOf), removed once its row is: as a
// bundle's derivatives are, at best, a failure warned of.
async function removeKeptCode(deps: ManagedHttpDeps, repoId: number): Promise<void> {
  await repositoryCodeKeptOf(deps)?.remove(repoId).catch((err: unknown) => { console.warn('managed: kept repository code delete failed:', err) })
}

// Strip a client-supplied upload filename to a safe display string. The bytes
// are keyed by a server uuid. This name is used for display, Content-Disposition,
// and format detection: decode URLs, remove controls/paths, and cap the basename
// without discarding the extension that the report reader needs.
// Falls back to `fallback` when nothing usable remains.
function sanitizeFilename(raw: string | null, fallback: string): string {
  if (raw == null || raw === '') return fallback
  let decoded = raw
  try { decoded = decodeURIComponent(raw) } catch { decoded = raw }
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

// The selected repos a report / bundle can be linked to, for the upload UI's
// repo picker. Minimal shape (id + full name).
function selectableRepos(repos: { repoId: number; fullName: string }[]): { repoId: number; fullName: string }[] {
  return repos.map((r) => ({ repoId: r.repoId, fullName: r.fullName }))
}

// Resolve the optional X-Repo-Id upload header to a selected repo id, or null
// when absent. Validates the id is currently in the selected-repos set (so the
// FK can't dangle); on a bad / unknown id sends 400 and returns { ok: false }.
async function resolveUploadRepoId(req: IncomingMessage, res: ServerResponse, deps: ManagedHttpDeps): Promise<{ ok: true; repoId: number | null } | { ok: false }> {
  const raw = firstHeader(req.headers['x-repo-id'])
  if (raw == null || raw === '') return { ok: true, repoId: null }
  const n = Number(raw)
  if (!Number.isSafeInteger(n)) { sendJson(res, 400, { error: 'bad-repo' }); return { ok: false } }
  const selected = await deps.db.listSelectedRepos()
  if (!selected.some((r) => r.repoId === n)) { sendJson(res, 400, { error: 'repo-not-selected' }); return { ok: false } }
  return { ok: true, repoId: n }
}

// POST /api/admin/reports/set-repo — attach / detach a stored report's repo
// + directory link. Mutation: same-origin + CSRF, admin|manage. Body
// { reportId, repoId, directory }, where repoId is null (detach) or a
// currently-selected repo id. Directory is relative to the repository root.
async function handleSetReportRepo(req: IncomingMessage, res: ServerResponse, deps: ManagedHttpDeps, cookie: string | undefined): Promise<void> {
  const s = await manageMutation(req, res, deps, cookie, { handed: true })
  if (s == null) return
  const body = await readBodyFields(req, res)
  if (!body) return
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

// POST /api/admin/reports/set-visible — publish or hide a stored report. New
// reports start hidden so an admin can inspect the parsed metadata first.
async function handleSetReportVisible(req: IncomingMessage, res: ServerResponse, deps: ManagedHttpDeps, cookie: string | undefined): Promise<void> {
  const s = await manageMutation(req, res, deps, cookie, { handed: true })
  if (s == null) return
  const body = await readBodyFields(req, res)
  if (!body) return
  const { reportId, visible } = body
  if (typeof reportId !== 'string' || typeof visible !== 'boolean') { sendJson(res, 400, { error: 'bad-request' }); return }
  const { report, user } = await deps.db.mutateReport(s.session.id, reportId, { type: 'visibility', visible })
  if (report.visible !== visible) await activity(deps, user, 'visibility', visible ? 'published a report' : 'hid a report', { reportId, report: report.filename, repo: await repositoryName(deps, report.repoId) })
  sendJson(res, 200, { ok: true, visible })
}

// POST /api/admin/reports/set-opening — switch a stored report to open on
// Confirmed whatever Confirmed hides, or back to the outcome its view works
// out (report-opening.ts). Body { reportId, confirmedDefault }. On only where
// the report offers it (409 `not-offered`): one not read for that yet is read
// first, 503 where its bytes cannot be. Off is always allowed.
async function handleSetReportOpening(req: IncomingMessage, res: ServerResponse, deps: ManagedHttpDeps, cookie: string | undefined): Promise<void> {
  const s = await manageMutation(req, res, deps, cookie, { handed: true })
  if (s == null) return
  const body = await readBodyFields(req, res)
  if (!body) return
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

async function handleSetBundleVisible(req: IncomingMessage, res: ServerResponse, deps: ManagedHttpDeps, cookie: string | undefined): Promise<void> {
  const s = await manageMutation(req, res, deps, cookie, { handed: true })
  if (s == null) return
  const body = await readBodyFields(req, res)
  if (!body) return
  const { bundleId, visible } = body
  if (typeof bundleId !== 'string' || typeof visible !== 'boolean') { sendJson(res, 400, { error: 'bad-request' }); return }
  const { bundle, user } = await deps.db.mutateBundle(s.session.id, bundleId, { type: 'visibility', visible })
  if (bundle.visible !== visible) await activity(deps, user, 'visibility', visible ? 'published a bundle' : 'hid a bundle', { bundleId, report: bundle.filename, repo: await repositoryName(deps, bundle.repoId) })
  sendJson(res, 200, { ok: true, visible })
}

// POST /api/admin/bundles/set-repo — attach / detach a stored bundle's repo link
// and directory (same shape as reports). Body { bundleId, repoId, directory }.
async function handleSetBundleRepo(req: IncomingMessage, res: ServerResponse, deps: ManagedHttpDeps, cookie: string | undefined): Promise<void> {
  const s = await manageMutation(req, res, deps, cookie, { handed: true })
  if (s == null) return
  const body = await readBodyFields(req, res)
  if (!body) return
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

// GET /api/admin/reports — the uploaded reports for the "Manage reports" page.
// Visible to admin|manage. Read-only, so no CSRF (like /api/admin/users).
// `maxBytes` lets the page show / pre-check the upload size cap; `repos` feeds
// the upload repo picker. Reports uploaded before their opening was read are
// read for it as they list, a bounded share each time (report-opening.ts).
async function handleListReports(res: ServerResponse, deps: ManagedHttpDeps, session: ManagedSession): Promise<void> {
  const catalog = await deps.db.getReportCatalog(session.id, Date.now())
  sendJson(res, 200, {
    ...catalog,
    reports: await withConfirmedOffered(deps.db, deps.reportStore, catalog.reports),
    maxBytes: deps.config.maxReportBytes,
  })
}

// Resolve a report's bundle link from its embedded `bundleHashes`: the first
// declared integrity that has a stored bundle wins (bundleId set). When none is
// stored yet, keep the first declared integrity so a later bundle upload of it
// re-links (see linkReportsToBundle). Returns the (bundleId, integrity) to store.
async function resolveReportBundle(deps: ManagedHttpDeps, user: StoredUser, json: unknown): Promise<{ bundleId: string | null; integrity: string | null }> {
  const hashes = reportBundleHashes(json)
  for (const h of hashes) {
    const b = await deps.db.getBundleByIntegrity(h)
    if (b != null && await canAccessBundle(deps, user, b.id)) return { bundleId: b.id, integrity: h }
  }
  return { bundleId: null, integrity: hashes[0] ?? null }
}

async function sendUploadedReport(req: IncomingMessage, res: ServerResponse, deps: ManagedHttpDeps, cookie: string | undefined, report: ReportRecord, deduped: boolean): Promise<void> {
  const current = await manageMutation(req, res, deps, cookie)
  if (!current) return
  // Uploading known bytes cannot reveal another team's report or its source
  // bundle. The stored location/ownership wins over the upload headers.
  if (!(await canViewReport(deps, current.user, report.id))) { sendJson(res, 409, { error: 'report-conflict' }); return }
  const bundleId = report.bundleId != null && await canAccessBundle(deps, current.user, report.bundleId) ? report.bundleId : null
  const { id, slug, filename, byteSize, sha256, repoId, repoDirectory, repoEmbedded, analyzer, visible } = report
  sendJson(res, deduped ? 200 : 201, { id, slug, filename, byteSize, sha256, repoId, repoDirectory, repoEmbedded, analyzer, visible, bundleId, ...(deduped ? { deduped: true } : {}) })
}

// POST /api/admin/reports — upload a report. Mutation: same-origin + CSRF,
// admin|manage. The body is the raw report bytes (any findings format — JSON /
// markdown / CSV — archived as-is, like the e2e objstore; the server parses them
// downstream). Display name rides X-Report-Filename; the repository and
// directory come from the report header, or from optional repository/directory
// headers when the report has no repository metadata, else from the repository
// its findings name when that resolves within the uploader's access. The bundle link is
// auto-resolved from the report's bundleHashes. New reports start hidden until
// published. Identical content reuses its stored identity and metadata. Bytes
// are written first (keyed by a fresh uuid) then the metadata row. A definite
// insert failure or concurrent duplicate drops the orphan blob; an uncertain
// commit retains it. 413 over the cap, 400 on empty.
async function handleUploadReport(req: IncomingMessage, res: ServerResponse, deps: ManagedHttpDeps, cookie: string | undefined): Promise<void> {
  let s = await manageMutation(req, res, deps, cookie, { handed: true })
  if (s == null) return
  const bytes = await readUploadBody(req, res, deps, s.session, 'reports')
  if (!bytes) return
  // Shared storage reads may outlast a session or role change.
  s = await manageMutation(req, res, deps, cookie)
  if (!s) return
  if (bytes.length === 0) { sendJson(res, 400, { error: 'empty' }); return }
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
  // When the report has no repository header, X-Repo-Id lets the managed uploader
  // assign it at upload time. Clients may omit it and attach the report later.
  if (repoGithub == null) {
    const legacyRepo = await resolveUploadRepoId(req, res, deps)
    if (!legacyRepo.ok) return
    repoId = legacyRepo.repoId
    // Otherwise the repository its findings name assigns a new report, like
    // embedded metadata, when it resolves to a connected destination within
    // the uploader's access. X-Repo-Directory still overrides the directory.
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
  // A JSON report's parse already in hand, not parsed again for its hashes.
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

// GET /api/admin/reports/<id> — download a stored report (admin|manage). Serves
// the bytes with the recorded content-type + filename. The recorded content-type
// is uploader-supplied, so the response is forced to download
// (Content-Disposition: attachment) AND marked `nosniff` — it can't be sniffed
// or rendered inline against the app origin. 404 when there's no such report;
// 503 when the row exists but the bytes don't (store desync).
async function handleGetReport(res: ServerResponse, deps: ManagedHttpDeps, cookie: string | undefined, id: string): Promise<void> {
  const s = await readManageSession(res, deps, cookie, { handed: true })
  if (s == null) return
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

// DELETE /api/admin/reports/<id> — remove a report (admin|manage). Mutation:
// same-origin + CSRF. Drops the row, then best-effort the bytes; 404 when there
// was no such report.
async function handleDeleteReport(req: IncomingMessage, res: ServerResponse, deps: ManagedHttpDeps, cookie: string | undefined, id: string): Promise<void> {
  const s = await manageMutation(req, res, deps, cookie, { handed: true })
  if (s == null) return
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

async function bundleRepos(deps: ManagedHttpDeps, user: StoredUser) {
  const repos = await deps.db.listSelectedRepos()
  const access = await contentAccess(deps.db, user)
  return repos.filter(access.bundle)
}

async function repositoryBrowserUser(deps: ManagedHttpDeps, userId: string) {
  const [githubUserId, token] = await Promise.all([
    deps.db.getUserGithubId(userId), ensureUserAccessToken(deps.config, deps.db, userId, Date.now()),
  ])
  return { githubUserId, token }
}

// The repository browser of `user` (repository-browser.ts), with their own
// GitHub access. A repository GitHub renamed or transferred since it was
// connected is renamed here as it reads it, its old name an alias of it
// where that names nothing else (renameRepository).
function repositoryBrowser(deps: ManagedHttpDeps, user: Awaited<ReturnType<typeof repositoryBrowserUser>>) {
  return createRepositoryBrowser(deps.config, user, undefined, async (repo, from, redirected) => { await deps.db.renameRepository(repo, from, redirected) })
}

// The repository browser's reader of `repo`, with user `userId`'s own GitHub
// access.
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

// Listing connected repository names uses managed access only. Verify GitHub
// access after selection, before returning any refs or source directory data.
// Any team member (view or above) lists those their teams reach, for the code
// viewer as for Create a bundle, whose builds stay admin|manage.
async function handleBrowsableRepositories(res: ServerResponse, deps: ManagedHttpDeps, cookie: string | undefined): Promise<void> {
  const s = await readWorkspaceSession(res, deps, cookie, { handed: true })
  if (!s) return
  sendJson(res, 200, { repos: selectableRepos(await bundleRepos(deps, s.user)) })
}

type RepositoryReader = Awaited<ReturnType<ReturnType<typeof createRepositoryBrowser>['reader']>>
type RepositoryContents = Awaited<ReturnType<typeof readRepositoryContents>>
type RepositoryRefs = Awaited<ReturnType<RepositoryReader['refs']>> & { defaultContents?: RepositoryContents | null }

// A directory's listing at a commit (`reader.directory`), which never changes,
// as kept by them (repositoryTreesOf `listings`), else read.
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

// Whether `user`'s grants reach all of repository `repoId`'s directory `path`.
async function reachesDirectory(deps: ManagedHttpDeps, user: StoredUser, repoId: number, path: string) {
  return repositoryAccessIn(await repositoryGrants(deps, user), repoId, path)?.virtualEntries === null
}

const holdsConfig = (contents: { entries: RepositoryEntry[] }) => contents.entries.some(entry => entry.name === STASIS_CONFIG && entry.type === 'file')

// The directory Create a bundle opens at in place of the default branch's
// root, `root`, as if browsed to from there: where the root, as the reader is
// shown it, holds no stasis.config.json, that of the one stasis.config.json
// the repository's dependency review names, where it names one alone, the
// reader's grants reach all of it, and it holds that file at the root's
// commit. Null otherwise, as where GitHub fails reading it.
async function reviewedConfigContents(deps: ManagedHttpDeps, reader: RepositoryReader, user: StoredUser, repoId: number,
  root: RepositoryContents | null, listed: ListedAt): Promise<RepositoryContents | null> {
  if (!root || holdsConfig(root)) return null
  const configs = stasisConfigs((await deps.db.repoDependencyReview(repoId))?.lockfiles ?? EVERY_LOCKFILE)
  if (configs.length !== 1) return null
  const path = configs[0]!.includes('/') ? configs[0]!.slice(0, configs[0]!.lastIndexOf('/')) : ''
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

// The repository a read's query names by its id (`repoId`); null where it
// names none.
function askedRepoId(query: URLSearchParams): number | null {
  const repoId = Number(query.get('repoId'))
  return Number.isSafeInteger(repoId) && repoId > 0 ? repoId : null
}

// A browse's repository, revision and directory, as its query names them;
// null, answered, where it names none.
function repositoryQuery(res: ServerResponse, query: URLSearchParams) {
  const repoId = askedRepoId(query)
  const normalized = normalizeTeamPath(query.get('path') ?? '')
  const ref = query.get('ref') ?? ''
  if (repoId === null || !normalized.ok || ref.length > 1024 || /\p{Cc}/u.test(ref)) {
    sendJson(res, 400, { error: 'bad-request' }); return null
  }
  return { repoId, ref, path: normalized.path ?? '' }
}

// The repository `repoId` as the reader may browse it at `path`: one of their
// bundle repositories, and what their grants show of that directory
// (`virtualEntries`, null where they reach all of it: scopedDirectory). Null,
// answered, where it is none of theirs, or, `whole`, where they reach only
// some of that directory. Every team member (view or above) reads the
// repositories their teams reach; the reader then checks their own GitHub
// read permission (repository-browser.ts), on each read.
async function authorizeRepository(res: ServerResponse, deps: ManagedHttpDeps, cookie: string | undefined, repoId: number, path: string, { handed = false, whole = false } = {}) {
  const s = await readWorkspaceSession(res, deps, cookie, { handed })
  if (!s) return null
  const access = repositoryAccessIn(await repositoryGrants(deps, s.user), repoId, path)
  if (!access) { sendJson(res, 404, { error: 'no-repository' }); return null }
  if (whole && access.virtualEntries !== null) { sendJson(res, 404, { error: 'no-directory' }); return null }
  return { ...access, user: s.user }
}

// What `authorize` answers once `reader` has read the repository `authorized`
// names: the reader's GitHub access checked again, then their grants, and it
// still the same repository; else null, answered.
async function stillAuthorized<T extends { repo: SelectedRepo }>(res: ServerResponse, reader: RepositoryReader, authorize: () => Promise<T | null>,
  authorized: SelectedRepo): Promise<T | null> {
  await reader.recheckAccess()
  const current = await authorize()
  if (!current) return null
  if (!sameRepository(current.repo, authorized)) { sendJson(res, 409, { error: 'repository-changed' }); return null }
  return current
}

// What a reader's grants let them read of the repositories (bundleRepos's
// reads, the reader's scopes read once for both), for repositoryAccessIn to
// tell of each: read once for as many repositories as a request asks of.
async function repositoryGrants(deps: ManagedHttpDeps, user: StoredUser) {
  const access = await contentAccess(deps.db, user)
  return { access, repos: (await deps.db.listSelectedRepos()).filter(access.bundle) }
}
// Repository `repoId` as `grants` let it be read at `path`, as
// authorizeRepository answers it; null where it is none of the reader's.
function repositoryAccessIn({ access, repos }: Awaited<ReturnType<typeof repositoryGrants>>, repoId: number, path: string) {
  const repo = repos.find(item => item.repoId === repoId)
  if (!repo) return null
  const scopes = access.scopes == null ? [null] : access.scopes.filter(scope => scope.repoId === repoId).map(scope => scope.path)
  return { repo, virtualEntries: scopedDirectory(path, scopes) }
}

// The repository as it was authorized, but for the shared default branch hint,
// which a read may refresh meanwhile: that changes none of its identity,
// credentials or managed grants.
const sameRepository = (current: SelectedRepo, authorized: SelectedRepo) =>
  JSON.stringify({ ...current, cachedDefaultBranch: authorized.cachedDefaultBranch }) === JSON.stringify(authorized)

function sendGithubError(res: ServerResponse, err: GithubApiError) {
  sendRefusal(res, githubRefusal(err))
}
// `err` answered where it is GitHub's failure (sendGithubError), else thrown on.
function answerGithubFailure(res: ServerResponse, err: unknown): void {
  if (!(err instanceof GithubApiError)) throw err
  sendGithubError(res, err)
}

// Recheck repository/path grants after upstream reads, before returning names.
// Refs read `withDefault`, as Create a bundle opens a repository, carry its
// default branch's root (`defaultContents`) and, where it opens elsewhere,
// that directory too (`configContents`, reviewedConfigContents).
async function handleRepositoryBrowser(res: ServerResponse, deps: ManagedHttpDeps, cookie: string | undefined, query: URLSearchParams, refs: boolean): Promise<void> {
  const asked = repositoryQuery(res, query)
  if (!asked) return
  const { repoId, ref } = asked
  const withDefault = refs && query.get('withDefault') === 'true'
  // The commit alone (`listing=none`), as a view reading none of its entries
  // opens at.
  const commitOnly = !refs && query.get('listing') === 'none'
  const path = refs ? '' : asked.path
  const authorize = async (handed = false) => {
    const access = await authorizeRepository(res, deps, cookie, repoId, path, { handed })
    if (access && (!refs || withDefault) && access.virtualEntries?.length === 0) { sendJson(res, 404, { error: 'no-directory' }); return null }
    return access
  }
  const access = await authorize(true)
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
    // Every refs read (Create a bundle's, and the code viewer's) refreshes the
    // tags bundle catalogs show, and a tag read keeps the one its revision
    // input resolves even when the listed page leaves it out.
    // Like other GitHub caches, written before the access fence below.
    const tags = refs ? tagCommits : ref.length > 5 && ref.startsWith('tags/') && contents ? [{ name: ref.slice(5), sha: contents.commit }] : []
    if (refs || tags.length > 0) {
      await deps.db.refreshGithubTags(access.repo.repoId, tags, refs && tagsComplete, observedUs).catch(err => { console.warn('managed: tag cache refresh failed:', err) })
    }
    // This request (or another reader) may have refreshed the shared hint.
    const current = await stillAuthorized(res, reader, authorize, access.repo)
    if (!current) return
    // The directory opened in the root's place, where the grants checked again still reach all of it.
    const opened = configContents && await reachesDirectory(deps, current.user, repoId, configContents.path) ? configContents : null
    sendJson(res, 200, refs ? { ...listed, tagCommits, ...(withDefault ? {
      defaultContents: scopeRepositoryContents(revisions?.defaultContents ?? null, current.virtualEntries), ...(opened && { configContents: opened }),
    } : {}) } : commitOnly ? contents : scopeRepositoryContents(contents as RepositoryContents, current.virtualEntries))
  } catch (err) {
    answerGithubFailure(res, err)
  }
}

// GET /api/admin/repositories/code: the files of a directory of a repository
// at a revision, for the code viewer (repository-code.ts), read as browsing
// it is, with the reader's own GitHub access, and only where their grants
// reach the whole directory: one they reach only the ancestor of is none to
// read. Its tree's listing says first whether its files fit, before its
// tarball is asked for; the reader's access is checked again once it is
// read, before any of it is sent. The load stays held until this response is
// written or abandoned, and a reader who stops reading it gives it up after
// a while. A directory of the default branch's head is kept in byte storage
// as it was sent, for the next to open it (repositoryCodeKeptOf).
// What GitHub answered of a repository's trees for the code viewer, which a
// commit or tree it names never changes: the tree at a directory of a commit
// (getRepoTreeId reads the commit, then a listing a level down to it), and
// how many files a tree holds under it and their bytes (repositoryTreeFiles),
// by the repository's id, for the next to open it. Asked of them only once
// the reader's own access has named the commit, as GitHub would have
// answered them; held by each instance a while, by the database it has, and
// kept in that database for every instance (npm-kept.ts codeTreeStore).
// And a directory's listing at a commit (readRepositoryContents), by the
// repository's id, the rules it is read by (LISTING_READ), the commit and the
// directory, fewer held, each the larger.
const REPOSITORY_TREES_KEPT = 4096
const REPOSITORY_LISTINGS_HELD = 256
const LISTING_READ = 1
type TreeFiles = Awaited<ReturnType<typeof repositoryTreeFiles>>
const repositoryTrees = new WeakMap<ManagedDb, { ids: Lru<string>; files: Lru<TreeFiles>; listings: Lru<DirectoryListing> }>()
const treeId = (value: unknown): value is string => typeof value === 'string' && SHA.test(value)
const treeFiles = (value: unknown): value is TreeFiles => value === null || (plainObject(value)
  && Number.isSafeInteger(value['files']) && (value['files'] as number) >= 0 && Number.isSafeInteger(value['bytes']) && (value['bytes'] as number) >= 0)
const directoryListing = (value: unknown): value is DirectoryListing => plainObject(value) && Array.isArray(value['entries']) && typeof value['limited'] === 'boolean'
function repositoryTreesOf(deps: ManagedHttpDeps) {
  let held = repositoryTrees.get(deps.db)
  if (!held) repositoryTrees.set(deps.db, held = { ids: lru(REPOSITORY_TREES_KEPT), files: lru(REPOSITORY_TREES_KEPT), listings: lru(REPOSITORY_LISTINGS_HELD) })
  const { ids, files, listings } = held
  return {
    id: (key: string, read: () => Promise<string>) => keptTree(ids, codeTreeStore<string>(deps.db, 'trees', deps.config.debug), key, treeId, read),
    files: (key: string, read: () => Promise<TreeFiles>) => keptTree(files, codeTreeStore<TreeFiles>(deps.db, 'tree-files', deps.config.debug), key, treeFiles, read),
    listing: (key: string, read: () => Promise<DirectoryListing>) =>
      keptTree(listings, codeTreeStore<DirectoryListing>(deps.db, 'listings', deps.config.debug), key, directoryListing, read),
  }
}
// What `memory` holds by `key`, else what `store` keeps of it as `kept`
// takes it, else what `read` answers, then held and kept.
async function keptTree<T>(memory: Lru<T>, store: KeptStore<T>, key: string, kept: (value: unknown) => value is T, read: () => Promise<T>): Promise<T> {
  const held = memory.get(key)
  if (held !== undefined) return held
  const stored = await store.read(key)
  let value: T
  if (stored && kept(stored.value)) value = stored.value
  else {
    value = await read()
    await store.write(key, value, Date.now())
  }
  memory.set(key, value)
  return value
}

// The default branch's head's directories as kept in byte storage
// (repository-code.ts repositoryCodeKept), the commit they are kept at in
// the database, for a repository active as it is selected; none where this
// server has no byte storage for them. Work behind an answer is tracked
// (serverless, its invocation kept alive till it settles), as a kept read
// read again behind one is.
function repositoryCodeKeptOf(deps: ManagedHttpDeps): RepositoryCodeKept | null {
  if (!deps.repositoryCodeStorage) return null
  const active = async (repoId: number) => (await deps.db.listSelectedRepos()).some(row => row.repoId === repoId)
  return repositoryCodeKept(deps.repositoryCodeStorage, codeHeadStore(deps.db, deps.config.debug), active, work => { trackBehind(deps, work) }, deps.config.debug)
}

async function handleRepositoryCode(res: ServerResponse, deps: ManagedHttpDeps, cookie: string | undefined, query: URLSearchParams): Promise<void> {
  const asked = repositoryQuery(res, query)
  if (!asked) return
  const { repoId, ref, path } = asked
  const authorize = (handed = false) => authorizeRepository(res, deps, cookie, repoId, path, { handed, whole: true })
  const access = await authorize(true)
  if (!access) return
  try {
    const reader = await repositoryReader(deps, access.user.id, access.repo)
    const commit = await reader.commit(ref)
    const repo = access.repo.fullName
    const client = createClient({ token: reader.readToken() })
    // Access still held, and the same repository, before anything read is sent.
    const fenced = async () => await stillAuthorized(res, reader, authorize, access.repo) !== null
    const send = (bytes: Buffer) => {
      dropIdle(res)
      res.writeHead(200, {
        'content-type': 'application/json', 'content-encoding': 'br', 'content-length': String(bytes.byteLength),
        'cache-control': 'private, no-store', 'x-content-type-options': 'nosniff',
      })
      writeResponse(res, bytes)
    }
    // The default branch's head's directory as kept, once the reader's own
    // access has named its commit, sent as one read is, access checked again;
    // its place among the active loads held till it is written or abandoned,
    // else given up before a read from GitHub asks for its own.
    const at = { repoId, repo, commit, path }, kept = repositoryCodeKeptOf(deps)
    const atHead = kept !== null && await kept.at(at, ref, reader.defaultBranch)
    if (atHead) {
      const keptLoad = kept.read(at)
      res.once('close', keptLoad.release)
      const held = await keptLoad.result
      if (held) {
        if (await fenced() && !res.destroyed) send(held)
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
    // A tarball upstream finds no tree in, as @preventive/archive refuses
    // one with a symlink past the repository's root, is one the viewer
    // cannot read; one holding another tree is GitHub's answer gone wrong.
    const load = loadRepositoryCodeBody({ repoId, repo, commit, path, tree, listed }, symlinksAbove => upstreamGithub(() => client.getRepoTreeTarball({ repo, tree, symlinksAbove }).catch((err: unknown) => {
      throw err instanceof Error && err.name === 'AssertionError' && err.message.includes(', got no tree: ') ? new GithubApiError(422, 'directory-unreadable') : err
    })))
    res.once('close', load.release)
    const bytes = await load.result
    // Like other GitHub caches, kept before the access fence below.
    if (atHead) kept.keep(at, bytes)
    if (!(await fenced()) || res.destroyed) return
    send(bytes)
  } catch (err) {
    if (res.headersSent || res.destroyed) return
    if (err instanceof GithubApiError) { sendGithubError(res, err); return }
    if (err instanceof NpmPackageError) { sendJson(res, err.status, { error: err.message }); return }
    throw err
  }
}

// GET /api/admin/repositories/history: what the code viewer's History tab
// draws (repository-history.ts), read as browsing is, with the reader's own
// GitHub access, within their grants as the code is. From a revision (`ref`),
// a page at a time (`page`), the commits touching `path` where it names a
// directory, with the branches and tags naming commits on the first page; or,
// with `all`, across the repository's most recently updated branches, which
// needs a GitHub token. A whole repository's history, from a revision or all
// branches, is read from commits a page each, kept by the commit each starts
// at, and those kept glued on (historyFrom); a later page reads on from the
// commits `from` names. The branches and tags naming commits are kept as an
// issue's page is (keptAnswer). Access is checked again once it is read,
// before any of it is sent, with the app's users its authors are
// (github-users.ts).
async function handleRepositoryHistory(res: ServerResponse, deps: ManagedHttpDeps, cookie: string | undefined, query: URLSearchParams): Promise<void> {
  const asked = repositoryQuery(res, query)
  if (!asked) return
  const { repoId, ref, path } = asked
  const page = Number(query.get('page') ?? '1')
  const all = query.get('all') === 'true'
  // Every branch's heads read now, not as kept: the client asks so where
  // they miss the commit shown, as a branch moved since may.
  const fresh = query.get('fresh') === 'true'
  // A whole repository's later pages read on from where those before stop:
  // all branches', always; a revision's, where the client names them.
  const from = query.get('from')
  const starts = from === null ? null : historyStarts(from)
  if (!Number.isSafeInteger(page) || page < 1 || page > MAX_HISTORY_PAGE || (all && (path !== '' || (page > 1) !== (starts !== null)))
    || (from !== null && (starts === null || path !== '' || page === 1))) { sendJson(res, 400, { error: 'bad-request' }); return }
  const authorize = (handed = false) => authorizeRepository(res, deps, cookie, repoId, path, { handed, whole: true })
  const access = await authorize(true)
  if (!access) return
  let readingPulls: Promise<{ number: number; sha: string }[] | null> = Promise.resolve(null)
  try {
    const reader = await repositoryReader(deps, access.user.id, access.repo)
    const repo = access.repo.fullName
    const token = reader.readToken()
    // With a token, as GraphQL reads them.
    const pages = historyPages(deps, repoId, token !== null)
    const quiet = <T>(fallback: T) => (err: unknown) => {
      if (deps.config.debug) console.warn('managed: history pull requests read failed:', err)
      return fallback
    }
    // Open pull heads do not depend on the commit history. Start them with
    // it, handling failures immediately even if the history fails first.
    if (token && path === '' && page === 1) {
      readingPulls = keptAnswer(deps, `${repoId}\0openPulls`, () => openPullHeads(repo, token), undefined, fresh, fresh ? null : stampOf(deps, repoId, repo, token))
        .then(answer => answer.value.pulls, quiet(null))
    }
    let body: object
    if (all) {
      if (!token) { sendJson(res, 403, { error: 'github-token-required' }); return }
      // What a later page reads on from, the client knows; whether one may
      // follow, the deepest page says.
      // Asked for afresh, those kept answered as just read: how long till
      // they may be read again (`retryIn`), for the client to ask then.
      const heads = starts ? null : await keptAnswer<AllHeads>(deps, `${repoId}\0heads`, () => repositoryAllHeads(repo, token), undefined, fresh,
        fresh ? null : stampOf(deps, repoId, repo, token))
      const retryIn = heads && fresh && heads.kept ? heads.at + REPOSITORY_READ_FLOOR_MS - Date.now() : 0
      body = starts ? { all: true, page, commits: (await historyFrom(repo, token, starts, pages)).commits, more: page < MAX_HISTORY_PAGE }
        : { all: true, ...await repositoryAllHistory(repo, token, heads!.value, pages), ...retryIn > 0 ? { retryIn } : {} }
    } else {
      const commit = await reader.commit(ref)
      // The branches and tags naming commits: with a token, every branch All
      // branches reads and the latest tags, kept for both; without, GitHub's
      // first page of each.
      const naming = () => token
        ? keptAnswer<AllHeads>(deps, `${repoId}\0heads`, () => repositoryAllHeads(repo, token), undefined, false, stampOf(deps, repoId, repo, token)).then(({ value }) => ({
          branches: value.heads.map(({ name, sha }) => ({ name, sha })), tags: value.tags }))
        : keptAnswer(deps, `${repoId}\0refs`, () => repositoryRefTips(repo, token)).then(answer => answer.value)
      const tips = page === 1 ? naming() : null
      // A whole repository's from its commit, or on from those `from` names
      // (a page by its number where none are, as GitHub lists them); a
      // directory's by its number.
      const history = path !== '' || (page > 1 && !starts) ? repositoryHistory(repo, token, commit, path, page)
        : historyFrom(repo, token, starts ?? [commit], pages).then(read => ({ commits: read.commits, more: (starts !== null || read.more) && page < MAX_HISTORY_PAGE }))
      const [read, named] = await Promise.all([history, tips])
      body = { commit, path, page, ...read, ...named }
    }
    // The pull requests squashed into a whole repository's commits, drawn as
    // the merges they were, and on its first page the open ones' heads,
    // naming commits: with a token, as far as GitHub answers them, the
    // history sent all the same where it doesn't. Those GitHub is still
    // looking up SQUASH_WAIT_MS on are left to the lookup, kept alive behind
    // the answer, as a kept answer's read is (`pullsPending`, for the client
    // to ask again).
    const listed = (body as { commits: HistoryCommit[] }).commits
    const none = { pulls: [] as SquashedPull[], pending: false }
    const [squashed, openPulls] = token && path === '' ? await Promise.all([
      pulseMerges(deps, repoId).catch(quiet(null)).then(known => squashedPulls(repo, token, listed, historySquashes(deps, repoId), SQUASH_WAIT_MS, globalThis.fetch, known)).then(read => {
        if (read.behind) trackBehind(deps, read.behind.catch(quiet(null)))
        return read
      }, quiet(none)),
      readingPulls,
    ]) : [none, null]
    const { pulls } = squashed
    if (!await stillAuthorized(res, reader, authorize, access.repo)) return
    // Each commit as the tab draws it, its co-authors with it, told by the
    // agents the app knows now (coauthorsOf): what Pulse counts of it (its
    // lines, its author's time) and the addresses kept not sent.
    const shown = (commit: HistoryCommit) => ({ sha: commit.sha, parents: commit.parents, subject: commit.subject, authorName: commit.authorName,
      authorLogin: commit.authorLogin, authorId: commit.authorId ?? null, coauthors: coauthorsOf(commit), committedAt: commit.committedAt })
    sendJson(res, 200, await withAppUsers(deps.db, { ...body, commits: listed.map(shown),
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

// GET /api/admin/repositories/changes: the files each commit `shas` names
// changes, as the code viewer's Replay plays them (repository-changes.ts),
// within `path`, each commit's kept whole by the commit (historyChanges);
// read as Replay's reads are (readForReplay).
async function handleRepositoryChanges(res: ServerResponse, deps: ManagedHttpDeps, cookie: string | undefined, query: URLSearchParams): Promise<void> {
  const shas = changesAsked(query.get('shas'))
  if (!shas) { sendJson(res, 400, { error: 'bad-request' }); return }
  await readForReplay(res, deps, cookie, query, async (fullName, token, repoId, path) => {
    const changes = await repositoryChanges(fullName, token, shas, historyChanges(deps, repoId))
    return { path, changes: [...changes].map(([sha, read]) => read ? { sha, ...changesWithin(read, path) } : { sha, files: null, more: false }) }
  })
}

// GET /api/admin/repositories/tree: the files commit `commit` holds within
// `path` and their bytes (`sizes`), which Replay starts from and the Treemap
// of a directory too large to open draws (repository-changes.ts
// directoryFiles: the directory's own tree where the commit's is cut short),
// kept whole by the commit and the rules it is read by (historyTreeStore,
// TREES_READ); none (null) for one GitHub has none of. Read as Replay's
// reads are (readForReplay).
async function handleRepositoryTree(res: ServerResponse, deps: ManagedHttpDeps, cookie: string | undefined, query: URLSearchParams): Promise<void> {
  const commit = query.get('commit') ?? ''
  if (!SHA.test(commit)) { sendJson(res, 400, { error: 'bad-request' }); return }
  await readForReplay(res, deps, cookie, query, async (fullName, token, repoId, path) => {
    const tree = await directoryFiles(fullName, token, commit, path, commitTreeKept(deps, repoId))
    return { commit, path, ...tree ?? { files: null, sizes: null, cut: false } }
  })
}

// The files repository `repoId`'s commits hold, each kept whole by the commit
// and the rules it is read by (historyTreeStore, TREES_READ).
function commitTreeKept(deps: ManagedHttpDeps, repoId: number) {
  const store = historyTreeStore<CommitTree>(deps.db, deps.config.debug)
  return { read: async (sha: string) => {
    const value = (await store.read(`${repoId}\0${TREES_READ}\0${sha}`))?.value
    return value && Array.isArray(value.files) && Array.isArray(value.sizes) && value.sizes.length === value.files.length ? value : null
  }, write: (sha: string, tree: CommitTree) => store.write(`${repoId}\0${TREES_READ}\0${sha}`, tree, Date.now()) }
}

// What Replay reads of repository `repoId` within `path` (`read`, with its
// name and the reader's token), as the history is read: with the reader's
// own GitHub access, within their grants as the code is, a directory they
// reach all of, and sent once access is checked again.
async function readForReplay(res: ServerResponse, deps: ManagedHttpDeps, cookie: string | undefined, query: URLSearchParams,
  read: (fullName: string, token: string | null, repoId: number, path: string) => Promise<object>): Promise<void> {
  const asked = repositoryQuery(res, query)
  if (!asked) return
  const { repoId, path } = asked
  const authorize = (handed = false) => authorizeRepository(res, deps, cookie, repoId, path, { handed, whole: true })
  const access = await authorize(true)
  if (!access) return
  try {
    const reader = await repositoryReader(deps, access.user.id, access.repo)
    const body = await read(access.repo.fullName, reader.readToken(), repoId, path)
    if (!await stillAuthorized(res, reader, authorize, access.repo)) return
    sendJson(res, 200, body)
  } catch (err) {
    answerGithubFailure(res, err)
  }
}

// The files repository `repoId`'s commits change, kept by each commit
// (historyChangeStore, repository-changes.ts repositoryChanges).
function historyChanges(deps: ManagedHttpDeps, repoId: number): ChangesStore {
  const store = historyChangeStore<CommitChanges>(deps.db, deps.config.debug)
  const keyOf = (sha: string) => `${repoId}\0${sha}`
  return {
    async read(shas) {
      const kept = await store.readMany(shas.map(keyOf))
      return new Map(shas.flatMap(sha => {
        const value = kept.get(keyOf(sha))?.value
        return value && Array.isArray(value.files) ? [[sha, value] as const] : []
      }))
    },
    write: (sha, changes) => store.write(keyOf(sha), changes, Date.now()),
  }
}

// How long what readWholeRepository read is answered as kept, unread again;
// and how long one read is answered as kept even where it is asked for afresh.
const REPOSITORY_READ_FRESH_MS = 2 * 60_000
const REPOSITORY_READ_FLOOR_MS = 10_000
// How long a history's answer waits on GitHub looking up the pull requests
// squashed into its commits (handleRepositoryHistory).
const SQUASH_WAIT_MS = 1500
// The repositories' reads being read, first or again, behind a kept answer or
// as asked for afresh, by key: one at a time, those asking meanwhile
// answered by it.
const repositoryRereads = new Map<string, Promise<unknown>>()
// A read GitHub refused, not failed: its credential or the GitHub App's
// permission for it withdrawn (Issues, Pull requests, Checks), the
// repository or what was asked of it gone. What was kept of it goes too.
const refusedRead = (err: unknown) => err instanceof GithubApiError
  && (err.status === 401 || err.status === 403 || err.status === 404 || err.message === 'github-status-403')

// What `read` answers of a repository, kept by `key` (its id first) for every
// reader (repositoryReadStore), each one's access checked as they ask before
// this: answered as kept for REPOSITORY_READ_FRESH_MS, then, while it is
// kept, answered at once and read again behind it for the next to ask, the
// read tracked (serverless, its invocation kept alive till it settles,
// deps.waitUntil); `kept` where it was, or where reading it again
// failed as `keepThrough` lets it. One asked for afresh (`fresh`) is read
// now, unless it was read REPOSITORY_READ_FLOOR_MS since, what was kept
// answered where that read fails. Those asking for one not kept while it is
// read, as a tab's first readers do together, are answered by that read. One GitHub refuses to read again is no
// longer kept: the next to ask is refused as GitHub refused it. `at` is when
// what it answers was read. With `stamp`, the repository's change stamp
// (stampOf), one kept is read again, behind it or afresh, only where the
// stamp moved since it was read whole again (the stamp read before it
// was), or that was STAMP_TRUSTED_MS ago or longer; else it is kept as read
// now, as GitHub would answer it. One read the first time, none's stamp
// asked for, is read whole once more before its stamp keeps it.
const STAMP_TRUSTED_MS = 60 * 60_000
async function keptAnswer<T extends object>(deps: ManagedHttpDeps, key: string, read: () => Promise<T>,
  keepThrough: (err: unknown) => boolean = () => false, fresh = false, stamp: Stamp | null = null): Promise<{ value: T; kept: boolean; at: number }> {
  const store = repositoryReadStore(deps.db, deps.config.debug)
  // One kept longer than a day, not yet removed (pruneKept removes them as
  // others are written), is none.
  const stored = await store.read(key)
  const held = stored && Date.now() - stored.at < REPOSITORY_READ_KEPT_MS ? stored : null
  // The stamp what is kept was read whole at, and when (`read`).
  const stampKey = `${key}\0stamp`
  // Read, and kept as read when it was, which it is said read at, with the
  // stamp read before it (`began`), where one was.
  const readKept = async (began: string | null = null) => {
    try {
      const value = await read()
      const at = Date.now()
      await store.write(key, value, at)
      if (began !== null) await store.write(stampKey, { stamp: began, read: at }, at)
      return { value, at, kept: false }
    } catch (err) {
      if (refusedRead(err)) await store.remove(key)
      throw err
    }
  }
  // Read whole again, or kept as read now where the repository's stamp
  // hasn't moved since it was.
  const refresh = async () => {
    if (held && stamp) {
      const [told, current] = await Promise.all([store.read(stampKey), stamp().catch(() => null)])
      const was = told?.value as { stamp?: unknown; read?: unknown } | undefined
      if (current !== null && was?.stamp === current && typeof was.read === 'number' && Date.now() - was.read < STAMP_TRUSTED_MS) {
        const at = Date.now()
        await store.write(key, held.value, at)
        return { value: held.value as T, at, kept: true }
      }
      return readKept(current)
    }
    return readKept()
  }
  const reread = () => {
    let reading = repositoryRereads.get(key)
    if (!reading) {
      reading = refresh().finally(() => repositoryRereads.delete(key))
      repositoryRereads.set(key, reading)
    }
    return reading as Promise<{ value: T; at: number; kept: boolean }>
  }
  const age = held ? Date.now() - held.at : Infinity
  const now = fresh && age >= REPOSITORY_READ_FLOOR_MS
  if (held && !now) {
    if (age >= REPOSITORY_READ_FRESH_MS && !repositoryRereads.has(key)) {
      // Its failure leaves the kept answer sent until it is a day old, so it is said.
      trackBehind(deps, reread().catch((err: unknown) => { console.warn('managed: repository read failed:', err) }))
    }
    return { value: held.value as T, kept: true, at: held.at }
  }
  try {
    return await reread()
  } catch (err) {
    if (held && ((now && !refusedRead(err)) || keepThrough(err))) return { value: held.value as T, kept: true, at: held.at }
    throw err
  }
}

// Repository `repoId`'s change stamp (repository-stamp.ts), read with `token`
// at most every REPOSITORY_READ_FLOOR_MS by every reader together, for its
// kept answers to be read again only where it moved (keptAnswer); `also`
// what else such an answer moves with, as a period's days do.
type Stamp = () => Promise<string>
const stampOf = (deps: ManagedHttpDeps, repoId: number, fullName: string, token: string, also = ''): Stamp => async () =>
  `${(await keptAnswer(deps, `${repoId}\0stamp\0${STAMP_READ}`, () => repositoryStamp(fullName, token), undefined, true)).value.stamp}${also}`
// The day it is (UTC), as a period's answer moves with it.
const today = () => `\0${Math.floor(Date.now() / (24 * 60 * 60_000))}`

// The pages of repository `repoId`'s history kept (historyPageStore), each by
// the commit it starts at (repository-history.ts historyFrom) and the rules
// its co-authors were read by (commit-coauthors.ts COAUTHORS_READ), those
// telling each commit's co-authors (kept since they are read), and with
// `graphql`, only those read with GraphQL, telling its lines and the accounts
// its co-authors' addresses are (a page GitHub's REST API listed tells
// neither), and with `marks`, only those telling the marks agents left on
// its commits by the rules they are read by now (app-agents.ts
// AGENT_MARKS_READ), as the Agents tab reads them; the rest read again.
function historyPages(deps: ManagedHttpDeps, repoId: number, graphql: boolean, marks = false): HistoryPages {
  const store = historyPageStore<HistoryCommit[]>(deps.db, deps.config.debug)
  const keyOf = (top: string) => `${repoId}\0${COAUTHORS_READ}\0${top}`
  const told = (tops: string[], kept: Map<string, { value: HistoryCommit[] }>) => new Map(tops.flatMap(top => {
    const page = kept.get(keyOf(top))?.value
    return Array.isArray(page) && page.every(commit => Array.isArray(commit.named)) && (!graphql || page.every(commit => commit.additions != null))
      && (!marks || page.every(commit => commit.marked === AGENT_MARKS_READ)) ? [[top, page] as const] : []
  }))
  return {
    read: async tops => told(tops, await store.readMany(tops.map(keyOf))),
    async readFirst(first, then) {
      const kept = await store.readFirst(first.map(keyOf), then.map(keyOf))
      return { first: kept.first, pages: told(kept.first ? first : then, kept.found) }
    },
    write: (top, commits) => store.write(keyOf(top), commits, Date.now()),
  }
}

// Whether a pull request brought each of repository `repoId`'s commits, as
// the Agents tab looks it up of those an agent marked (repository-agents.ts
// pulledCommits), kept by the commit.
function commitPulls(deps: ManagedHttpDeps, repoId: number): CommitPulls {
  const store = commitPullStore<{ pulled: boolean }>(deps.db, deps.config.debug)
  const keyOf = (sha: string) => `${repoId}\0${sha}`
  return {
    async read(shas) {
      const kept = await store.readMany(shas.map(keyOf))
      return new Map(shas.flatMap(sha => {
        const pulled = kept.get(keyOf(sha))?.value?.pulled
        return typeof pulled === 'boolean' ? [[sha, pulled] as const] : []
      }))
    },
    write: (sha, pulled) => store.write(keyOf(sha), { pulled }, Date.now()),
  }
}

// Repository `repoId`'s branches' tips as the Agents tab looks them up
// (repository-agents.ts BranchTips), kept by the commit and the rules their
// messages' marks were read by (app-agents.ts AGENT_MARKS_READ).
function branchTips(deps: ManagedHttpDeps, repoId: number): BranchTips {
  const store = branchTipStore<BranchTip>(deps.db, deps.config.debug)
  const keyOf = (sha: string) => `${repoId}\0${AGENT_MARKS_READ}\0${sha}`
  return {
    async read(shas) {
      const kept = await store.readMany(shas.map(keyOf))
      return new Map(shas.flatMap(sha => { const tip = kept.get(keyOf(sha))?.value; return tip ? [[sha, tip] as const] : [] }))
    },
    write: (sha, tip) => store.write(keyOf(sha), tip, Date.now()),
  }
}

// The commits repository `repoId`'s app agents' accounts authored from a
// head, as the Agents tab reads them (repository-agents.ts AuthoredCommits),
// kept by it and the rules their messages' marks were read by
// (AGENT_MARKS_READ).
function authoredCommits(deps: ManagedHttpDeps, repoId: number) {
  const store = authoredCommitStore<AuthoredCommit[]>(deps.db, deps.config.debug)
  const keyOf = (key: string) => `${repoId}\0${AGENT_MARKS_READ}\0${key}`
  return {
    read: async (key: string) => { const kept = (await store.read(keyOf(key)))?.value; return Array.isArray(kept) ? kept : null },
    write: (key: string, commits: AuthoredCommit[]) => store.write(keyOf(key), commits, Date.now()),
  }
}

// How long a repository's pull requests or issues kept (keptList) are taken
// as they are before those updated since are read: less than their readers
// keep their answers (keptAnswer), that one read of them serves them all.
const LIST_FRESH_MS = 30_000
// Each repository's reads of its pull requests, and of its issues, by them
// and its id: one at a time, each after those asked before it.
const listReads = new Map<string, Promise<unknown>>()

// A repository's pull requests or issues, as kept in `store` by `key`
// (repository-pulls.ts readList, `read`), read on where they were read
// LIST_FRESH_MS ago or longer, or not as far back as `need`: as far back as
// it, for the Pulse; for the Agents tab (null), as far back as they were
// read, those updated since read (a read not finished, on), else their
// first page. Not to be read further back (`further` false): those kept,
// none where none are, where they are not read as far as `need`, or a read
// of them is not finished, those updated since read alone. One read of a
// repository's at a time, the rest after it, from what it kept.
function keptList<L extends Listed<unknown>>(store: KeptStore<L>, key: string, read: (since: number, kept: L | null, need: number) => Promise<L>,
  need: number | null, further = true): Promise<L | null> {
  const reading = (listReads.get(key) ?? Promise.resolve()).catch(() => {}).then(async () => {
    const kept = await store.read(key)
    const list = kept?.value ?? null
    if (list && Date.now() - kept!.at < LIST_FRESH_MS && (need === null || pullsReadTo(list) <= need)) return list
    if (!further && need !== null && (!list || list.next || pullsReadTo(list) > need)) return list
    const since = pulseSince(52, Date.now())
    const listed = await read(since, list, need ?? (list ? list.next ? since : list.reach ?? since : Date.now()))
    await store.write(key, listed, Date.now())
    return listed
  })
  listReads.set(key, reading)
  void reading.catch(() => {}).finally(() => { if (listReads.get(key) === reading) listReads.delete(key) })
  return reading
}
// Repository `repoId`'s pull requests (keptList), kept by how agents are
// told too; those kept alone, not read further back (`further` false).
function keptPulls(deps: ManagedHttpDeps, repoId: number, fullName: string, token: string, need: number | null): Promise<PullList>
function keptPulls(deps: ManagedHttpDeps, repoId: number, fullName: string, token: string, need: number, further: false): Promise<PullList | null>
function keptPulls(deps: ManagedHttpDeps, repoId: number, fullName: string, token: string, need: number | null, further = true) {
  return keptList(pullListStore<PullList>(deps.db, deps.config.debug), `${repoId}\0${PULLS_READ_VERSION}\0${AGENTS_READ_VERSION}\0${PULSE_YEAR_VERSION}`,
    (since, kept, asked) => readPulls(fullName, token, since, kept, globalThis.fetch, asked), need, further)
}
// Repository `repoId`'s issues (keptList).
const keptIssues = (deps: ManagedHttpDeps, repoId: number, fullName: string, token: string, need: number | null) =>
  keptList(issueListStore<IssueList>(deps.db, deps.config.debug), `${repoId}\0${ISSUES_LIST_READ_VERSION}`,
    (since, kept, asked) => readIssues(fullName, token, since, kept, globalThis.fetch, asked), need) as Promise<IssueList>

// What is kept by `key` (keptAnswer), read now where it was read
// REPOSITORY_READ_FRESH_MS ago or longer, not behind: for an answer that is
// kept as fresh itself, as told of it (the Agents tab's).
async function currentAnswer<T extends object>(deps: ManagedHttpDeps, key: string, read: () => Promise<T>, stamp: Stamp) {
  const stored = await repositoryReadStore(deps.db, deps.config.debug).read(key)
  return keptAnswer(deps, key, read, undefined, !stored || Date.now() - stored.at >= REPOSITORY_READ_FRESH_MS, stamp)
}

// Repository `repoId`'s default branch's head, as its tabs read it: as the
// Commits tab's branches last told it (`heads`), where they were read
// fresh, else read alone and kept (`pulse-head`), read now where that is no
// longer fresh as asked (`current`); whether it was kept (`kept`), GitHub
// asked for none of it.
async function defaultTip(deps: ManagedHttpDeps, repoId: number, fullName: string, token: string, current = false): Promise<{ sha: string | null; kept: boolean }> {
  const heads = await repositoryReadStore(deps.db, deps.config.debug).read(`${repoId}\0heads`)
  const all = heads && Date.now() - heads.at < REPOSITORY_READ_FRESH_MS ? heads.value as AllHeads : null
  const tip = all?.heads.find(head => head.name === all.defaultBranch)?.sha
  if (typeof tip === 'string' && SHA.test(tip)) return { sha: tip, kept: true }
  const head = async () => ({ sha: await defaultHead(fullName, token) })
  const stamp = stampOf(deps, repoId, fullName, token)
  const read = await (current ? currentAnswer(deps, `${repoId}\0pulse-head`, head, stamp) : keptAnswer(deps, `${repoId}\0pulse-head`, head, undefined, false, stamp))
  return { sha: read.value.sha, kept: read.kept }
}

// What the Pulse keeps of repository `repoId`'s pull requests merged, as
// it tells by them whose its year's commits are (pulseCommits, agentMerges).
const pulseMergesKey = (repoId: number) => `${repoId}\0pulse-merges\0${PULSE_YEAR_VERSION}`

// The pull requests merged as the Pulse last read them through (a read not
// finished, none), for the Commits tab to tell those squashed by
// (repository-squashes.ts KnownMerges): each's merge commit and its number
// (none of one read before numbers were), every one merged from as far
// back as the read reaches (the year's start, or as far as a period needed)
// till the newest read among them; null where none is kept.
async function pulseMerges(deps: ManagedHttpDeps, repoId: number): Promise<KnownMerges | null> {
  const kept = (await repositoryReadStore(deps.db, deps.config.debug).read(pulseMergesKey(repoId)))?.value as AgentMerges | undefined
  if (!kept || kept.next || kept.through === null || !Array.isArray(kept.pulls)) return null
  return { numbers: new Map(kept.pulls.map(([sha, , number]) => [sha, number ?? null])), from: Math.max(kept.reach ?? Number.NEGATIVE_INFINITY, pulseSince(52, Date.now())),
    to: kept.through }
}

// The pull requests squashed into repository `repoId`'s commits, kept by
// each commit and the rules their commits' co-authors were read by
// (COAUTHORS_READ), null for one none was (repository-squashes.ts
// squashedPulls); one kept before its commits' co-authors were read, read
// again.
function historySquashes(deps: ManagedHttpDeps, repoId: number): Squashes {
  const store = historySquashStore<SquashedPull | null>(deps.db, deps.config.debug)
  const keyOf = (sha: string) => `${repoId}\0${COAUTHORS_READ}\0${sha}`
  return {
    async read(shas) {
      const kept = await store.readMany(shas.map(keyOf))
      return new Map(shas.flatMap(sha => {
        const entry = kept.get(keyOf(sha))
        return entry && (entry.value === null || (Array.isArray(entry.value.commits) && entry.value.commits.every(commit => Array.isArray(commit.named))))
          ? [[sha, entry.value] as const] : []
      }))
    },
    write: (sha, pull) => store.write(keyOf(sha), pull, Date.now()),
  }
}

// What the whole of repository `repoId` gives in GraphQL (`read`, with its
// name and a token), read as browsing is, with the reader's own GitHub
// access: only by a reader whose grants reach all of it, with a token, and
// sent once access is checked again after it is read; what `key` names kept
// (keptAnswer), sent as kept, its reader's access checked as they ask; with
// `readAt`, when it was read from GitHub, one kept as old as it was kept, so
// that a reader holding two reads of the same can tell the later.
async function readWholeRepository(res: ServerResponse, deps: ManagedHttpDeps, cookie: string | undefined, repoId: number,
  read: (fullName: string, token: string) => Promise<object>, key: string, readAt = false, stamped = false): Promise<void> {
  await answerWholeRepository(res, deps, cookie, repoId, async (fullName, token) => {
    const { value, kept, at } = await keptAnswer(deps, `${repoId}\0${key}`, () => read(fullName, token), undefined, false, stamped ? stampOf(deps, repoId, fullName, token) : null)
    return { value: readAt ? { ...value, readAt: at } : value, kept }
  })
}

// What `answer` gives of the whole of repository `repoId` (with its name and
// a token), as readWholeRepository reads it: sent at once where it was kept,
// else once access is checked again, with the app's users it names
// (github-users.ts), never kept with it; or what `unread` tells of it, the
// app's alone, once the app's access is checked, GitHub then never asked.
async function answerWholeRepository(res: ServerResponse, deps: ManagedHttpDeps, cookie: string | undefined, repoId: number,
  answer: (fullName: string, token: string, user: StoredUser) => Promise<{ value: object; kept: boolean }>,
  unread: () => Promise<object | null> = () => Promise.resolve(null)): Promise<void> {
  const access = await wholeRepositoryAccess(deps, cookie, repoId, { handed: true })
  if ('error' in access) { sendRefusal(res, access); return }
  const told = await unread()
  if (told) { sendJson(res, 200, await withAppUsers(deps.db, told)); return }
  const read = await readWholeRepositoryOf(deps, access, answer, () => wholeRepositoryAccess(deps, cookie, repoId))
  if ('error' in read) { sendRefusal(res, read); return }
  sendJson(res, 200, await withAppUsers(deps.db, read.value))
}

// What a request is refused, as its answer tells it.
type Refusal = { status: number; error: string; retryAfter?: number }
const refusal = (status: number, error: string, retryAfter?: number | null): Refusal => ({ status, error, ...retryAfter == null ? {} : { retryAfter } })
function sendRefusal(res: ServerResponse, { status, error, retryAfter }: Refusal) {
  sendJson(res, status, { error }, retryAfter == null ? {} : { 'retry-after': String(retryAfter) })
}
// GitHub's failure `err`, as a request is refused for it: a token GitHub
// rejects told as GitHub failing (502), never as the reader's session refused.
const githubRefusal = (err: GithubApiError) => refusal(err.status === 401 ? 502 : err.status, err.message, err.retryAfter)
// The whole of repository `repo`, where the session `cookie` names may
// read all of it, and who reads it; else why not: none of it
// (`no-repository`), or only some (`no-directory`). `repo` its id, or its
// name (`owner/name`), which the one connected repository its reader reads
// answers to: one none has, or several, is none of theirs.
type WholeAccess = { repo: SelectedRepo; user: StoredUser }
async function wholeRepositoryAccess(deps: ManagedHttpDeps, cookie: string | undefined, repo: number | string, { handed = false } = {}): Promise<WholeAccess | Refusal> {
  const s = await readSession(deps.config, deps.db, cookie, Date.now(), { handed })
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
// What `answer` reads of the whole of the repository `access` lets its
// reader read, with their own GitHub access: as kept, else with that access
// and `reauthorize`'s checked again after; else why it was refused.
async function readWholeRepositoryOf<T>(deps: ManagedHttpDeps, access: WholeAccess, answer: (fullName: string, token: string, user: StoredUser) => Promise<{ value: T; kept: boolean }>,
  reauthorize: () => Promise<WholeAccess | Refusal>): Promise<{ value: T; kept: boolean } | Refusal> {
  try {
    const reader = await repositoryReader(deps, access.user.id, access.repo)
    const token = reader.readToken()
    if (!token) return refusal(403, 'github-token-required')
    const answered = await answer(access.repo.fullName, token, access.user)
    if (answered.kept) return answered
    await reader.recheckAccess()
    const current = await reauthorize()
    if ('error' in current) return current
    if (!sameRepository(current.repo, access.repo)) return refusal(409, 'repository-changed')
    return answered
  } catch (err) {
    if (err instanceof GithubApiError) return githubRefusal(err)
    throw err
  }
}

// The patch `patch` names (npm-patch.ts), and where it was read (`source`),
// read of the whole of its repository as readWholeRepositoryOf reads it,
// with its reader's own GitHub access, and held to its hash: as kept, for
// good (patchStore), else with that access checked again after; one named
// without its path looked for among its commit's patches (foundPatch), of a
// repository whose dependency review is on alone; one named by its hash
// alone as kept alone (keptPatchOf); else why it was refused. Its failing to
// read or to apply throws.
async function npmPatchOf(deps: ManagedHttpDeps, cookie: string | undefined, patch: RequestedPatch): Promise<ReadPatch | Refusal> {
  if (!('repoId' in patch)) return keptPatchOf(deps, cookie, patch.hash)
  const access = await wholeRepositoryAccess(deps, cookie, patch.repoId)
  if ('error' in access) return access
  const { repoId } = access.repo, { hash, commit, path } = patch
  const read = await readWholeRepositoryOf(deps, access, async (fullName, token) => {
    const asked: GithubAsked = { github: false }, kept = patchStore(deps.db, deps.config.debug)
    const listed = async () => (await deps.db.repoDependencyReview(repoId))?.enabled ? repositoryTree(fullName, token, commit, commitTreeKept(deps, repoId)) : null
    const value = path === undefined ? await foundPatch(fullName, token, { hash, repoId, commit }, kept, listed, asked)
      : await readPatch(fullName, token, { hash, repoId, commit, path }, kept, asked)
    return { value, kept: !asked.github }
  }, () => wholeRepositoryAccess(deps, cookie, repoId))
  return 'error' in read ? read : read.value
}
// The patch `hash` names as kept, of a connected repository its reader may
// read all of, the first of theirs that keeps it (npm-patch.ts keptPatch), as
// readWholeRepositoryOf reads what is kept, GitHub asked for none of it; else
// `404 patch-not-kept`, as one never read here, or read only of a repository
// they can't read all of, is none of theirs.
async function keptPatchOf(deps: ManagedHttpDeps, cookie: string | undefined, hash: string): Promise<ReadPatch | Refusal> {
  const s = await readSession(deps.config, deps.db, cookie, Date.now())
  if (s == null) return refusal(401, 'unauthenticated')
  if (!roleAtLeast(s.user.role, 'view')) return refusal(403, 'forbidden')
  const grants = await repositoryGrants(deps, s.user)
  const readable = grants.repos.flatMap(repo => { const whole = wholeAccessIn(grants, s.user, repo.repoId); return 'error' in whole ? [] : [whole] })
  const held = await keptPatch(readable.map(one => one.repo.repoId), hash, patchStore(deps.db, deps.config.debug))
  const access = held && readable.find(one => one.repo.repoId === held.source.repoId)
  if (!access) return refusal(404, 'patch-not-kept')
  const read = await readWholeRepositoryOf(deps, access, () => Promise.resolve({ value: held, kept: true }), () => wholeRepositoryAccess(deps, cookie, access.repo.repoId))
  return 'error' in read ? read : read.value
}
// The patch a request's fields name, as npm-patch.ts requestedPatch takes them.
const patchFields = (field: (key: string) => unknown) => requestedPatch({ hash: field('patchHash'), repoId: field('patchRepoId'), commit: field('patchCommit'), path: field('patchPath') })

// GET /api/admin/repositories/issues: what the code viewer's Issues and Pull
// requests tabs show (repository-issues.ts): `kind`'s open or closed
// (`state`), a page at a time, on from the cursor `after` names. They are
// the whole repository's, read as readWholeRepository reads them, kept with
// open pull requests' commits, which they never tell (keptPullCommits reads
// them).
async function handleRepositoryIssues(res: ServerResponse, deps: ManagedHttpDeps, cookie: string | undefined, query: URLSearchParams): Promise<void> {
  const repoId = askedRepoId(query)
  const kind = query.get('kind')
  const state = query.get('state') ?? 'open'
  const after = query.get('after')
  if (repoId === null || (kind !== 'issues' && kind !== 'pulls') || (state !== 'open' && state !== 'closed')
    || (after !== null && !ISSUES_CURSOR.test(after))) { sendJson(res, 400, { error: 'bad-request' }); return }
  await answerWholeRepository(res, deps, cookie, repoId, async (fullName, token) => {
    const { value: { commits: _commits, ...page }, kept, at } = await keptAnswer(deps, issuesKey(repoId, kind, state, after),
      async () => ({ kind, state, ...await repositoryIssues(fullName, token, kind, state, after) }), undefined, false,
      // An issue's tile tells nothing its update time doesn't move with; a
      // pull request's, its checks.
      kind === 'issues' ? stampOf(deps, repoId, fullName, token) : null)
    return { value: { ...page, readAt: at }, kept }
  })
}
// What GET issues keeps a page of a repository's `kind` by, `state` ones on
// from the cursor `after` names.
const issuesKey = (repoId: number, kind: string, state: string, after: string | null) => `${repoId}\0issues\0${ISSUES_READ_VERSION}\0${kind}\0${state}\0${after ?? ''}`
// What a team's Dependencies keeps a page of a repository's open pull
// requests by (teamOpenPulls), on from the cursor `after` names, those
// carrying `label` alone where it names one: pages of their own, of less
// each than GET issues'.
const openPullsKey = (repoId: number, after: string | null, label: string | null) =>
  `${repoId}\0open-pulls\0${OPEN_PULLS_READ}\0${after ?? ''}${label === null ? '' : `\0label\0${label}`}`

// GET /api/admin/repositories/agents: what the code viewer's Agents tab
// reconstructs agents' sessions from (repository-agents.ts): a page
// of pull requests below the one the cursor `pulls` names, of those kept for
// the Pulse too (keptPulls), and of the default branch's commits on from
// `commits`, the first page, naming neither, with issues and branches. They
// are the whole repository's (readWholeRepository).
async function handleRepositoryAgents(res: ServerResponse, deps: ManagedHttpDeps, cookie: string | undefined, query: URLSearchParams): Promise<void> {
  const repoId = askedRepoId(query)
  const cursors = { pulls: query.get('pulls'), commits: query.get('commits') }
  if (repoId === null || (cursors.pulls !== null && !ISSUES_CURSOR.test(cursors.pulls))
    || (cursors.commits !== null && !COMMITS_CURSOR.test(cursors.commits))) {
    sendJson(res, 400, { error: 'bad-request' }); return
  }
  await readWholeRepository(res, deps, cookie, repoId, (fullName, token) => repositoryAgents(fullName, token, cursors, historyPages(deps, repoId, true, true),
    commitPulls(deps, repoId), { pulls: () => keptPulls(deps, repoId, fullName, token, null), issues: () => keptIssues(deps, repoId, fullName, token, null),
      head: async () => (await defaultTip(deps, repoId, fullName, token, true)).sha,
      heads: async () => (await currentAnswer<AllHeads>(deps, `${repoId}\0heads`, () => repositoryAllHeads(fullName, token), stampOf(deps, repoId, fullName, token))).value,
      tips: branchTips(deps, repoId), authored: authoredCommits(deps, repoId) }),
    `agents\0${AGENTS_READ_VERSION}\0${cursors.pulls ?? ''}\0${cursors.commits ?? ''}`, false, true)
}

// GET /api/admin/repositories/item: the issue or pull request numbered
// `number`, as the code viewer's popup for it shows it (repository-issues.ts
// repositoryItem). It is the whole repository's (readWholeRepository).
async function handleRepositoryItem(res: ServerResponse, deps: ManagedHttpDeps, cookie: string | undefined, query: URLSearchParams): Promise<void> {
  const repoId = askedRepoId(query)
  const number = itemNumber(query.get('number'))
  if (repoId === null || number === null) { sendJson(res, 400, { error: 'bad-request' }); return }
  await readWholeRepository(res, deps, cookie, repoId, (fullName, token) => repositoryItem(fullName, token, number), `item\0${ISSUES_READ_VERSION}\0${number}`, true)
}

// GET /api/admin/repositories/pull: pull request `number`, as its diff page
// shows it (repository-pull.ts repositoryPull), the commits its changes read
// between with it. It is the whole repository's (answerWholeRepository),
// read anew each time, as its head moves with each push: GitHub answers
// one unchanged as such, without counting it against the reader's rate.
async function handleRepositoryPull(res: ServerResponse, deps: ManagedHttpDeps, cookie: string | undefined, query: URLSearchParams): Promise<void> {
  const repoId = askedRepoId(query)
  const number = itemNumber(query.get('number'))
  if (repoId === null || number === null) { sendJson(res, 400, { error: 'bad-request' }); return }
  await answerWholeRepository(res, deps, cookie, repoId, async (fullName, token) => ({ value: await repositoryPull(fullName, token, number), kept: false }))
}

// The issue's or pull request's number `text` names, as GraphQL takes one
// (an Int, at most 2³¹ − 1); null for none.
function itemNumber(text: string | null): number | null {
  const number = Number(text)
  return /^[1-9]\d{0,9}$/u.test(text ?? '') && number <= 2 ** 31 - 1 ? number : null
}

// GET /api/admin/repositories/pull-dependencies: the package versions pull
// request `number`'s lockfiles add (pull-dependencies.ts), what its base's and head's
// commits tell kept by them (pullDependencyKept), its `number` with them.
// They are the whole repository's (answerWholeRepository), the commits they
// are of kept by its number as its popup's item is, its head moving with each
// push, what they tell kept by them alone, not again. With `review=1`,
// as an open one's are asked, where the repository reviews dependencies,
// each version's review (pull-dependency-reviews.ts), read afresh as each
// asks, reviews being published meanwhile; its baseline kept, where the host
// registered no reviewed dependencies, which are asked in its place.
// Up to MAX_ASKED_PULLS pull requests asked together (`numbers=1,2,3`) are
// answered together, as many read at once as PULLS_AT_ONCE, `{ pulls }`,
// each's answer, else `{ number, error }` where GitHub fails it, with one
// check of its access before and one after, but where each was kept. With
// `review=1`, the lines its versions wanting reviews change, where they are
// counted already (`deltas`, teamDeltas), as a team's Dependencies tells them;
// and each version it adds told the reader's own draft of it (`draft`,
// pull-dependency-reviews.ts reviewedDependencies), as reviewing them
// together shows it before each is read. With `remaining=1` too, those the
// reader reviewed (`yours`) left out of what each adds, of how many want
// reviews (`toReview`), and so of the lines told, as that page asks for them.
const MAX_ASKED_PULLS = 20
const PULLS_AT_ONCE = 3
async function handleRepositoryPullDependencies(res: ServerResponse, deps: ManagedHttpDeps, cookie: string | undefined, query: URLSearchParams): Promise<void> {
  const repoId = askedRepoId(query)
  const review = query.get('review') === '1'
  const remaining = query.get('remaining') === '1'
  // As an open one's tile on the Pull requests tab asks (`listed=1`): each
  // by the commits the page it is of names, where one kept names them
  // (keptPullCommits); else by its number, kept a while, as a popup's.
  const tiles = query.get('listed') === '1'
  const listed = query.get('numbers')
  const numbers = listed === null ? [itemNumber(query.get('number'))] : listed.split(',').map(text => itemNumber(text))
  if (repoId === null || numbers.length > MAX_ASKED_PULLS || numbers.some(number => number === null) || new Set(numbers).size < numbers.length
    || !['1', null].includes(query.get('review')) || !['1', null].includes(query.get('listed')) || !['1', null].includes(query.get('remaining'))
    || (remaining && !review)) { sendJson(res, 400, { error: 'bad-request' }); return }
  await answerWholeRepository(res, deps, cookie, repoId, async (fullName, token, user) => {
    const commits = tiles ? await keptPullCommits(deps, repoId, numbers as number[]) : new Map<number, PullCommits>()
    if (listed === null) {
      const answer = await pullDependencyAnswer(deps, fullName, token, user, repoId, numbers[0]!, review, commits.get(numbers[0]!), undefined, remaining)
      return review ? { ...answer, value: { ...answer.value, ...await withDeltas(deps, [answer.value]) } } : answer
    }
    const answers = await pullDependencyAnswers(deps, fullName, token, user, repoId, numbers as number[], review, commits, undefined, remaining)
    return { value: { pulls: answers.value, ...review ? await withDeltas(deps, answers.value) : {} }, kept: answers.kept }
  })
}

// Pull requests `numbers`' answers (pullDependencyAnswer), as many read at
// once as PULLS_AT_ONCE, by the commits `commits` names of each where it
// does, else `{ number, error }` where GitHub fails it; and whether all of
// them were kept. The Stasis builds they want asked for together, once all
// are known, so the one of highest priority is built first; or added to
// `wants`, where given, for its caller to ask for with others. Where
// `remaining`, each without the versions its reader reviewed.
async function pullDependencyAnswers(deps: ManagedHttpDeps, fullName: string, token: string, user: StoredUser, repoId: number, numbers: number[], review: boolean,
  commits: Map<number, PullCommits> | undefined, wants?: StasisWant[], remaining = false) {
  const asking = wants ?? []
  const answers = await eachOf(numbers, PULLS_AT_ONCE, number => pullDependencyAnswer(deps, fullName, token, user, repoId, number, review, commits?.get(number), asking, remaining)
    .catch((err: unknown) => {
      // GitHub asked, though it failed: its access asked again after.
      if (err instanceof GithubApiError) return { value: { number, error: err.message }, kept: false }
      throw err
    }))
  if (!wants) stasisReader(deps).build(asking)
  return { value: answers.map(({ value }) => value), kept: answers.every(({ kept }) => kept) }
}

// Pull request `number`'s answer, as the endpoint gives it, and whether all
// of it was kept, GitHub asked for none of it: its base's and head's commits
// as a page of its repository's open pull requests read them (`commits`,
// kept and read again as that page is), else as kept by its number. The
// Stasis builds it wants asked for once its review is known (askBuilds).
// Each version it adds told its reader's own draft of it, and where
// `remaining`, those they reviewed left out (reviewedDependencies).
async function pullDependencyAnswer(deps: ManagedHttpDeps, fullName: string, token: string, user: StoredUser, repoId: number, number: number, review: boolean,
  commits?: PullCommits, wants?: StasisWant[], remaining = false) {
  const kept = pullDependencyKept(deps, repoId)
  const reading: { told?: PullDependencies } = {}
  // Where its review is on, those of lockfiles it leaves out told to none,
  // whoever asks.
  const setting = await deps.db.repoDependencyReview(repoId)
  // Where its review is on, whether it is into a branch other than the
  // default (`intoOther`, where its review is asked for); and where the host
  // names bases, one into the default branch read without its merge base,
  // its review asked for or not (`baseless`, pull-dependencies.ts), nor any
  // Stasis build of it made: the branch's own state is told apart.
  const repo = setting?.enabled ? (await deps.db.listSelectedRepos()).find(row => row.repoId === repoId) : undefined
  const defaultBranch = repo ? repo.cachedDefaultBranch ?? repo.defaultBranch : null, into = deps.reviewedDependencies?.base ? defaultBranch : null
  // With the branches they are of, where told, kept with them.
  const answered = commits ? { value: { baseRef: commits.baseRef, headRef: commits.headRef, fork: commits.fork, commits: `${commits.base}...${commits.head}` }, kept: true }
    : await keptAnswer(deps, `${repoId}\0pull-commits\0${PULL_DEPENDENCIES_READ}\0${number}`, async () => {
      const { told, ...read } = await pullDependenciesAt(fullName, token, number, kept, undefined, undefined, into)
      reading.told = told
      return read
    }, undefined, false, stampOf(deps, repoId, fullName, token))
  // What its commits tell, as read, else as kept by them, else, no longer
  // kept, read again: by those given, without asking GitHub for them.
  const baseless = into !== null && answered.value.baseRef === into
  const held = reading.told ?? (typeof answered.value.commits === 'string' ? await kept.read(pullKey(answered.value.commits, baseless)) : null)
  const pulled = { number, ...held ?? (await pullDependenciesAt(fullName, token, number, kept, undefined, commits, into)).told }
  // With what the stasis.config.json files it holds to reach, each a
  // directory of its own, none waited for; a lockfile's versions those reach
  // not marked as its package manager's alone (withReach).
  const asked: GithubAsked = { github: false }, wanted: StasisWant[] = []
  const scoped = setting?.enabled ? withReach(heldDependencies({ ...pulled, lockfiles: [...pulled.lockfiles, ...await stasisDirectories(deps, fullName, token, repoId, setting.lockfiles,
    pulled.base, pulled.head, asked, wanted, pullRefs(answered.value.baseRef, answered.value.headRef, answered.value.fork), pulled.baseless === true)] }, setting.lockfiles)) : pulled
  const now = review ? await deps.db.repoDependencyReviewState(repoId, user.id, reviewedPackages(scoped)) : null
  // Its review by the lockfiles they were told by, though they have changed
  // since; turned off meanwhile, all of them, as where it is off.
  const state = now && setting?.enabled ? { ...now, lockfiles: setting.lockfiles } : now
  const told = review && !now && setting?.enabled && !(await deps.db.repoDependencyReview(repoId))?.enabled ? pulled : scoped
  const reviewed = deps.reviewedDependencies ?? null
  const { baseline, unread, error } = state && !reviewed ? await baselineFor(fullName, token, repoId, state, baselineKept(deps), lockfileKept(deps, repoId))
    : { baseline: null, unread: [], error: null }
  // Its comments read for reviews, where the host reads them, while it is
  // open (pull-comment-reviews.ts reads whether it is with them).
  const parse = reviewed?.parseComments
  const comments = state && parse ? commentReviews({ fullName, number, token, parse, reviewers: accounts => repoReviewers(deps, repoId, accounts) }) : null
  // The reviews its comments make, as read for its review, the reader's own among them.
  const commented: PublishedReview[] = []
  const noting: CommentReviews | null = comments && (async wanting => {
    const read = await comments(wanting)
    commented.push(...read.reviews)
    return read
  })
  // Each patch its lockfiles name by its hash alone with its file (npm-patch.ts), where its review is in effect.
  const patched = state ? await withPatchFiles(told, repoId, fullName, token, patchStore(deps.db, deps.config.debug), asked) : told
  const bases = new Map<string, ReviewedBase>(), wantedIn = new Map<string[], number>()
  const dependencies = await reviewedDependencies(patched, state, { baseline, baselineUnread: unread, baselineError: error, reviewed, commentReviews: noting, namedBases: bases, user: user.id,
    wantedIn, drafts: versions => deps.db.listOwnDraftReviews(user.id, versions), remaining })
  askBuilds(deps, wanted, wantedIn, wants)
  // The comment the host formats of the reader's reviews of its versions, for
  // its copy button, but those its comments make of theirs already; with the
  // versions it is of, whence a team's Dependencies hides it where it copies
  // only those another pull request lists.
  const formatted = await formattedPull(reviewed, deps.db, user.id, told, state, { repository: fullName, number }, commented, bases)
  const intoOther = review && defaultBranch !== null && typeof answered.value.baseRef === 'string' && answered.value.baseRef !== defaultBranch
  return { value: { number: told.number, ...dependencies, ...formatted ? { formatted: formatted.text, formattedVersions: formatted.versions } : {}, ...intoOther ? { intoOther } : {} },
    kept: answered.kept && held !== null && !asked.github }
}

// What the stasis.config.json files repository `repoId`'s review holds to
// (`scope`) have Stasis reach, each a directory of dependencies by its own
// path (stasis-dependencies.ts stasisDirectory): at `head`, against `base`
// where one is given and it isn't read without it (`baseless`). None is
// waited for: those still to be built are added to `wanted`, for the answer
// to ask for once its review is known (askBuilds), each told the branch its
// commit is of where `refs` names it, a pull request's head's, or its
// base's, which holds `base`. An open pull request's head that is a fork's
// (`refs.fork`) is no commit of the repository's own, which Stasis refuses:
// nothing is built for it.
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

// The Stasis builds `wanted` names (stasisDirectories), each at the priority
// the review it was told in gives it: how many versions the lockfiles beside
// its stasis.config.json add that want reviews, as it counts them by its
// directories (`wantedIn`, wantingBeside), none where the review holds to
// none there. Added to `wants`, where given, for its caller to ask for with
// others'; else asked for now.
function askBuilds(deps: ManagedHttpDeps, wanted: StasisWant[], wantedIn: Map<string[], number>, wants?: StasisWant[]) {
  const ranked = wanted.map(want => ({ ...want, priority: wantingBeside(wantedIn, want.config) }))
  if (wants) wants.push(...ranked)
  else if (ranked.length > 0) stasisReader(deps).build(ranked)
}

// What reads repositories' Stasis dependencies, one a database: kept by it,
// each built in the build worker under the deployment's lease
// (buildRepositoryLockfile), behind the answer asking for it (trackBehind).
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

// GET /api/admin/repositories/branch-dependencies: what the lockfiles of the
// repository's default branch lock that wants review, where its review is in
// effect for the reader (`review`, else none, told without asking GitHub
// where it reviews none), as a team's Dependencies tab shows it: its head, as
// its pulse reads it, kept a while; every lockfile there its review holds to
// (lockfile-scope.ts, commit-lockfiles.ts) as one directory, its versions as
// a pull request's others are (pull-dependency-reviews.ts), each left unread
// a directory of its own failing the review, as a pull request's are. Kept,
// its access not asked again, where its head was kept and its lockfiles and
// baseline held or kept (lockfileKept), GitHub asked for none of them.
async function handleRepositoryBranchDependencies(res: ServerResponse, deps: ManagedHttpDeps, cookie: string | undefined, query: URLSearchParams): Promise<void> {
  const repoId = askedRepoId(query)
  if (repoId === null) { sendJson(res, 400, { error: 'bad-request' }); return }
  await answerWholeRepository(res, deps, cookie, repoId, (fullName, token, user) => branchDependencyAnswer(deps, fullName, token, user, repoId),
    async () => (await deps.db.repoDependencyReview(repoId))?.enabled ? null : { review: null })
}

// The default branch's answer, as GET branch-dependencies gives it, and
// whether all of it was kept, GitHub asked for none of it; its review's
// setting as read already (`known`), where it was. The Stasis builds it
// wants asked for as a pull request's are (askBuilds), of no priority, as it
// adds none: added to `wants`, where given.
async function branchDependencyAnswer(deps: ManagedHttpDeps, fullName: string, token: string, user: StoredUser, repoId: number,
  known?: RepoDependencyReview | null, wants?: StasisWant[]): Promise<{ value: object; kept: boolean }> {
  const headRead = await defaultTip(deps, repoId, fullName, token)
  const head = headRead.sha
  if (!head) return { value: { head: null, review: null }, kept: false }
  const asked: GithubAsked = { github: !headRead.kept }
  // Those its review holds to alone read, as many as are read of them.
  const setting = known === undefined ? await deps.db.repoDependencyReview(repoId) : known
  if (!setting?.enabled) return { value: { head, review: null }, kept: false }
  const reads = lockfileKept(deps, repoId)
  const read = await lockedAt(fullName, token, head, reads, path => heldTo(setting.lockfiles, path), asked)
  const { packages, paths } = lockedIn(read)
  // And what the stasis.config.json files it holds to reach there (stasisDirectories, withReach).
  const wanted: StasisWant[] = []
  const locked = withReach({ base: head, head, cut: false, lockfiles: [
    { paths, added: [], more: 0, locked: packages.slice(0, MAX_LOCKED), moreLocked: Math.max(0, packages.length - MAX_LOCKED) },
    ...read.unread.map(path => ({ paths: [path], error: lockfileFormat(path) === 'bun' ? 'lockfile-unsupported' : 'lockfile-unreadable' })),
    ...await stasisDirectories(deps, fullName, token, repoId, setting.lockfiles, null, head, asked, wanted)] }, read.lockfiles)
  askBuilds(deps, wanted, new Map(), wants)
  const now = await deps.db.repoDependencyReviewState(repoId, user.id, reviewedPackages(locked))
  if (!now) return { value: { head, review: null }, kept: !asked.github }
  // Every patch there kept, those its lockfiles name the files of too, for a link to find by its hash alone.
  const told = await withPatchFiles(locked, repoId, fullName, token, patchStore(deps.db, deps.config.debug), asked, { keepNamed: true })
  // Told by the lockfiles it held to as they were read, though they have
  // changed since.
  const state = { ...now, lockfiles: setting.lockfiles }
  const reviewed = deps.reviewedDependencies ?? null
  const { baseline, unread: baselineUnread, error } = reviewed ? { baseline: null, unread: [], error: null }
    : await baselineFor(fullName, token, repoId, state, baselineKept(deps), reads, asked)
  return { value: await reviewedDependencies(told, state, { baseline, baselineUnread, baselineError: error, reviewed, user: user.id }), kept: !asked.github }
}

// GET /api/admin/repositories/lockfiles: the lockfiles of the repository's
// default branch its dependency review reads (commit-lockfiles.ts), by their
// paths, with their formats, at its head, as its pulse reads it, for its
// settings to name those it holds to (lockfile-scope.ts); and the
// stasis.config.json files there (`configs`), which it may hold to as well.
async function handleRepositoryLockfiles(res: ServerResponse, deps: ManagedHttpDeps, cookie: string | undefined, query: URLSearchParams): Promise<void> {
  const repoId = askedRepoId(query)
  if (repoId === null) { sendJson(res, 400, { error: 'bad-request' }); return }
  await answerWholeRepository(res, deps, cookie, repoId, async (fullName, token) => {
    const head = (await defaultTip(deps, repoId, fullName, token)).sha
    if (!head) return { value: { head, lockfiles: [], configs: [] }, kept: false }
    const [lockfiles, tree] = await Promise.all([lockfilesAt(fullName, token, head, lockfileKept(deps, repoId)), repositoryTree(fullName, token, head, commitTreeKept(deps, repoId))])
    return { value: { head, lockfiles: lockfiles.map(({ path, format }) => ({ path, format })), configs: (tree?.files ?? []).filter(isStasisConfig) }, kept: false }
  })
}

// GET /api/teams/:id/dependencies: what the team's Dependencies tab shows
// (team-dependencies.js), in one request rather than one a repository, a
// page of its pull requests and a batch of their dependencies: of each of
// the team's repositories (those `repoIds` names alone, where it names
// some), as lines of JSON as each is read, as the endpoints of each read
// them: its default branch's dependencies and its open pull requests
// (`{ repoId, branch, pulls: { items, more } }`) where its review is in
// effect for the reader, else `{ repoId, branch: null }`, as for one they
// may read only some of, or `{ repoId, error, status }`; then its pull
// requests' dependencies, of those changing a lockfile or that may,
// TEAM_PULLS_TOGETHER at a time (`{ repoId, dependencies }`); its open pull
// requests those carrying its `dependencies` label alone where it has one,
// and, where GitHub failed a page of them or their time ran out, those read
// till then, with why the rest weren't (`pulls.error`; teamOpenPulls); each
// line of
// dependencies with the lines their versions wanting reviews change, where
// they are counted already (`deltas`, npm-delta.ts countedDeltas), told
// before the rows asking for them are drawn. Last, `{ done: true
// }`, or, its time up, `{ done: false, unread }`, the repositories left for
// the reader to ask for again. The team's repositories, the reader's grants
// and the repositories' reviews read once, those reviewing none answered at
// once, GitHub asked nothing of them; each read with GitHub has its access
// checked again after (readWholeRepositoryOf), and the reader's session
// before each line, their team and grants before each telling a
// repository's. Each repository's lines, once all were told, are kept for
// its reader (teamDependencyStore, keptTeamRepository); with `kept=1`, those
// kept of the repositories it reads are told first, together, one line each
// (`{ repoId, kept, branch, pulls, dependencies }`, `kept` when they were
// read), before it is read again, for the tab to show them meanwhile.
const TEAM_REPOSITORIES_AT_ONCE = 4
const TEAM_DEPENDENCIES_MS = 240_000
const TEAM_PULL_PAGES = 20
// The open pull requests of a repository read, and the pages they are read
// in, as many as read them a page's fewest at a time.
const TEAM_PULLS = 1000
const TEAM_PULL_READS = TEAM_PULLS / OPEN_PULLS_SIZES.at(-1)!
const TEAM_PULLS_TOGETHER = 20
const PARTIAL_ACCESS = new Set(['no-directory', 'no-repository'])
type TeamDependencyLine = Record<string, unknown> & { repoId?: number }
type TeamPull = { number: number; touchesLockfile?: boolean | null; base?: string; draft?: boolean }
// Whether a pull request is to merge into its repository's default branch
// (`defaultBranch`), as a team's Dependencies reads those alone unless
// asked for every branch's: one whose branch, or the default, isn't told is.
const ontoDefault = (item: TeamPull, defaultBranch: string | null) => !defaultBranch || !item.base || item.base === defaultBranch
// Whether a team's read tells the dependencies of every branch's pull
// requests (`branch`), and of drafts (`draft`), else of its default
// branch's alone, and not of drafts.
type TeamEvery = { branch: boolean; draft: boolean }
const DEFAULT_ONLY: TeamEvery = { branch: false, draft: false }
async function handleTeamDependencies(res: ServerResponse, deps: ManagedHttpDeps, cookie: string | undefined, s: { session: ManagedSession; user: StoredUser },
  teamId: string, query: URLSearchParams): Promise<void> {
  const deadline = Date.now() + TEAM_DEPENDENCIES_MS
  // The dependencies of the pull requests to merge into other branches than
  // their repository's default too, where asked (`branches=all`); and of
  // drafts too, where asked (`drafts=all`).
  const every = { branch: query.get('branches') === 'all', draft: query.get('drafts') === 'all' }
  const named = query.get('repoIds')
  const only = named === null ? null : new Set(named.split(',').map(Number))
  if ((only && (only.size === 0 || only.size > 1000 || [...only].some(id => !Number.isSafeInteger(id) || id <= 0))) || !['1', null].includes(query.get('kept'))) {
    sendJson(res, 400, { error: 'bad-request' }); return
  }
  const snapshot = await teamSnapshot(deps.db, s.session.id, teamId)
  const repoIds = [...new Set(snapshot.repositories.map(repo => repo.repoId))].filter(id => !only || only.has(id))
  const grants = await repositoryGrants(deps, s.user)
  const settings = await deps.db.getRepoDependencyReviews(repoIds)
  const out = openLines(res)
  let stopped = false
  // Lines written once their reader still reads them as at the start, the
  // stream running minutes and a kept answer asking nothing again: their
  // session theirs, and, where a line tells what a repository holds, the
  // team still theirs and holding it, their grants still reaching the whole
  // of it. None, and the answer cut short, where not, or the reader is gone.
  const send = async (...lines: TeamDependencyLine[]) => {
    if (stopped) return false
    const now = await readSession(deps.config, deps.db, cookie, Date.now())
    if (now?.user.id !== s.user.id || !roleAtLeast(now.user.role, 'view')) stopped = true
    const telling = lines.filter(line => line.repoId !== undefined && (line['branch'] || line['dependencies'])).map(line => line.repoId!)
    if (!stopped && telling.length > 0 && !await stillReads(now!.user, telling)) stopped = true
    // With the app's users its reviewers are, as a repository's activity is
    // told, those of lines told together looked up at once.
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
  const kept = query.get('kept') === '1' ? await keptTeamLines(deps, reading, every) : []
  if (answered.length + kept.length > 0 && !await send(...answered, ...kept)) return
  const done = await eachOf(reading, TEAM_REPOSITORIES_AT_ONCE, ({ access, setting }) => stopped || Date.now() > deadline ? Promise.resolve(false)
    : teamRepositoryDependencies(deps, access, setting, deadline, send, () => wholeRepositoryAccess(deps, cookie, access.repo.repoId), every))
  if (stopped) return
  const unread = reading.filter((_, at) => !done[at]).map(({ access }) => access.repo.repoId)
  if (!await send(unread.length === 0 ? { done: true } : { done: false, unread })) return
  await out.end()
}

// POST /api/teams/:id/dependency-reviews/changed, `{ since, versions:
// [[name, version], …] }`: those of `versions`, the npm versions its
// Dependencies tab shows, whose reviews, published to a team counting for
// any of the team's repositories, were published (to it or to one more
// team) or revoked at `since` or after (the `now` an earlier answer told,
// the server's time), for the tab to ask again of the pull requests listing
// them: `{ now, versions: [[name, version], …] }`; with no `since`, `{ now }`
// alone. Only those asked of are told, as many as MAX_CHANGED_ASKED, so it
// lists no other team's reviews of packages the team's pull requests lock
// none of. A POST of no effect, allowed while viewing as another user.
const MAX_CHANGED_ASKED = 5000
const MAX_CHANGED_BODY_BYTES = 512 * 1024
async function handleTeamReviewChanges(req: IncomingMessage, res: ServerResponse, deps: ManagedHttpDeps, cookie: string | undefined, teamId: string): Promise<void> {
  const s = await checkMutation(req, res, deps, cookie, { view: true })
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

// What a team's Dependencies keeps of a repository it told whole to a
// reader (teamDependencyStore): its default branch's line and its pull
// requests' dependencies told (those GitHub failed left out, as still to be
// told); not the lines their versions change, as those counted since are
// told when it is (keptTeamLines). By the reader and their role, the
// repository, its review's setting, so that one set anew tells none kept
// before, and what was asked (`every`).
type KeptTeamRepository = { branch: object; pulls: object; dependencies: object[] }
const TEAM_KEPT_VERSION = 1
const teamKeptKey = (user: StoredUser, repoId: number, setting: RepoDependencyReview, every: TeamEvery) =>
  JSON.stringify([TEAM_KEPT_VERSION, user.id, user.role, repoId, setting, every.branch, every.draft])
const keptTeamStore = (deps: ManagedHttpDeps) => teamDependencyStore<KeptTeamRepository>(deps.db, deps.config.debug)

// The lines kept of those of `reading` its reader was told whole before,
// one a repository, in one read of the database: `kept` when its read began;
// each with the lines its versions change counted by now (withDeltas), those
// its rows asked for since it was kept among them.
async function keptTeamLines(deps: ManagedHttpDeps, reading: { access: WholeAccess; setting: RepoDependencyReview }[], every: TeamEvery): Promise<TeamDependencyLine[]> {
  if (reading.length === 0) return []
  const keys = reading.map(({ access, setting }) => teamKeptKey(access.user, access.repo.repoId, setting, every))
  const hits = await keptTeamStore(deps).readMany(keys)
  return Promise.all(reading.flatMap(({ access }, at) => {
    const hit = hits.get(keys[at]!)
    const value = hit?.value as Partial<KeptTeamRepository> | undefined
    if (!hit || !plainObject(value?.branch) || !plainObject(value.pulls) || !Array.isArray(value.dependencies)) return []
    const { branch, pulls, dependencies } = value
    return [withDeltas(deps, [branch, ...dependencies]).then(deltas => ({ repoId: access.repo.repoId, kept: hit.at, branch, pulls, dependencies, ...deltas }))]
  }))
}

// The repository a read told `told` of, kept as told whole (KeptTeamRepository),
// as of when it `began`; one told no review in effect, or why it couldn't be
// read, kept no more, lest a reader be shown what no longer reads.
async function keepTeamRepository(deps: ManagedHttpDeps, key: string, told: TeamDependencyLine[], began: number) {
  const store = keptTeamStore(deps)
  const head = told.find(line => line['branch'] !== undefined || line['error'] !== undefined)
  if (!head?.['branch'] || !plainObject(head['pulls'])) { await store.remove(key); return }
  const dependencies = told.flatMap(line => Array.isArray(line['dependencies']) ? line['dependencies'] as { error?: unknown }[] : []).filter(answer => answer.error === undefined)
  await store.write(key, { branch: head['branch'] as object, pulls: head['pulls'], dependencies }, began)
}

// A repository's lines of its team's Dependencies, as handleTeamDependencies
// tells them; whether all were written, none left for its time. Kept for its
// reader once all were (keepTeamRepository), what was kept before kept still
// where they weren't.
async function teamRepositoryDependencies(deps: ManagedHttpDeps, access: WholeAccess, setting: RepoDependencyReview, deadline: number,
  send: (...lines: TeamDependencyLine[]) => Promise<boolean>, reauthorize: () => Promise<WholeAccess | Refusal>, every: TeamEvery = DEFAULT_ONLY): Promise<boolean> {
  // The Stasis builds its answers want, asked for a batch of pull requests at a time, its default branch's with the first.
  const wants: StasisWant[] = []
  const began = Date.now(), told: TeamDependencyLine[] = []
  const telling = (...lines: TeamDependencyLine[]) => {
    told.push(...lines)
    return send(...lines)
  }
  try {
    const whole = await teamRepositoryLines(deps, access, setting, deadline, telling, reauthorize, wants, every)
    if (whole) await keepTeamRepository(deps, teamKeptKey(access.user, access.repo.repoId, setting, every), told, began)
    return whole
  } finally { stasisReader(deps).build(wants) }
}
async function teamRepositoryLines(deps: ManagedHttpDeps, access: WholeAccess, setting: RepoDependencyReview, deadline: number,
  send: (...lines: TeamDependencyLine[]) => Promise<boolean>, reauthorize: () => Promise<WholeAccess | Refusal>, wants: StasisWant[], every: TeamEvery): Promise<boolean> {
  const repoId = access.repo.repoId
  type Read = { branch: object | null; pulls?: { items: TeamPull[]; more: boolean; error?: string; defaultBranch?: string }; commits?: Map<number, PullCommits> }
  const read = await readWholeRepositoryOf<Read>(deps, access, async (fullName, token, user) => {
    const branch = await branchDependencyAnswer(deps, fullName, token, user, repoId, setting, wants)
    if (!(branch.value as { review?: unknown }).review) return { value: { branch: null }, kept: branch.kept }
    const pulls = await teamOpenPulls(deps, repoId, fullName, token, deadline)
    return { value: { branch: branch.value, pulls: { items: pulls.items, more: pulls.more, ...pulls.failed === null ? {} : { error: pulls.failed },
      ...pulls.defaultBranch ? { defaultBranch: pulls.defaultBranch } : {} }, commits: pulls.commits },
      kept: branch.kept && pulls.kept }
  }, reauthorize)
  if ('error' in read) return send({ repoId, ...PARTIAL_ACCESS.has(read.error) ? { branch: null } : { error: read.error, status: read.status } })
  const { branch, pulls, commits } = read.value
  if (!branch) return send({ repoId, branch: null })
  if (!await send({ repoId, branch, pulls, ...await withDeltas(deps, [branch]) })) return false
  // Each by the commits its page names, where it names them, GitHub not asked
  // for them (pullDependencyAnswer); never told. Those to merge into another
  // branch than the default, and drafts, but where asked, as the tab hides
  // them unless asked, and reads them alone once it shows them, their Stasis
  // builds none.
  const numbers = pulls!.items.filter(item => (item.touchesLockfile === true || item.touchesLockfile === null)
    && (every.branch || ontoDefault(item, pulls!.defaultBranch ?? null)) && (every.draft || item.draft !== true)).map(item => item.number)
  for (let at = 0; at < numbers.length; at += TEAM_PULLS_TOGETHER) {
    if (Date.now() > deadline) return false
    const batch = numbers.slice(at, at + TEAM_PULLS_TOGETHER)
    const pulled = await readWholeRepositoryOf(deps, access, (fullName, token, user) => pullDependencyAnswers(deps, fullName, token, user, repoId, batch, true, commits, wants),
      reauthorize)
    stasisReader(deps).build(wants.splice(0))
    const dependencies = 'error' in pulled ? batch.map(number => ({ number, error: pulled.error })) : pulled.value
    if (!await send({ repoId, dependencies, ...await withDeltas(deps, dependencies) })) return false
  }
  return true
}
const withDeltas = async (deps: ManagedHttpDeps, answers: object[]) => {
  const deltas = await teamDeltas(deps, answers)
  return deltas.length > 0 ? { deltas } : {}
}

// A repository's open pull requests, the TEAM_PULLS updated latest, a page
// at a time (repository-issues.ts repositoryOpenPulls), each kept; each's
// base's and head's commits as its page has them (`commits`, by its number),
// where it has them; the repository's default branch, by its name
// (`defaultBranch`), where told; whether it has more, and whether all were kept. Where
// the repository has a label named DEPENDENCIES_LABEL (kept as a page is),
// those carrying it alone, by its name as the repository has it: a
// repository of many open pull requests, few of them its dependencies', read
// in a page. A page GitHub was too slow to answer was asked again for fewer,
// and the pages after it ask for no more than answered it. Where GitHub
// fails a page all the same, but for its refusing the read, or `deadline`
// passes, those read till then are told, with more to read and why they
// weren't (`failed`), the failure logged: the next to ask reads on from the
// pages kept.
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
    if (typeof value.size === 'number' && value.size > 0) size = Math.min(size, value.size)
    if (typeof value.defaultBranch === 'string' && value.defaultBranch) defaultBranch ??= value.defaultBranch
    items.push(...(Array.isArray(value.items) ? value.items : []).filter(item => Number.isSafeInteger(item?.number) && item.number > 0))
    pageCommits(value, commits)
    if (value.more !== true || typeof value.after !== 'string') return { items, commits, more: false, kept, failed: null, defaultBranch }
    after = value.after
  }
  return { items, commits, more: true, kept, failed: null, defaultBranch }
}
type OpenPullsPage = { items?: unknown; more?: unknown; after?: unknown; commits?: unknown; size?: unknown; defaultBranch?: unknown }
// Each open pull request's base's and head's commits a page of them names,
// into `commits` by its number.
function pageCommits(page: OpenPullsPage, commits: Map<number, PullCommits>) {
  for (const pull of Array.isArray(page.commits) ? page.commits as { number?: unknown; base?: unknown; head?: unknown; baseRef?: unknown; headRef?: unknown; fork?: unknown }[] : []) {
    const { number, base, head, baseRef, headRef, fork } = pull ?? {}
    if (Number.isSafeInteger(number) && typeof base === 'string' && SHA.test(base) && typeof head === 'string' && SHA.test(head)) {
      commits.set(number as number, { base, head, ...pullRefs(baseRef, headRef, fork) })
    }
  }
}

// Open pull requests `numbers`' base's and head's commits, as the pages of
// them the Pull requests tab read were kept with them (GET issues), as many
// of those as TEAM_PULL_PAGES on from its first, while all are kept: GitHub
// not asked, nor pages read where none is kept. A tile of a page kept, even
// one read again behind it, is of the commits it names.
async function keptPullCommits(deps: ManagedHttpDeps, repoId: number, numbers: number[]) {
  const store = repositoryReadStore(deps.db, deps.config.debug)
  const commits = new Map<number, PullCommits>()
  let after: string | null = null
  for (let page = 0; page < TEAM_PULL_PAGES && numbers.some(number => !commits.has(number)); page++) {
    const stored = await store.read(issuesKey(repoId, 'pulls', 'open', after))
    if (!stored || Date.now() - stored.at >= REPOSITORY_READ_KEPT_MS) break
    const value = stored.value as OpenPullsPage
    pageCommits(value, commits)
    if (value.more !== true || typeof value.after !== 'string') break
    after = value.after
  }
  return commits
}

// The lines the versions wanting reviews of `answers` change, where they are
// counted already (npm-delta.ts countedDeltas), none counted here, nor npm asked.
const teamDeltas = (deps: ManagedHttpDeps, answers: object[]) => countedDeltas(deps.db, answers, deps.config.debug)

// The app's users `accounts` are, by their logins in lower case, of those
// who publish reviews to a team counting for repository `repoId`.
async function repoReviewers(deps: ManagedHttpDeps, repoId: number, accounts: { login: string; githubId: number | null }[]) {
  const users = await deps.db.listUsersByAccount(accounts)
  const counted = await deps.db.listRepoReviewers(repoId, [...new Set(Object.values(users).map(user => user.id))])
  return new Map(Object.entries(users).flatMap(([login, user]) => counted.has(user.id) ? [[login.toLowerCase(), user.id] as const] : []))
}

// The versions repository lockfiles locked at the commits their dependencies
// are reviewed since, kept by each (reviewBaselineStore).
function baselineKept(deps: ManagedHttpDeps): ReviewBaselineStore {
  const store = reviewBaselineStore(deps.db, deps.config.debug)
  return {
    async read(key) {
      const value = (await store.read(key))?.value
      const strings = (list: unknown) => Array.isArray(list) && list.every(item => typeof item === 'string')
      return strings(value?.versions) && strings(value?.unread) ? value : null
    },
    write: (key, baseline) => store.write(key, baseline, Date.now()),
  }
}

// What repository `repoId`'s pull requests' lockfiles add, kept by the
// commits of each's base and head and the rules they were told by
// (PULL_DEPENDENCIES_READ, pullDependencyStore).
function pullDependencyKept(deps: ManagedHttpDeps, repoId: number): PullDependencyStore {
  const store = pullDependencyStore<PullDependencies>(deps.db, deps.config.debug)
  const keyOf = (commits: string) => `${repoId}\0${PULL_DEPENDENCIES_READ}\0${commits}`
  return {
    async read(commits) {
      const value = (await store.read(keyOf(commits)))?.value
      return value && Array.isArray(value.lockfiles) ? value : null
    },
    write: (commits, told) => store.write(keyOf(commits), told, Date.now()),
  }
}

// What reading repository `repoId`'s lockfiles for its dependency review
// keeps, by the rules they were read by (PULL_DEPENDENCIES_READ,
// lockfileReadStore): each commit's listing, and each lockfile's read, of
// those GitHub gave (pull-dependencies.ts LockfileStore). One kept otherwise
// is none.
function lockfileKept(deps: ManagedHttpDeps, repoId: number): LockfileStore {
  const listings = lockfileReadStore<ListedLockfile[]>(deps.db, 'listings', deps.config.debug)
  const lockfiles = lockfileReadStore<LockfileRead>(deps.db, 'lockfiles', deps.config.debug)
  const keyOf = (key: string) => `${repoId}\0${PULL_DEPENDENCIES_READ}\0${key}`
  return {
    listings: {
      async read(commit) {
        const value: unknown = (await listings.read(keyOf(commit)))?.value
        return Array.isArray(value) && value.every(item => typeof item?.path === 'string' && typeof item.format === 'string' && lockfileFormat(item.path) === item.format
          && typeof item.sha === 'string' && SHA.test(item.sha)) ? value : null
      },
      write: (commit, listed) => listings.write(keyOf(commit), listed, Date.now()),
    },
    lockfiles: {
      async read(key) {
        const value = (await lockfiles.read(keyOf(key)))?.value as { packages?: unknown; error?: unknown } | null | undefined
        return value && (Array.isArray(value.packages) || value.error === 'lockfile-unreadable') ? value as LockfileRead : null
      },
      write: (key, read) => lockfiles.write(keyOf(key), read, Date.now()),
    },
  }
}

// GET /api/admin/repositories/pulse: what the code viewer's Pulse tab shows
// (repository-pulse.ts): the default branch's year, counted from its commits
// (pulseCommits), and the pull requests and issues of the last `weeks`
// weeks, each kept apart. A year not read whole yet answers how many of its
// commits are (`reading`), or of the pull requests merged in it (`pulls`);
// one GitHub's statistics count, while it is still computing them,
// `pending`, for the client to ask again. They are the whole repository's
// (readWholeRepository).
async function handleRepositoryPulse(res: ServerResponse, deps: ManagedHttpDeps, cookie: string | undefined, query: URLSearchParams): Promise<void> {
  const repoId = askedRepoId(query)
  const weeks = Number(query.get('weeks') ?? '4')
  if (repoId === null || !PULSE_WEEKS.includes(weeks)) { sendJson(res, 400, { error: 'bad-request' }); return }
  await answerWholeRepository(res, deps, cookie, repoId, async (fullName, token) => {
    const year = pulseYearRead(deps, repoId, fullName, token, weeks)
    const [period, counted] = await Promise.all([
      keptAnswer(deps, `${repoId}\0pulse\0${weeks}`, () => pulseActivity(deps, repoId, fullName, token, weeks), undefined, false, stampOf(deps, repoId, fullName, token, today())),
      Promise.race([year.reading, delay(PULSE_YEAR_WAIT_MS, null, { ref: false })]),
    ])
    const told = counted ?? { stats: await lastPulseYear(deps, repoId, pulseSince(52, Date.now())), reading: year.progress.commits, pulls: null, pending: false,
      kept: false }
    return { value: { weeks, ...period.value, stats: told.stats && periodStats(told.stats, weeks), reading: told.reading, pulls: told.pulls,
      pending: told.pending, ...counted ? {} : { behind: true } }, kept: period.kept && told.kept }
  })
}

// How long a Pulse answer waits on its year (pulseCommits) before it is
// sent without it: the period's pull requests and issues told, and how many
// of the year's commits are read so far (`reading`, beside the year last
// counted), the year read on behind it (`behind`, for the client to ask
// again till it is, however long a page of it takes to read); those
// asking meanwhile, by the database, the repository and the period, waiting
// on that read, not one of their own, unless its last part began
// PULSE_YEAR_HELD_MS ago or longer. Off serverless, read on part after part
// behind its answers till the year is read whole, as long as each part reads
// more, as many as PULSE_YEAR_PARTS; on serverless, a part an answer, each
// going on from the last (keptWalk).
const PULSE_YEAR_WAIT_MS = 1500
const PULSE_YEAR_HELD_MS = 60_000
const PULSE_YEAR_PARTS = 200
type PulseYear = Awaited<ReturnType<typeof pulseCommits>>
type PulseYearRead = { reading: Promise<PulseYear>; progress: { commits: number }; began: number }
const pulseYearReads = new WeakMap<ManagedDb, Map<string, PulseYearRead>>()
function pulseYearRead(deps: ManagedHttpDeps, repoId: number, fullName: string, token: string, weeks: number) {
  let reads = pulseYearReads.get(deps.db)
  if (!reads) pulseYearReads.set(deps.db, reads = new Map())
  const key = `${repoId}\0${weeks}`
  const held = reads.get(key)
  if (held && Date.now() - held.began < PULSE_YEAR_HELD_MS) return held
  const progress = { commits: 0 }
  // How far a part read: its commits, else the pull requests merged; null, whole.
  const reached = (part: PulseYear) => part.reading ?? part.pulls
  const readOn = async () => {
    let part = await pulseCommits(deps, repoId, fullName, token, weeks, progress)
    for (let parts = 1; !deps.config.serverless && reached(part) !== null && parts < PULSE_YEAR_PARTS; parts++) {
      year.began = Date.now()
      const next = await pulseCommits(deps, repoId, fullName, token, weeks, progress)
      const further = reached(next) === null || reached(next)! > reached(part)! || (part.reading === null) !== (next.reading === null)
      part = next
      if (!further) break
    }
    return part
  }
  const year: PulseYearRead = { reading: readOn(), progress, began: Date.now() }
  reads.set(key, year)
  const settled = year.reading.catch((err: unknown) => { console.warn('managed: pulse year read failed:', err) })
    .finally(() => { if (reads.get(key) === year) reads.delete(key) })
  trackBehind(deps, settled)
  return year
}

// The year last counted of repository `repoId` (pulseCommits), where it is
// no more than PULSE_LAST_MS behind the year from `first`; else none.
const pulseLastKey = (repoId: number) => `${repoId}\0pulse-year-last`
async function lastPulseYear(deps: ManagedHttpDeps, repoId: number, first: number) {
  const kept = (await repositoryReadStore(deps.db, deps.config.debug).read(pulseLastKey(repoId)))?.value as { first: number; stats: PulseStats } | undefined
  return kept && first - kept.first <= PULSE_LAST_MS ? kept.stats : null
}

// The default branch's year (repository-pulse.ts commitStats), counted from
// its commits as the Commits tab keeps them, with their lines
// (yearCommits): kept by the head it was read from (repositoryReadStore),
// that head kept as an issue's page is; its commits merged from an agent's
// pull request told by those merged (agentMerges), of the pull requests
// kept for the Agents tab too (keptPulls), what they tell kept as read, the
// rest read on by the next answer as the year's commits are, and read again
// as an answer kept is, a label changing whose a pull request is without
// moving the head, the year counted again where what they bring changed.
// Read no further back than the period asked (`weeks`) needs, its weeks and
// as many before them, the rest read only as a longer one asks, its count
// so said (`from`). A year not read as far as it needs yet is how many of
// its commits are (`reading`), or of the pull requests merged (`pulls`),
// beside the year last counted from an earlier head, where one is kept over
// the same weeks or a few weeks earlier, so that a head moved on, or the
// rules its commits are read by, shows the year as it was till it is
// counted again; one past
// YEAR_COMMITS is GitHub's statistics' (repositoryStats, repositoryLines),
// kept together as an issue's page is and through GitHub computing them
// again, `pending` while it first computes them, the year last counted
// beside it so too.
// How many weeks behind the year shown a year last counted may be shown
// while it is counted again: the year as it was, its latest weeks missing.
const PULSE_LAST_MS = 28 * 24 * 60 * 60_000
// A day as a pulse's items are narrowed by (YYYY-MM-DD, UTC), when it starts;
// a GitHub login, as many of them as PULSE_AUTHORS.
const PULSE_DAY = /^\d{4}-\d{2}-\d{2}$/u
const GITHUB_LOGIN = /^[a-z\d](?:[a-z\d]|-(?=[a-z\d])){0,38}(?:\[bot\])?$/iu
const PULSE_AUTHORS = 10
const pulseDay = (value: string | null) => value !== null && PULSE_DAY.test(value) ? timeOf(`${value}T00:00:00Z`) : null

// The pull requests and issues of a period of `weeks` weeks, narrowed as
// asked (`narrowing`), as the Pulse shows them: of those kept
// (listed-activity.ts listedActivity), where they are read whole as far
// back as the period before it starts, within the year they are read for:
// the issues read on as far first; the pull requests as the year's commits
// read them (pulseCommits), never further for this; else searched for
// (repositoryActivity), as while they are read.
async function pulseActivity(deps: ManagedHttpDeps, repoId: number, fullName: string, token: string, weeks: number, narrowing: PulseNarrowing | null = null) {
  const now = Date.now()
  // As far back as the period before it starts, and its narrowing's first day.
  const need = Math.min(pulseSince(2 * weeks, now), narrowing?.from ?? Number.POSITIVE_INFINITY)
  if (need >= pulseSince(52, now)) {
    const [pulls, issues] = await Promise.all([keptPulls(deps, repoId, fullName, token, need, false), keptIssues(deps, repoId, fullName, token, need)])
    const whole = (list: Listed<unknown> | null): list is Listed<unknown> => list !== null && !list.next && pullsReadTo(list) <= need
    if (whole(pulls) && whole(issues)) return listedActivity(pulls.rows, issues.rows, weeks, now, narrowing)
  }
  return repositoryActivity(fullName, token, weeks, now, globalThis.fetch, narrowing)
}

// GET /api/admin/repositories/pulse/items: the Pulse tab's pull requests and
// issues narrowed to a picked day or week (`from` to `to`, else on from
// `from`) and the GitHub accounts a picked contributor committed as
// (`authors`), as repositoryActivity reads them, kept apart for each.
async function handleRepositoryPulseItems(res: ServerResponse, deps: ManagedHttpDeps, cookie: string | undefined, query: URLSearchParams): Promise<void> {
  const repoId = askedRepoId(query)
  const weeks = Number(query.get('weeks') ?? '4')
  const [from, to] = [pulseDay(query.get('from')), query.has('to') ? pulseDay(query.get('to')) : null]
  const logins = (query.get('authors') ?? '').split(',').filter(Boolean)
  // Each once, whatever its case, as GitHub matches logins.
  const authors = [...new Set(logins.map(login => login.toLowerCase()))].toSorted()
  if (repoId === null || !PULSE_WEEKS.includes(weeks) || from === null || (query.has('to') && (to === null || to < from))
    || authors.length > PULSE_AUTHORS || !logins.every(login => GITHUB_LOGIN.test(login))) { sendJson(res, 400, { error: 'bad-request' }); return }
  await answerWholeRepository(res, deps, cookie, repoId, async (fullName, token) => {
    const narrowing = { from, to, authors }
    const items = await keptAnswer(deps, `${repoId}\0pulse-items\0${weeks}\0${from}\0${to ?? ''}\0${narrowing.authors.join(',')}`,
      () => pulseActivity(deps, repoId, fullName, token, weeks, narrowing), undefined, false, stampOf(deps, repoId, fullName, token, today()))
    return { value: { weeks, ...items.value }, kept: items.kept }
  })
}

async function pulseCommits(deps: ManagedHttpDeps, repoId: number, fullName: string, token: string, weeks: number, progress: { commits: number }) {
  const now = Date.now()
  const first = pulseSince(52, now)
  // As far back as a period of `weeks` weeks needs the year read whole: its
  // weeks and as many before them, which it is shown beside; the year's,
  // all of it.
  const need = Math.max(first, pulseSince(2 * weeks, now))
  const head = await defaultTip(deps, repoId, fullName, token)
  if (!head.sha) return { stats: commitStats([], first), reading: null, pulls: null, pending: false, kept: head.kept }
  const store = repositoryReadStore(deps.db, deps.config.debug)
  const key = `${repoId}\0pulse-year\0${PULSE_YEAR_VERSION}\0${head.sha}\0${first}`
  const lastKey = pulseLastKey(repoId)
  const mergesKey = pulseMergesKey(repoId)
  const last = () => lastPulseYear(deps, repoId, first)
  const sha = head.sha
  // What walks of its year found, from this head or one before, gone on from
  // (pulse-walk.ts keptWalk), as the pages of its history every tab reads
  // hold them: a walk cut short not begun again, a head moved on read only as
  // far as what is new.
  const walk = keptWalk(pulseWalkStore<KeptWalk>(deps.db, deps.config.debug), `${repoId}\0${COAUTHORS_READ}\0${PULSE_YEAR_VERSION}`,
    historyPages(deps, repoId, true))
  const walkTo = async (back: number, progressed: (read: number) => void = () => {}) => {
    const known = await walk.read()
    const year = await yearCommits(fullName, token, sha, first, walk.pages, globalThis.fetch, back, progressed, known)
    await walk.write(known, year.walked, first)
    return year
  }
  // What tells whose the year's commits are, kept as read: the agents' pull
  // requests merged (agentMerges), as the pull requests kept tell, read as
  // far back as `whole` (keptPulls), and the commits that release the
  // repository since then (`releases`, release-commits.ts releaseCommits),
  // as far back as what is counted whole, not the year, a week's reading a
  // week's releases' commits.
  type Attribution = AgentMerges & { releases?: string[] }
  const keptAttribution = async () => ((await store.read(mergesKey))?.value as Attribution | undefined) ?? null
  const attribution = async (whole: number): Promise<Attribution> => {
    const [pulls, releases] = await Promise.all([keptPulls(deps, repoId, fullName, token, whole),
      releaseCommits(fullName, token, whole, historyChanges(deps, repoId))])
    return { ...agentMerges(pulls, first), releases }
  }
  // Since when every pull request merged is read (repository-pulls.ts
  // pullsReadTo): all of them, -∞; none yet, ∞.
  const readTo = (read: Attribution) => pullsReadTo(read)
  // The year counted from its `commits` as `read` tells whose they are and
  // which were pushed directly, the branch followed through those it was
  // read on past (`passed`, yearCommits) too, whole from when the commits,
  // the pull requests merged and, where it read them since later than the
  // year, the releases (`since`) are all read (`from`, none where all are);
  // kept by its head and as the year last counted.
  const count = async ({ commits, passed, from }: { commits: HistoryCommit[]; passed: HistoryCommit[]; from: number | null }, read: Attribution, since: number) => {
    const walked = [...commits, ...passed]
    const whole = Math.max(from ?? Number.NEGATIVE_INFINITY, readTo(read), since > first ? since : Number.NEGATIVE_INFINITY)
    const stats = { ...commitStats(commits, first, agentCommits(read, walked), new Set(read.releases), directCommits(read, walked, sha)),
      ...Number.isFinite(whole) ? { from: whole } : {} }
    await Promise.all([store.write(key, stats, Date.now()), store.write(lastKey, { first, stats }, Date.now())])
    return stats
  }
  // A year kept by its head, what tells whose its commits are read again as
  // an answer kept is (keptAnswer), a label or a tag changing it without
  // moving the head: counted again, as far back as it was, from its pages
  // kept where what agents' pull requests bring, or the releases, changed,
  // or the pull requests merged are read further back; the year as kept
  // answered meanwhile, and where reading them fails.
  const relabelled = async (stats: PulseStats) => {
    const recounted: { stats?: PulseStats } = {}
    const whole = stats.from ?? first
    await keptAnswer(deps, mergesKey, async () => {
      const kept = await keptAttribution()
      const read = await attribution(whole)
      const same = kept && sameMerges(read, kept) && read.releases!.join() === (kept.releases ?? []).join() && readTo(kept) <= readTo(read)
      if (readTo(read) >= whole || same) return read
      const year = await walkTo(whole)
      if (year.complete) recounted.stats = await count(year, read, whole)
      return read
    }, () => true, false, stampOf(deps, repoId, fullName, token, today())).catch((err: unknown) => { console.warn('managed: pulse attribution read failed:', err) })
    return recounted.stats ?? stats
  }
  // A year kept, read whole as far back as the period needs, as it was;
  // else its commits and the pull requests merged read on together as far
  // as it needs, and counted once both are, how many of its commits are read
  // told as they are (`progress`); but where they are too many to read
  // since no later than it needs (kept apart, `within`, one kept before
  // with the year's own the year's), GitHub's statistics, a week's commits
  // read where the year's are too many.
  const tooManyKey = `${key}\0too-many`
  const [held, tooMany] = await Promise.all([store.read(key), store.read(tooManyKey)]).then(([year, marked]) => [
    year?.value as PulseStats | { tooMany: true } | undefined, marked?.value as { within?: unknown } | undefined] as const)
  if (held && !('tooMany' in held) && (held.from === undefined || held.from <= need)) {
    return { stats: await relabelled(held), reading: null, pulls: null, pending: false, kept: head.kept }
  }
  const tooManyWithin = typeof tooMany?.within === 'number' ? tooMany.within : held && 'tooMany' in held ? first : Number.NEGATIVE_INFINITY
  // One kept with the year's own before, kept apart now, before a shorter
  // period's count takes its place.
  if (!tooMany && held && 'tooMany' in held) await store.write(tooManyKey, { within: first }, Date.now())
  if (need > tooManyWithin) {
    const [year, read] = await Promise.all([walkTo(need, commits => { progress.commits = commits }), attribution(need)])
    await store.write(mergesKey, read, Date.now())
    if (year.complete) {
      if (readTo(read) >= need) return { stats: await last(), reading: null, pulls: read.next?.read ?? 0, pending: false, kept: false }
      return { stats: await count(year, read, need), reading: null, pulls: null, pending: false, kept: false }
    }
    if (!year.tooMany) return { stats: await last(), reading: year.read, pulls: null, pending: false, kept: false }
    await store.write(tooManyKey, { within: need }, Date.now())
  }
  // Its commits and lines read together, kept as one: never the one GitHub
  // has counted since a push beside the other kept from before it.
  const computing = (err: unknown) => err instanceof StatsPending
  const counted = await keptAnswer(deps, `${repoId}\0pulse-stats`, async () => {
    const [stats, lines] = await Promise.all([repositoryStats(fullName, token), repositoryLines(fullName, token, first)])
    return withLines(stats, lines)
  }, computing).catch((err: unknown) => { if (computing(err)) return null; throw err })
  if (counted) return { stats: counted.value, reading: null, pulls: null, pending: false, kept: counted.kept }
  return { stats: await last(), reading: null, pulls: null, pending: true, kept: false }
}

function prebuildBundle(deps: ManagedHttpDeps, id: string) {
  if (!deps.bundleCache || deps.config.serverless) return
  deps.track((async () => {
    const record = await deps.db.getBundle(id)
    if (record?.kind) await deps.bundleCache!.prebuild(record)
  })().catch(err => console.warn('managed: bundle cache build failed:', err)))
}

// `stream` as the body of a response whose head is written: none of it for
// a HEAD, and the response cut short where it fails midway.
async function sendBody(req: IncomingMessage, res: ServerResponse, stream: OpenedBlob['stream']) {
  if (req.method === 'HEAD') { stream.destroy(); res.end(); return }
  try { await pipeline(stream, res) } catch { res.destroy() }
}

// Brotli-encoded bytes as they are: the browser's HTTP stack decompresses
// them without a Brotli JS dependency.
async function sendEncoded(req: IncomingMessage, res: ServerResponse, blob: OpenedBlob, contentType: string, headers: Record<string, string> = {}) {
  res.writeHead(200, {
    ...headers, 'content-type': contentType, 'content-encoding': 'br',
    ...(blob.size == null ? {} : { 'content-length': String(blob.size) }), 'cache-control': 'private, no-store',
    'x-content-type-options': 'nosniff',
  })
  await sendBody(req, res, blob.stream)
}


// How often a scan of repositories' risk checks again that its reader may
// still read it (mayReadRisk), between the lines it sends; and how long its
// connection may go idle, unread or with no line to send, before the scan
// is stopped.
const REPO_RISK_RECHECK_MS = 10_000
const REPO_RISK_IDLE_MS = 5 * 60_000
// A scan's part on a serverless deployment, within its function's 300s
// (vercel.managed.json): past it the scan stops, its last line `continue`,
// and the page asks again, from where it stopped (repository-risk.ts).
const REPO_RISK_PART_MS = 270_000

// The repositories a scan of risk reads, by its query: every connected one;
// a team's (`team`, its id), each in the team's directories of it; or one
// (`repo`, its id). Null for a team or repository there is none of, or a
// query naming both.
async function riskRepositories(db: ManagedDb, query: URLSearchParams): Promise<(SelectedRepo & { paths?: string[] })[] | null> {
  const connected = await db.listSelectedRepos()
  const repoId = query.get('repo'), teamId = query.get('team')
  if (teamId !== null && repoId !== null) return null
  if (repoId !== null) {
    const repo = connected.find(item => String(item.repoId) === repoId)
    return repo ? [repo] : null
  }
  if (teamId === null) return connected
  const team = (await db.listTeams()).find(item => item.id === teamId)
  if (!team) return null
  // By repository, its directories; null for the whole of it.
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

// Who reads repositories' risk, of the scope `query` names: an admin, any;
// or a manager, a team's alone (`team`), one they are a member of and not
// hidden, as its Risk tab scans it (ui/view/workspace-content.js). Null,
// answered, for anyone else.
async function readRiskSession(res: ServerResponse, deps: ManagedHttpDeps, cookie: string | undefined, query: URLSearchParams, { handed = false } = {}) {
  const s = await readManageSession(res, deps, cookie, { handed })
  if (!s) return null
  if (await mayReadRisk(deps.db, s.user, query)) return s
  sendJson(res, 403, { error: 'forbidden' })
  return null
}

// Whether `user` may read risk of the scope `query` names (readRiskSession).
async function mayReadRisk(db: ManagedDb, user: StoredUser, query: URLSearchParams): Promise<boolean> {
  if (user.role === 'admin') return true
  const teamId = query.get('team')
  if (user.role !== 'manage' || teamId === null || query.has('repo')) return false
  const team = (await db.listTeams()).find(item => item.id === teamId)
  return team !== undefined && !team.hidden && team.members.some(member => member.userId === user.id)
}

// Repository `repoId` as a scan of `query`'s scope reads it: connected, and
// where `query` names a team, the team's, with its directories in it; null
// where it isn't.
async function riskRepository(db: ManagedDb, query: URLSearchParams, repoId: number): Promise<(SelectedRepo & { paths?: string[] }) | null> {
  const teamId = query.get('team')
  const repos: (SelectedRepo & { paths?: string[] })[] | null = teamId === null ? await db.listSelectedRepos() : await riskRepositories(db, new URLSearchParams({ team: teamId }))
  return repos?.find(item => item.repoId === repoId) ?? null
}

// What Stasis reaches of the stasis.config.json at `config` of `repo` at
// `commit`, as its dependency review's reader has it (stasisReader): the
// same builds, in the same worker, kept the same way. One not kept yet is
// asked for with `token`, the reader's own, at no priority over a review's,
// told the branch `branch` (none where `''`), whose history holds the
// commit; none is waited for. One with no token to build it with fails, as
// a review refuses it (readWholeRepositoryOf).
async function riskStasis(deps: ManagedHttpDeps, repo: { repoId: number; fullName: string }, token: string | null, commit: string, branch: string,
  config: string, headAt?: number): Promise<RiskStasisRead> {
  const reader = stasisReader(deps)
  const read = await reader.read(repo.repoId, commit, config)
  // Read as its branch's head at `headAt`, as a scan reads it, not as its
  // page asks of what the scan read: built already, as a dependency review
  // may have it, the last built there; else the last once made.
  const head = headAt !== undefined && branch !== ''
  if (read.status === 'ready' && head) trackBehind(deps, reader.atTip({ repoId: repo.repoId, commit, config, branch }, headAt).catch(() => {}))
  if (read.status !== 'pending') return read
  if (!token) return { status: 'failed', error: 'github-token-required', transient: false }
  reader.build([{ repo: { repoId: repo.repoId, fullName: repo.fullName }, token, commit, config, ...branch ? { branch } : {}, ...head ? { headAt } : {}, priority: 0 }])
  // Meanwhile, what the last built of it at its branch's head reached, where one was.
  const last = branch ? await reader.last(repo.repoId, branch, config) : null
  return last && last.commit !== commit ? { status: 'pending', last } : read
}

// GET /api/admin/repositories/risk/stasis?repoId=&commit=&path=…: what
// Stasis reaches of the stasis.config.json files at `path`, up to
// MAX_RISK_STASIS, of repository `repoId` at `commit`, as a risk scan tells
// them (repository-risk-read.ts StasisConfigRow), for its page to ask again
// while builds of them are still to be made, every 30 seconds as a dependency
// review's page asks: each asked for again (riskStasis), lest it lapse
// (stasis-dependencies.ts). For admins, or managers of the team it names
// (`team`, of whose repositories and directories alone: riskRepository),
// with their own GitHub access, as the scan reads the repository; a path
// naming no stasis.config.json in the commit's tree told so (`no-config`).
const MAX_RISK_STASIS = 50
async function handleRepositoryRiskStasis(res: ServerResponse, deps: ManagedHttpDeps, cookie: string | undefined, query: URLSearchParams): Promise<void> {
  const s = await readRiskSession(res, deps, cookie, query)
  if (!s) return
  const commit = query.get('commit') ?? '', paths = query.getAll('path'), repoId = askedRepoId(query)
  if (repoId === null || !/^[\da-f]{40}$/u.test(commit) || paths.length === 0 || paths.length > MAX_RISK_STASIS || new Set(paths).size < paths.length
    || !paths.every(isStasisConfig)) { sendJson(res, 400, { error: 'bad-request' }); return }
  const repo = await riskRepository(deps.db, query, repoId)
  if (!repo) { sendJson(res, 404, { error: 'no-repository' }); return }
  if (!paths.every(path => lockfileOf(path, repo.paths))) { sendJson(res, 403, { error: 'forbidden' }); return }
  try {
    const reader = await repositoryReader(deps, s.user.id, repo)
    const token = reader.readToken()
    const tree = await repositoryTree(repo.fullName, token, commit, commitTreeKept(deps, repoId))
    if (!tree) { sendJson(res, 404, { error: 'no-commit' }); return }
    const files = new Set(tree.files)
    sendJson(res, 200, { configs: await Promise.all(paths.map(async path => (files.has(path)
      ? stasisConfigRow(path, await riskStasis(deps, repo, token, commit, reader.defaultBranch, path)) : { path, error: 'no-config' }))) })
  } catch (err) {
    if (err instanceof GithubApiError) { sendRefusal(res, githubRefusal(err)); return }
    throw err
  }
}

// GET /api/admin/repositories/risk/lockfile?repoId=&commit=&path=: a lockfile
// a risk scan reads (locked-packages.ts) at `commit`, for its page to show
// what depends on a package in it: its text, and what its reader there takes
// beside it (null for none): a yarn.lock's or npm 6's package.json, and Yarn
// 4's .yarnrc.yml (`yarnrc`). For admins, or managers of the team it names
// (`team`, of whose repositories and directories alone: riskRepository), with
// their own GitHub access, as the scan reads the repository.
const RISK_LOCKFILE = /^(?:(?!\.\.?\/)[^/]+\/)*(?:package-lock\.json|npm-shrinkwrap\.json|pnpm-lock\.yaml|yarn\.lock)$/u
async function handleRepositoryRiskLockfile(res: ServerResponse, deps: ManagedHttpDeps, cookie: string | undefined, query: URLSearchParams): Promise<void> {
  const s = await readRiskSession(res, deps, cookie, query)
  if (!s) return
  const commit = query.get('commit') ?? '', path = query.get('path') ?? '', repoId = askedRepoId(query)
  if (repoId === null || !/^[\da-f]{40}$/u.test(commit) || !RISK_LOCKFILE.test(path)) { sendJson(res, 400, { error: 'bad-request' }); return }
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
    if (err instanceof GithubApiError) { sendRefusal(res, githubRefusal(err)); return }
    throw err
  }
}

// Where a scan in parts keeps its progress (repository-risk.ts
// ScanProgress) under `key`, for a day; none where the page gave no scan id.
function scanProgress(deps: ManagedHttpDeps, key: string, scan: string | null) {
  if (scan === null || !/^[\w-]{1,64}$/u.test(scan)) return undefined
  const kept = scanReadStore<ScanProgress>(deps.db, 'progress', SCAN_READ_KEPT_MS, deps.config.debug)
  return { read: () => kept.read(key), write: (progress: ScanProgress) => kept.write(key, progress, Date.now()) }
}

// GET /api/admin/repositories/risk: every connected repository's npm
// packages, or a team's or one repository's (riskRepositories), but those
// GitHub has archived, told so as each is opened and read no further, as
// its lockfiles lock them at its default branch's head, each assessed by risk
// (repository-risk.ts), a line as each is found. A
// repository is read with the admin's own GitHub access, as browsing it is
// (repository-browser.ts), and that access checked again once it is read,
// before any of it is told; packages as the npm viewer's admins read them, in
// spare assessments (npm-risk.ts), trusted however new where a team lists
// their scope, and each lockfile's asked of npm's advisories at once; each
// repository's Dependabot alerts, open or dismissed, read with the App's
// installation token where the admin's own access to it lets them see them on
// GitHub (dependabot-access.ts); and its GitHub Actions, the references they
// make resolved with the admin's own GitHub token (github-actions.ts); and
// what Stasis reaches of each of its stasis.config.json files, as its
// dependency review has them built (riskStasis), a build still to be made
// looked at again as the scan goes on. Read by an admin, or by a
// manager of the team it names (readRiskSession), each alike, with their
// own access. The reader leaving, losing what let them read it or the
// server shutting down stops it. With `kept=1`, as a scan's first part asks,
// what is kept of its last for the reader is told first (keptRepositories).
// Who dismissed a scan's Dependabot line's alerts, by login, for the page
// to name them as the app does (withLineUsers).
const dismissersOf = (line: RepositoryRiskLine) => line.type === 'dependabot' && 'alerts' in line ? line.alerts.flatMap(alert => alert.dismissed?.by ? [alert.dismissed.by] : []) : []

async function handleRepositoryRisk(res: ServerResponse, deps: ManagedHttpDeps, cookie: string | undefined, query: URLSearchParams): Promise<void> {
  if (!['1', null].includes(query.get('kept'))) { sendJson(res, 400, { error: 'bad-request' }); return }
  const s = await readRiskSession(res, deps, cookie, query, { handed: true })
  if (!s) return
  const repos = await riskRepositories(deps.db, query)
  if (!repos) {
    const both = query.has('team') && query.has('repo')
    sendJson(res, both ? 400 : 404, { error: both ? 'bad-scope' : 'no-repository' })
    return
  }
  const controller = new AbortController()
  res.on('close', () => { controller.abort() })
  res.setTimeout(REPO_RISK_IDLE_MS, () => res.destroy())
  const user = await repositoryBrowserUser(deps, s.user.id)
  const browser = repositoryBrowser(deps, user)
  const scopes = new Map<string, Promise<boolean>>()
  const teamScoped = (name: string) => {
    const scope = npmPackageScope(name)
    if (scope === null) return Promise.resolve(false)
    if (!scopes.has(scope)) scopes.set(scope, deps.db.hasTeamNpmScope(scope))
    return scopes.get(scope)!
  }
  const versions = npmVersionStore(deps.db, deps.config.debug)
  const stores = { db: deps.db, npmCache: deps.npmCacheStorage, debug: deps.config.debug }
  const repositoriesGithub = lazyGithubClient(() => Promise.resolve(user.token))
  const lines = repositoryRiskLines({
    // Which repositories a scan in parts told whole, by the admin, the id the
    // page gives the scan (`scan`) and its scope, for the next part to go on
    // past them.
    progress: scanProgress(deps, `${s.user.id}\0${query.get('scan')}\0${query.get('team') ?? ''}\0${query.get('repo') ?? ''}`, query.get('scan')),
    repos: () => Promise.resolve(repos),
    async open(repo) {
      const reader = await browser.reader(repo)
      // One GitHub has archived is read no further, as nothing installs from it anew.
      if (reader.archived) return { archived: true as const }
      const commit = await reader.commit('')
      // When its branch's head was read, for the last Stasis build there (riskStasis).
      const headAt = Date.now()
      const token = reader.readToken()
      const client = createClient({ token })
      return {
        commit,
        lockfiles: async () => (await upstreamGithub(() => client.findRepoLockfiles({ repo: repo.fullName, sha: commit }))).lockfiles,
        file: path => upstreamGithub(() => client.getRepoFile({ repo: repo.fullName, path, ref: commit })),
        recheck: async () => { await reader.recheckAccess() },
        // As GitHub has them now, where the admin's own access lets them see them.
        dependabot: () => reader.dependabotAlerts(),
        workflows: () => reader.directory(WORKFLOWS_DIR, commit).then(({ entries }) => entries.filter(entry => entry.type === 'file' && /\.ya?ml$/iu.test(entry.name)).map(entry => entry.path),
          (error: unknown) => { if (error instanceof GithubApiError && error.status === 404) return []; throw error }),
        // Its files as its tree lists them at the commit, kept by it, as its
        // dependency review's settings read them (handleRepositoryLockfiles).
        files: async () => (await repositoryTree(repo.fullName, token, commit, commitTreeKept(deps, repo.repoId)))?.files ?? [],
        stasis: config => riskStasis(deps, repo, token, commit, reader.defaultBranch, config, headAt),
      }
    },
    // What Stasis has made of a build still to be made as the scan read its
    // repository, as its dependency review's reader has it: the page asks
    // for the build again (handleRepositoryRiskStasis), the scan only looks.
    stasisBuilt: ({ repoId, commit, config }) => stasisReader(deps).read(repoId, commit, config),
    kept: keptRepositories(riskKeptStore<string>(deps.db, deps.config.debug), s.user),
    // As opening it checks the reader's GitHub access (kept a while, for the read after), not archived.
    async readable(repo) {
      try { return !(await browser.reader(repo)).archived } catch { return false }
    },
    // References resolved with the admin's token, and each one's advisories
    // asked as a bundle's `github` package's are (bundle-advisories.ts), one
    // `internal` of its repository alone, each bounded on its own.
    actions: { ...githubActionsSource(user.token), async advisories(name, asked, internal) {
      const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(ADVISORIES_TIMEOUT_MS)])
      const packages = [{ ecosystem: 'github' as const, name, versions: asked, internal }]
      const audited = await fetchBundleAdvisories(packages, signal, { debug: deps.config.debug, githubToken: user.token,
        cache: auditCache(deps.config.upstreamCacheDir, deps.db, signal, deps.config.debug, auditedKeys(packages, false)) })
      if (audited.status !== 200) throw new GithubApiError(502, audited.body.error)
      return audited.body
    } },
    actionFiles: scanReadStore(deps.db, 'action-files', SCAN_READ_KEPT_MS, deps.config.debug),
    actionLines: scanReadStore(deps.db, 'actions', RISK_KEPT_MS, deps.config.debug),
    teamScoped,
    // Each package's downloads readied before it is assessed
    // (scan-downloads.ts), so that none waits on npm's downloads API; a
    // team's own not asked, as risk asks none of theirs.
    downloads: {
      async atOnce(names, ready, signal) {
        const asked: string[] = []
        for (const name of names) if (await teamScoped(name)) ready(name); else asked.push(name)
        await npmReadyScanDownloads(asked, ready, stores, signal)
      },
      one: (name, signal) => npmReadyScanDownload(name, stores, signal),
    },
    // Public versions' documents kept in the database (npm-kept.ts), as the
    // viewer keeps them: whether npm still has one, its whole document tells
    // risk.
    version: async (name, version, signal) => found(await readNpmVersion(name, version, true, signal, versions)),
    assess: (doc, ownScope, signal) => npmRisk(doc, 'pick', { ...stores, teamScoped: ownScope, privileged: true, signal, spare: true }),
    removed: (name, version, ownScope, signal) => npmRiskRemoved(name, version, { ...stores, teamScoped: ownScope, privileged: true, signal }),
    // Kept for good, a scan telling one past RISK_KEPT_MS at once, as stale.
    risks: riskLineStore(deps.db, Infinity, deps.config.debug),
    // What it read of GitHub kept a day, for a scan answered in parts to go
    // on from where the last stopped, on whichever instance answers the next.
    listings: scanReadStore(deps.db, 'listings', SCAN_READ_KEPT_MS, deps.config.debug),
    lockfiles: scanReadStore(deps.db, 'lockfiles', SCAN_READ_KEPT_MS, deps.config.debug),
    // And each lockfile's advisories, for as long as a scan tells them.
    audits: scanReadStore(deps.db, 'advisories', RISK_KEPT_MS, deps.config.debug),
    // As a bundle's advisories are asked (bundle-advisories.ts), npm's registry
    // and, for packages anyone may read, OSV: repositories' apart. Each lockfile's
    // audit is bounded on its own, for one npm doesn't answer to fail alone and
    // the scan to carry on, told why it failed (failureOf).
    async advisories(asked, scanning) {
      const signal = AbortSignal.any([scanning, AbortSignal.timeout(ADVISORIES_TIMEOUT_MS)])
      const packages = asked.map(pkg => ({ ecosystem: 'npm' as const, ...pkg }))
      const audited = await fetchBundleAdvisories(packages, signal,
        { debug: deps.config.debug, cache: auditCache(deps.config.upstreamCacheDir, deps.db, signal, deps.config.debug, auditedKeys(packages, false)) })
      if (audited.status === 200) return audited.body
      const { error, detail = error === 'upstream-timeout' ? `No answer from npm’s registry and OSV within ${ADVISORIES_TIMEOUT_MS / 1000} s` : error } = audited.why
      throw new NpmRiskError(error, detail)
    },
    // And those their repositories publish (bundle-advisories.ts), each
    // package's as its versions' kept documents name it, as known, GitHub
    // asked with the admin's token behind the scan, or waited on.
    async repositories(asked, scanning, wait) {
      const { packages, unknown } = await versionsRepositories(versions, asked)
      const known = await fetchKnownRepositoryAdvisories(packages.map(pkg => ({ ecosystem: 'npm' as const, ...pkg })), scanning, { db: deps.db, github: repositoriesGithub,
        behind: work => { trackBehind(deps, work) }, wait: wait ? AbortSignal.any([scanning, AbortSignal.timeout(ADVISORIES_TIMEOUT_MS)]) : undefined, debug: deps.config.debug })
      return { advisories: known.advisories, again: known.again || unknown }
    },
  }, controller.signal, undefined, { partMs: deps.config.serverless ? REPO_RISK_PART_MS : null, kept: query.get('kept') === '1' })
  let checked = Date.now()
  await sendLines(res, withLineUsers(deps.db, lines, dismissersOf), async () => {
    if (deps.isShuttingDown()) return false
    if (Date.now() - checked < REPO_RISK_RECHECK_MS) return true
    const current = await readSession(deps.config, deps.db, cookie, Date.now())
    if (current?.user.id !== s.user.id || !await mayReadRisk(deps.db, current.user, query)) return false
    checked = Date.now()
    return true
  })
}

// A pretty-printed copy names the file it was formatted from, by the hash it
// was asked for and its source was found to have, for the viewer to check.
const prettySource = ({ hash }: PrettyRequest): Record<string, string> => ({ 'x-source-hash': hash })

// A bundle's derivative that failed, answered: as pretty-print.ts refused
// it, else as its bundle unreadable.
function sendBundleFailure(res: ServerResponse, err: unknown) {
  sendJson(res, err instanceof PrettyError ? err.status : 422, { error: err instanceof PrettyError ? err.message : 'bundle-unavailable' })
}

// GET /api/bundles/:id/{metadata,contents,pretty}: what `open` reads of the
// bundle, already encoded; it is absent where its cache is.
async function handleBundleCache(req: IncomingMessage, res: ServerResponse, deps: ManagedHttpDeps, session: ManagedSession, id: string,
  open: ((rec: ManagedBundle) => Promise<OpenedBlob>) | undefined, contentType = 'application/json', headers: Record<string, string> = {}) {
  const rec = await readableBundle(res, deps, session, id)
  if (!rec) return
  if (!open) { sendJson(res, 503, { error: 'unavailable' }); return }
  let cached
  try { cached = await open(rec) }
  catch (err) { sendBundleFailure(res, err); return }
  // A cold build can outlast a session or membership change.
  if (await readableBundle(res, deps, session, id)) await sendEncoded(req, res, cached, contentType, headers)
  else cached.stream.destroy()
}

// What `work` makes of the pretty-printed copies (503 where none are kept)
// of two bundles a reader asks about together, where they may read both,
// else told as 401 or 404: asked before it is made and again before it is
// sent; its failure answered as a bundle's derivative's is.
async function sendOfBothBundles(req: IncomingMessage, res: ServerResponse, deps: ManagedHttpDeps, session: ManagedSession, id: string, otherId: string,
  work: (cache: PrettyCache, records: readonly [ManagedBundle, ManagedBundle]) => Promise<OpenedBlob>) {
  const readable = async () => {
    const [base, other] = await Promise.all([id, otherId].map(bundle => deps.db.getBundleAccessSnapshot(session.id, Date.now(), bundle)))
    if (!base || !other) { sendJson(res, 401, { error: 'unauthenticated' }); return null }
    if (!base.bundle || !other.bundle) { sendJson(res, 404, { error: 'no-bundle' }); return null }
    return [base.bundle, other.bundle] as const
  }
  const records = await readable()
  if (!records) return
  const { prettyCache } = deps
  if (!prettyCache) { sendJson(res, 503, { error: 'unavailable' }); return }
  let body
  try { body = await work(prettyCache, records) }
  catch (err) { sendBundleFailure(res, err); return }
  if (await readable()) await sendEncoded(req, res, body, 'application/json')
  else body.stream.destroy()
}

// GET /api/bundles/:id/rename-diff: one of its JavaScript files diffed with
// one of the `other` bundle's, both pretty-printed, renamed names hidden
// (rename-diff.ts), for a reader of both, checked again once it is worked out.
async function handleBundleRenameDiff(req: IncomingMessage, res: ServerResponse, deps: ManagedHttpDeps, session: ManagedSession, id: string, params: URLSearchParams) {
  const otherId = params.get('other') ?? '', request = renameDiffRequest(params)
  if (!request || !/^[a-f\d-]{36}$/iu.test(otherId)) { sendJson(res, 400, { error: 'bad-file' }); return }
  await sendOfBothBundles(req, res, deps, session, id, otherId, (cache, [base, other]) => renameDiffOf(request, async () => [
    await prettyText(await cache.bundle(base, request.base)), await prettyText(await cache.bundle(other, request.other))]))
}

// GET /api/bundles/:id/comparison?other=: its files paired with the `other`
// bundle's as Compare pairs them, with what its Overview reads beside them
// (comparison.ts), within a reason `scope` where given; for a reader of
// both, checked again once it is worked out.
async function handleBundleComparison(req: IncomingMessage, res: ServerResponse, deps: ManagedHttpDeps, session: ManagedSession, id: string, params: URLSearchParams) {
  const otherId = params.get('other') ?? ''
  if (!/^[a-f\d-]{36}$/iu.test(otherId)) { sendJson(res, 400, { error: 'bad-bundle' }); return }
  await sendOfBothBundles(req, res, deps, session, id, otherId, async (cache, [base, other]) =>
    comparisonBody(await cache.bundleDetails(base), await cache.bundleDetails(other), params.get('scope') ?? ''))
}

// GET /api/bundles/:id/pretty?other=: the files that changed between it and
// the `other` bundle, both sides' pretty-printed (pretty-print.ts compared), a
// line each as it is found kept or formatted; GET
// /api/bundles/:id/rename-diff?other=, the pairs of them its viewer diffs
// with renamed names hidden (rename-diff.ts renamedPairs), a line each as it
// is worked out; GET /api/bundles/:id/type-only?other=, those that changed in
// types alone (type-only.ts). For a reader of both, checked again before each.
async function handleBundleChanges(res: ServerResponse, deps: ManagedHttpDeps, session: ManagedSession, id: string, otherId: string,
  linesOf: (cache: PrettyCache, base: ManagedBundle, other: ManagedBundle) => Promise<AsyncIterable<unknown>>) {
  if (!/^[a-f\d-]{36}$/iu.test(otherId)) { sendJson(res, 400, { error: 'bad-bundle' }); return }
  const access = () => Promise.all([id, otherId].map(bundle => deps.db.getBundleAccessSnapshot(session.id, Date.now(), bundle)))
  const [base, other] = await access()
  if (!base || !other) { sendJson(res, 401, { error: 'unauthenticated' }); return }
  if (!base.bundle || !other.bundle) { sendJson(res, 404, { error: 'no-bundle' }); return }
  if (!deps.prettyCache) { sendJson(res, 503, { error: 'unavailable' }); return }
  let lines
  try { lines = await linesOf(deps.prettyCache, base.bundle, other.bundle) }
  catch (err) { sendBundleFailure(res, err); return }
  await sendLines(res, lines, async () => (await access()).every(snapshot => snapshot?.bundle))
}

// Published dependency advisories require security access, independently of access to
// unpublished dependency findings. Managers retain their normal bundle access.
async function handleBundleAdvisories(res: ServerResponse, deps: ManagedHttpDeps, session: ManagedSession, id: string, teamId: string | null, reason: string, entry: string, repoAdvisories: boolean, details: boolean) {
  const authorize = async () => {
    const access = await deps.db.getBundleAccessSnapshot(session.id, Date.now(), id, teamId)
    if (!access) { sendJson(res, 401, { error: 'unauthenticated' }); return null }
    if (!access.bundle) { sendJson(res, 404, { error: 'no-bundle' }); return null }
    if (!access.canReadAdvisories) {
      sendJson(res, 403, { error: 'security-access-required' }); return null
    }
    return access.bundle
  }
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
  const controller = new AbortController()
  const onClose = () => { if (!res.writableEnded) controller.abort() }
  res.on('close', onClose)
  // Its deadline aborts as AbortSignal.timeout does, for a failure it leaves to be told from the reader's leaving.
  const timer = setTimeout(() => controller.abort(new DOMException('advisories took too long', 'TimeoutError')), advisoriesTimeout(repoAdvisories))
  try {
    if (res.destroyed) return
    const needsGithub = inventory.packages.some(pkg => repoAdvisories || pkg.ecosystem === 'github' || pkg.ecosystem === 'soldeer')
    const githubToken = needsGithub ? await ensureUserAccessToken(deps.config, deps.db, session.userId, Date.now(), (url, init) => fetch(url, {
      ...init, signal: init?.signal ? AbortSignal.any([controller.signal, init.signal]) : controller.signal,
    })) : null
    if (res.destroyed || (needsGithub && !(await authorize()))) return
    // Its repositories' advisories as known, GitHub asked behind the answer,
    // with the reader's token asked for then where it wasn't before;
    // `repoAdvisories`, the reader's recheck, asks GitHub first; how each
    // repository's listing was answered (`repositories`).
    const result = await fetchKnownBundleAdvisories(inventory.packages, controller.signal, {
      debug: deps.config.debug, recheck: repoAdvisories, details, db: deps.db, behind: work => { trackBehind(deps, work) },
      githubToken: async () => githubToken ?? await ensureUserAccessToken(deps.config, deps.db, session.userId, Date.now()),
    })
    if (res.destroyed || !(await authorize())) return
    // Return just inventory and public advisories, never source or report data.
    sendJson(res, result.status, result.status === 200 ? { ...inventory, advisories: result.body, repositories: result.repositories } : result.body)
  } finally {
    clearTimeout(timer)
    res.off('close', onClose)
  }
}

// Bundle `id` as `session` may read it now, else null, its refusal sent.
async function readableBundle(res: ServerResponse, deps: ManagedHttpDeps, session: ManagedSession, id: string) {
  const access = await deps.db.getBundleAccessSnapshot(session.id, Date.now(), id)
  if (!access) { sendJson(res, 401, { error: 'unauthenticated' }); return null }
  if (!access.bundle) { sendJson(res, 404, { error: 'no-bundle' }); return null }
  return access.bundle
}

// `body` told of bundle `record` where `session` may still read it, and it is
// still where it was read: else refused, as one of another repository.
async function tellOfBundle(res: ServerResponse, deps: ManagedHttpDeps, session: ManagedSession, id: string, record: ManagedBundle, body: unknown) {
  const now = await readableBundle(res, deps, session, id)
  if (!now) return
  if (now.repoId !== record.repoId || now.repoDirectory !== record.repoDirectory) sendJson(res, 409, { error: 'repository-changed' })
  else sendJson(res, 200, body)
}

// GET /api/bundles/:id/dependency-review: what the npm package versions a
// Stasis bundle holds (its advisory inventory's, bundle-advisory-inventory.ts)
// want of review, where the repository it is attached to reviews
// dependencies, as its Overview tells it (bundle-dependency-reviews.ts):
// read as a default branch's are (branchDependencyAnswer), at the commit its
// stamp names, of the lockfiles installing it there. None (`review: null`),
// GitHub not asked, for a bundle of no repository, commit or npm versions,
// one whose repository reviews none, and for a reader who may read only some
// of it, as a team's Dependencies tab leaves such a one out; the bundle's
// access checked again before it is told, and its repository not moved.
// With the lines its versions wanting reviews change, where they are counted
// already (`deltas`, teamDeltas).
async function handleBundleDependencyReview(res: ServerResponse, deps: ManagedHttpDeps, cookie: string | undefined, session: ManagedSession, id: string) {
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
  // Its inventory first: building it, where it isn't yet, keeps its summary too.
  let commit: string | undefined, inventory: BundleAdvisoryInventory | null | undefined
  try {
    inventory = await deps.bundleCache.advisoryInventory(record)
    commit = (await deps.bundleCache.summary(record))?.commit
  } catch { sendJson(res, 422, { error: 'bundle-unavailable' }); return }
  if (inventory === null) { sendJson(res, 413, { error: 'payload-too-large' }); return }
  // Skipped, one installed from a directory is one whose record is malformed.
  if (inventory?.skipped.some(pkg => isDirectoryEcosystem(pkg.ecosystem))) { sendJson(res, 422, { error: 'directory-package-malformed' }); return }
  const bundled = (inventory?.packages ?? []).filter(pkg => pkg.ecosystem === 'npm').flatMap(pkg => pkg.versions.map(version => ({ name: pkg.name, version })))
  // Its commit as GitHub names one, of SHA-1.
  if (!commit || !SHA.test(commit) || bundled.length === 0) { none(); return }
  const read = await readWholeRepositoryOf(deps, access, (fullName, token, user) => bundleDependencyAnswer(deps, fullName, token, user, repoId, setting,
    { commit: commit!, directory: record.repoDirectory, bundled }), () => wholeRepositoryAccess(deps, cookie, repoId))
  if ('error' in read) { sendRefusal(res, read); return }
  // With the lines its versions wanting reviews change, those counted already, as a team's Dependencies tells them.
  await tellOfBundle(res, deps, session, id, record, await withAppUsers(deps.db, { ...read.value, ...await withDeltas(deps, [read.value]) }))
}

// A bundle's answer, as GET /api/bundles/:id/dependency-review gives it, and
// whether all of it was kept, GitHub asked for none of it: the versions
// `bundled` (those of the bundle in `directory`, built from `commit`), as the
// lockfiles there its review holds to lock them, judged by its review
// (pull-dependency-reviews.ts), with how many it bundles (`versions`) and
// those none of them lock (`unlocked`); none where its review holds to none
// of the lockfiles installing it, there being some.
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

// GET /api/bundles/:id/validation: the Stasis bundle's last validation its
// reader may see, `{ validation }`; POST (`run`) validates it anew and keeps
// it. Own code is checked only for a reader of all of its repository, and
// told only while they still are; see doc/bundles.md#validation.
const VALIDATIONS_AT_ONCE = 2
const VALIDATION_MS = 240_000
const validating = new Map<string, Promise<BundleValidation | Refusal>>()
async function handleBundleValidation(req: IncomingMessage, res: ServerResponse, deps: ManagedHttpDeps, cookie: string | undefined, session: ManagedSession, id: string,
  run: boolean) {
  if (run && !await checkMutation(req, res, deps, cookie, { handed: true })) return
  const record = await readableBundle(res, deps, session, id)
  if (!record) return
  if (record.kind !== 'stasis') { sendJson(res, 422, { error: 'unsupported-bundle' }); return }
  const whole = record.repoId === null ? null : await wholeRepositoryAccess(deps, cookie, record.repoId)
  if (whole && 'error' in whole && !PARTIAL_ACCESS.has(whole.error)) { sendRefusal(res, whole); return }
  const access = whole && !('error' in whole) ? whole : null
  const store = bundleValidationStore<BundleValidation>(deps.db, deps.config.debug)
  const keyOf = (own: boolean) => `${record.id}\0${record.integrity}\0${record.repoId ?? ''}\0${record.repoDirectory}\0${own ? 'own' : 'dependencies'}\0${BUNDLE_VALIDATION_READ}`
  // Why the reader of all of the repository may no longer be told its own
  // code, asked once that is read; null where they still may.
  const lostWhole = async () => {
    if (!access) return null
    const current = await wholeRepositoryAccess(deps, cookie, access.repo.repoId)
    return 'error' in current ? current : sameRepository(current.repo, access.repo) ? null : refusal(409, 'repository-changed')
  }
  if (!run) {
    const read = access ? await store.readFirst([keyOf(true)], [keyOf(false)]) : null
    let kept = read ? [...read.found.values()][0]?.value : (await store.read(keyOf(false)))?.value
    // The one that checked own code told only while its reader still reads all of the repository.
    if (read?.first && await lostWhole()) kept = (await store.read(keyOf(false)))?.value
    await tellOfBundle(res, deps, session, id, record, { validation: plainObject(kept) && typeof kept.status === 'string' ? kept : null })
    return
  }
  const key = keyOf(access !== null)
  const shared = access ? `${key}\0${access.user.id}` : key
  let job = validating.get(shared)
  if (!job) {
    if (validating.size >= VALIDATIONS_AT_ONCE) { sendJson(res, 429, { error: 'validation-busy' }); return }
    // Kept before it is told, for a reader asking next.
    job = bundleValidation(deps, cookie, record, access).then(async validation => {
      if (!('error' in validation)) await store.write(key, validation, validation.validatedAt)
      return validation
    }).finally(() => validating.delete(shared))
    validating.set(shared, job)
  }
  let validation: BundleValidation | Refusal
  try { validation = await job } catch (err) {
    if (deps.config.debug) console.warn('managed: bundle validation failed:', err)
    sendJson(res, 502, { error: 'validation-failed' }); return
  }
  if ('error' in validation) { sendRefusal(res, validation); return }
  const lost = validation.own.checked ? await lostWhole() : null
  if (lost) { sendRefusal(res, lost); return }
  await tellOfBundle(res, deps, session, id, record, { validation })
}

// Bundle `record` validated (bundle-validation.ts): at the commit its stamp
// names, with the GitHub access of `access`'s reader of all of its repository,
// checked again after; else its dependencies alone, and why.
async function bundleValidation(deps: ManagedHttpDeps, cookie: string | undefined, record: ManagedBundle, access: WholeAccess | null) {
  let details
  try { details = await readBundleDetails(record, deps.bundleStore) } catch { return refusal(422, 'bundle-unavailable') }
  const plan = details?.bundle ? validationPlan(details.bundle as PlannedBundle) : null
  if (!plan) return refusal(422, 'bundle-unavailable')
  const stamp = (details!.bundle as { repo?: { commit?: unknown; directory?: unknown } } | undefined)?.repo
  const commit = typeof stamp?.commit === 'string' && SHA.test(stamp.commit) ? stamp.commit : null
  // Where it was built, as its stamp says, else where it is kept.
  const directory = stampedDirectory(typeof stamp?.directory === 'string' ? stamp : { directory: record.repoDirectory })
  const options = { deadline: Date.now() + VALIDATION_MS }
  if (!access || !commit) return validateDependencies(plan, access ? 'no-commit' : record.repoId === null ? 'no-repository' : 'no-access', options)
  const read = await readWholeRepositoryOf(deps, access, async (fullName, token) => ({ value: await validateAtCommit(plan, { fullName, token, commit, directory }, options), kept: false }),
    () => wholeRepositoryAccess(deps, cookie, access.repo.repoId))
  return 'error' in read ? read : read.value
}

// GET /api/admin/bundles — the uploaded bundles for the "Manage bundles" page.
// admin|manage, read-only (no CSRF). `maxBytes` is the upload cap; `repos` feeds
// the upload repo picker.
async function handleListBundles(res: ServerResponse, deps: ManagedHttpDeps, session: ManagedSession): Promise<void> {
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
  const s = await manageMutation(req, res, deps, cookie)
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

async function handleCreateBundle(req: IncomingMessage, res: ServerResponse, deps: ManagedHttpDeps, cookie: string | undefined): Promise<void> {
  const initial = await manageMutation(req, res, deps, cookie, { handed: true })
  if (!initial) return
  const controller = new AbortController()
  const onClose = () => controller.abort()
  res.on('close', onClose)
  try {
    let body: unknown
    try { body = await readJsonBody(req, 128 * 1024) } catch { throw new BundleBuildError(400, 'bad-body') }
    const input = parseBundleBuild(body)
    const authorize = async (directory: string) => {
      const session = await manageMutation(req, res, deps, cookie)
      if (!session) return null
      const repo = (await bundleRepos(deps, session.user)).find(item => item.repoId === input.repoId)
      if (!repo) throw new BundleBuildError(404, 'no-repository')
      const scopes = session.user.role === 'admin' ? [null]
        : (await deps.db.listRepoScopesForUser(session.user.id)).filter(scope => scope.repoId === input.repoId).map(scope => scope.path)
      if (scopedDirectory(directory, scopes) !== null) throw new BundleBuildError(403, 'build-scope')
      return { ...session, repo, scopes }
    }
    const access = await authorize(input.directory)
    if (!access) return
    await withBundleBuildLease(deps.db, access.user.id, controller.signal, async signal => {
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
    if (res.destroyed || controller.signal.aborted) return
    if (error instanceof BundleBuildError) { sendJson(res, error.status, { error: error.code }); return }
    answerGithubFailure(res, error)
  } finally { res.off('close', onClose) }
}

// POST /api/admin/bundles — upload a bundle. Mutation: same-origin + CSRF,
// admin|manage. Raw bytes; X-Bundle-Filename names it, optional X-Repo-Id and
// X-Repo-Directory assign a repository location; Stasis repo headers default
// to a matching connected repository within the uploader's access, otherwise
// the bundle stays unattached. Its identity is its content hash (sha512), UNIQUE — a
// re-upload of identical bytes dedupes to the existing row (no second copy) and
// renames it, unless the row was built on this server.
// After storing, any reports that declared this integrity but weren't linked yet
// get attached (auto-link). 413 over the cap, 400 on empty.
async function handleUploadBundle(req: IncomingMessage, res: ServerResponse, deps: ManagedHttpDeps, cookie: string | undefined): Promise<void> {
  let s = await manageMutation(req, res, deps, cookie, { handed: true })
  if (s == null) return
  const bytes = await readUploadBody(req, res, deps, s.session, 'bundles')
  if (!bytes) return
  // Shared storage reads may outlast a session or role change.
  s = await manageMutation(req, res, deps, cookie)
  if (!s) return
  if (bytes.length === 0) { sendJson(res, 400, { error: 'empty' }); return }
  const repo = await resolveUploadRepoId(req, res, deps)
  if (!repo.ok) return
  const filename = sanitizeFilename(firstHeader(req.headers['x-bundle-filename']), 'bundle')
  const kind = bundleKind(filename)
  // Explicit locations override embedded defaults. Reuploads keep their
  // stored location, so only new bundles need their origin header decoded.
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
    s = await manageMutation(req, res, deps, cookie)
    if (!s) return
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

// `absent` where the caller has just found no bundle of `integrity`: not read
// again, one inserted since meeting the insert's UNIQUE below as a race does.
async function storeUploadedBundle(req: IncomingMessage, res: ServerResponse, deps: ManagedHttpDeps, cookie: string | undefined,
  s: { session: ManagedSession; user: StoredUser }, bytes: Buffer, repoId: number | null, directory: string, filename: string,
  provenance: BundleProvenance, integrity: string, buildConditions: BundleBuildConditions | null, absent = false): Promise<void> {
  const kind = bundleKind(filename)
  const reuse = { provenance, filename, kind, buildConditions }
  const existing = absent ? null : await deps.db.getBundleByIntegrity(integrity)
  if (existing) { await sendUploadedBundle(req, res, deps, cookie, existing, reuse); return }
  const id = randomUUID()
  const dataKey = await deps.bundleStore.put(id, bytes, kind)
  try {
    await deps.db.insertBundle({
      id, integrity, filename, kind, dataKey, provenance, buildConditions,
      byteSize: bytes.length, uploadedBy: s.user.id, uploadedByLogin: s.user.login, repoId, repoDirectory: directory,
    }, Date.now(), s.session.id)
  } catch (err) {
    // A concurrent upload of identical bytes can insert this integrity (UNIQUE)
    // between our dedup check and this insert — treat that as a dedup, not a 500.
    // Any other failure rethrows.
    let raced: ManagedBundle | null
    try { raced = await deps.db.resolveBundleUpload(integrity) }
    catch (lookup) { throw new AggregateError([err, lookup], 'Bundle upload reconciliation failed', { cause: lookup }) }
    // Preserve a committed candidate after a lost acknowledgement. If this
    // read fails too, leave the bytes for later reconciliation.
    if (raced?.id !== id) await deps.bundleStore.delete(id).catch(() => {})
    if (err instanceof ManagedMutationError) throw err
    if (!raced) throw err
    if (raced.id !== id) { await sendUploadedBundle(req, res, deps, cookie, raced, reuse); return }
    // Our insert committed: continue with the ordinary creation response.
  }
  const stored = await deps.db.getBundle(id)
  if (!stored) { sendJson(res, 404, { error: 'no-bundle' }); return }
  await sendUploadedBundle(req, res, deps, cookie, stored)
}

// GET /api/admin/bundles/<id> — download a stored bundle (admin|manage). Bytes
// are opaque archives, so served as application/octet-stream. Sourcemaps use
// HTTP Brotli decoding to restore the uploaded .map bytes. 404 no such
// bundle; 503 row-without-bytes (store desync).
async function handleGetBundle(req: IncomingMessage, res: ServerResponse, deps: ManagedHttpDeps, session: ManagedSession, id: string): Promise<void> {
  const rec = await readableBundle(res, deps, session, id)
  if (!rec) return
  const stored = await deps.bundleStore.open(id, rec.kind)
  if (stored == null) { sendJson(res, 503, { error: 'unavailable' }); return }
  const current = await deps.db.getBundleAccessSnapshot(session.id, Date.now(), id)
  if (!current?.bundle) {
    stored.stream.destroy()
    sendJson(res, current ? 404 : 401, { error: 'no-bundle' }); return
  }
  res.writeHead(200, {
    'content-type': 'application/octet-stream',
    ...(rec.kind === 'sourcemap' ? { 'content-encoding': 'br' } : {}),
    ...(stored.size == null ? {} : { 'content-length': String(stored.size) }),
    'content-disposition': attachmentDisposition(rec.filename),
    'x-content-type-options': 'nosniff',
    'cache-control': 'no-store',
  })
  await sendBody(req, res, stored.stream)
}

// GET /api/admin/bundles/<id>/usage — the reports that name a bundle, read
// before deleting it (admin|manage, as the delete): linked to it, so their
// findings show its code, or declaring it in their bundleHashes without the
// link. Reports the caller can't read are counted, never named. Read-only, so
// no CSRF. 404 when the caller can't manage the bundle.
async function handleBundleUsage(res: ServerResponse, deps: ManagedHttpDeps, cookie: string | undefined, id: string): Promise<void> {
  const s = await readManageSession(res, deps, cookie, { handed: true })
  if (s == null) return
  const bundle = await deps.db.getBundle(id)
  if (!bundle || (s.user.role !== 'admin' && !await deps.db.userCanReadBundle(s.user.id, id))) { sendJson(res, 404, { error: 'no-bundle' }); return }
  // Each report's readability is read with it, as canViewReport tells a
  // manager's: one statement however many reports use the bundle.
  const reports: { id: string; filename: string; linked: boolean }[] = []
  let otherReports = 0
  for (const report of await deps.db.listReportsForBundle(id, bundle.integrity, s.user.role === 'admin' ? undefined : s.user.id)) {
    if (report.readable) reports.push({ id: report.id, filename: report.filename, linked: report.bundleId === id })
    else otherReports++
  }
  sendJson(res, 200, { bundleId: id, reports, otherReports })
}

// DELETE /api/admin/bundles/<id> — remove a bundle (admin|manage). Mutation:
// same-origin + CSRF. Drops the row (referencing reports' bundle_id null out via
// the FK; their bundle_integrity stays, so a re-upload re-links), then the bytes
// best-effort. 404 when there was no such bundle.
async function handleDeleteBundle(req: IncomingMessage, res: ServerResponse, deps: ManagedHttpDeps, cookie: string | undefined, id: string): Promise<void> {
  const s = await manageMutation(req, res, deps, cookie, { handed: true })
  if (s == null) return
  const { bundle, user } = await deps.db.mutateBundle(s.session.id, id, { type: 'delete' })
  await deps.bundleCache?.delete(id).catch((err) => { console.warn('managed: bundle cache delete failed:', err) })
  await deps.reportSourcesCache?.deleteBundle(id).catch((err) => { console.warn('managed: report sources delete failed:', err) })
  await deps.bundleStore.delete(id).catch((err) => { console.warn('managed: bundle bytes delete failed:', err) })
  await activity(deps, user, 'delete', 'deleted a bundle', { repoId: bundle.repoId, repoDirectory: bundle.repoDirectory, bundleId: id, report: bundle.filename, repo: await repositoryName(deps, bundle.repoId) })
  sendJson(res, 200, { ok: true })
}

// admin|manage mutation guard: same-origin + CSRF + role, in one step. Returns
// the session, or null after the 401/403 was sent.
async function manageMutation(req: IncomingMessage, res: ServerResponse, deps: ManagedHttpDeps, cookie: string | undefined, { handed = false } = {}): Promise<{ session: ManagedSession; user: StoredUser } | null> {
  const s = await checkMutation(req, res, deps, cookie, { handed })
  if (s == null) return null
  if (!requireManageRole(res, s.user)) return null
  return s
}

// Workspace access and repository connections are administered separately
// from content management. Managers cannot change their own access via teams.
async function adminMutation(req: IncomingMessage, res: ServerResponse, deps: ManagedHttpDeps, cookie: string | undefined, { handed = false } = {}): Promise<{ session: ManagedSession; user: StoredUser } | null> {
  const s = await checkMutation(req, res, deps, cookie, { handed })
  if (s == null) return null
  if (s.user.role !== 'admin') { sendJson(res, 403, { error: 'forbidden' }); return null }
  return s
}

// GET /api/teams — the CURRENT user's teams, each with the reports and bundles
// attached to the team's repos, for the sidebar's per-user Teams section. Any approved
// user (not just admin|manage); a user only ever sees their own teams.
// Each team carries `app`, its App classification (team-app.ts), so the
// sidebar's first paint already shows App teams collapsed.
async function handleMyTeams(res: ServerResponse, deps: ManagedHttpDeps, session: ManagedSession): Promise<void> {
  let snapshot = await deps.db.getUserTeamFeedSnapshot(session.id, Date.now())
  if (!snapshot) { sendJson(res, 401, { error: 'unauthenticated' }); return }
  const [summaries, classified] = await Promise.all([
    bundleSummaries(snapshot.teams.flatMap(team => team.bundles), deps.bundleCache),
    teamAppStates(deps.db, deps.reportStore, session.id, snapshot.teams),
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
  sendJson(res, 200, {
    teams: teams.map(team => ({ ...withWorkspaceSummary(team, apps.get(teamAppKey(team))),
      bundles: team.bundles.map(bundle => ({ ...bundle, ...(summaries.get(bundle.integrity) ?? { summary: null, summaryRetryAt: null }),
        commitInfo: commits.commitInfo(bundle) })) })),
    revision,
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

// GET/HEAD /api/reports/:id/sources. Only the linked bundle's files cited by
// visible findings (location AND evidence) are returned. Missing/unavailable
// bundles are a quiet no-op; cached gzip bodies stream directly from disk.
async function handleReportSources(req: IncomingMessage, res: ServerResponse, deps: ManagedHttpDeps, cookie: string | undefined, id: string, teamId: string | null) {
  const s = await readSession(deps.config, deps.db, cookie, Date.now(), { handed: true })
  if (!s) { sendJson(res, 401, { error: 'unauthenticated' }); return }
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
  res.writeHead(200, {
    'content-type': 'application/json', 'content-encoding': 'gzip',
    ...(cached.size == null ? {} : { 'content-length': String(cached.size) }), 'cache-control': 'private, no-store',
    'x-content-type-options': 'nosniff',
  })
  await sendBody(req, res, cached.stream)
}

async function reportIds(data: unknown): Promise<Set<string>> {
  const findings = (reportEntries(data) ?? []).flat().filter(plainObject)
  await backfillFindingIds(findings)
  return new Set(findings.flatMap(f => typeof f['id'] === 'string' ? [f['id']] : []))
}

async function handleDeduplication(req: IncomingMessage, res: ServerResponse, deps: ManagedHttpDeps, cookie: string | undefined, id?: string): Promise<void> {
  const method = req.method ?? 'GET'
  if (!(id ? ['GET', 'PATCH'] : ['GET', 'POST']).includes(method)) { send405(res, id ? 'GET, PATCH' : 'GET, POST'); return }
  const s = method === 'GET' ? await readAdminSession(res, deps, cookie, { handed: true }) : await adminMutation(req, res, deps, cookie, { handed: true })
  if (!s) return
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

async function handleRepositoryAliases(req: IncomingMessage, res: ServerResponse, deps: ManagedHttpDeps, cookie: string | undefined, id?: string): Promise<void> {
  const method = req.method ?? 'GET'
  if (!(id ? ['PATCH', 'DELETE'] : ['GET', 'POST']).includes(method)) { send405(res, id ? 'PATCH, DELETE' : 'GET, POST'); return }
  const s = method === 'GET' ? await readAdminSession(res, deps, cookie, { handed: true }) : await adminMutation(req, res, deps, cookie, { handed: true })
  if (!s) return
  if (method === 'GET') {
    sendJson(res, 200, { aliases: await deps.db.listRepositoryAliases(), repos: await deps.db.listAllRepos() }); return
  }
  if (method === 'DELETE') {
    await deps.db.deleteRepositoryAlias(s.session.id, id!)
    sendJson(res, 200, { ok: true }); return
  }
  let body
  try { body = await readJsonBody(req, 8192) } catch { sendJson(res, 400, { error: 'bad-body' }); return }
  const alias = await deps.db.saveRepositoryAlias(s.session.id, id ?? null, body)
  sendJson(res, id ? 200 : 201, alias)
}

// Live suggestions do not mutate archived content or its stored assignment.
// Managers can resolve only destinations their current repository grants cover.
async function handleRepositorySuggestion(req: IncomingMessage, res: ServerResponse, deps: ManagedHttpDeps, cookie: string | undefined): Promise<void> {
  if (req.method !== 'GET') { send405(res, 'GET'); return }
  if (!await readManageSession(res, deps, cookie, { handed: true })) return
  const params = new URL(req.url!, 'http://localhost').searchParams
  const github = reportRepoGithub({ repo: { github: params.get('repo') } })
  const directory = normalizeTeamPath(params.get('directory'))
  const filePrefix = normalizeTeamPath(params.get('filePrefix'))
  if (!github || !directory.ok || !filePrefix.ok) { sendJson(res, 400, { error: 'bad-location' }); return }
  const location = await deps.db.getRepositoryImportLocation(github, directory.path ?? '', filePrefix.path ?? '')
  const repo = location.repoId == null ? null : (await deps.db.listSelectedRepos()).find(row => row.repoId === location.repoId)
  const s = await readManageSession(res, deps, cookie)
  if (!s) return
  const allowed = repo && (s.user.role === 'admin' || await deps.db.userCanReadRepoPath(s.user.id, repo.repoId, location.directory))
  sendJson(res, 200, { location: allowed ? { repoId: repo.repoId, github: repo.fullName, directory: location.directory,
    mapped: github.toLowerCase() !== repo.fullName.toLowerCase() || (directory.path ?? '') !== location.directory } : null })
}

// Where a report without an embedded repository suggests it belongs, resolved
// through current connections and aliases like bundle metadata. `repoId` is
// set only for an active destination within the user's grants; the named
// repository itself is part of the report. `directory` is null when neither
// the report nor an alias specifies one.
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

// GET /api/admin/reports/<id>/location — the live suggestion for a report's
// location editor. It never changes the stored assignment.
async function handleReportLocationSuggestion(req: IncomingMessage, res: ServerResponse, deps: ManagedHttpDeps, cookie: string | undefined, id: string): Promise<void> {
  if (req.method !== 'GET') { send405(res, 'GET'); return }
  const s = await readManageSession(res, deps, cookie, { handed: true })
  if (!s) return
  const report = await deps.db.getReport(id)
  if (!report || !(await canViewReport(deps, s.user, id))) { sendJson(res, 404, { error: 'no-report' }); return }
  if (report.repoEmbedded) { sendJson(res, 200, { location: null }); return }
  const bytes = await deps.reportStore.get(id)
  if (bytes == null) { sendJson(res, 503, { error: 'unavailable' }); return }
  const { data } = readManagedReport(bytes.toString('utf8'), report.filename)
  // Storage reads can outlast a session, role or grant change.
  const current = await readManageSession(res, deps, cookie)
  if (!current) return
  if (!(await canViewReport(deps, current.user, id))) { sendJson(res, 404, { error: 'no-report' }); return }
  sendJson(res, 200, { location: await suggestReportLocation(deps, current.user, data) })
}

// GET /api/reports/<id> — admin/manager preview, within management access.
// Accept: application/json includes parsed, filtered data and the server's repo
// assignment. Other callers retain the raw text/plain response. The
// client renders either without caching to OPFS. 404 covers "no such report" AND
// "not authorized" (so neither existence nor membership is probeable); 503 = row
// without bytes (store desync).
async function handleViewReport(req: IncomingMessage, res: ServerResponse, deps: ManagedHttpDeps, cookie: string | undefined, id: string): Promise<void> {
  const s = await readManageSession(res, deps, cookie, { handed: true })
  if (s == null) return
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
    const links = mergeLinkGroups(snapshot.linkRevision ? await deps.db.getEnabledLinkGroups(snapshot.linkRevision) : [], await reportIds(data))
    // Without a finding's `repo` none of ours (common/finding-repo.js isStrayRepo).
    const ours = ourRepoSlugs([...await ourRepositoryNames(deps.db), access.repo.github])
    envelope = { data: withoutStrayRepos(data, ours), repo: access.repo, ...(links.length > 0 ? { links } : {}) }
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
async function handleQueryReports(req: IncomingMessage, res: ServerResponse, deps: ManagedHttpDeps, cookie: string | undefined): Promise<void> {
  const s = await readManageSession(res, deps, cookie, { handed: true })
  if (!s) return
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
  // The repositories that are ours, for a finding's `repo` none of them
  // (common/finding-repo.js isStrayRepo), which every report sent leaves out.
  const selected = await ourRepositoryNames(deps.db)
  if (reports.size !== ids.length) { sendJson(res, 404, { error: 'no-report' }); return }
  const storedBytes = snapshot.reports.reduce((total, report) => total + report.byteSize, 0)
  if (storedBytes > MAX_REPORT_QUERY_BYTES) { sendJson(res, 413, { error: 'batch-too-large' }); return }
  // Overlap remote blob reads, retaining only each report's encoded response
  // after processing. Check actual bytes too if storage and metadata disagree.
  const parts = [Buffer.from('{"reports":[')]
  const findingIds = new Set<string>()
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
          const part = Buffer.from(`${index > 0 ? ',' : ''}${JSON.stringify({ id, data: filterReportData(data, access.permissions, access.repo, undefined, ours), repo: access.repo })}`)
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
  const links = mergeLinkGroups(snapshot.linkRevision ? await deps.db.getEnabledLinkGroups(snapshot.linkRevision) : [], findingIds)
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

// The server selects the complete published workspace for classification.
// Privileged hidden-report previews are independently scoped and bounded.
// Its reports' file trees are asked for apart, by its graph or Files alone,
// and its board's reports without their findings' detail (`?lite=1`).
async function handleTeamReports(res: ServerResponse, deps: ManagedHttpDeps, session: ManagedSession, teamId: string, reportId: string | null,
  part: TeamResponsePart = 'reports'): Promise<void> {
  const snapshot = await teamSnapshot(deps.db, session.id, teamId, reportId)
  const body = await loadTeamReportsResponse(deps.db, deps.reportStore, snapshot, part)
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
const visibleIdsCaches = new WeakMap<ManagedHttpDeps, Lru<Set<string>>>()
async function visibleFindingIds(deps: ManagedHttpDeps, user: StoredUser, reportId: string, sessionId: string, teamId: string | null): Promise<Set<string>> {
  if (!roleAtLeast(user.role, 'manage')) {
    if (!teamId) throw new TeamReportsError(404, 'no-team')
    return teamFindingIds(deps.db, deps.reportStore, sessionId, teamId, reportId)
  }
  const rec = await deps.db.getReport(reportId)
  if (rec == null) return new Set()
  return reportFindingIds(deps, rec, await repositoryName(deps, rec.repoId))
}
// A whole report's finding ids, kept by its content, name and repository,
// the one read least recently dropped first.
async function reportFindingIds(deps: ManagedHttpDeps, rec: { id: string; sha256: string; filename: string }, github: string | null): Promise<Set<string>> {
  const key = JSON.stringify([rec.id, rec.sha256, rec.filename, { github }])
  let cache = visibleIdsCaches.get(deps)
  if (cache == null) { cache = lru(VISIBLE_IDS_CACHE_MAX); visibleIdsCaches.set(deps, cache) }
  const hit = cache.get(key)
  if (hit != null) return hit
  const bytes = await deps.reportStore.get(rec.id)
  if (bytes == null) return new Set()
  const { data } = readManagedReport(bytes.toString('utf8'), rec.filename)
  if (data == null) return new Set()
  // The ids the team workspace derives (teamFindingIds), from the one parse.
  const ids = await reportIds(data)
  ids.delete('')
  cache.set(key, ids)
  return ids
}

// GET /api/reports/<id>/triage — the stored triage entries for the findings of
// a report the caller may view (canViewReport; 404 hides existence and denial
// alike, matching handleViewReport). Entries are keyed by finding id and shared
// by every report carrying the finding; a viewer only receives entries for
// findings their visibility permissions keep in THIS report — an entry on a
// stripped finding must not leak that the finding exists. A cleared entry is
// sent as null (the server's tombstone), distinct from one never set.
async function handleGetReportTriage(res: ServerResponse, deps: ManagedHttpDeps, cookie: string | undefined, id: string, teamId: string | null): Promise<void> {
  const s = await readSession(deps.config, deps.db, cookie, Date.now(), { handed: true })
  if (s == null) { sendJson(res, 401, { error: 'unauthenticated' }); return }
  if (!(await canViewReport(deps, s.user, id))) { sendJson(res, 404, { error: 'no-report' }); return }
  await visibleFindingIds(deps, s.user, id, s.session.id, teamId)
  const current = await readSession(deps.config, deps.db, cookie, Date.now())
  if (!current || !(await canViewReport(deps, current.user, id)) || current.user.role !== s.user.role) { sendJson(res, 404, { error: 'no-report' }); return }
  const visible = await visibleFindingIds(deps, current.user, id, current.session.id, teamId)
  const entries: Record<string, TriageEntryPatch | null> = {}
  for (const row of await deps.db.listTriage([...visible])) entries[row.findingId] = triageWireEntry(row)
  sendJson(res, 200, { entries })
}

// GET /api/reports/<id>/triage/history?finding=<fid> — one finding's triage
// trail (newest first, capped). The caller must have at least triage access
// to the report, and the finding is one their visibility permissions
// keep in it (a stripped or foreign id 404s without revealing whether it
// exists). Each event is the entry as written then (null = a clear), who
// wrote it and when; "what changed" is the diff against the next-older event.
async function handleGetReportTriageHistory(res: ServerResponse, deps: ManagedHttpDeps, cookie: string | undefined, id: string, query: URLSearchParams, teamId: string | null): Promise<void> {
  const s = await readSession(deps.config, deps.db, cookie, Date.now(), { handed: true })
  if (s == null) { sendJson(res, 401, { error: 'unauthenticated' }); return }
  if (!(await canTriageReport(deps, s.user, id))) { sendJson(res, 404, { error: 'no-report' }); return }
  const finding = query.get('finding') ?? ''
  if (finding === '' || finding.length > MAX_FINDING_ID) { sendJson(res, 400, { error: 'bad-request' }); return }
  await visibleFindingIds(deps, s.user, id, s.session.id, teamId)
  const current = await readSession(deps.config, deps.db, cookie, Date.now())
  if (!current || !(await canTriageReport(deps, current.user, id)) || current.user.role !== s.user.role) { sendJson(res, 404, { error: 'no-report' }); return }
  const visible = await visibleFindingIds(deps, current.user, id, current.session.id, teamId)
  if (!visible.has(finding)) { sendJson(res, 404, { error: 'no-finding' }); return }
  const events = (await deps.db.listTriageHistory(finding, MAX_TRIAGE_HISTORY)).map((row: TriageEventRow) => ({
    seq: row.seq, at: row.at, actorId: row.actorId, actorLogin: row.actorLogin, actorName: row.actorName,
    batchId: row.batchId, entry: triageWireEntry(row, true),
  }))
  // A database read can outlive a role, membership, or visibility change.
  const latest = await readSession(deps.config, deps.db, cookie, Date.now())
  if (!latest || latest.user.role !== current.user.role || !(await canTriageReport(deps, latest.user, id))) { sendJson(res, 404, { error: 'no-report' }); return }
  if (!(await visibleFindingIds(deps, latest.user, id, latest.session.id, teamId)).has(finding)) { sendJson(res, 404, { error: 'no-finding' }); return }
  sendJson(res, 200, { finding, events })
}

// POST /api/reports/<id>/triage — write triage entries for a report's findings.
// Mutation: same-origin + CSRF, then canTriageReport (404 on any failure — role
// too low, no membership, or no such report). Body { entries: { <findingId>:
// entry|null } } — whole-entry replace, last write wins, null clears the entry
// (a tombstone, so a later reader adopts the clear); each entry validates
// through parseTriageEntryPatch (400 on a malformed one). Every id must be a
// finding the writer sees in THIS report — the report is the authorization
// scope for rows that are themselves per finding id — so a stripped (or
// foreign) finding id 404s without revealing whether it exists.
async function handleSetReportTriage(req: IncomingMessage, res: ServerResponse, deps: ManagedHttpDeps, cookie: string | undefined, id: string, teamId: string | null): Promise<void> {
  const s = await checkMutation(req, res, deps, cookie, { handed: true })
  if (s == null) return
  if (!(await canTriageReport(deps, s.user, id))) { sendJson(res, 404, { error: 'no-report' }); return }
  const body = await readBodyFields(req, res, MAX_TRIAGE_BODY_BYTES)
  if (!body) return
  const raw = body['entries']
  if (!plainObject(raw)) { sendJson(res, 400, { error: 'bad-request' }); return }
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
  await visibleFindingIds(deps, s.user, id, s.session.id, teamId)
  const current = await readSession(deps.config, deps.db, cookie, Date.now())
  if (!current || !(await canViewReport(deps, current.user, id)) || current.user.role !== s.user.role) { sendJson(res, 404, { error: 'no-report' }); return }
  const visible = await visibleFindingIds(deps, current.user, id, current.session.id, teamId)
  if (parsed.some(([findingId]) => !visible.has(findingId))) {
    sendJson(res, 404, { error: 'no-finding' }); return
  }
  await deps.db.setTriageEntries(parsed, s.user.id, s.user.login, Date.now(), id)
  sendJson(res, 200, { ok: true })
}

// GET only: clients match local annotations against these IDs without sending
// their local finding IDs or annotation bodies to discover which reports exist.
async function handleImportFindingIds(res: ServerResponse, deps: ManagedHttpDeps, cookie: string | undefined, search: URLSearchParams): Promise<void> {
  const s = await readAdminSession(res, deps, cookie, { handed: true })
  if (!s) return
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
  if (await readAdminSession(res, deps, cookie) == null) return
  sendJson(res, 200, { reports, nextCursor: processed < stored.length ? cursor : null })
}

// Admin imports compare the exact snapshot shown by the conflict dialog before
// writing. The store commits shared finding triage and imported comments together.
async function handleImportTriage(req: IncomingMessage, res: ServerResponse, deps: ManagedHttpDeps, cookie: string | undefined, id: string): Promise<void> {
  const s = await adminMutation(req, res, deps, cookie, { handed: true })
  if (!s) return
  let body: { findingIds?: unknown; entries?: unknown; expected?: unknown }
  try { body = await readJsonBody(req, MAX_TRIAGE_BODY_BYTES) as typeof body }
  catch { sendJson(res, 400, { error: 'bad-body' }); return }
  if (!body || typeof body !== 'object') { sendJson(res, 400, { error: 'bad-body' }); return }
  const reading = body.entries === undefined
  const raw = body.entries
  if (!reading && !plainObject(raw)) { sendJson(res, 400, { error: 'bad-entries' }); return }
  const ids = reading ? body.findingIds : Object.keys(raw!)
  if (!Array.isArray(ids) || ids.length > MAX_TRIAGE_ENTRIES || ids.some(value => typeof value !== 'string' || !value || value.length > MAX_FINDING_ID)) {
    sendJson(res, 400, { error: 'bad-finding-ids' }); return
  }
  const parsed: [string, TriageEntryPatch | null][] = []
  const expected = body.expected as Record<string, string> | null
  if (!reading) {
    if (!plainObject(expected)) { sendJson(res, 400, { error: 'bad-expected' }); return }
    for (const [findingId, value] of Object.entries(raw!)) {
      const patch = parseTriageEntryPatch(value)
      if (patch === 'invalid' || !/^[a-f\d]{64}$/u.test(expected[findingId] ?? '')) { sendJson(res, 400, { error: 'bad-entry' }); return }
      parsed.push([findingId, patch])
    }
  }
  if (!(await deps.db.getReport(id))) { sendJson(res, 404, { error: 'no-report' }); return }
  const visible = await visibleFindingIds(deps, s.user, id, s.session.id, null)
  if (await readAdminSession(res, deps, cookie) == null) return
  if (ids.some(findingId => !visible.has(findingId))) { sendJson(res, 404, { error: 'no-finding' }); return }
  if (reading) { sendJson(res, 200, { snapshots: await deps.db.getImportTriage(ids) }); return }
  const applied = await deps.db.importTriage(parsed, expected!, { id: s.user.id, login: s.user.login }, id, Date.now())
  sendJson(res, applied ? 200 : 409, { ok: applied })
}

// A report grants access to its visible findings; comments themselves are
// shared by finding ID. Author IDs always come from the authenticated session.
async function handleReportComments(req: IncomingMessage, res: ServerResponse, deps: ManagedHttpDeps, cookie: string | undefined, reportId: string, commentId: string | null, teamId: string | null): Promise<void> {
  const method = req.method ?? 'GET'
  if (commentId == null ? method !== 'GET' && method !== 'POST' : method !== 'PATCH' && method !== 'DELETE') {
    send405(res, commentId == null ? 'GET, POST' : 'PATCH, DELETE'); return
  }
  const s = method === 'GET' ? await readSession(deps.config, deps.db, cookie, Date.now(), { handed: true }) : await checkMutation(req, res, deps, cookie, { handed: true })
  if (s == null) { if (method === 'GET') sendJson(res, 401, { error: 'unauthenticated' }); return }
  const allowed = method === 'GET' ? await canViewReport(deps, s.user, reportId) : await canTriageReport(deps, s.user, reportId)
  if (!allowed) { sendJson(res, 404, { error: 'no-report' }); return }
  let raw: { body?: unknown; findingId?: unknown; version?: unknown } | null
  if (method === 'GET') raw = null
  else {
    try { raw = await readJsonBody(req, MAX_TRIAGE_BODY_BYTES) as typeof raw } catch { sendJson(res, 400, { error: 'bad-body' }); return }
  }
  // Body delivery and a cold report read can outlive a permission change.
  // Match triage's recheck before exposing or changing any annotation.
  await visibleFindingIds(deps, s.user, reportId, s.session.id, teamId)
  const session = await readSession(deps.config, deps.db, cookie, Date.now())
  if (!session || session.user.role !== s.user.role || !(await canViewReport(deps, session.user, reportId))) {
    sendJson(res, 404, { error: 'no-report' }); return
  }
  const visible = await visibleFindingIds(deps, session.user, reportId, session.session.id, teamId)
  if (method === 'GET') {
    sendJson(res, 200, { comments: await deps.db.listComments([...visible]) }); return
  }
  const body = parseCommentBody(raw?.body)
  if (body == null && method !== 'DELETE') { sendJson(res, 400, { error: 'bad-comment' }); return }
  if (commentId == null) {
    if (typeof raw?.findingId !== 'string' || !visible.has(raw.findingId)) { sendJson(res, 404, { error: 'no-finding' }); return }
    const comment = await deps.db.createComment({ findingId: raw.findingId, body: body!, authorId: session.user.id, authorLogin: session.user.login, reportId }, Date.now())
    sendJson(res, 201, { comment }); return
  }
  const current = await deps.db.getComment(commentId)
  if (current == null || !visible.has(current.findingId)) { sendJson(res, 404, { error: 'no-comment' }); return }
  const allowedComment = method === 'DELETE' ? canDeleteComment(current, session.user) : current.authorId === session.user.id
  if (!allowedComment) { sendJson(res, 403, { error: 'not-comment-author' }); return }
  if (typeof raw?.version !== 'number' || !Number.isSafeInteger(raw.version) || raw.version < 1) {
    sendJson(res, 400, { error: 'bad-version' }); return
  }
  const comment = method === 'DELETE'
    ? await deps.db.deleteComment(commentId, session.user.id, session.user.login, raw.version, reportId, Date.now())
    : await deps.db.editComment(commentId, session.user.id, session.user.login, body!, raw.version, reportId, Date.now())
  if (comment === 'conflict') { sendJson(res, 409, { error: 'comment-changed' }); return }
  if (comment === 'forbidden') { sendJson(res, 403, { error: 'not-comment-author' }); return }
  if (comment == null) { sendJson(res, 404, { error: 'no-comment' }); return }
  if (comment === 'deleted') { res.writeHead(204, { 'cache-control': 'no-store' }); res.end(); return }
  sendJson(res, 200, { comment })
}

// GET /api/admin/teams — every team (members + repos inlined) plus the pickers
// the page needs: all users (member dropdown), selected repos (repo dropdown),
// and the visibility-permission keys. admin, read-only (no CSRF).
async function handleListTeams(res: ServerResponse, deps: ManagedHttpDeps, cookie: string | undefined): Promise<void> {
  const s = await readAdminSession(res, deps, cookie, { handed: true })
  if (s == null) return
  const scopes = await deps.db.listTeamNpmScopes()
  const reviewTeams = new Set(await deps.db.listDependencyReviewEnabledTeams())
  sendJson(res, 200, {
    teams: (await deps.db.listTeams()).map(team => ({ ...team, npmScopes: scopes[team.id] ?? [], dependencyReview: reviewTeams.has(team.id) })),
    users: await deps.db.listUserOptions(),
    repos: selectableRepos(await deps.db.listSelectedRepos()),
    permissions: VISIBILITY_PERMISSIONS,
  })
}

// POST /api/admin/teams — create a team. Body { name }. 409 if the name's taken.
async function handleCreateTeam(req: IncomingMessage, res: ServerResponse, deps: ManagedHttpDeps, cookie: string | undefined): Promise<void> {
  const s = await adminMutation(req, res, deps, cookie, { handed: true })
  if (s == null) return
  const body = await readBodyFields(req, res)
  if (!body) return
  const rawName = body['name']
  const name = typeof rawName === 'string' ? rawName.trim() : ''
  if (name === '' || name.length > MAX_TEAM_NAME) { sendJson(res, 400, { error: 'bad-name' }); return }
  const id = randomUUID()
  if (await readAdminSession(res, deps, cookie) == null) return
  if (!(await deps.db.createTeam(id, name, Date.now()))) { sendJson(res, 409, { error: 'name-taken' }); return }
  await activity(deps, s.user, 'access', `created team ${name}`)
  sendJson(res, 201, await deps.db.getTeam(id))
}

// POST /api/admin/teams/rename — rename a team. Body { teamId, name }. 404 if no
// such team; 409 if the new name is already taken by another team.
async function handleRenameTeam(req: IncomingMessage, res: ServerResponse, deps: ManagedHttpDeps, cookie: string | undefined): Promise<void> {
  const s = await adminMutation(req, res, deps, cookie, { handed: true })
  if (s == null) return
  const body = await readBodyFields(req, res)
  if (!body) return
  const { teamId, name: rawName } = body
  const name = typeof rawName === 'string' ? rawName.trim() : ''
  if (typeof teamId !== 'string' || name === '' || name.length > MAX_TEAM_NAME) { sendJson(res, 400, { error: 'bad-name' }); return }
  const team = await deps.db.getTeam(teamId)
  if (await readAdminSession(res, deps, cookie) == null) return
  const result = await deps.db.renameTeam(teamId, name, Date.now())
  if (result === 'not-found') { sendJson(res, 404, { error: 'no-team' }); return }
  if (result === 'name-taken') { sendJson(res, 409, { error: 'name-taken' }); return }
  if (team?.name !== name) await activity(deps, s.user, 'access', `renamed team ${team?.name ?? teamId} to ${name}`)
  sendJson(res, 200, { ok: true, name })
}

// Hidden teams retain their configuration but grant no access or sidebar presence.
async function handleSetTeamHidden(req: IncomingMessage, res: ServerResponse, deps: ManagedHttpDeps, cookie: string | undefined): Promise<void> {
  const s = await adminMutation(req, res, deps, cookie, { handed: true })
  if (s == null) return
  const body = await readBodyFields(req, res)
  if (!body) return
  const { teamId, hidden } = body
  if (typeof teamId !== 'string' || typeof hidden !== 'boolean') { sendJson(res, 400, { error: 'bad-request' }); return }
  const team = await deps.db.getTeam(teamId)
  if (await readAdminSession(res, deps, cookie) == null) return
  if (!(await deps.db.setTeamHidden(teamId, hidden, Date.now()))) { sendJson(res, 404, { error: 'no-team' }); return }
  if (team?.hidden !== hidden) await activity(deps, s.user, 'access', `${hidden ? 'hid' : 'restored'} team ${team?.name ?? teamId}`)
  sendJson(res, 200, { ok: true, hidden })
}

// POST /api/admin/teams/delete — drop a team (its links cascade). Body { teamId }.
async function handleDeleteTeam(req: IncomingMessage, res: ServerResponse, deps: ManagedHttpDeps, cookie: string | undefined): Promise<void> {
  const s = await adminMutation(req, res, deps, cookie, { handed: true })
  if (s == null) return
  const body = await readBodyFields(req, res)
  if (!body) return
  const { teamId } = body
  if (typeof teamId !== 'string') { sendJson(res, 400, { error: 'bad-request' }); return }
  const team = await deps.db.getTeam(teamId)
  if (await readAdminSession(res, deps, cookie) == null) return
  if (!(await deps.db.deleteTeam(teamId))) { sendJson(res, 404, { error: 'no-team' }); return }
  await activity(deps, s.user, 'access', `deleted team ${team?.name ?? teamId}`)
  sendJson(res, 200, { ok: true })
}

// POST /api/admin/teams/set-repo — add a repo path. Empty path replaces all
// path links with the whole repository. Body { teamId, repoId, path? }.
// Repo must be in the selected set.
async function handleSetTeamRepo(req: IncomingMessage, res: ServerResponse, deps: ManagedHttpDeps, cookie: string | undefined): Promise<void> {
  const s = await adminMutation(req, res, deps, cookie, { handed: true })
  if (s == null) return
  const body = await readBodyFields(req, res)
  if (!body) return
  const { teamId, repoId } = body
  if (typeof teamId !== 'string' || typeof repoId !== 'number' || !Number.isSafeInteger(repoId)) {
    sendJson(res, 400, { error: 'bad-request' }); return
  }
  const path = normalizeTeamPath(body['path'])
  if (!path.ok) { sendJson(res, 400, { error: 'bad-path' }); return }
  const team = (await deps.db.listTeams()).find(row => row.id === teamId)
  if (team == null) { sendJson(res, 404, { error: 'no-team' }); return }
  if (!(await deps.db.listSelectedRepos()).some((r) => r.repoId === repoId)) { sendJson(res, 400, { error: 'repo-not-selected' }); return }
  if (await readAdminSession(res, deps, cookie) == null) return
  await deps.db.setTeamRepo(teamId, repoId, path.path)
  if (!team.repos.some(repo => repo.repoId === repoId && (!repo.path || repo.path === (path.path ?? '')))) {
    await activity(deps, s.user, 'access', `granted team ${team.name} access to ${path.path || '/'}`, { repo: await repositoryName(deps, repoId) })
  }
  sendJson(res, 200, { ok: true })
}

// POST /api/admin/teams/remove-repo — unlink one path. Omitting path retains
// the legacy remove-all behavior. Body { teamId, repoId, path? }.
async function handleRemoveTeamRepo(req: IncomingMessage, res: ServerResponse, deps: ManagedHttpDeps, cookie: string | undefined): Promise<void> {
  const s = await adminMutation(req, res, deps, cookie, { handed: true })
  if (s == null) return
  const body = await readBodyFields(req, res)
  if (!body) return
  const { teamId, repoId, path: rawPath } = body
  if (typeof teamId !== 'string' || typeof repoId !== 'number' || !Number.isSafeInteger(repoId)) { sendJson(res, 400, { error: 'bad-request' }); return }
  if (rawPath !== undefined && rawPath !== null && typeof rawPath !== 'string') { sendJson(res, 400, { error: 'bad-path' }); return }
  const path = normalizeTeamPath(rawPath)
  if (!path.ok) { sendJson(res, 400, { error: 'bad-path' }); return }
  if (await readAdminSession(res, deps, cookie) == null) return
  if (!(await deps.db.removeTeamRepo(teamId, repoId, rawPath === undefined ? undefined : path.path))) { sendJson(res, 404, { error: 'not-linked' }); return }
  await activity(deps, s.user, 'access', `removed team ${(await deps.db.getTeam(teamId))?.name ?? teamId}'s access to ${rawPath === undefined ? 'all paths' : path.path || '/'}`, { repo: await repositoryName(deps, repoId) })
  sendJson(res, 200, { ok: true })
}

// POST /api/admin/teams/set-member — add/update a member + their visibility
// permissions. Body { teamId, userId, dependencies?, security? }.
async function handleSetTeamMember(req: IncomingMessage, res: ServerResponse, deps: ManagedHttpDeps, cookie: string | undefined): Promise<void> {
  const s = await adminMutation(req, res, deps, cookie, { handed: true })
  if (s == null) return
  const body = await readBodyFields(req, res)
  if (!body) return
  const { teamId, userId } = body
  if (typeof teamId !== 'string' || typeof userId !== 'string') { sendJson(res, 400, { error: 'bad-request' }); return }
  const team = (await deps.db.listTeams()).find(row => row.id === teamId)
  if (team == null) { sendJson(res, 404, { error: 'no-team' }); return }
  const user = (await deps.db.listUserOptions()).find(row => row.id === userId)
  if (user == null) { sendJson(res, 404, { error: 'no-user' }); return }
  const permissions = parseTeamUserPermissions(body)
  const member = team.members.find(row => row.userId === userId)
  if (await readAdminSession(res, deps, cookie) == null) return
  await deps.db.setTeamMember(teamId, userId, permissions)
  if (!member || member.dependencies !== permissions.dependencies || member.security !== permissions.security) {
    await activity(deps, s.user, 'access', `set ${user.login}'s membership in ${team.name} (dependencies: ${permissions.dependencies ? 'on' : 'off'}, security: ${permissions.security ? 'on' : 'off'})`)
  }
  sendJson(res, 200, { ok: true })
}

// POST /api/admin/teams/remove-member — remove a membership. Body { teamId, userId }.
async function handleRemoveTeamMember(req: IncomingMessage, res: ServerResponse, deps: ManagedHttpDeps, cookie: string | undefined): Promise<void> {
  const s = await adminMutation(req, res, deps, cookie, { handed: true })
  if (s == null) return
  const body = await readBodyFields(req, res)
  if (!body) return
  const { teamId, userId } = body
  if (typeof teamId !== 'string' || typeof userId !== 'string') { sendJson(res, 400, { error: 'bad-request' }); return }
  if (await readAdminSession(res, deps, cookie) == null) return
  if (!(await deps.db.removeTeamMember(teamId, userId))) { sendJson(res, 404, { error: 'not-member' }); return }
  const team = await deps.db.getTeam(teamId)
  const user = (await deps.db.listUserOptions()).find(row => row.id === userId)
  await activity(deps, s.user, 'access', `removed ${user?.login ?? userId} from team ${team?.name ?? teamId}`)
  sendJson(res, 200, { ok: true })
}

async function handleSetTeamDependencyReview(req: IncomingMessage, res: ServerResponse, deps: ManagedHttpDeps, cookie: string | undefined): Promise<void> {
  const s = await adminMutation(req, res, deps, cookie, { handed: true })
  if (!s) return
  const body = await readBodyFields(req, res)
  if (!body) return
  const { teamId, enabled } = body
  if (typeof teamId !== 'string' || typeof enabled !== 'boolean') { sendJson(res, 400, { error: 'bad-request' }); return }
  if (!await deps.db.setTeamDependencyReview(s.session.id, teamId, enabled)) { sendJson(res, 404, { error: 'no-team' }); return }
  sendJson(res, 200, { ok: true })
}

// POST /api/admin/teams/set-npm-scopes — replace the npm scopes whose private
// packages the team's members may read. Body { teamId, scopes: ['@scope'] }.
async function handleSetTeamNpmScopes(req: IncomingMessage, res: ServerResponse, deps: ManagedHttpDeps, cookie: string | undefined): Promise<void> {
  const s = await adminMutation(req, res, deps, cookie, { handed: true })
  if (s == null) return
  const body = await readBodyFields(req, res)
  if (!body) return
  const { teamId } = body
  if (typeof teamId !== 'string') { sendJson(res, 400, { error: 'bad-request' }); return }
  const team = await deps.db.getTeam(teamId)
  const changed = await deps.db.setTeamNpmScopes(s.session.id, teamId, body['scopes'])
  if (changed == null) { sendJson(res, 404, { error: 'no-team' }); return }
  const parts = [changed.added.length > 0 ? `added ${changed.added.join(', ')}` : '', changed.removed.length > 0 ? `removed ${changed.removed.join(', ')}` : ''].filter(Boolean)
  if (parts.length > 0) await activity(deps, s.user, 'access', `changed team ${team?.name ?? teamId}'s npm scopes: ${parts.join('; ')}`)
  sendJson(res, 200, { ok: true, scopes: (await deps.db.listTeamNpmScopes())[teamId] ?? [] })
}

// Team `team`'s repositories, each once, as GitHub is asked of them for its icon.
async function teamIconRepos(deps: ManagedHttpDeps, team: AdminTeam): Promise<SelectedRepo[]> {
  const linked = new Set(team.repos.map(link => link.repoId))
  return (await deps.db.listAllRepos()).filter(repo => linked.has(repo.repoId))
}

// GET /api/admin/teams/icons?teamId= — what team `teamId` may show as its
// icon: the GitHub organizations owning its repositories, as GitHub tells them
// now (`organizations`, each { id, login }), and the owners GitHub could not
// be asked about (`unchecked`). Admin, read-only.
async function handleTeamIcons(res: ServerResponse, deps: ManagedHttpDeps, cookie: string | undefined, teamId: string | null): Promise<void> {
  const s = await readAdminSession(res, deps, cookie, { handed: true })
  if (s == null) return
  if (!teamId || teamId.length > 100) { sendJson(res, 400, { error: 'bad-request' }); return }
  const team = (await deps.db.listTeams()).find(row => row.id === teamId)
  if (team == null) { sendJson(res, 404, { error: 'no-team' }); return }
  sendJson(res, 200, await teamOrganizations(deps.config, await teamIconRepos(deps, team), globalThis.fetch))
}

// POST /api/admin/teams/set-icon — a team's icon. Body { teamId, organization }:
// the login of a GitHub organization owning one of its repositories, as GitHub
// tells it now, its avatar fetched again; or null for the default icon.
// 400 not-team-organization where none of its repositories is that
// organization's; 502 github-unavailable where GitHub could not tell of one.
async function handleSetTeamIcon(req: IncomingMessage, res: ServerResponse, deps: ManagedHttpDeps, cookie: string | undefined): Promise<void> {
  const s = await adminMutation(req, res, deps, cookie, { handed: true })
  if (s == null) return
  const body = await readBodyFields(req, res)
  if (!body) return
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
  if (await readAdminSession(res, deps, cookie) == null) return
  if (!(await deps.db.setTeamIcon(teamId, icon, Date.now()))) { sendJson(res, 404, { error: 'no-team' }); return }
  if (team.icon?.id !== icon?.id) {
    await activity(deps, s.user, 'access', icon ? `set team ${team.name}'s icon to ${icon.login}` : `reset team ${team.name}'s icon`)
  }
  sendJson(res, 200, { ok: true, icon })
}

// Who reads npm packages now: a session with workspace access, its role and,
// where they count for any of `names` it is asked about (npmScopesCount), the
// npm scopes of its visible teams, else none: none are read for an unscoped
// package, an admin or a manager, or an answer checked again that is public.
// Null for none.
async function npmReader(deps: ManagedHttpDeps, cookie: string | undefined, names: readonly string[], { handed = false } = {}): Promise<NpmReader | null> {
  const s = await readSession(deps.config, deps.db, cookie, Date.now(), { handed })
  return s == null ? null : npmReaderOf(deps, s.user, names)
}
// The reader of the session `cookie` names now, as npmReader reads them,
// their npm scopes whatever the packages, and whether they read team
// `teamId`'s reviews: one statement.
async function npmReviewReader(deps: ManagedHttpDeps, cookie: string | undefined, teamId: string): Promise<(NpmReader & { readsTeam: boolean }) | null> {
  const ids = sessionIds(deps.config, cookie)
  const reader = ids && await deps.db.getNpmReviewReader(ids.id, ids.viewer, Date.now(), teamId)
  return reader && roleAtLeast(reader.role, 'view') ? { role: reader.role, scopes: new Set(reader.scopes), userId: reader.id, readsTeam: reader.readsTeam } : null
}
// The same of `user`, as a session the request read just now tells them.
async function npmReaderOf(deps: ManagedHttpDeps, user: { id: string; role: NpmReader['role'] }, names: readonly string[]): Promise<NpmReader | null> {
  if (!roleAtLeast(user.role, 'view')) return null
  return { role: user.role, scopes: new Set(npmScopesCount(user.role, names) ? await deps.db.listUserNpmScopes(user.id) : []), userId: user.id }
}

// What a registry read found, or a 404 for the package (handleNpm's catch
// answers it) where it found none.
function found<T>(value: T | null | undefined): T {
  if (value == null) throw new NpmPackageError(404, 'package-not-found')
  return value
}

// The review a page of reviews goes on below (`beforeTime`, `beforeId`):
// none for the first page; 'invalid' where the query names it otherwise.
function reviewCursor(query: URLSearchParams): { time: number; id: string } | null | 'invalid' {
  const id = query.get('beforeId'), time = query.get('beforeTime')
  if (time === null && id === null) return null
  if (time === null || !/^\d+$/u.test(time) || !Number.isSafeInteger(Number(time)) || !id || id.length > 100) return 'invalid'
  return { time: Number(time), id }
}

// Version documents a list of reviews reads at once: each holds a version
// document's room in what npm's reads may hold at once (npm-packages.ts),
// which refuses past thirty-two of them.
const REVIEW_READS_AT_ONCE = 8

// Lists must enforce the same target and base access as the review itself,
// including permission changes while the registry requests are in flight;
// first as `session`, the one the request read just now. A team's
// (`teamId`) only to one who still reads its reviews there, asked again
// with the rest (npmReviewReader).
async function readableNpmReviews<T extends ReviewContext>(res: ServerResponse, deps: ManagedHttpDeps, cookie: string | undefined, user: string, reviews: T[],
  session: { id: string; role: NpmReader['role'] }, teamId?: string): Promise<T[] | null> {
  const controller = new AbortController()
  const onClose = () => { if (!res.writableEnded) controller.abort() }
  res.on('close', onClose)
  try {
    const reader = await npmReaderOf(deps, session, reviewedNames(reviews))
    if (!reader || reader.userId !== user) { sendJson(res, 401, { error: 'unauthenticated' }); return null }
    // Public versions' documents as the viewer keeps them (npm-kept.ts), a
    // day, all read of the database at once: a list asks npm for none it read
    // within it. Each version once, as many at once as REVIEW_READS_AT_ONCE.
    const versionsOf = (review: T) => [[review.package, review.version], ...review.basePackage ? [[review.basePackage, review.baseVersion!]] : []] as [string, string][]
    const asked = new Map(reviews.flatMap(versionsOf).map(([name, version]) => [`${name}\0${version}`, [name, version] as const]))
    const kept = reviewedKept(deps, reviews)
    const read = await eachOf([...asked], REVIEW_READS_AT_ONCE, ([, [name, version]]) => readNpmVersion(name, version, canReadPrivateNpm(reader, name), controller.signal, kept))
    const documents = new Map([...asked.keys()].map((key, at) => [key, read[at] ?? null]))
    const packages = reviews.map(review => versionsOf(review).map(([name, version]) => documents.get(`${name}\0${version}`) ?? null))
    const current = teamId === undefined ? await npmReader(deps, cookie, privateNames(packages.flat()))
      : await npmReviewReader(deps, cookie, teamId)
    if (!current || current.userId !== user) { sendJson(res, 401, { error: 'unauthenticated' }); return null }
    if ('readsTeam' in current && !current.readsTeam) { sendJson(res, 404, { error: 'no-team' }); return null }
    return reviews.filter((_, index) => packages[index]!.every(doc => doc && (!doc.private || canReadPrivateNpm(current, doc.name))))
  } catch (error) {
    if (controller.signal.aborted) return null
    if (error instanceof NpmPackageError) { sendJson(res, error.status, { error: error.message }); return null }
    throw error
  } finally { res.off('close', onClose) }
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

// Read the same target-version evidence as the viewer. Missing upstream
// reports impose no extra verdict restriction; detected findings do. Of
// risk's, its malware alone counts (npmReviewVerdictLimit), so that alone is
// asked (npmRiskMalware): its package taken down, and its advisories of
// malware, npm's and OSV's, failing the publication where they can't be had,
// as its assessment would; nothing of its tarball read for it, so that it
// waits on none of the loads a publication's files take. Its package's
// whole document read once between them, in its turn (`inTurn`), the
// versions its advisories are asked of as it lists them (npmListedVersions),
// so that it holds one document's place in the budget npm's are read within
// (npm-packages.ts withDocumentBudget).
async function npmReviewPublicationLimit(deps: ManagedHttpDeps, reader: NpmReader, doc: NpmVersionDocument, signal: AbortSignal, inTurn: Turn = untimed) {
  if (npmTakenDown({ npm: doc })) return 'reject' as const
  const privileged = canReadPrivateNpm(reader, doc.name)
  let read: Promise<Record<string, unknown> | null> | undefined
  const packument = () => read ??= inTurn(() => readNpmPackument(doc.name, privileged, signal))
  const advisories = async () => {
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

// The change a POST of reviews asks for, as its `body` names it: a review
// started, an entry saved, a set published, continued or revoked; else why
// not, as a 400 tells it.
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
      && (typeof finalStatus !== 'string' || !['accept', 'accept-with-nits', 'request-changes', 'reject'].includes(finalStatus))) return 'bad-final-verdict'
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
    || (status !== null && (typeof status !== 'string' || !['accept', 'accept-with-nits', 'request-changes', 'reject'].includes(status))) || (status === null && entryId === null)) return 'bad-review'
  return { action: 'save', reviewId: reviewId as string | null, revision: revision as number | null, entryId: entryId as string | null,
    entry: { file, comment, status: status as ReviewInput['status'] } }
}

// An npm failure as a review request is refused for it: npm's own, or
// risk's (riskRefusal); any other thrown on.
function npmRefusal(err: unknown): Refusal {
  if (err instanceof NpmPackageError) return refusal(err.status, err.message)
  if (err instanceof NpmRiskError) return riskRefusal(err)
  throw err
}

// The versions a review is of, as a request names them (`field`, a body's or
// a query's): the reviewed version, its patch (`patchHash`, where it is named
// with where that is: patchFields) and its base and the base's patch, where
// it has one; null where any is not one.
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
// The change a POST's `fields` ask of the versions they name
// (reviewContextOf, reviewChange), as a 400 tells why not: each change but a
// revocation reads a patched version's patch, so one named by its hash alone,
// not where it is, is none.
type AskedChange = ReviewAsked & { change: ReviewChange }
function askedChange(fields: Record<string, unknown>): AskedChange | string {
  const asked = reviewContextOf(key => fields[key])
  if (!asked) return 'bad-review-context'
  const change = reviewChange(fields)
  if (typeof change === 'string') return change
  return asked.context.patchHash !== null && change.action !== 'revoke' && !asked.patch ? 'bad-review-context' : { ...asked, change }
}
// The packages reviews of `contexts` are of, and their versions, read of the
// store together (readTogether).
const reviewedNames = (contexts: ReviewContext[]) => [...new Set(contexts.flatMap(context => [context.package, ...context.basePackage ? [context.basePackage] : []]))]
const reviewedKept = (deps: ManagedHttpDeps, contexts: ReviewContext[]) => readTogether(npmVersionStore(deps.db, deps.config.debug),
  contexts.flatMap(({ package: name, version, basePackage, baseVersion }) => [{ name, version }, ...basePackage ? [{ name: basePackage, version: baseVersion! }] : []]))
// The private ones of `docs`, by name, as their reader's access is asked again.
const privateNames = (docs: (NpmVersionDocument | null)[]) => docs.flatMap(doc => doc?.private ? [doc.name] : [])

// Both versions a review of `context` is of, as `reader` reads npm, of the
// store `kept`, each as npm has it at the integrity the review names: else
// why not.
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

// A change of a review (askedChange) by `reader`, worked out before it is
// made: reviews are scoped to the bytes actually displayed, including the
// base, so each change but a revocation loads both versions' files, of
// tarballs held to their integrity and to their shasum where npm tells one
// (npm-loads.ts), the review keeping those shasums; a save names a file they
// change, and a publication holds to every one they change. A patched
// version's (`patchHash`) are its files as its patch changes them, the patch
// read as kept, else where the request says (of the whole of a repository its
// reader reads: npmPatchOf), the review keeping where it was read; and a
// patched base's (`basePatchHash`) as its patch, kept, changes them. A
// publication's verdict is held to what its package allows
// (npmReviewPublicationLimit), asked while its files are read. Each part in
// its turn (`turns`): its versions' documents (`read`); what its package
// allows (`limit`), its package's whole document read for it in a turn of
// its own (`packument`), as npm's documents are read within a budget
// (npm-packages.ts withDocumentBudget); and its files, which the server
// holds few of at once (`heavy`). Alone, what its package allows and its
// files are each asked again, as many as three times, where the server is
// too busy for them (notBusy). Then `commit` makes it for the reader as they
// are then (`current`), the private versions (`privates`) theirs still: the
// review made, else why not.
type PreparedChange = { privates: string[]; commit(sessionId: string, current: NpmReader): Promise<Refusal | { review: DependencyReview }> }
type Turn = <T>(work: () => Promise<T>) => Promise<T>
interface Turns { read: Turn; limit: Turn; packument: Turn; heavy: Turn }
const untimed: Turn = work => work()
const INTERACTIVE_BUSY_RETRIES = 3
const aloneTurns = (signal: AbortSignal): Turns => ({ read: untimed, limit: work => notBusy(work, signal, INTERACTIVE_BUSY_RETRIES), packument: untimed,
  heavy: work => notBusy(work, signal, INTERACTIVE_BUSY_RETRIES) })
async function preparedReviewChange(deps: ManagedHttpDeps, cookie: string | undefined, reader: NpmReader, { context, patch, change }: AskedChange,
  kept: NpmVersionStore, signal: AbortSignal, turns: Turns = aloneTurns(signal)): Promise<PreparedChange | Refusal> {
  // What it asks given up where it is refused before it is worked out.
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
    // Both versions' files, as their patches change them, and the paths they change.
    const pair = async () => {
      const loads = docs.map(loadNpmFiles)
      try {
        const lists = (await Promise.all(loads.map(load => load.result))).map((list, at) => {
          const read = [patchRead, basePatchRead][at]
          return read ? patchedFiles(list, read.files) : list
        })
        const maps = lists.map(list => new Map<string, unknown>(npmFileRows(list).map(([path, size, text, digest]) => [path, text ?? { format: 'digest', size, digest }])))
        // A file made executable or not is one changed, as Compare shows it.
        const modes = lists.map(list => bundleFileMeta({ npmExecutable: new Set(npmExecutablePaths(list)) }))
        const after = maps[0]!, before = maps[1] ?? new Map<string, unknown>()
        const { files } = computeBundleDiff(before, after, () => '.', undefined, [modes[1] ?? null, modes[0]!])
        const changed: { path: string; basePath?: string }[] = [...files.onlyBase, ...files.onlyOther, ...files.changed]
        return changed.map(file => ({ path: file.path, text: isReviewableFile(before.get(file.basePath ?? file.path), after.get(file.path)) }))
      } finally { loads.forEach(load => load.release()) }
    }
    const changed = reading ? await turns.heavy(pair) : []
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

// GET /api/npm/reviews: the reviews of the versions a query names
// (reviewContextOf), those of every base with `allBases`, as the reader
// reads them, and the teams they publish to; POST: a change of them
// (askedChange, preparedReviewChange), the session checked again before it
// is made. Access to both versions is rechecked before returning or saving.
async function handleNpmReviews(req: IncomingMessage, res: ServerResponse, deps: ManagedHttpDeps, cookie: string | undefined, params: URLSearchParams): Promise<void> {
  const method = req.method ?? 'GET'
  if (!['GET', 'POST'].includes(method)) { send405(res, 'GET, POST'); return }
  const mutation = method !== 'GET'
  const session = mutation ? await checkMutation(req, res, deps, cookie, { handed: true }) : await readSession(deps.config, deps.db, cookie, Date.now(), { handed: true })
  if (!session) { if (!mutation) sendJson(res, 401, { error: 'unauthenticated' }); return }
  if (!roleAtLeast(session.user.role, mutation ? 'triage' : 'view')) { sendJson(res, 403, { error: 'forbidden' }); return }
  const body: Record<string, unknown> | null = mutation ? await readBodyObject(req, res, 128 * 1024) : {}
  if (!body) return
  const asked: AskedChange | (ReviewAsked & { change?: undefined }) | string = mutation ? askedChange(body) : reviewContextOf(key => params.get(key)) ?? 'bad-review-context'
  if (typeof asked === 'string') { sendJson(res, 400, { error: asked }); return }
  const { context } = asked
  const controller = new AbortController()
  const onClose = () => { if (!res.writableEnded) controller.abort() }
  res.on('close', onClose)
  try {
    // Of a reader whose role was read just now.
    const reader = (await npmReaderOf(deps, session.user, reviewedNames([context])))!
    const kept = reviewedKept(deps, [context])
    if (asked.change) {
      const prepared = await preparedReviewChange(deps, cookie, reader, asked, kept, controller.signal)
      if (controller.signal.aborted) return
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
    const versions = await reviewedVersions(reader, context, kept, controller.signal).catch(npmRefusal)
    if ('error' in versions) { if (!controller.signal.aborted) sendRefusal(res, versions); return }
    // Its access asked again, as it may have been taken while npm was read.
    const privates = privateNames([versions.doc, versions.base])
    const current = await npmReader(deps, cookie, privates)
    if (!current || current.userId !== session.user.id) { sendJson(res, 401, { error: 'unauthenticated' }); return }
    if (privates.some(name => !canReadPrivateNpm(current, name))) { sendJson(res, 404, { error: 'package-not-found' }); return }
    const allBases = params.get('allBases') === 'true'
    const rows = await deps.db.listDependencyReviews(context, current.userId, allBases)
    const reviews = allBases ? await readableNpmReviews(res, deps, cookie, current.userId, rows, { id: current.userId, role: current.role }) : rows
    if (reviews) sendJson(res, 200, { reviews: await withFormatted(deps.reviewedDependencies ?? null, current.userId, reviews), teams: await deps.db.listDependencyReviewTeams(current.userId) })
  } catch (err) {
    // Its reader gone, answered none.
    if (!controller.signal.aborted) throw err
  } finally { res.off('close', onClose) }
}

// POST /api/npm/reviews/publish: drafts published together, as a pull
// request's versions are, each as POST /api/npm/reviews publishes one
// (askedChange), their reader and versions read once between them. Each
// worked out (preparedReviewChange) PREPARED_AT_ONCE at a time; between
// them, their files HEAVY_AT_ONCE at a time, as the server holds few at once
// (npm-loads.ts), and their packages' whole documents PACKUMENTS_AT_ONCE at
// a time, half as many as npm's documents are read within (npm-packages.ts
// withDocumentBudget), the rest left to the server's other readers; each
// part asked again while the server is too busy for it (notBusy). The
// session and the reader's access checked again once all are, then each
// published in turn, one refused none of the others. One that names no
// publication refuses them all (400, `at` its place).
// Where they are of a pull request's versions (`pullRequest`, `{ repoId,
// number, remaining? }`), and one is published, its dependencies are read
// again (publishedPull), those its reader reviewed left out where
// `remaining`, and told with them (`pull`), its copy button's reviews among
// them, so its reader needn't ask for them again.
const PREPARED_AT_ONCE = 8
const HEAVY_AT_ONCE = 2
const PACKUMENTS_AT_ONCE = 2
async function handlePublishNpmReviews(req: IncomingMessage, res: ServerResponse, deps: ManagedHttpDeps, cookie: string | undefined): Promise<void> {
  if (req.method !== 'POST') { send405(res, 'POST'); return }
  const session = await checkMutation(req, res, deps, cookie, { handed: true })
  if (!session) return
  if (!roleAtLeast(session.user.role, 'triage')) { sendJson(res, 403, { error: 'forbidden' }); return }
  const body = await readBodyObject(req, res, 8 * 1024 * 1024)
  if (!body) return
  const listed = body['reviews']
  if (!Array.isArray(listed) || listed.length === 0 || listed.length > MAX_PUBLISHED_REVIEWS) { sendJson(res, 400, { error: 'bad-review' }); return }
  const pull = body['pullRequest'] === undefined ? null : pullRequestOf(body['pullRequest'])
  if (pull === 'bad') { sendJson(res, 400, { error: 'bad-pull-request' }); return }
  const asked: AskedChange[] = []
  for (const [at, item] of listed.entries()) {
    const one = plainObject(item) ? askedChange({ ...item, action: 'publish' }) : 'bad-review-context'
    if (typeof one === 'string') { sendJson(res, 400, { error: one, at }); return }
    asked.push(one)
  }
  const controller = new AbortController()
  const onClose = () => { if (!res.writableEnded) controller.abort() }
  res.on('close', onClose)
  try {
    const contexts = asked.map(one => one.context)
    // Of a reader whose role was read just now.
    const reader = (await npmReaderOf(deps, session.user, reviewedNames(contexts)))!
    const kept = reviewedKept(deps, contexts)
    const inTurn = inTurns(HEAVY_AT_ONCE)
    const turns: Turns = { read: work => notBusy(work, controller.signal), limit: work => notBusy(work, controller.signal),
      packument: inTurns(PACKUMENTS_AT_ONCE), heavy: work => notBusy(() => inTurn(work), controller.signal) }
    const prepared = await eachOf(asked, PREPARED_AT_ONCE, one => preparedReviewChange(deps, cookie, reader, one, kept, controller.signal, turns))
    if (controller.signal.aborted) return
    const checked = await checkMutation(req, res, deps, cookie)
    if (!checked) return
    const current = await npmReaderOf(deps, checked.user, prepared.flatMap(one => 'error' in one ? [] : one.privates))
    if (!current) { sendJson(res, 401, { error: 'unauthenticated' }); return }
    const done: (Refusal | { review: DependencyReview })[] = []
    for (const one of prepared) done.push('error' in one ? one : await one.commit(checked.session.id, current))
    const formatted = await withFormatted(deps.reviewedDependencies ?? null, current.userId, done.flatMap(one => 'error' in one ? [] : [one.review]))
    const read = pull && formatted.length > 0 ? await publishedPull(deps, cookie, pull) : null
    if (controller.signal.aborted) return
    let next = 0
    sendJson(res, 200, { results: done.map(one => 'error' in one ? { error: one.error, status: one.status } : { review: formatted[next++] }), ...read ? { pull: read } : {} })
  } catch (err) {
    if (!controller.signal.aborted) throw err
  } finally { res.off('close', onClose) }
}

// The pull request a publication names its versions of (`{ repoId, number }`),
// and whether it is read again as its versions its reader didn't review
// (`remaining`), else 'bad'.
interface PublishedPull { repoId: number; number: number; remaining: boolean }
function pullRequestOf(value: unknown): PublishedPull | 'bad' {
  if (!plainObject(value)) return 'bad'
  const { repoId, number, remaining = false } = value
  return Number.isSafeInteger(repoId) && (repoId as number) > 0 && itemNumber(String(number)) === number && typeof remaining === 'boolean'
    ? { repoId: repoId as number, number: number as number, remaining } : 'bad'
}

// Pull request `pull`'s dependencies with their review, as GET
// pull-dependencies?review=1 tells them (pullDependencyAnswer, but the lines
// its rows hold already), with remaining=1 where `remaining`, read again as its reader's reviews of its
// versions were just published, for its copy button (`formatted`) to tell
// them at once; its reader's access to the whole of its repository asked
// afresh, before and after, as answerWholeRepository asks it. None where
// they read no longer all of it, or it couldn't be read: its reader then asks
// for it again, the reviews published all the same.
async function publishedPull(deps: ManagedHttpDeps, cookie: string | undefined, { repoId, number, remaining }: PublishedPull): Promise<object | null> {
  try {
    const access = await wholeRepositoryAccess(deps, cookie, repoId)
    if ('error' in access) return null
    const read = await readWholeRepositoryOf(deps, access, (fullName, token, user) => pullDependencyAnswer(deps, fullName, token, user, repoId, number, true, undefined, undefined, remaining),
      () => wholeRepositoryAccess(deps, cookie, repoId))
    return 'error' in read ? null : await withAppUsers(deps.db, read.value)
  } catch (err) {
    console.warn('dependency reviews: failed to read the pull request published of again', err instanceof Error ? err.message : err)
    return null
  }
}

// GET /api/npm/deltas?versions=[[name, version, otherVersion, patch?, otherName?], …]:
// the lines each of up to MAX_ASKED_DELTAS versions changes against another,
// of its package or `otherName`'s, as the host may name a review's base
// (reviewed-dependencies.ts `base`), or `(empty)`, as GET delta counts them,
// a patched one's as its pnpm patch changes it (`patch`, `{ hash, repoId,
// commit, path? }`, or null, read as Review reads it, npmPatchOf), as lines
// of JSON as each is counted (`{ name, version, otherVersion, otherName?,
// patchHash?, …delta }`, or the same with `error` and `status`), as a list's
// rows near the viewport ask for them together (npm-delta.js),
// DELTAS_AT_ONCE at a time. Each read as GET delta reads it, with the
// reader's access to each package, which is checked again once it is
// counted: a private one's told only to a reader who may still read it,
// none told to one whose session is gone. Each kept by its versions' names
// too, a patched one's with its patch's hash (npmVersionDeltaStore, and
// privateVersionDeltaStore where either is private), for a team's
// Dependencies to tell it without asking npm of them (teamDeltas).
const MAX_ASKED_DELTAS = 50
const DELTAS_AT_ONCE = 2
// A version as npmDelta takes it: its integrity, and its files, loaded as
// they are asked for and released once read.
const deltaSide = (doc: NpmVersionDocument, npm?: CacheStorage) => ({ integrity: doc.dist.integrity, copies: npm ? npmCopies(npm, doc) : null, files: async () => {
  const load = loadNpmFiles(doc)
  try { return await load.result } finally { load.release() }
} })
async function handleNpmDeltas(req: IncomingMessage, res: ServerResponse, deps: ManagedHttpDeps, cookie: string | undefined, params: URLSearchParams): Promise<void> {
  if (req.method !== 'GET') { send405(res, 'GET'); return }
  let asked: unknown = null
  try { asked = JSON.parse(params.get('versions') ?? '') } catch {}
  const patchOf = (item: unknown[]) => item[3] == null && item.length !== 4 ? null : plainObject(item[3]) ? requestedPatch(item[3] as { hash: unknown }) : 'invalid'
  if (!Array.isArray(asked) || asked.length === 0 || asked.length > MAX_ASKED_DELTAS || !asked.every(item => Array.isArray(item) && item.length >= 3 && item.length <= 5
    && isNpmPackageName(item[0]) && isNpmPackageSpec(item[1]) && (item[2] === '(empty)' || isNpmPackageSpec(item[2])) && patchOf(item) !== 'invalid'
    && (item.length < 5 || (isNpmPackageName(item[4]) && item[2] !== '(empty)')))) {
    sendJson(res, 400, { error: 'bad-package' }); return
  }
  const versions = (asked as unknown[][]).map(item => [...item.slice(0, 3), patchOf(item), item[4] ?? item[0]] as [string, string, string, RequestedPatch | null, string])
  // Each patch read once, by its hash.
  const patches = new Map<string, Promise<ReadPatch | Refusal>>()
  const reader = await npmReader(deps, cookie, [...new Set(versions.flatMap(([name, , , , otherName]) => [name, otherName]))], { handed: true })
  if (reader == null) { sendJson(res, 401, { error: 'unauthenticated' }); return }
  const controller = new AbortController()
  res.once('close', () => { if (!res.writableEnded) controller.abort() })
  dropIdle(res)
  const kept = npmDeltaStore<NpmDelta>(deps.db, deps.config.debug), keptVersions = npmVersionStore(deps.db, deps.config.debug)
  const byVersions = npmVersionDeltaStore<NpmDelta>(deps.db, deps.config.debug), privately = privateVersionDeltaStore<NpmDelta>(deps.db, deps.config.debug)
  const out = openLines(res)
  let stopped = false
  await eachOf(versions, DELTAS_AT_ONCE, async ([name, version, otherVersion, patch, otherName]) => {
    if (stopped || controller.signal.aborted) return
    const asOne = { name, version, otherVersion, ...otherName === name ? {} : { otherName }, ...patch ? { patchHash: patch.hash } : {} }
    // Of each package, whether it is private.
    let isPrivate = false, line: Record<string, unknown>, oldPrivate = false
    try {
      const together = otherVersion === '(empty)' ? keptVersions : readTogether(keptVersions, [{ name, version }, { name: otherName, version: otherVersion }])
      const [doc, old] = await Promise.all([readNpmVersion(name, version, canReadPrivateNpm(reader, name), controller.signal, together).then(found),
        otherVersion === '(empty)' ? null : readNpmVersion(otherName, otherVersion, canReadPrivateNpm(reader, otherName), controller.signal, together).then(found)])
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
      if (controller.signal.aborted) return
      if (!(err instanceof NpmPackageError)) console.warn('managed: a package delta failed:', err)
      line = err instanceof NpmPackageError ? { ...asOne, error: err.message, status: err.status } : { ...asOne, error: 'delta-failed', status: 500 }
    }
    // A reader who lost their session, or their access to a private one,
    // while it was counted, is told nothing of it.
    const current = await npmReader(deps, cookie, [...isPrivate ? [name] : [], ...oldPrivate ? [otherName] : []])
    if (current == null) { stopped = true; out.cut(); return }
    if ((isPrivate && !canReadPrivateNpm(current, name)) || (oldPrivate && !canReadPrivateNpm(current, otherName))) line = { ...asOne, error: 'package-not-found', status: 404 }
    if (!stopped && !await out.write(line)) stopped = true
  })
  if (!stopped) await out.end()
}

// GET /api/npm/{package,versions,download,stats,advisories,tags,socket,provenance,pretty,rename-diff,type-only,risk,comparison}. Only readers with private access
// (canReadPrivateNpm) can be answered from the server's npm token; the rest get
// what the registry answers anonymously, every time (see npm-packages.ts).
// Access is checked again after the registry's answer.
async function handleNpm(req: IncomingMessage, res: ServerResponse, deps: ManagedHttpDeps, cookie: string | undefined, path: string, params: URLSearchParams): Promise<void> {
  if (req.method !== 'GET') { send405(res, 'GET'); return }
  const name = params.get('name'), spec = params.get('version') ?? 'latest'
  // All but the package's own (its versions, figures and advisories) are a version's.
  const versioned = path !== NPM_VERSIONS_PATH && path !== NPM_STATS_PATH && path !== NPM_ADVISORIES_PATH
  const otherSpec = params.get('otherVersion') ?? ''
  // The package a comparison's other side is a version of, another where Review compares a dependency replaced.
  const otherName = path === NPM_COMPARISON_PATH ? params.get('otherName') ?? name : name
  if (!isNpmPackageName(name) || !isNpmPackageName(otherName) || (versioned && !isNpmPackageSpec(spec)) || (path === NPM_RENAME_DIFF_PATH && !isNpmPackageSpec(otherSpec))
    || (path === NPM_TYPE_ONLY_PATH && otherSpec !== '(empty)' && !isNpmPackageSpec(otherSpec))
    || (path === NPM_PRETTY_PATH && otherSpec !== '' && !isNpmPackageSpec(otherSpec))
    || (path === NPM_RISK_PATH && otherSpec !== '' && otherSpec !== '(empty)' && !isNpmPackageSpec(otherSpec))
    || ((path === NPM_COMPARISON_PATH || path === NPM_DELTA_PATH) && otherSpec !== '(empty)' && !isNpmPackageSpec(otherSpec))) {
    sendJson(res, 400, { error: 'bad-package' }); return
  }
  const diffed = path === NPM_RENAME_DIFF_PATH && params.has('path') ? renameDiffRequest(params) : null
  if (path === NPM_RENAME_DIFF_PATH && params.has('path') && !diffed) { sendJson(res, 400, { error: 'bad-file' }); return }
  // The patch a patched version's files and comparison are of, where named
  // (`patchHash`, `patchRepoId`, `patchCommit`, `patchPath`), as Review reads them;
  // and the one a comparison's other version is of, by its hash alone, as kept (`otherPatchHash`).
  const patch = patchFields(key => params.get(key))
  const otherPatch = params.has('otherPatchHash') ? requestedPatch({ hash: params.get('otherPatchHash') }) : null
  if (patch === 'invalid' || (patch && path !== NPM_PACKAGE_PATH && path !== NPM_COMPARISON_PATH)
    || otherPatch === 'invalid' || (otherPatch && (path !== NPM_COMPARISON_PATH || otherSpec === '(empty)'))) {
    sendJson(res, 400, { error: 'bad-patch' }); return
  }
  const reader = await npmReader(deps, cookie, otherName === name ? [name] : [name, otherName], { handed: true })
  if (reader == null) { sendJson(res, 401, { error: 'unauthenticated' }); return }
  const controller = new AbortController()
  const onClose = () => { if (!res.writableEnded) controller.abort() }
  res.on('close', onClose)
  // A reader who lost their session, or their private access to an answer
  // that needed it, while the registry was asked gets nothing.
  const recheck = async (isPrivate: boolean) => {
    const current = await npmReader(deps, cookie, isPrivate ? [name] : [])
    if (current == null) { sendJson(res, 401, { error: 'unauthenticated' }); return false }
    if (isPrivate && !canReadPrivateNpm(current, name)) { sendJson(res, 404, { error: 'package-not-found' }); return false }
    return !res.destroyed
  }
  const reply = async (isPrivate: boolean, body: Record<string, unknown>) => { if (await recheck(isPrivate)) sendJson(res, 200, body) }
  // The reader's GitHub token, for GitHub's rate limits and never for what it
  // shows: asked for once, and only where an answer isn't kept (npm-insights.ts).
  let token: Promise<string | null> | undefined
  const githubToken = () => token ??= ensureUserAccessToken(deps.config, deps.db, reader.userId, Date.now()).catch(() => null)
  const privileged = canReadPrivateNpm(reader, name)
  // Public versions' documents, kept in the database (npm-kept.ts), as
  // repository risk scans keep them: an exact version's, read on every view,
  // asked of npm once a day.
  const keptVersions = npmVersionStore(deps.db, deps.config.debug)
  // The latest version, read once a request: the package's figures and
  // advisories go by the repository it names.
  let latest: Promise<NpmVersionDocument | null> | undefined
  const latestDoc = () => latest ??= readNpmVersion(name, 'latest', privileged, controller.signal, keptVersions)
  const advisoryOptions = npmAdvisoryOptions(deps, githubToken, latestDoc)
  // The figures of the repository the latest version names, noted as its
  // repository for npmKnown; null where it names none, or they can't be had.
  const githubFigures = (doc: NpmVersionDocument) => {
    const repo = githubRepoOf(doc)
    npmLatestRepo(name, repo)
    return repo === null ? null : npmGithubStats(repo, githubToken).catch(() => null)
  }
  try {
    // With whether a visible team lists its scope (`teamScoped`): its own
    // releases, which the viewer doesn't flag as just published.
    if (path === NPM_VERSIONS_PATH) {
      const scope = npmPackageScope(name)
      const [versions, teamScoped] = await Promise.all([readNpmVersions(name, privileged, controller.signal, { times: true }),
        scope !== null && deps.db.hasTeamNpmScope(scope)])
      await reply(found(versions).private, { ...versions, teamScoped })
      return
    }
    // Across every published version, as the version list has them, which
    // each advisory's `affected` indexes; those of the repository its latest
    // version names, where GitHub says it is public, asked with the reader's
    // GitHub token, its listing kept as bundle advisories keep it.
    if (path === NPM_ADVISORIES_PATH) {
      const versions = found(await readNpmVersions(name, privileged, controller.signal))
      await reply(versions.private, { name, ...await npmAdvisories(name, versions.versions, advisoryOptions) })
      return
    }
    // The package's, with the repository its latest version names; either
    // is null where it can't be had.
    if (path === NPM_STATS_PATH) {
      // npm's downloads, which need nothing of the version, are asked at once;
      // none is answered before the package's access is.
      const downloadsAsked = npmDownloads(name).catch(() => null)
      const doc = found(await latestDoc())
      const [downloads, github] = await Promise.all([downloadsAsked, githubFigures(doc)])
      await reply(doc.private, { name, downloads, github })
      return
    }
    // The version it is compared with, where its route names one, read
    // beside it, the two read of those kept at once.
    const against: [string, string, boolean] | null = (path === NPM_RISK_PATH && otherSpec !== '' && otherSpec !== '(empty)') || (path === NPM_DELTA_PATH && otherSpec !== '(empty)')
      || ((path === NPM_TYPE_ONLY_PATH || path === NPM_RENAME_DIFF_PATH || (path === NPM_PRETTY_PATH && !params.has('path'))) && otherSpec !== '' && otherSpec !== '(empty)')
      ? [name, otherSpec, privileged]
      : path === NPM_COMPARISON_PATH && otherSpec !== '(empty)' ? [otherName, otherSpec, canReadPrivateNpm(reader, otherName)] : null
    const keptTogether = against ? readTogether(keptVersions, [{ name, version: spec }, { name: against[0], version: against[1] }]) : keptVersions
    const otherAsked = against && readNpmVersion(against[0], against[1], against[2], controller.signal, keptTogether)
    otherAsked?.catch(() => {})
    const otherDoc = async () => found(await otherAsked!)
    const doc = found(await readNpmVersion(name, spec, privileged, controller.signal, keptTogether))
    if (spec === 'latest') latest = Promise.resolve(doc)
    const repo = githubRepoOf(doc), sha = bundleCommitHash(doc.manifest['gitHead'])
    // What the viewer asks about a version beside its files, by its route,
    // and asks for meanwhile below. Its publish commit's tags, where its
    // repository is public on GitHub and the reader has a token to ask with.
    // Socket's report, asked only where npm answers for the version without a
    // token: a private package's name never leaves for Socket. npm's
    // provenance, asked only where its version says npm keeps one, and npm
    // answers for the version without a token.
    const tagsOf = () => repo === null || sha === null ? Promise.resolve([]) : npmCommitTags(repo, sha, doc.version, githubToken)
    const socketOf = () => doc.private ? Promise.resolve(null) : npmSocketReport(name, doc.version)
    const provenanceOf = () => doc.private || doc.manifest['provenance'] !== true ? Promise.resolve(null) : npmProvenance(name, doc.version, doc.dist.integrity)
    // None where tags or Socket's report can't be had; a failure to have
    // provenance is answered as one, for the viewer to ask again.
    if (path === NPM_TAGS_PATH) { await reply(doc.private, { name, version: doc.version, tags: await tagsOf().catch(() => []) }); return }
    if (path === NPM_SOCKET_PATH) { await reply(doc.private, { name, version: doc.version, socket: await socketOf().catch(() => null) }); return }
    // What calls for a look at the version, as risk tells it (npm-risk.ts),
    // against `otherVersion` where given, as Compare asks, else against the
    // one risk picks of its versions, as the Overview asks; trusted however
    // new and however few download it where a team lists its scope, its own
    // packages, as a new dependency on a package of such a scope is.
    if (path === NPM_RISK_PATH) {
      const old = otherSpec === '' || otherSpec === '(empty)' ? null : await otherDoc()
      const scope = npmPackageScope(name)
      const teamScoped = scope !== null && await deps.db.hasTeamNpmScope(scope)
      // Its repository's advisories too, its listing as kept where it is
      // fresh, else asked of GitHub with the reader's token and waited on for
      // half an audit's time at most, the last kept taken where it can't be
      // had by then (known-listings.ts `wait`).
      const github = lazyGithubClient(githubToken)
      const upstream = knownListings(deps.db, controller.signal, { github, behind: work => { trackBehind(deps, work) },
        wait: AbortSignal.any([controller.signal, AbortSignal.timeout(ADVISORIES_TIMEOUT_MS / 2)]) })
      const assessment = await npmRisk(doc, otherSpec === '' ? 'pick' : old, { db: deps.db, npmCache: deps.npmCacheStorage, debug: deps.config.debug, teamScoped, fromEmpty: otherSpec === '(empty)',
        ownScope: listed => deps.db.hasTeamNpmScope(listed), privileged, signal: controller.signal, github, upstream })
      // What it tells is read of both versions: private where either is.
      dropIdle(res)
      await reply(doc.private || old?.private === true, { ...assessment })
      return
    }
    if (path === NPM_PROVENANCE_PATH) { await reply(doc.private, { name, version: doc.version, provenance: await provenanceOf() }); return }
    // The lines it changes against `otherVersion`, or `(empty)`, its whole
    // package's, and those of each file at its fewest (npm-delta.ts), as a
    // list of versions wanting reviews tells them.
    if (path === NPM_DELTA_PATH) {
      const old = otherSpec === '(empty)' ? null : await otherDoc()
      dropIdle(res)
      const delta = await npmDelta(old ? deltaSide(old, deps.npmCacheStorage) : null, deltaSide(doc, deps.npmCacheStorage), npmDeltaStore<NpmDelta>(deps.db, deps.config.debug))
      await reply(doc.private || old?.private === true, { name, version: doc.version, otherVersion: old?.version ?? null, ...delta })
      return
    }
    // Its files paired with those of `otherVersion` (of `otherName`, else the
    // same package), as Compare and Review pair them, with what their
    // Overview reads beside them (comparison.ts): the version shown against
    // the one compared with, or `(empty)`, none, as Review reads a first
    // version; as `patch` changes its files, where named, the patch read
    // first (npmPatchOf), and `otherPatch` the other's. Read of both, each
    // package's access checked again once worked out.
    if (path === NPM_COMPARISON_PATH) {
      const old = otherSpec === '(empty)' ? null : await otherDoc()
      const patched = patch ? await npmPatchOf(deps, cookie, patch) : null
      if (patched && 'error' in patched) { sendRefusal(res, patched); return }
      const oldPatched = otherPatch ? await npmPatchOf(deps, cookie, otherPatch) : null
      if (oldPatched && 'error' in oldPatched) { sendRefusal(res, oldPatched); return }
      dropIdle(res)
      const loads = [doc, ...old ? [old] : []].map(loadNpmFiles)
      let body
      try {
        const [files, oldFiles] = await Promise.all(loads.map(load => load.result))
        body = await comparisonBody(old ? npmComparedSide(old.dist.integrity, oldPatched ? patchedFiles(oldFiles!, oldPatched.files) : oldFiles!) : emptySide(),
          npmComparedSide(doc.dist.integrity, patched ? patchedFiles(files!, patched.files) : files!))
      } finally { for (const load of loads) load.release() }
      const current = await npmReader(deps, cookie, otherName === name ? [name] : [name, otherName])
      if (current == null) { body.stream.destroy(); sendJson(res, 401, { error: 'unauthenticated' }); return }
      if ((doc.private && !canReadPrivateNpm(current, name)) || (old?.private && !canReadPrivateNpm(current, otherName))) {
        body.stream.destroy(); sendJson(res, 404, { error: 'package-not-found' }); return
      }
      if (!res.destroyed) await sendEncoded(req, res, body, 'application/json')
      return
    }
    // Every one of its files that needs it pretty-printed (pretty-print.ts
    // npmAll), or, against another version, the files that changed between
    // them, both sides' (compared), a line each as it is formatted, or found
    // kept for a public version; its files read before anything is answered.
    // A reader who lost their session, or their access, meanwhile has the
    // rest cut short.
    if (path === NPM_PRETTY_PATH && params.has('path')) {
      // One of its files pretty-printed, as one of a bundle's is.
      const file = prettyRequest(params)
      if (!file) { sendJson(res, 400, { error: 'bad-file' }); return }
      if (!deps.prettyCache) { sendJson(res, 503, { error: 'unavailable' }); return }
      const copy = await deps.prettyCache.npm(doc, file)
      if (!(await recheck(doc.private))) { copy.stream.destroy(); return }
      await sendEncoded(req, res, copy, 'application/json', prettySource(file))
      return
    }
    // Against another version, the pairs of its files that changed that the
    // viewer diffs with renamed names hidden (rename-diff.ts renamedPairs), a
    // line each as it is worked out, as Compare's pretty-printed files are;
    // and those that changed in types alone (type-only.ts), the version's
    // against no files where the other is `(empty)`, as Review reads one with
    // no base.
    if (path === NPM_PRETTY_PATH || path === NPM_TYPE_ONLY_PATH || (path === NPM_RENAME_DIFF_PATH && !diffed)) {
      if (!deps.prettyCache) { sendJson(res, 503, { error: 'unavailable' }); return }
      const empty = path === NPM_TYPE_ONLY_PATH && otherSpec === '(empty)'
      const other = otherSpec === '' || empty ? null : await otherDoc()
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
    // One of its JavaScript files diffed with another version's, both
    // pretty-printed, renamed names hidden (rename-diff.ts).
    if (diffed) {
      const { prettyCache } = deps
      if (!prettyCache) { sendJson(res, 503, { error: 'unavailable' }); return }
      const other = await otherDoc()
      const diff = await renameDiffOf(diffed, async () => [await prettyText(await prettyCache.npm(doc, diffed.base)),
        await prettyText(await prettyCache.npm(other, diffed.other))], !doc.private && !other.private)
      if (!(await recheck(doc.private || other.private))) { diff.stream.destroy(); return }
      dropIdle(res)
      await sendEncoded(req, res, diff, 'application/json')
      return
    }
    // A patched version's files, as its patch changes them (npm-patch.ts),
    // its patch read first (npmPatchOf), as Review reads them beside the
    // version's own; none of what is asked beside those.
    if (patch) {
      const patched = await npmPatchOf(deps, cookie, patch)
      if ('error' in patched) { sendRefusal(res, patched); return }
      const load = loadNpmFiles(doc)
      let body
      try { body = await patchedVersionBody(doc, { hash: patch.hash, ...patched.source }, patchedFiles(await load.result, patched.files)) } finally { load.release() }
      if (!(await recheck(doc.private))) { body.stream.destroy(); return }
      dropIdle(res)
      await sendEncoded(req, res, body, 'application/json')
      return
    }
    // The load stays held until this response is written or abandoned, and
    // a reader who stops reading it gives it up after a while. One already
    // gone takes none, as its close has passed.
    if (res.destroyed) return
    const download = path === NPM_DOWNLOAD_PATH
    // A version's files take longest to load: what the viewer asks for beside
    // them is asked for meanwhile, so that what is answered by the time they
    // are encoded comes with them (npmKnown), and the rest is on its way when
    // the viewer asks. Nothing waits on it, and a failure is left for the
    // viewer's own request to meet. Its whole document, read for its
    // advisories' version list and the time each version was published
    // (npmPublishTime), is read only where registry reads leave room for
    // readers'; a public version's time is then kept in the database
    // (npm-kept.ts), to come with the version on any instance.
    const published = download ? undefined : npmPublishTime(doc, npmPublishTimeStore(deps.db, deps.config.debug))
    if (published) {
      const quiet = (asked: Promise<unknown>) => { asked.catch(() => {}) }
      quiet(npmDownloads(name))
      quiet(latestDoc().then(newest => newest && githubFigures(newest)))
      quiet(readNpmVersions(name, privileged, controller.signal, { times: true, spare: true })
        .then(versions => versions && Promise.all([published.keep(), npmAdvisories(name, versions.versions, advisoryOptions)])))
      quiet(tagsOf())
      quiet(socketOf())
      quiet(provenanceOf())
    }
    const load = published ? loadNpmPackageBody(doc, () => npmKnown(name, doc.version, doc.private, repo, sha), published.read) : loadNpmTarball(doc)
    res.once('close', load.release)
    const bytes = await load.result
    if (!(await recheck(doc.private))) return
    dropIdle(res)
    res.writeHead(200, {
      ...download
        ? { 'content-type': 'application/gzip', 'content-disposition': attachmentDisposition(npmTarballFilename(doc.name, doc.version)) }
        : { 'content-type': 'application/json', 'content-encoding': 'br' },
      'content-length': String(bytes.byteLength), 'cache-control': 'private, no-store', 'x-content-type-options': 'nosniff',
    })
    writeResponse(res, Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength))
  } catch (err) {
    if (err instanceof NpmPackageError || err instanceof PrettyError) { if (!res.headersSent && !res.destroyed) sendJson(res, err.status, { error: err.message }); return }
    if (err instanceof NpmRiskError) { if (!res.headersSent && !res.destroyed) sendRefusal(res, riskRefusal(err)); return }
    if (controller.signal.aborted) return
    throw err
  } finally {
    res.off('close', onClose)
  }
}

async function handleWorkspaceShare(req: IncomingMessage, res: ServerResponse, deps: ManagedHttpDeps, cookie: string | undefined, teamId: string, id?: string) {
  if (!deps.config.allowShare) { sendJson(res, 404, { error: 'sharing-disabled' }); return }
  const method = req.method ?? 'GET'
  const allowed = id ? ['PATCH', 'DELETE'] : ['GET', 'POST', 'DELETE']
  if (!allowed.includes(method)) { send405(res, allowed.join(', ')); return }
  const s = method === 'GET' ? await readManageSession(res, deps, cookie, { handed: true }) : await manageMutation(req, res, deps, cookie, { handed: true })
  if (!s) return
  const { db } = deps
  if (method === 'GET') {
    const shares = await db.listWorkspaceShares(s.session.id, Date.now(), teamId)
    sendJson(res, shares ? 200 : 404, shares ? { shares } : { error: 'no-team' }); return
  }
  let body
  if (method === 'POST' || method === 'PATCH') {
    try { body = await readJsonBody(req) } catch { sendJson(res, 400, { error: 'bad-body' }); return }
  }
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

// The repositories' reads that are GETs of their query alone, by their paths.
const REPOSITORY_QUERY_READS = new Map<string, (res: ServerResponse, deps: ManagedHttpDeps, cookie: string | undefined, query: URLSearchParams) => Promise<void>>([
  [REPO_RISK_PATH, handleRepositoryRisk], [REPO_RISK_STASIS_PATH, handleRepositoryRiskStasis], [REPO_RISK_LOCKFILE_PATH, handleRepositoryRiskLockfile], [REPO_CODE_PATH, handleRepositoryCode], [REPO_HISTORY_PATH, handleRepositoryHistory],
  [REPO_CHANGES_PATH, handleRepositoryChanges], [REPO_TREE_PATH, handleRepositoryTree], [REPO_ISSUES_PATH, handleRepositoryIssues],
  [REPO_AGENTS_PATH, handleRepositoryAgents], [REPO_ITEM_PATH, handleRepositoryItem], [REPO_PULL_PATH, handleRepositoryPull], [REPO_PULL_DEPENDENCIES_PATH, handleRepositoryPullDependencies],
  [REPO_BRANCH_DEPENDENCIES_PATH, handleRepositoryBranchDependencies], [REPO_LOCKFILES_PATH, handleRepositoryLockfiles],
  [REPO_PULSE_PATH, handleRepositoryPulse], [REPO_PULSE_ITEMS_PATH, handleRepositoryPulseItems],
])

export function createManagedRequestHandler(deps: ManagedHttpDeps): Handler {
  const { config, db, avatarStore, isShuttingDown, track } = deps
  const repositoryDiscovery = new RepositoryDiscovery(config)
  // Kept reads' prunes run behind their writes: tracked, so the database
  // outlives them, and on serverless kept alive past the answer.
  ownKeptPrunes(db, prune => { trackBehind(deps, prune) })
  // GitHub's tagged answers kept beyond this process, for an instance
  // starting anew to ask again If-None-Match (github-requests.ts).
  const tags = githubTagStore<TaggedRead>(db, config.debug)
  keepTaggedReadsIn({ read: async key => (await tags.read(key))?.value ?? null, write: (key, read) => tags.write(key, read, Date.now()) })

  async function route(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = new URL(req.url ?? '/', 'http://localhost')
    const path = url.pathname
    const method = req.method ?? 'GET'
    const cookie = req.headers.cookie
    const viewing = viewToken(config, cookie) != null

    if (req.headers['x-deepview-share'] !== undefined || path.startsWith('/api/shares/')) {
      await handlePublicWorkspace(req, res, deps, url); return
    }

    // Public mode probe — lets a client detect the managed protocol up front.
    // It also sends the session, sparing the client's GET /api/auth/session;
    // a failed read leaves that request to the client, never failing the probe.
    if (path === CONFIG_PATH) {
      if (method !== 'GET') { send405(res, 'GET'); return }
      const info = deps.serverInfo ?? { mode: 'managed', managed: { loginPath: LOGIN_PATH, cookieName: config.sessionCookieName } }
      const current = await currentSession(config, db, cookie).catch((err) => { console.warn('managed: config session read failed:', err); return null })
      sendJson(res, 200, { ...info, ...(config.githubNewIssueLabels ? { githubNewIssueLabels: config.githubNewIssueLabels } : {}),
        managed: { ...info.managed, ...(config.allowShare ? { allowShare: true } : {}), ...(deps.uploadStore ? {
          uploadChunkBytes: UPLOAD_CHUNK_BYTES, uploadMaxBytes: { reports: config.maxReportBytes, bundles: config.maxBundleBytes },
        } : {}) }, ...(current ? { session: current.body } : {}) }, current?.headers)
      return
    }
    if (viewing && underPrefix(path, VIEW_PREFIXES) && !viewAllows(method, path)) { sendViewOnly(res); return }
    // OAuth: start → redirect to GitHub with the CSRF state cookie.
    if (path === LOGIN_PATH) {
      if (method !== 'GET') { send405(res, 'GET'); return }
      const { location, setCookie } = buildLoginRedirect(config)
      sendRedirect(res, location, setCookie)
      return
    }
    // OAuth: callback (the GitHub hook) → mint a session, land on the app.
    if (path === CALLBACK_PATH) {
      if (method !== 'GET') { send405(res, 'GET'); return }
      try {
        if (isLinkOAuthCallback(config, url.searchParams, cookie)) {
          if (viewing) { sendViewOnly(res); return }
          const s = await readWorkspaceSession(res, deps, cookie)
          if (!s) return
          const result = await linkOAuthCallback(config, db, s.session, url.searchParams, cookie, { avatarStore })
          if (result.linked != null) await activity(deps, s.user, 'access', `linked GitHub account @${result.linked}`)
          sendRedirect(res, result.location, result.setCookie); return
        }
        if (isIssueOAuthCallback(config, url.searchParams, cookie)) {
          if (viewing) { sendViewOnly(res); return }
          const s = await readWorkspaceSession(res, deps, cookie)
          if (!s) return
          const result = await issueOAuthCallback(config, db, s.session, url.searchParams, cookie)
          sendRedirect(res, result.location, result.setCookie); return
        }
        const result = await handleCallback(url.searchParams, cookie, { config, db, avatarStore })
        // A new sign-in never resumes an earlier view.
        const setCookies = viewing ? [...result.setCookies, clearViewCookie(config)] : result.setCookies
        sendRedirect(res, result.location, setCookies)
      } catch (err) {
        if (err instanceof OAuthError) sendJson(res, err.status, { error: err.message })
        else throw err
      }
      return
    }
    if (path === ISSUE_LOGIN_PATH || path === LINK_LOGIN_PATH) {
      if (method !== 'GET') { send405(res, 'GET'); return }
      const s = await readWorkspaceSession(res, deps, cookie)
      if (!s) return
      const result = path === ISSUE_LOGIN_PATH ? issueLoginRedirect(config, s.session) : linkLoginRedirect(config, s.session)
      sendRedirect(res, result.location, result.setCookie); return
    }
    if (path === PROFILE_PATH) { await handleProfile(req, res, deps, cookie); return }
    const unlink = /^\/api\/auth\/profile\/accounts\/([a-f\d-]{36})$/iu.exec(path)
    if (unlink) { await handleUnlinkAccount(req, res, deps, cookie, unlink[1]!); return }
    if (path === SESSION_PATH) {
      if (method !== 'GET') { send405(res, 'GET'); return }
      const { body, headers } = await currentSession(config, db, cookie)
      if (body == null) { sendJson(res, 401, { error: 'unauthenticated' }, headers); return }
      sendJson(res, 200, body, headers)
      return
    }
    if (path === VIEW_AS_PATH) { await handleViewAs(req, res, deps, cookie); return }
    // Authentication is not workspace access. Keep bootstrap/session/logout
    // available so blocked accounts can see their role and sign out, but deny
    // every managed data route before reading bodies or looking up resources.
    const managedDataPath = underPrefix(path, MANAGED_DATA_PREFIXES)
    const workspaceSession = managedDataPath ? await readWorkspaceSession(res, deps, cookie) : null
    if (managedDataPath && !workspaceSession) return
    // What it read, for the handler's own first read to take.
    if (workspaceSession) handOverSession(cookie, workspaceSession)
    const issueRoute = /^\/api\/teams\/([^/]+)\/issues$/u.exec(path)
    if (issueRoute) {
      await handleWorkspaceIssue(req, res, deps, cookie, decodeURIComponent(issueRoute[1]!), url.searchParams); return
    }
    const deduplication = /^\/api\/admin\/deduplication(?:\/([a-f\d-]{36}))?$/iu.exec(path)
    if (deduplication) { await handleDeduplication(req, res, deps, cookie, deduplication[1]); return }
    const repositoryAliases = /^\/api\/admin\/repositories\/aliases(?:\/([a-f\d-]{36}))?$/iu.exec(path)
    if (repositoryAliases) { await handleRepositoryAliases(req, res, deps, cookie, repositoryAliases[1]); return }
    if (path === '/api/admin/repositories/resolve') { await handleRepositorySuggestion(req, res, deps, cookie); return }
    if (path === '/api/admin/links') {
      if (!config.allowShare) { sendJson(res, 404, { error: 'sharing-disabled' }); return }
      if (method !== 'GET') { send405(res, 'GET'); return }
      const s = workspaceSession!
      if (!requireManageRole(res, s.user)) return
      const shares = await db.listManagedWorkspaceShares(s.session.id, Date.now())
      sendJson(res, shares ? 200 : 403, shares ? { shares } : { error: 'forbidden' }); return
    }
    const shareRoute = /^\/api\/teams\/([^/]+)\/share(?:\/([A-Za-z0-9_-]{43}))?$/u.exec(path)
    if (shareRoute) {
      await handleWorkspaceShare(req, res, deps, cookie, shareRoute[1]!, shareRoute[2]); return
    }
    if (path === '/api/admin/uploads/key') { await handleUploadKey(req, res, deps, cookie); return }
    if (path.startsWith('/api/admin/uploads/')) { await handleUploadPart(req, res, deps, cookie, path); return }
    // Cached avatar by user id, served same-origin (the page CSP forbids the
    // github CDN). The id in the path keys the browser cache per user, so a user
    // switch never serves a stale avatar. Workspace access is required. A user's
    // is that of the account chosen on their profile; `own` asks for the
    // sign-in account's. A linked account's is served by its own id.
    if (path.startsWith(AVATAR_PREFIX)) {
      if (method !== 'GET') { send405(res, 'GET'); return }
      const id = path.slice(AVATAR_PREFIX.length)
      const agent = AGENT_AVATARS.has(id) ? AGENT_AVATAR.exec(id) : null
      if (agent) { await serveGithubAvatar(req, res, avatarStore, agent[1] as GithubAvatar, agent[2]!, AGENT_AVATAR_CACHE); return }
      // A team's icon (team-icons.ts): any organization's for an admin, who
      // chooses them; one a team of theirs shows for anyone else.
      const organization = Number(ORGANIZATION_AVATAR.exec(id)?.[1])
      const user = workspaceSession!.user
      if (organization && (user.role === 'admin' || await db.userCanReadTeamIcon(user.id, organization))) {
        await serveGithubAvatar(req, res, avatarStore, 'user', organization, USER_AVATAR_CACHE); return
      }
      if (!USER_AVATAR.test(id)) { sendJson(res, 404, { error: 'no-avatar' }); return }
      await serveAvatar(req, res, avatarStore, id, url.searchParams.has('own') ? id : await db.getAvatarKey(id))
      return
    }
    // Admin: list users (admin-only).
    if (path === ADMIN_HISTORY_PATH) {
      if (method !== 'GET') { send405(res, 'GET'); return }
      await handleHistory(res, deps, cookie, url.searchParams); return
    }
    if (path === ADMIN_USERS_PATH) {
      if (method !== 'GET') { send405(res, 'GET'); return }
      if (workspaceSession!.user.role !== 'admin') { sendJson(res, 403, { error: 'forbidden' }); return }
      sendJson(res, 200, { users: await db.listUsers() })
      return
    }
    if (path === ADMIN_SCAN_MODELS_PATH) {
      if (method !== 'GET') { send405(res, 'GET'); return }
      await handleListModels(res, deps, cookie); return
    }
    if (path === SET_ROLE_PATH) { await handleSetRole(req, res, deps, cookie); return }
    if (path === REPO_IMPACT_PATH) {
      if (method !== 'GET') { send405(res, 'GET'); return }
      await handleRepositoryImpact(req, res, deps, cookie); return
    }
    if (path === REMOVE_REPO_PATH) {
      if (method !== 'POST') { send405(res, 'POST'); return }
      await handleRemoveRepository(req, res, deps, cookie); return
    }
    const repositoryRead = REPOSITORY_QUERY_READS.get(path)
    if (repositoryRead) {
      if (method !== 'GET') { send405(res, 'GET'); return }
      await repositoryRead(res, deps, cookie, url.searchParams); return
    }
    if (path === BROWSABLE_REPOS_PATH) {
      if (method !== 'GET') { send405(res, 'GET'); return }
      await handleBrowsableRepositories(res, deps, cookie); return
    }
    if (path === REPO_REFS_PATH || path === REPO_CONTENTS_PATH) {
      if (method !== 'GET') { send405(res, 'GET'); return }
      await handleRepositoryBrowser(res, deps, cookie, url.searchParams, path === REPO_REFS_PATH); return
    }
    if (path === ADMIN_REPOS_PATH) { await handleListRepositories(req, res, deps, cookie, repositoryDiscovery); return }
    if (path === SELECT_REPO_PATH) { await handleSelectRepository(req, res, deps, cookie); return }
    if (path === REPO_DEPENDENCY_REVIEW_PATH) { await handleRepositoryDependencyReview(req, res, deps, cookie); return }
    if (path === ADD_PUBLIC_REPO_PATH) { await handleAddPublicRepository(req, res, deps, cookie); return }
    if (path === CONNECT_REPO_APP_PATH) { await handleConnectRepositoryApp(req, res, deps, cookie); return }
    // Reports: list / upload on the exact path, download / delete per-id on the
    // prefix. Method-dispatched here since each path carries two verbs.
    if (path === ADMIN_REPORTS_PATH) {
      if (method === 'GET') { await handleListReports(res, deps, workspaceSession!.session); return }
      if (method === 'POST') { await handleUploadReport(req, res, deps, cookie); return }
      send405(res, 'GET, POST'); return
    }
    // set-repo is an exact sub-path; check it before the per-id prefix (a report
    // id is a uuid, so it never collides with "set-repo").
    if (path === REPORT_SET_REPO_PATH) {
      if (method !== 'POST') { send405(res, 'POST'); return }
      await handleSetReportRepo(req, res, deps, cookie); return
    }
    if (path === REPORT_SET_VISIBLE_PATH) {
      if (method !== 'POST') { send405(res, 'POST'); return }
      await handleSetReportVisible(req, res, deps, cookie); return
    }
    if (path === REPORT_SET_OPENING_PATH) {
      if (method !== 'POST') { send405(res, 'POST'); return }
      await handleSetReportOpening(req, res, deps, cookie); return
    }
    if (path === '/api/admin/reports/finding-ids') {
      if (method !== 'GET') { send405(res, 'GET'); return }
      await handleImportFindingIds(res, deps, cookie, url.searchParams); return
    }
    const importTriage = /^\/api\/admin\/reports\/([a-f\d-]{36})\/import-triage$/iu.exec(path)
    if (importTriage) {
      if (method !== 'POST') { send405(res, 'POST'); return }
      await handleImportTriage(req, res, deps, cookie, importTriage[1]!); return
    }
    const reportLocation = /^\/api\/admin\/reports\/([a-f\d-]{36})\/location$/iu.exec(path)
    if (reportLocation) { await handleReportLocationSuggestion(req, res, deps, cookie, reportLocation[1]!); return }
    if (path.startsWith(REPORT_PREFIX)) {
      const id = path.slice(REPORT_PREFIX.length)
      if (method === 'GET') { await handleGetReport(res, deps, cookie, id); return }
      if (method === 'DELETE') { await handleDeleteReport(req, res, deps, cookie, id); return }
      send405(res, 'GET, DELETE'); return
    }
    // Bundles: list / upload on the exact path, download / delete per-id on the
    // prefix (same shape as reports).
    const bundleAdvisories = /^\/api\/bundles\/([a-f\d-]{36})\/advisories$/iu.exec(path)
    if (bundleAdvisories) {
      if (method !== 'GET') { send405(res, 'GET'); return }
      await handleBundleAdvisories(res, deps, workspaceSession!.session, bundleAdvisories[1]!, url.searchParams.get('team'), url.searchParams.get('reason') ?? '', url.searchParams.get('entry') ?? '', url.searchParams.get('repoAdvisories') === 'true', url.searchParams.get('details') === 'true')
      return
    }
    const bundleValidationRoute = /^\/api\/bundles\/([a-f\d-]{36})\/validation$/iu.exec(path)
    if (bundleValidationRoute) {
      if (method !== 'GET' && method !== 'POST') { send405(res, 'GET, POST'); return }
      await handleBundleValidation(req, res, deps, cookie, workspaceSession!.session, bundleValidationRoute[1]!, method === 'POST')
      return
    }
    const bundleReview = /^\/api\/bundles\/([a-f\d-]{36})\/dependency-review$/iu.exec(path)
    if (bundleReview) {
      if (method !== 'GET') { send405(res, 'GET'); return }
      await handleBundleDependencyReview(res, deps, cookie, workspaceSession!.session, bundleReview[1]!)
      return
    }
    const bundleRead = /^\/api\/bundles\/([a-f\d-]{36})\/(metadata|contents|download|pretty|rename-diff|type-only|comparison)$/iu.exec(path)
    if (bundleRead) {
      const id = bundleRead[1]!, part = bundleRead[2]!, { session } = workspaceSession!, { bundleCache, prettyCache } = deps
      if (part === 'comparison') {
        if (method !== 'GET') { send405(res, 'GET'); return }
        await handleBundleComparison(req, res, deps, session, id, url.searchParams); return
      }
      if (part === 'rename-diff' || part === 'type-only' || (part === 'pretty' && url.searchParams.has('other'))) {
        if (method !== 'GET') { send405(res, 'GET'); return }
        if (part === 'rename-diff' && url.searchParams.has('path')) { await handleBundleRenameDiff(req, res, deps, session, id, url.searchParams); return }
        // The pairs a scoped Compare diffs, of the files it compares within its scope.
        const typeOnly = (sides: [ComparedSide, ComparedSide]) => typeOnlyFiles(sides, runsAsked(url.searchParams))
        const [linesOf, scope] = part === 'pretty' ? [compared, ''] : [part === 'type-only' ? typeOnly : renamedPairs, url.searchParams.get('scope') ?? '']
        await handleBundleChanges(res, deps, session, id, url.searchParams.get('other') ?? '', async (cache, base, other) => linesOf(await cache.bundleSides(base, other, scope))); return
      }
      if (method !== 'GET' && method !== 'HEAD') { send405(res, 'GET, HEAD'); return }
      if (part === 'download') { await handleGetBundle(req, res, deps, session, id); return }
      if (part !== 'pretty') { await handleBundleCache(req, res, deps, session, id, bundleCache && (rec => bundleCache.open(rec, part as BundleCachePart))); return }
      const file = prettyRequest(url.searchParams)
      if (!file) { sendJson(res, 400, { error: 'bad-file' }); return }
      await handleBundleCache(req, res, deps, session, id, prettyCache && (rec => prettyCache.bundle(rec, file)), 'application/json', prettySource(file))
      return
    }
    if (path === BUNDLE_CREATE_PATH) {
      if (method !== 'POST') { send405(res, 'POST'); return }
      await handleCreateBundle(req, res, deps, cookie); return
    }
    if (path === ADMIN_BUNDLES_PATH) {
      if (method === 'GET') { await handleListBundles(res, deps, workspaceSession!.session); return }
      if (method === 'POST') { await handleUploadBundle(req, res, deps, cookie); return }
      send405(res, 'GET, POST'); return
    }
    if (path === BUNDLE_SET_REPO_PATH) {
      if (method !== 'POST') { send405(res, 'POST'); return }
      await handleSetBundleRepo(req, res, deps, cookie); return
    }
    if (path === BUNDLE_SET_VISIBLE_PATH) {
      if (method !== 'POST') { send405(res, 'POST'); return }
      await handleSetBundleVisible(req, res, deps, cookie); return
    }
    const bundleUsage = /^\/api\/admin\/bundles\/([a-f\d-]{36})\/usage$/iu.exec(path)
    if (bundleUsage) {
      if (method !== 'GET') { send405(res, 'GET'); return }
      await handleBundleUsage(res, deps, cookie, bundleUsage[1]!); return
    }
    if (path.startsWith(BUNDLE_PREFIX)) {
      const id = path.slice(BUNDLE_PREFIX.length)
      if (method === 'GET') { await handleGetBundle(req, res, deps, workspaceSession!.session, id); return }
      if (method === 'DELETE') { await handleDeleteBundle(req, res, deps, cookie, id); return }
      send405(res, 'GET, DELETE'); return
    }
    const teamFeed = /^\/api\/teams\/([^/]+)\/feed$/u.exec(path)
    if (teamFeed || path === '/api/teams/feed') {
      if (method !== 'GET') { send405(res, 'GET'); return }
      const s = workspaceSession!
      const teamId = teamFeed?.[1] ?? null
      const reportId = url.searchParams.get('reportId')
      if (teamId) await teamSnapshot(db, s.session.id, teamId, reportId)
      await serveUserTeamFeed(res, deps, s.session.id, s.user, teamId, { reportId }); return
    }
    const teamDependencies = /^\/api\/teams\/([^/]+)\/dependencies$/u.exec(path)
    if (teamDependencies) {
      if (method !== 'GET') { send405(res, 'GET'); return }
      await handleTeamDependencies(res, deps, cookie, workspaceSession!, teamDependencies[1]!, url.searchParams); return
    }
    const teamReviewChanges = TEAM_REVIEW_CHANGES.exec(path)
    if (teamReviewChanges) {
      if (method !== 'POST') { send405(res, 'POST'); return }
      await handleTeamReviewChanges(req, res, deps, cookie, teamReviewChanges[1]!); return
    }
    const teamFixes = /^\/api\/teams\/([^/]+)\/fixes$/u.exec(path)
    if (teamFixes) {
      if (method !== 'GET') { send405(res, 'GET'); return }
      await handleWorkspaceFixes(res, deps, cookie, teamFixes[1]!, url.searchParams.get('reportId')); return
    }
    const teamAnnotations = /^\/api\/teams\/([^/]+)\/annotations$/u.exec(path)
    if (teamAnnotations) {
      if (method !== 'GET') { send405(res, 'GET'); return }
      const snapshot = await teamSnapshot(db, workspaceSession!.session.id, teamAnnotations[1]!, url.searchParams.get('reportId'))
      const annotations = await loadTeamAnnotations(db, deps.reportStore, snapshot, url.searchParams.get('reportId'))
      await recheckTeam(db, workspaceSession!.session.id, snapshot)
      sendJson(res, 200, annotations); return
    }
    const teamReports = /^\/api\/teams\/([^/]+)\/(reports|trees)$/u.exec(path)
    if (teamReports) {
      if (method !== 'GET') { send405(res, 'GET'); return }
      await handleTeamReports(res, deps, workspaceSession!.session, teamReports[1]!, url.searchParams.get('reportId'), teamResponsePart(teamReports[2]!, url)); return
    }
    if (path === REPORT_QUERY_PATH) {
      if (method !== 'POST') { send405(res, 'POST'); return }
      await handleQueryReports(req, res, deps, cookie); return
    }
    const sourcesRoute = /^\/api\/reports\/([^/]+)\/sources$/u.exec(path)
    if (sourcesRoute) {
      if (method !== 'GET' && method !== 'HEAD') { send405(res, 'GET, HEAD'); return }
      await handleReportSources(req, res, deps, cookie, sourcesRoute[1]!, url.searchParams.get('team')); return
    }
    const commentsRoute = /^\/api\/reports\/([^/]+)\/comments(?:\/([^/]+))?$/u.exec(path)
    if (commentsRoute) {
      await handleReportComments(req, res, deps, cookie, commentsRoute[1]!, commentsRoute[2] ?? null, url.searchParams.get('team')); return
    }
    // Per-finding triage on a viewable report. The '/triage' suffixes are
    // matched before the bare per-id slice below (a report id is a uuid, so it
    // never ends in them) — same trick as REPORT_SET_REPO_PATH above; the
    // longer '/triage/history' goes first.
    if (path.startsWith(MY_REPORT_PREFIX) && path.endsWith(MY_REPORT_TRIAGE_HISTORY_SUFFIX)) {
      const id = path.slice(MY_REPORT_PREFIX.length, -MY_REPORT_TRIAGE_HISTORY_SUFFIX.length)
      if (method !== 'GET') { send405(res, 'GET'); return }
      await handleGetReportTriageHistory(res, deps, cookie, id, url.searchParams, url.searchParams.get('team')); return
    }
    if (path.startsWith(MY_REPORT_PREFIX) && path.endsWith(MY_REPORT_TRIAGE_SUFFIX)) {
      const id = path.slice(MY_REPORT_PREFIX.length, -MY_REPORT_TRIAGE_SUFFIX.length)
      if (method === 'GET') { await handleGetReportTriage(res, deps, cookie, id, url.searchParams.get('team')); return }
      if (method === 'POST') { await handleSetReportTriage(req, res, deps, cookie, id, url.searchParams.get('team')); return }
      send405(res, 'GET, POST'); return
    }
    // Individual report previews are reserved for admins/managers.
    if (path.startsWith(MY_REPORT_PREFIX)) {
      if (method !== 'GET') { send405(res, 'GET'); return }
      await handleViewReport(req, res, deps, cookie, path.slice(MY_REPORT_PREFIX.length)); return
    }
    // The signed-in user's own team memberships (any approved user).
    if (path === MY_TEAMS_PATH) {
      if (method !== 'GET') { send405(res, 'GET'); return }
      await handleMyTeams(res, deps, workspaceSession!.session); return
    }
    if (path === MY_TEAM_PROGRESS_PATH) {
      if (method !== 'GET') { send405(res, 'GET'); return }
      await handleTeamProgress(res, deps, workspaceSession!.session); return
    }
    // Teams: list / create on the exact path; the link mutations are POST-only
    // action sub-paths (each carries its ids in the JSON body).
    if (path === ADMIN_TEAMS_PATH) {
      if (method === 'GET') { await handleListTeams(res, deps, cookie); return }
      if (method === 'POST') { await handleCreateTeam(req, res, deps, cookie); return }
      send405(res, 'GET, POST'); return
    }
    if (path === TEAM_DELETE_PATH || path === TEAM_RENAME_PATH || path === TEAM_SET_HIDDEN_PATH || path === TEAM_SET_REPO_PATH || path === TEAM_REMOVE_REPO_PATH
      || path === TEAM_SET_MEMBER_PATH || path === TEAM_REMOVE_MEMBER_PATH) {
      if (method !== 'POST') { send405(res, 'POST'); return }
      if (path === TEAM_DELETE_PATH) { await handleDeleteTeam(req, res, deps, cookie); return }
      if (path === TEAM_RENAME_PATH) { await handleRenameTeam(req, res, deps, cookie); return }
      if (path === TEAM_SET_HIDDEN_PATH) { await handleSetTeamHidden(req, res, deps, cookie); return }
      if (path === TEAM_SET_REPO_PATH) { await handleSetTeamRepo(req, res, deps, cookie); return }
      if (path === TEAM_REMOVE_REPO_PATH) { await handleRemoveTeamRepo(req, res, deps, cookie); return }
      if (path === TEAM_SET_MEMBER_PATH) { await handleSetTeamMember(req, res, deps, cookie); return }
      await handleRemoveTeamMember(req, res, deps, cookie); return
    }
    if (path === '/api/admin/teams/set-dependency-review') {
      if (method !== 'POST') { send405(res, 'POST'); return }
      await handleSetTeamDependencyReview(req, res, deps, cookie); return
    }
    if (path === TEAM_SET_NPM_SCOPES_PATH) {
      if (method !== 'POST') { send405(res, 'POST'); return }
      await handleSetTeamNpmScopes(req, res, deps, cookie); return
    }
    if (path === TEAM_ICONS_PATH) {
      if (method !== 'GET') { send405(res, 'GET'); return }
      await handleTeamIcons(res, deps, cookie, url.searchParams.get('teamId')); return
    }
    if (path === TEAM_SET_ICON_PATH) {
      if (method !== 'POST') { send405(res, 'POST'); return }
      await handleSetTeamIcon(req, res, deps, cookie); return
    }
    if (path === '/api/npm/reviews/latest') {
      if (method !== 'GET') { send405(res, 'GET'); return }
      const s = workspaceSession!
      const integrity = url.searchParams.get('integrity'), name = url.searchParams.get('package'), version = url.searchParams.get('version')
      const patchHash = url.searchParams.get('patchHash')
      if (!isNpmPackageName(name) || !isNpmPackageSpec(version) || !integrity || integrity.length > 1024
        || (patchHash !== null && !isPatchHash(patchHash))) {
        sendJson(res, 400, { error: 'bad-review-context' }); return
      }
      const review = await deps.db.getLatestOwnDependencyReview(s.user.id, { ecosystem: 'npm', package: name, version, integrity, patchHash })
      const visible = await readableNpmReviews(res, deps, cookie, s.user.id, review ? [review] : [], s.user)
      if (visible) sendJson(res, 200, { review: (await withFormatted(deps.reviewedDependencies ?? null, s.user.id, visible))[0] ?? null })
      return
    }
    if (path === '/api/npm/reviews/discard') {
      if (method !== 'POST') { send405(res, 'POST'); return }
      const s = await checkMutation(req, res, deps, cookie, { handed: true })
      if (!s) return
      const body = await readBodyObject(req, res)
      if (!body) return
      const id = body['reviewId'], revision = body['revision']
      if (typeof id !== 'string' || !id || id.length > 100 || !Number.isSafeInteger(revision) || Number(revision) < 1) {
        sendJson(res, 400, { error: 'bad-review' }); return
      }
      await deps.db.discardDependencyReview(s.session.id, id, revision as number)
      sendJson(res, 200, { ok: true }); return
    }
    if (path === '/api/npm/reviews/mine') {
      if (method !== 'GET') { send405(res, 'GET'); return }
      const s = workspaceSession!
      const cursor = reviewCursor(url.searchParams)
      if (cursor === 'invalid') { sendJson(res, 400, { error: 'bad-review-cursor' }); return }
      const page = await deps.db.listOwnDependencyReviews(s.user.id, cursor)
      const reviews = await readableNpmReviews(res, deps, cookie, s.user.id, page.reviews, s.user)
      if (reviews) sendJson(res, 200, { ...page, reviews: await withFormatted(deps.reviewedDependencies ?? null, s.user.id, reviews) })
      return
    }
    // Those published to a team, of one who reads them there, as its
    // Dependencies tab lists them, fifty a page.
    if (path === '/api/npm/reviews/team') {
      if (method !== 'GET') { send405(res, 'GET'); return }
      const s = workspaceSession!
      const teamId = url.searchParams.get('teamId')
      if (!teamId || teamId.length > 100) { sendJson(res, 400, { error: 'bad-team' }); return }
      const cursor = reviewCursor(url.searchParams)
      if (cursor === 'invalid') { sendJson(res, 400, { error: 'bad-review-cursor' }); return }
      const page = await deps.db.listTeamDependencyReviews(teamId, s.user.id, cursor)
      if (!page) { sendJson(res, 404, { error: 'no-team' }); return }
      // Its access asked again, as it may have been taken while npm was read.
      const reviews = await readableNpmReviews(res, deps, cookie, s.user.id, page.reviews, s.user, teamId)
      if (reviews) sendJson(res, 200, { ...page, reviews })
      return
    }
    if (path === '/api/npm/reviews/publish') {
      await handlePublishNpmReviews(req, res, deps, cookie); return
    }
    if (path === '/api/npm/reviews') {
      await handleNpmReviews(req, res, deps, cookie, url.searchParams); return
    }
    if (path === NPM_DELTAS_PATH) { await handleNpmDeltas(req, res, deps, cookie, url.searchParams); return }
    if (NPM_PATHS.has(path)) {
      await handleNpm(req, res, deps, cookie, path, url.searchParams); return
    }
    if (path === LOGOUT_PATH) { await handleLogout(req, res, deps, cookie); return }
    if (deps.serveStatic?.(req, res)) return
    if (deps.next) { deps.next(req, res); return }
    sendJson(res, 404, { error: 'not-found' }, { connection: 'close' })
  }

  // Each request's time told in its Server-Timing header (request-timing.ts).
  return (req, res) => runTimed(res, () => {
    if (isShuttingDown()) { sendJson(res, 503, { error: 'shutting-down' }, { connection: 'close' }); return }
    if (!deps.originGate.isOriginAllowed(req)) { sendJson(res, 403, { error: 'origin-denied' }); return }
    // Feeds lease a connection per poll, never across streaming sleeps. This
    // also covers capability-authenticated feeds handled by public-workspace;
    // and a team's dependencies and npm's deltas, streamed as GitHub and npm
    // are waited on, lease one a statement.
    const feed = /^\/api\/teams(?:\/[^/?]+)?\/feed(?:\?|$)/u.test(req.url ?? '') || /^\/api\/(?:teams\/[^/?]+\/dependencies|npm\/deltas)(?:\?|$)/u.test(req.url ?? '')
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
