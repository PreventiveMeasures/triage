import { type LinkReportStore, linkReportMethods, linkRevision, linkRevisionOf } from './link-reports.ts'
import { type RepositoryAliasStore, repositoryAliasMethods } from './repository-aliases.ts'
import { type ScanScheduleStore, scanScheduleMethods } from './scan-schedules.ts'
import { type DependencyReviewStore, dependencyReviewMethods } from './dependency-reviews.ts'
import { type RepositoryDependencyReviewStore, repositoryDependencyReviewMethods } from './repository-dependency-reviews.ts'
import { type TeamNpmScopeStore, teamNpmScopeMethods } from './team-npm-scopes.ts'
import { type GithubLinkStore, githubLinkMethods } from './github-links.ts'
import { createHash, randomUUID } from 'node:crypto'
import { teamCatalogRevision } from './team-catalog.ts'
import { type Role, roleAtLeast } from '../common/managed/roles.ts'
import type { TeamUserPermissions } from '../common/managed/permissions.ts'
import type { TriageEntryPatch } from '../common/managed/triage.ts'
import { preferredSlug } from './slugs.ts'
import { type CommentStore, commentMethods } from './comments.ts'
import { type ActivityStore, activityMethods } from './activity.ts'
import { type GithubCommitStore, type GithubMetadataStore, githubCommitMethods, githubMetadataMethods } from './github-metadata.ts'
import { type ManagedIssue, type ManagedIssueStore, managedIssueMethods } from './managed-issues.ts'
import type { IssueFixUpdate } from './github-issue-links.ts'
import { type BundleBuildLeaseStore, bundleBuildLeaseMethods } from './bundle-build-leases.ts'
import { type UpstreamCacheStore, upstreamCacheMethods } from './upstream-cache.ts'
import { type TeamAppSummaryStore, teamAppSummaryMethods } from './team-app-summaries.ts'
import { type TeamProgressStore, teamProgressMethods } from './team-progress-store.ts'
import { type ImportTriageStore, importTriageMethods } from './import-triage.ts'
import { type ManagedSql, jsonRows } from './sql.ts'
import { type WorkspaceShareStore, workspaceShareMethods } from './workspace-shares.ts'
import { ManagedMutationError, type ManagementStore, managementMethods } from './management.ts'
import { type ManagementCatalogStore, managementCatalogMethods } from './management-catalog.ts'
import { type StorageKey } from '../server-common/storage-crypto.ts'
import { type StorageDb, type StoredTokens, decodeStorageTokens, encodeStorageTokens, storageMethods, storageState, storageStateColumns, storageStateOf, validateStorageUpload } from './storage-db.ts'
import { inUserTeamScope, withinTeamPath } from './db-schema.ts'
import { locationScope, repositoryPrefix, unassignedScope } from './annotation-scope.ts'

// Every table keyed by annotation key; triage, the only one with one row per key, first.
const ANNOTATION_TABLES = ['managed_finding_triage', 'managed_finding_triage_event', 'managed_finding_comment', 'managed_finding_comment_event'] as const

// The annotation keys that begin with a prefix, bound as its length and itself.
const UNDER_PREFIX = 'substr(finding_id, 1, CAST(? AS INTEGER)) = ?'

// How many findings `matching` finds annotated: with triage, a comment, or the
// trail of a deleted one. It binds its parameters three times.
const countAnnotated = (matching: string): string => `SELECT count(*) AS total FROM (
      SELECT finding_id FROM managed_finding_triage WHERE ${matching}
      UNION SELECT finding_id FROM managed_finding_comment WHERE ${matching}
      UNION SELECT finding_id FROM managed_finding_comment_event WHERE ${matching}) AS annotations`

// The subset of GitHub's `GET /user` we keep. `githubUserId` is the provider
// lookup key, never exposed to clients.
export interface ManagedUser {
  githubUserId: number
  login: string
  name: string | null
  avatarUrl: string | null
}

// A persisted user as read back from a session — identified by the opaque `id`;
// the GitHub id stays server-internal.
export interface StoredUser {
  id: string
  login: string
  name: string | null
  avatarUrl: string | null
  role: Role
}

// A user row for the admin users list.
export interface AdminUser {
  id: string
  login: string
  name: string | null
  role: Role
  createdAt: number
  lastSeenAt: number | null
  lastActivityAt: number | null
}

// A user's persisted GitHub user-to-server token. `refreshToken` / `expiresAt`
// are null when the App issues non-expiring tokens.
export interface UserTokens {
  accessToken: string
  refreshToken: string | null
  expiresAt: number | null
}

export interface ManagedSession {
  id: string
  userId: string
  csrfToken: string
  expiresAt: number
  // Private JWK for sealed uploads; null until the session first asks for it.
  uploadKey?: string | null
  // Set on an administrator's read-only view as `userId` (see view-as.ts).
  viewer?: ManagedViewer
}

export interface ManagedViewer {
  id: string
  login: string
  name: string | null
}

// `installationId` mints an App installation token for a PRIVATE repo; null for
// a PUBLIC repo readable without the App.
export interface SelectedRepo {
  repoId: number
  fullName: string
  private: boolean
  installationId: number | null
  defaultBranch: string
  // Last live default observed by the repository browser, independent of the
  // selection/discovery snapshot above. NULL means unknown or unavailable.
  cachedDefaultBranch: string | null
  htmlUrl: string
  addedBy: string | null
  addedAt: number
}

// The admin repository directory includes inactive connections as well. Their
// metadata remains available for existing reports/bundles, while only active
// rows are returned by listSelectedRepos for new scans and attachments.
export interface ManagedRepo extends SelectedRepo {
  active: boolean
}

// What a caller supplies to select (upsert) a repo; the store stamps the
// timestamps.
export type SelectedRepoInput = Omit<SelectedRepo, 'addedAt' | 'cachedDefaultBranch'>

// The bytes live in the blob-store keyed by `id`. `sha256` is base64url;
// `uploadedBy` is null once that user is removed.
export interface ReportRecord {
  id: string
  slug: string
  filename: string
  contentType: string
  byteSize: number
  sha256: string
  uploadedBy: string | null
  uploadedAt: number
  repoId: number | null
  repoDirectory: string
  repoEmbedded: boolean
  analyzer: string | null
  visible: boolean
  bundleId: string | null
  // Whether it may be switched to open on Confirmed (null: not read yet), and
  // whether it is (report-opening.ts).
  confirmedOffered: boolean | null
  confirmedDefault: boolean
}

// One transaction snapshots all metadata needed to authorize, filter and
// revalidate a report batch. Unauthorized/missing reports are omitted.
export interface ReportAccessRecord {
  id: string
  filename: string
  byteSize: number
  sha256: string
  repo: { github: string | null; directory: string }
  permissions: TeamUserPermissions
  // Set where a team snapshot reads a report switched to open on Confirmed.
  confirmedDefault?: true
}
export interface TeamReportAccessSnapshot extends ReportAccessSnapshot {
  teamId: string | null
  reportId?: string | null
  hiddenReportId?: string | null
  repositories: { repoId: number; github: string; path: string | null }[]
  // By report ID, the content key its catalog entry has (UserTeamReport
  // cacheKey) as read with the rest.
  catalogKeys?: Readonly<Record<string, string>>
}
export interface ReportAccessSnapshot {
  user: StoredUser
  linkRevision?: string
  reports: ReportAccessRecord[]
}

// `bundleIntegrity` is the report's declared primary bundle, kept so a later
// bundle upload of that integrity re-links it.
export interface ReportRecordInput {
  dataKey?: string | null
  id: string
  filename: string
  contentType: string
  byteSize: number
  sha256: string
  uploadedBy: string | null
  uploadedByLogin: string | null
  repoId: number | null
  repoDirectory: string
  repoEmbedded?: boolean
  analyzer: string | null
  visible: boolean
  bundleId: string | null
  bundleIntegrity: string | null
  // Read of its content as it is uploaded (report-opening.ts); none: not yet.
  confirmedOffered?: boolean | null
}

// The display joins are null when absent or since removed.
export interface AdminReport {
  id: string
  slug: string
  filename: string
  contentType: string
  byteSize: number
  sha256: string
  uploadedByLogin: string | null
  repoId: number | null
  repoFullName: string | null
  repoDirectory: string
  repoEmbedded: boolean
  analyzer: string | null
  visible: boolean
  bundleId: string | null
  bundleFilename: string | null
  bundleIntegrity: string | null
  uploadedAt: number
  confirmedOffered: boolean | null
  confirmedDefault: boolean
}

export interface RepoDataItem {
  id: string
  filename: string
}

export type RepoReportItem = Pick<ReportRecord, 'id' | 'filename' | 'sha256' | 'bundleId'>

// A report that names a bundle: linked to it (bundleId is that bundle's), or
// declaring its integrity as the bundle it was made from without the link.
// `readable`: whether the manager asking may read it (as getReportView tells).
export type BundleReportItem = Pick<ReportRecord, 'id' | 'filename' | 'bundleId'> & { readable: boolean }

// The writer's live login falls back to the durable snapshot. Every field null
// is the tombstone of a cleared entry.
export interface TriageRow {
  findingId: string
  color: string | null
  triage: string | null
  comment: string | null
  fix: string | null
  flagged: boolean | null
  updatedByLogin: string | null
  updatedAt: number
}

// One row of a finding's triage trail: the entry as written by that event
// (every field null = a clear), the actor's login resolved like TriageRow's
// writer, and the request it came in with.
export interface TriageEventRow {
  seq: number
  findingId: string
  batchId: string
  color: string | null
  triage: string | null
  comment: string | null
  fix: string | null
  flagged: boolean | null
  actorId: string | null
  actorLogin: string | null
  actorName: string | null
  at: number
}

// How a bundle's bytes arrived: uploaded, or generated by this server from a
// repository. null predates the distinction (possibly built).
export type BundleProvenance = 'upload' | 'build'

// The preset, export conditions and Metro platforms a server build of a JS/TS
// bundle resolved with, as the build request named them. Stored as JSON.
export interface BundleBuildConditions { preset: 'node' | 'browser' | 'metro'; conditions: string[]; platforms: string[] }

// A stored bundle's metadata. Bytes live in the blob-store keyed by `id`;
// `integrity` (sha512-<base64>) is the content-addressed identity (UNIQUE),
// matched against a report's bundleHashes to auto-link.
export interface ManagedBundle {
  visible: boolean
  id: string
  slug: string
  integrity: string
  filename: string
  kind: string | null
  byteSize: number
  uploadedBy: string | null
  repoDirectory: string
  repoId: number | null
  uploadedAt: number
  provenance: BundleProvenance | null
  // null for uploads, Solidity builds, and builds predating the column.
  buildConditions: BundleBuildConditions | null
}

// What the upload handler supplies to record a bundle; the store stamps
// uploaded_at. `uploadedByLogin` is the durable uploader-login snapshot.
export type BundleInput = Omit<ManagedBundle, 'uploadedAt' | 'slug' | 'repoDirectory' | 'visible' | 'provenance' | 'buildConditions'> & {
  visible?: boolean; uploadedByLogin: string | null; repoDirectory?: string; dataKey?: string | null; provenance?: BundleProvenance | null
  buildConditions?: BundleBuildConditions | null
}

// Authorizes an insert as the bundle's uploader has access now, for work no session asked for.
export interface BundleUploader { asUploader: true }

// A repeated upload or build of stored bytes (see reuseBundle).
export interface BundleReuse { provenance: BundleProvenance; filename: string; kind: string | null; rename: boolean; buildConditions?: BundleBuildConditions | null }

// A bundle row for the "Manage bundles" list — adds the uploader login + repo
// full name display joins (null when absent / since removed).
export interface AdminBundle {
  visible: boolean
  id: string
  slug: string
  integrity: string
  filename: string
  kind: string | null
  byteSize: number
  uploadedByLogin: string | null
  repoDirectory: string
  repoId: number | null
  repoFullName: string | null
  uploadedAt: number
  provenance: BundleProvenance | null
}

// A team's repo link (with its optional subpath) and member (with resolved
// login + visibility permissions), as carried in the AdminTeam detail.
export interface TeamRepoLink {
  repoId: number
  fullName: string
  path: string | null
}
export interface TeamMember extends TeamUserPermissions {
  userId: string
  login: string
}

// The GitHub organization whose avatar a team shows (team-icons.ts): its
// numeric id, and its login as it was when chosen.
export interface TeamIcon {
  id: number
  login: string
}

// A team with its links inlined, for the "Manage teams" page. `icon` only
// where one is chosen.
export interface AdminTeam {
  id: string
  slug: string
  name: string
  hidden: boolean
  icon?: TeamIcon
  repos: TeamRepoLink[]
  members: TeamMember[]
}

// A user id + login, for the team-member picker (lighter than the admin users
// list, and usable by manage — not just admin). A `type` (not interface) so a
// SQLite row casts straight to it.
export type UserOption = {
  id: string
  login: string
  name: string | null
  role: Role
}

// A team as shown in a member's own sidebar: the team name plus the reports and
// bundles attached to the team's repos (id + filename, newest first). An item
// shows under a team when its repo is one of the team's linked repos.
export interface UserTeamReport {
  visible: boolean
  id: string
  slug: string
  filename: string
  analyzer: string | null
  repoFullName: string | null
  repoDirectory: string
  cacheKey: string
  // The bundle it is linked to, where that is one of the team's.
  bundleId?: string
}
export interface UserTeamBundle {
  visible: boolean
  id: string
  slug: string
  integrity: string
  filename: string
  kind: string | null
  byteSize: number
  repoDirectory: string
  repoId: number
  repoFullName: string
  provenance: BundleProvenance | null
}
export interface UserTeam {
  id: string
  slug: string
  name: string
  // Only where one is chosen.
  icon?: TeamIcon
  dependencyReview?: boolean
  permissions: TeamUserPermissions
  cacheKey?: string
  // The team's repository links, by name: its Repositories, whether or not
  // anything is attached to them yet.
  repos: TeamRepoLink[]
  reports: UserTeamReport[]
  bundles: UserTeamBundle[]
}

// Backend-agnostic store surface (SQLite + PostgreSQL implementations).
export interface ManagedDb extends DependencyReviewStore, RepositoryDependencyReviewStore, ActivityStore, CommentStore, GithubMetadataStore, GithubCommitStore, ManagedIssueStore, BundleBuildLeaseStore, UpstreamCacheStore, TeamAppSummaryStore, TeamProgressStore, WorkspaceShareStore, ImportTriageStore, ManagementStore, ManagementCatalogStore, StorageDb, LinkReportStore, RepositoryAliasStore, ScanScheduleStore, TeamNpmScopeStore, GithubLinkStore {
  claimMaintenanceLease(owner: string, now: number, until: number, migration?: boolean): Promise<boolean>
  finishMaintenanceLease(owner: string, until: number): Promise<void>
  getFeedState(sessionId: string, now: number): Promise<{ user: Pick<StoredUser, 'id' | 'role'>; catalog: number; annotations: number } | null>
  // Reuse connections within a finite request or one feed polling iteration.
  withRequest?<T>(work: () => Promise<T>): Promise<T>
  // Null for an account linked to a user (github-links.ts), which neither signs
  // in nor registers. Initial-admin approval comes only from trusted login
  // configuration, and only while that No access identity is the sole user.
  upsertUser(user: ManagedUser, now: number, initialAdminGithubId?: number | null): Promise<string | null>
  createSession(session: ManagedSession, now: number): Promise<void>
  // A sign-in session; never a view session, so a view token in the session
  // cookie authenticates nothing.
  sessionWithUser(id: string, now: number): Promise<{ session: ManagedSession; user: StoredUser } | null>
  // Replaces the admin session's view. False, keeping any earlier view, unless
  // that session is current, its user is still an admin, and `userId` is another
  // existing account. The view expires with that session.
  createViewSession(view: { id: string; viewerSessionId: string; userId: string; csrfToken: string }, now: number): Promise<boolean>
  // A view session opened by `viewerSessionId`, while that session is current
  // and its user is still an admin. Presence is the admin's, not the viewed user's.
  viewSessionWithUser(id: string, viewerSessionId: string, now: number): Promise<{ session: ManagedSession; user: StoredUser } | null>
  // The two above as they read, recording no presence: for a read again in a
  // request whose first read recorded it.
  getSessionWithUser(id: string, now: number): Promise<{ session: ManagedSession; user: StoredUser } | null>
  getViewSessionWithUser(id: string, viewerSessionId: string, now: number): Promise<{ session: ManagedSession; user: StoredUser } | null>
  // Store `candidate` unless the session already has an upload key; returns
  // the stored key, or null when the session no longer exists.
  ensureSessionUploadKey(id: string, candidate: string): Promise<string | null>
  deleteSession(id: string): Promise<void>
  deleteExpiredSessions(now: number): Promise<number>
  listUsers(): Promise<AdminUser[]>
  // One user by id, as their sessions read them, or null; for an action naming
  // one, where listUsers would work out every user's latest activity.
  getUser(id: string): Promise<StoredUser | null>
  // Set a user's role; resolves true iff a matching user row was updated.
  setUserRole(id: string, role: Role): Promise<boolean>
  // Persist / read a user's GitHub token (for on-demand repo listing).
  setUserTokens(id: string, tokens: UserTokens): Promise<void>
  getUserTokens(id: string): Promise<UserTokens | null>
  getUserGithubId(id: string): Promise<number | null>
  // selectRepo keeps the original added_by/added_at.
  selectRepo(repo: SelectedRepoInput, now: number): Promise<void>
  cacheRepoDefaultBranch(repo: SelectedRepo, branch: string | null): Promise<boolean>
  connectRepoInstallation(repo: SelectedRepo, installationId: number, sessionId: string, now: number): Promise<boolean>
  deselectRepo(repoId: number): Promise<boolean>
  listSelectedRepos(): Promise<SelectedRepo[]>
  listAllRepos(): Promise<ManagedRepo[]>
  // A selected repository's full name, active or not; null for none.
  getRepoFullName(repoId: number): Promise<string | null>
  deactivateRepo(repoId: number): Promise<boolean>
  reactivateRepo(repoId: number): Promise<boolean>
  deleteRepo(repoId: number): Promise<boolean>
  listReportsForRepo(repoId: number): Promise<RepoReportItem[]>
  listBundlesForRepo(repoId: number): Promise<RepoDataItem[]>
  deleteReportsForRepo(repoId: number): Promise<number>
  deleteBundlesForRepo(repoId: number): Promise<number>
  // Permanently delete current annotations AND their history atomically.
  // Returns the number of current rows removed (not the number of events).
  deleteTriage(findingIds: readonly string[]): Promise<number>
  // The same for all that was written in a repository, in any directory and
  // through any report, whether or not one still carries the finding.
  deleteRepositoryTriage(repoId: number): Promise<number>
  // What deleteRepositoryTriage would return.
  getRepositoryTriageCount(repoId: number): Promise<number>
  // Report bytes are written to the blob-store separately.
  insertReport(report: ReportRecordInput, now: number): Promise<void>
  // Content reuse is atomic with insertion, including across server instances.
  // Existing copies are kept; the oldest matching row is the stable identity.
  // HTTP uploads pass sessionId to recheck role/destination in that transaction.
  insertOrReuseReport(report: ReportRecordInput, now: number, sessionId?: string): Promise<ReportRecord>
  getReportByHash(sha256: string, analyzer: string | null): Promise<ReportRecord | null>
  listReports(userId?: string): Promise<AdminReport[]>
  listFindingCatalogReports(after: string, limit: number): Promise<Pick<ReportRecord, 'id' | 'byteSize' | 'repoId' | 'repoDirectory'>[]>
  getReport(id: string): Promise<ReportRecord | null>
  // Writer-locked reconciliation waits for an uncertain earlier insert.
  resolveReportUpload(id: string): Promise<ReportRecord | null>
  getTeamReportAccessSnapshot(sessionId: string, now: number, teamId: string, reportId?: string | null): Promise<TeamReportAccessSnapshot | null>
  getReportAccessSnapshot(sessionId: string, now: number, ids: readonly string[]): Promise<ReportAccessSnapshot | null>
  listReportFilenamesWithBundleHash(bundleId: string, sha256: string): Promise<string[]>
  // The reports linked to a bundle, or whose bundleHashes declared its integrity
  // (bundle_integrity), newest first: what deleting it leaves without code.
  // Each says whether the manager `userId` (none: an admin) may read it.
  listReportsForBundle(bundleId: string, integrity: string, userId?: string): Promise<BundleReportItem[]>
  deleteReport(id: string): Promise<boolean>
  // repoId null detaches. The caller validates repoId and the directory path.
  setReportRepo(id: string, repoId: number | null, repoDirectory?: string): Promise<boolean>
  setReportVisible(id: string, visible: boolean): Promise<boolean>
  // A manager's switch of a report to open on Confirmed; then whether reports
  // not read for it yet may be (report-opening.ts), in one write that leaves
  // those another read already recorded.
  setReportConfirmedDefault(id: string, on: boolean): Promise<boolean>
  setReportsConfirmedOffered(read: readonly { id: string; offered: boolean }[]): Promise<void>
  // Triage is kept by annotation key (annotation-scope.ts), which `findingId` is
  // in these methods and their rows: shared by the reports of one place. A
  // null/empty entry writes a tombstone (every field null) rather than deleting;
  // a write leaving the entry as it is changes neither the writer stamp nor the trail.
  listTriage(findingIds: readonly string[]): Promise<TriageRow[]>
  // The distinct Fix links of those, without the rest of their entries.
  listTriageFixes(findingIds: readonly string[]): Promise<string[]>
  // Triage and comments by annotation key (annotation-scope.ts); issues by finding ID.
  getAnnotations(keys: readonly string[], findingIds: readonly string[]): Promise<{ triage: TriageRow[]; comments: Awaited<ReturnType<CommentStore['listComments']>>; issues: Awaited<ReturnType<ManagedIssueStore['listManagedIssues']>> }>
  applyManagedIssueFixes(sessionId: string, snapshot: TeamReportAccessSnapshot, updates: IssueFixUpdate[]): Promise<boolean>
  // A content-free fingerprint of current annotations, read in one snapshot.
  getAnnotationRevision(keys: readonly string[], findingIds: readonly string[]): Promise<string>
  setTriage(findingId: string, entry: TriageEntryPatch | null, updatedBy: string | null, updatedByLogin: string | null, now: number): Promise<void>
  setTriageEntries(entries: readonly (readonly [string, TriageEntryPatch | null])[], updatedBy: string | null, updatedByLogin: string | null, now: number, reportId?: string): Promise<void>
  listTriageHistory(findingId: string, limit: number): Promise<TriageEventRow[]>
  // reuseBundle records a repeated upload or build: a build marks the row built and
  // records its conditions where it has none; with `rename` (authorized by the
  // caller, see reuseBundleUpload) an uploaded row takes the new filename/kind.
  insertBundle(bundle: BundleInput, now: number, by?: string | BundleUploader): Promise<void>
  reuseBundle(id: string, reuse: BundleReuse): Promise<boolean>
  getBundleByIntegrity(integrity: string): Promise<ManagedBundle | null>
  resolveBundleUpload(integrity: string): Promise<ManagedBundle | null>
  getBundle(id: string): Promise<ManagedBundle | null>
  // One statement reads the live session, bundle and grants. Passing a team
  // (or null for any team) also checks advisory security access; omission skips it.
  getBundleAccessSnapshot(sessionId: string, now: number, id: string, advisoriesTeamId?: string | null): Promise<{
    bundle: ManagedBundle | null; canReadAdvisories: boolean
  } | null>
  listBundles(userId?: string): Promise<AdminBundle[]>
  listReadableBundleIds(userId: string, ids: readonly string[]): Promise<string[]>
  userCanReadBundle(userId: string, id: string): Promise<boolean>
  userCanReadRepo(userId: string, repoId: number): Promise<boolean>
  userCanReadBundleAdvisories(userId: string, bundleId: string, teamId: string | null): Promise<boolean>
  userCanReadRepoPath(userId: string, repoId: number, directory: string): Promise<boolean>
  deleteBundle(id: string): Promise<boolean>
  // Set a bundle's repository and normalized directory (repoId null detaches
  // and clears the directory). The caller validates the location and access.
  setBundleRepo(id: string, repoId: number | null, directory?: string): Promise<boolean>
  setBundleVisible(id: string, visible: boolean): Promise<boolean>
  linkReportsToBundle(integrity: string, bundleId: string, userId?: string): Promise<void>
  // createTeam is false iff the name is taken. Callers validate that the team,
  // repo and user exist before setting links.
  createTeam(id: string, name: string, now: number): Promise<boolean>
  renameTeam(id: string, name: string, now: number): Promise<'ok' | 'name-taken' | 'not-found'>
  // Hiding preserves links but disables all grants and workspace access.
  setTeamHidden(id: string, hidden: boolean, now: number): Promise<boolean>
  deleteTeam(id: string): Promise<boolean>
  getTeam(id: string): Promise<{ id: string; slug: string; name: string; hidden: boolean; icon?: TeamIcon } | null>
  // Set the team's icon, or reset it to the default (null); false iff there is no such team.
  setTeamIcon(id: string, icon: TeamIcon | null, now: number): Promise<boolean>
  // Whether a non-hidden team of `userId` shows organization `githubId`'s avatar.
  userCanReadTeamIcon(userId: string, githubId: number): Promise<boolean>
  listTeams(): Promise<AdminTeam[]>
  listUserOptions(): Promise<UserOption[]>
  // Current grants for manager content reads, writes, and repository pickers.
  listRepoScopesForUser(userId: string): Promise<{ repoId: number; path: string | null }[]>
  // Non-hidden teams, name-sorted, with the reports and bundles under their
  // repos: only the user's own memberships, for their sidebar.
  listTeamsForUser(userId: string): Promise<UserTeam[]>
  // With them, the user's landing counts as last counted (team-progress-store.ts), or null.
  getUserTeamFeedSnapshot(sessionId: string, now: number): Promise<{ user: Pick<StoredUser, 'id' | 'role'>; revision: string; teams: UserTeam[]; catalog: number; progress: string | null } | null>
  // Whether `userId` may read `reportId`: true iff the report's repo belongs to
  // a non-hidden team the user is a member of. Backs the team-scoped report view endpoint.
  userCanReadReport(userId: string, reportId: string): Promise<boolean>
  // What viewing `reportId` turns on, in one read: who uploaded it, whether it
  // is published, and whether userCanReadReport; null where there is none.
  getReportView(userId: string, reportId: string): Promise<{ uploadedBy: string | null; visible: boolean; readable: boolean; repoId: number | null; repoDirectory: string } | null>
  // OR'd across the user's teams holding the report; drives the content filter
  // that strips findings a viewer may not see.
  reportPermissionsFor(userId: string, reportId: string): Promise<TeamUserPermissions>
  setTeamRepo(teamId: string, repoId: number, path: string | null): Promise<void>
  removeTeamRepo(teamId: string, repoId: number, path?: string | null): Promise<boolean>
  setTeamMember(teamId: string, userId: string, perms: TeamUserPermissions): Promise<void>
  removeTeamMember(teamId: string, userId: string): Promise<boolean>
  close(): Promise<void>
}

type SessionRow = {
  id: string; csrf: string; exp: number; uploadKey: string | null
  uid: string; login: string; name: string | null; avatar: string | null; role: Role
}
type ViewSessionRow = SessionRow & { viewerId: string; viewerLogin: string; viewerName: string | null }
const storedUser = (row: Pick<SessionRow, 'uid' | 'login' | 'name' | 'avatar' | 'role'>): StoredUser =>
  ({ id: row.uid, login: row.login, name: row.name, avatarUrl: row.avatar, role: row.role })
const ownSession = (row: SessionRow) => ({
  session: { id: row.id, userId: row.uid, csrfToken: row.csrf, expiresAt: row.exp, uploadKey: row.uploadKey },
  user: storedUser(row),
})
const viewSession = (row: ViewSessionRow) => {
  const { session, user } = ownSession(row)
  return { session: { ...session, viewer: { id: row.viewerId, login: row.viewerLogin, name: row.viewerName } }, user }
}

type UserRow = { id: string; login: string; name: string | null; role: Role; created: number; lastSeen: number | null; lastActivity: number | null }

// Whether a write changed any row.
const anyChanged = (result: { changes: number | bigint }) => Number(result.changes) > 0

const REPORT_IN_TEAM_PATH_SQL = withinTeamPath('r.repo_directory')
const BUNDLE_IN_TEAM_PATH_SQL = withinTeamPath('b.repo_directory')

// `user` is a placeholder, or a column of a statement reading more.
// `dependencyReview` mirrors dependency-reviews.ts reviewsIn.
const USER_TEAMS_SQL = (user: string) => `SELECT t.id AS id, t.slug AS slug, t.name AS name, t.icon_github_id AS iconId, t.icon_login AS iconLogin,
    CASE WHEN t.dependency_review = 1 AND (u.role IN ('admin', 'manage') OR (u.role = 'triage' AND tu.view_dependencies = 1))
      THEN 1 ELSE 0 END AS dependencyReview,
    tu.view_dependencies AS dependencies, tu.view_security AS security
  FROM managed_team_user tu JOIN managed_team t ON t.id = tu.team_id JOIN managed_user u ON u.id = tu.user_id
  WHERE tu.user_id = ${user} AND t.hidden = 0`
// Their teams' repository scopes.
const USER_TEAM_SCOPES_SQL = (user: string) => `SELECT tr.team_id AS teamId, tr.repo_id AS repoId, tr.path AS path, sr.full_name AS fullName
  FROM managed_team_repo tr JOIN managed_team_user tu ON tu.team_id = tr.team_id
  JOIN managed_team t ON t.id = tu.team_id AND t.hidden = 0
  JOIN managed_selected_repo sr ON sr.repo_id = tr.repo_id
  WHERE tu.user_id = ${user}`
// Reports attached to the repos of their teams, tagged by team (a report
// shows under every team whose repo it's attached to).
const USER_TEAM_REPORTS_SQL = (user: string) => `SELECT DISTINCT tr.team_id AS teamId, r.id AS id, r.slug AS slug, r.filename AS filename, r.analyzer, r.visible, r.uploaded_at,
    r.sha256 AS sha256, r.bundle_id AS bundleId, r.repo_id AS repoId, r.repo_directory AS repoDirectory, sr.full_name AS repoFullName,
    r.confirmed_default AS confirmedDefault, tu.view_dependencies AS dependencies, tu.view_security AS security,
    (SELECT role FROM managed_user WHERE id = tu.user_id) AS role
  FROM managed_team_user tu
  JOIN managed_team t ON t.id = tu.team_id AND t.hidden = 0
  JOIN managed_team_repo tr ON tr.team_id = tu.team_id
  JOIN managed_report r ON r.repo_id = tr.repo_id AND ${REPORT_IN_TEAM_PATH_SQL}
  LEFT JOIN managed_selected_repo sr ON sr.repo_id = r.repo_id
  WHERE tu.user_id = ${user} AND (r.visible = 1 OR (SELECT role FROM managed_user WHERE id = tu.user_id) IN ('admin', 'manage'))`
// Bundles, scoped through the same team -> repository links as reports.
// Hidden bundles remain available to managers within their team scopes.
const USER_TEAM_BUNDLES_SQL = (user: string) => `SELECT DISTINCT tr.team_id AS teamId, b.id AS id, b.slug AS slug, b.integrity AS integrity,
    b.filename AS filename, b.kind, b.visible, b.byte_size AS byteSize, b.repo_id AS repoId, b.repo_directory AS repoDirectory, sr.full_name AS repoFullName, b.uploaded_at, b.provenance
  FROM managed_team_user tu
  JOIN managed_team t ON t.id = tu.team_id AND t.hidden = 0
  JOIN managed_team_repo tr ON tr.team_id = tu.team_id
  JOIN managed_bundle b ON b.repo_id = tr.repo_id AND ${BUNDLE_IN_TEAM_PATH_SQL}
  JOIN managed_selected_repo sr ON sr.repo_id = b.repo_id
  WHERE tu.user_id = ${user} AND (b.visible = 1 OR (SELECT role FROM managed_user WHERE id = tu.user_id) IN ('admin', 'manage'))`

// Uploads never rename a built row, or one whose provenance is unknown; builds
// rename either. The kind must stay readable from its blob store (sourcemaps are
// stored apart): keep it, or let an unrecognized archive become Stasis.
const BUNDLE_RENAMED_SQL = `(:rename = 1 AND (provenance = 'upload' OR (:provenance = 'build' AND provenance IS NULL))
  AND (COALESCE(kind, '') = COALESCE(:kind, '') OR (kind IS NULL AND :kind = 'stasis'))
  AND (filename <> :filename OR kind IS DISTINCT FROM :kind))`

// The rows a user's team catalog is built of (USER_TEAMS_SQL and the rest).
type UserTeamRows = {
  teams: { id: string; slug: string; name: string; iconId: number | null; iconLogin: string | null; dependencyReview: number; dependencies: number; security: number }[]
  scopes: { teamId: string; repoId: number; path: string; fullName: string }[]
  reports: {
    teamId: string; id: string; slug: string; filename: string; analyzer: string | null; sha256: string; bundleId: string | null; repoId: number
    repoDirectory: string; repoFullName: string | null; visible: number; confirmedDefault: number; dependencies: number; security: number; role: string
  }[]
  bundles: (Omit<UserTeamBundle, 'visible'> & { teamId: string; visible: number })[]
}

// Its content, location, whether it opens on Confirmed, and what its reader may
// see of it (grants and role) under the link reports' revision `links`.
type CatalogReportRow = Pick<UserTeamRows['reports'][number], 'sha256' | 'bundleId' | 'filename' | 'repoId' | 'repoDirectory' | 'repoFullName' | 'confirmedDefault' | 'dependencies' | 'security'>
function reportCatalogKey(r: CatalogReportRow, role: string, links: string): string {
  return createHash('sha256').update(JSON.stringify([
    r.sha256, r.bundleId, r.filename, r.repoId, r.repoDirectory, r.repoFullName, r.dependencies, r.security, role, links,
    ...r.confirmedDefault === 1 ? ['confirmed'] : [],
  ])).digest('base64url')
}

// A team row's icon, as a team carries it: none where none is chosen.
const teamIcon = (row: { iconId: number | null; iconLogin: string | null }): { icon?: TeamIcon } =>
  row.iconId == null ? {} : { icon: { id: Number(row.iconId), login: row.iconLogin ?? '' } }

// A user's team catalog from its rows, `links` the link reports' revision.
function userTeams(teams: UserTeamRows['teams'], scopes: UserTeamRows['scopes'], links: string, reports: UserTeamRows['reports'], bundles: UserTeamRows['bundles']): UserTeam[] {
  const reportsByTeam = Map.groupBy(reports, r => r.teamId)
  const bundlesByTeam = Map.groupBy(bundles, b => b.teamId)
  return teams.map((t) => {
    const teamScopes = scopes.filter(scope => scope.teamId === t.id)
    // A report's bundle, named where it is one of the team's own.
    const teamBundles = new Set((bundlesByTeam.get(t.id) ?? []).map(b => b.id))
    return {
      id: t.id, slug: t.slug, name: t.name,
      ...teamIcon(t),
      ...(t.dependencyReview === 1 ? { dependencyReview: true } : {}),
      permissions: { dependencies: t.dependencies === 1, security: t.security === 1 },
      cacheKey: createHash('sha256').update(JSON.stringify([t.dependencies, t.security, links, teamScopes])).digest('base64url'),
      repos: teamScopes.map(scope => ({ repoId: scope.repoId, fullName: scope.fullName, path: scope.path || null }))
        .toSorted((a, b) => a.fullName.localeCompare(b.fullName) || (a.path ?? '').localeCompare(b.path ?? '')),
      reports: (reportsByTeam.get(t.id) ?? []).map(r => ({ id: r.id, slug: r.slug, filename: r.filename, visible: r.visible === 1,
        analyzer: r.analyzer, repoFullName: r.repoFullName, repoDirectory: r.repoDirectory, cacheKey: reportCatalogKey(r, r.role, links),
        ...r.bundleId !== null && teamBundles.has(r.bundleId) ? { bundleId: r.bundleId } : {} })),
      bundles: (bundlesByTeam.get(t.id) ?? []).map(b => ({ id: b.id, slug: b.slug, integrity: b.integrity, filename: b.filename, visible: b.visible === 1,
        kind: b.kind, byteSize: b.byteSize, repoId: b.repoId, repoDirectory: b.repoDirectory, repoFullName: b.repoFullName, provenance: b.provenance })),
    }
  })
}

// A selected repository's row (RepoRow), and a bundle's (BundleRow) of `b`.
const REPO_COLUMNS = `repo_id AS repoId, full_name AS fullName, is_private AS priv,
  installation_id AS installId, default_branch AS branch, cached_default_branch AS cachedDefaultBranch, html_url AS htmlUrl,
  added_by AS addedBy, added_at AS addedAt, active AS active`
const bundleColumns = (b: string) => `${b}.id AS id, ${b}.slug AS slug, ${b}.integrity AS integrity, ${b}.filename AS filename,
  ${b}.kind AS kind, ${b}.byte_size AS byteSize, ${b}.uploaded_by AS uploadedBy, ${b}.repo_id AS repoId, ${b}.repo_directory AS repoDirectory,
  ${b}.visible AS visible, ${b}.uploaded_at AS uploadedAt, ${b}.provenance AS provenance, ${b}.build_conditions AS buildConditions`

// What storedUser reads of `u`, a session's user (SessionRow); and a
// snapshot's `viewer`, the user of the live session `?` at `?` read so.
const SESSION_USER_COLUMNS = 'u.id AS uid, u.login AS login, u.name AS name, u.avatar_url AS avatar, u.role AS role'
const VIEWER_SQL = `viewer AS (SELECT ${SESSION_USER_COLUMNS}
  FROM managed_session s JOIN managed_user u ON u.id = s.user_id WHERE s.id = ? AND s.expires_at > ?)`
// The enabled link reports' rows, as linkRevisionOf reads them.
const ENABLED_LINKS_SQL = `(SELECT json_group_array(json_object('id', id, 'sha256', sha256) ORDER BY id) FROM managed_link_report WHERE enabled = 1)`

// Whether the manager `?` may read `row`, a report or bundle: their own
// upload, or one a scope of theirs holds. Both placeholders take the user.
const uploadedOrInScope = (row: string) => `(${row}.uploaded_by = ? OR ${inUserTeamScope('?', row)})`
// The same, of the user its first placeholder takes too, any row where that
// is NULL (an admin): its three placeholders as asManager gives them.
const managerReads = (row: string) => `(? IS NULL OR ${uploadedOrInScope(row)})`
const asManager = (userId?: string) => [userId ?? null, userId ?? null, userId ?? null]

// Whether a scope of a non-hidden team of `user` holding bundle `b` shows
// them its advisories, in the team `?` (any, where NULL; both placeholders
// take it).
const bundleAdvisories = (user: string) => `EXISTS (SELECT 1 FROM managed_team_repo tr
  JOIN managed_team_user tu ON tu.team_id = tr.team_id
  JOIN managed_team t ON t.id = tu.team_id AND t.hidden = 0
  WHERE tr.repo_id = b.repo_id AND ${BUNDLE_IN_TEAM_PATH_SQL} AND tu.user_id = ${user} AND tu.view_security = 1
    AND (? IS NULL OR tr.team_id = ?))`

// Keeps createManagedMethods itself small (one place per query).
function prepareStatements(db: ManagedSql) {
  return {
    // Identity refreshes preserve roles. Login can separately bootstrap the
    // configured sole No access user within this same writer transaction.
    upsertUserStmt: db.prepare(
      `INSERT INTO managed_user (id, github_user_id, login, name, github_name, avatar_url, role, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, 'none', ?, ?)
       ON CONFLICT(github_user_id) DO UPDATE SET
         login = excluded.login, github_name = excluded.github_name,
         name = CASE WHEN managed_user.name_link IS NULL THEN excluded.name ELSE managed_user.name END,
         avatar_url = excluded.avatar_url, updated_at = excluded.updated_at`,
    ),
    selectLinkedStmt: db.prepare(`SELECT 1 AS linked FROM managed_github_link WHERE github_user_id = ?`),
    selectUserIdStmt: db.prepare(`SELECT id, role FROM managed_user WHERE github_user_id = ?`),
    promoteInitialAdminStmt: db.prepare(
      `UPDATE managed_user SET role = 'admin' WHERE id = ? AND role = 'none'
         AND NOT EXISTS(SELECT 1 FROM managed_user WHERE id <> ?)`,
    ),
    selectGithubIdStmt: db.prepare(`SELECT github_user_id AS githubId FROM managed_user WHERE id = ?`),
    insertSessionStmt: db.prepare(
      `INSERT INTO managed_session (id, user_id, csrf_token, created_at, expires_at) VALUES (?, ?, ?, ?, ?)`,
    ),
    selectOwnSessionStmt: db.prepare(
      `SELECT s.id AS id, s.csrf_token AS csrf, s.expires_at AS exp, s.upload_key AS uploadKey, ${SESSION_USER_COLUMNS}
         FROM managed_session s
         JOIN managed_user u ON u.id = s.user_id
        WHERE s.id = ? AND s.expires_at > ? AND s.viewer_session IS NULL`,
    ),
    // selectOwnSessionStmt with touchUserSeenStmt in one statement: the user of
    // a live own session seen, and returned with it.
    touchOwnSessionStmt: db.prepare(
      `UPDATE managed_user SET last_seen_at = CASE WHEN last_seen_at IS NULL OR last_seen_at < ? THEN ? ELSE last_seen_at END
        WHERE id = (SELECT user_id FROM managed_session WHERE id = ? AND expires_at > ? AND viewer_session IS NULL)
       RETURNING (SELECT id FROM managed_session WHERE id = ?) AS id, (SELECT csrf_token FROM managed_session WHERE id = ?) AS csrf,
              (SELECT expires_at FROM managed_session WHERE id = ?) AS exp, (SELECT upload_key FROM managed_session WHERE id = ?) AS uploadKey,
              id AS uid, login AS login, name AS name, avatar_url AS avatar, role AS role`,
    ),
    selectViewSessionStmt: db.prepare(
      `SELECT s.id AS id, s.csrf_token AS csrf, s.expires_at AS exp, s.upload_key AS uploadKey, ${SESSION_USER_COLUMNS},
              a.id AS viewerId, a.login AS viewerLogin, a.name AS viewerName
         FROM managed_session s
         JOIN managed_user u ON u.id = s.user_id
         JOIN managed_session p ON p.id = s.viewer_session
         JOIN managed_user a ON a.id = p.user_id
        WHERE s.id = ? AND s.viewer_session = ? AND s.expires_at > ?
          AND p.expires_at > ? AND p.viewer_session IS NULL AND a.role = 'admin'`,
    ),
    deleteOtherViewsStmt: db.prepare(`DELETE FROM managed_session WHERE viewer_session = ? AND id <> ?`),
    insertViewSessionStmt: db.prepare(
      `INSERT INTO managed_session (id, user_id, csrf_token, created_at, expires_at, viewer_session)
       SELECT ?, u.id, ?, ?, p.expires_at, p.id
         FROM managed_session p
         JOIN managed_user a ON a.id = p.user_id
         JOIN managed_user u ON u.id = ?
        WHERE p.id = ? AND p.expires_at > ? AND p.viewer_session IS NULL AND a.role = 'admin' AND u.id <> a.id`,
    ),
    // A former admin's views end with the role, even if it is granted again.
    deleteDemotedViewsStmt: db.prepare(
      `DELETE FROM managed_session WHERE viewer_session IN (SELECT id FROM managed_session WHERE user_id = ?)`,
    ),
    selectUsersStmt: db.prepare(
      `SELECT u.id, u.login, u.name, u.role, u.created_at AS created, u.last_seen_at AS lastSeen,
              (SELECT MAX(at) FROM (
                SELECT MAX(e.at) AS at FROM managed_finding_triage_event e WHERE e.actor_id = u.id
                UNION ALL SELECT MAX(a.at) AS at FROM managed_activity a WHERE a.actor_id = u.id
                UNION ALL SELECT MAX(c.at) AS at FROM managed_finding_comment_event c WHERE c.actor_id = u.id
                UNION ALL SELECT MAX(r.published_at) AS at FROM managed_dependency_review r WHERE r.user_id = u.id
              ) AS events) AS lastActivity
         FROM managed_user u ORDER BY u.created_at ASC, u.login ASC`,
    ),
    selectUserStmt: db.prepare(`SELECT id, login, name, avatar_url AS avatarUrl, role FROM managed_user WHERE id = ?`),
    touchUserSeenStmt: db.prepare(
      `UPDATE managed_user SET last_seen_at = ? WHERE id = ? AND (last_seen_at IS NULL OR last_seen_at < ?)`,
    ),
    updateRoleStmt: db.prepare(`UPDATE managed_user SET role = ?, updated_at = ? WHERE id = ?`),
    updateTokensStmt: db.prepare(
      `UPDATE managed_user
          SET gh_access_token = ?, gh_refresh_token = ?, gh_token_expires_at = ?, gh_tokens_encrypted = ?, updated_at = ?
        WHERE id = ?`,
    ),
    // A user's GitHub tokens with storage-db.ts storageState's read, in one
    // statement.
    selectTokensStateStmt: db.prepare(
      `SELECT u.id AS userId, u.gh_access_token AS access, u.gh_refresh_token AS refresh, u.gh_token_expires_at AS exp, u.gh_tokens_encrypted AS encrypted,
              e.id AS stateId, ${storageStateColumns('e')}
         FROM (SELECT 1 AS one) AS o
         LEFT JOIN managed_user u ON u.id = ?
         LEFT JOIN managed_storage_encryption e ON e.id = 1`,
    ),
    // Concurrent first requests keep whichever key was stored first.
    ensureUploadKeyStmt: db.prepare(
      `UPDATE managed_session SET upload_key = COALESCE(upload_key, ?) WHERE id = ? RETURNING upload_key AS uploadKey`,
    ),
    deleteSessionStmt: db.prepare(`DELETE FROM managed_session WHERE id = ?`),
    deleteExpiredStmt: db.prepare(`DELETE FROM managed_session WHERE expires_at <= ?`),
    upsertRepoStmt: db.prepare(
      `INSERT INTO managed_selected_repo (repo_id, full_name, is_private, installation_id, default_branch, html_url, added_by, added_at, updated_at, active)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 1)
       ON CONFLICT(repo_id) DO UPDATE SET
         full_name = excluded.full_name, is_private = excluded.is_private,
         installation_id = excluded.installation_id, default_branch = excluded.default_branch,
         html_url = excluded.html_url, updated_at = excluded.updated_at, active = 1`,
    ),
    // Never reactivate or recreate a repo, overwrite another connection, or
    // commit after the administrator's session/role was revoked during GitHub I/O.
    connectRepoInstallationStmt: db.prepare(`UPDATE managed_selected_repo SET installation_id = ?, updated_at = ?
      WHERE repo_id = ? AND full_name = ? AND added_at = ? AND installation_id IS NULL
        AND EXISTS (SELECT 1 FROM managed_session s JOIN managed_user u ON u.id = s.user_id
          WHERE s.id = ? AND s.expires_at > ? AND u.role = 'admin')`),
    cacheRepoDefaultBranchStmt: db.prepare(`UPDATE managed_selected_repo SET cached_default_branch = ?
      WHERE repo_id = ? AND full_name = ? AND added_at = ? AND active = 1`),
    deleteRepoStmt: db.prepare(`DELETE FROM managed_selected_repo WHERE repo_id = ?`),
    deactivateRepoStmt: db.prepare(`UPDATE managed_selected_repo SET active = 0 WHERE repo_id = ? AND active = 1`),
    reactivateRepoStmt: db.prepare(`UPDATE managed_selected_repo SET active = 1 WHERE repo_id = ? AND active = 0`),
    selectReportsForRepoStmt: db.prepare(`SELECT id, filename, sha256, bundle_id AS bundleId FROM managed_report WHERE repo_id = ? ORDER BY filename ASC`),
    selectBundlesForRepoStmt: db.prepare(`SELECT id, filename FROM managed_bundle WHERE repo_id = ? ORDER BY filename ASC`),
    deleteReportsForRepoStmt: db.prepare(`DELETE FROM managed_report WHERE repo_id = ?`),
    deleteBundlesForRepoStmt: db.prepare(`DELETE FROM managed_bundle WHERE repo_id = ?`),
    deleteTriageStmt: db.prepare(`DELETE FROM managed_finding_triage WHERE finding_id IN (SELECT value FROM json_each(?))`),
    deleteTriageHistoryStmt: db.prepare(`DELETE FROM managed_finding_triage_event WHERE finding_id IN (SELECT value FROM json_each(?))`),
    deleteCommentsStmt: db.prepare(`DELETE FROM managed_finding_comment WHERE finding_id IN (SELECT value FROM json_each(?))`),
    deleteCommentHistoryStmt: db.prepare(`DELETE FROM managed_finding_comment_event WHERE finding_id IN (SELECT value FROM json_each(?))`),
    countAnnotationsStmt: db.prepare(countAnnotated('finding_id IN (SELECT value FROM json_each(?))')),
    countRepositoryAnnotationsStmt: db.prepare(countAnnotated(UNDER_PREFIX)),
    selectReposStmt: db.prepare(`SELECT ${REPO_COLUMNS} FROM managed_selected_repo WHERE active = 1 ORDER BY full_name ASC`),
    selectRepoFullNameStmt: db.prepare(`SELECT full_name AS fullName FROM managed_selected_repo WHERE repo_id = ?`),
    selectAllReposStmt: db.prepare(`SELECT ${REPO_COLUMNS} FROM managed_selected_repo ORDER BY full_name ASC`),
    insertReportStmt: db.prepare(
      `WITH candidate(id, slug) AS (VALUES (?, ?))
       INSERT INTO managed_report (id, slug, filename, content_type, byte_size, sha256, uploaded_by, uploaded_by_login, repo_id, repo_directory, repo_embedded, analyzer, visible, bundle_id, bundle_integrity, uploaded_at, data_key, storage_encrypted, confirmed_offered)
       SELECT id, CASE WHEN EXISTS (SELECT 1 FROM managed_report WHERE slug = candidate.slug) THEN id ELSE slug END,
              ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ? FROM candidate`,
    ),
    // LEFT JOINs so a report whose uploader / repo / bundle was removed (the FK
    // nulled) still lists, with null display fields.
    selectReportsStmt: db.prepare(
      `SELECT r.id AS id, r.slug AS slug, r.filename AS filename, r.content_type AS contentType,
              r.byte_size AS byteSize, r.sha256 AS sha256, COALESCE(u.login, r.uploaded_by_login) AS uploadedByLogin,
              r.repo_id AS repoId, sr.full_name AS repoFullName,
              r.repo_directory AS repoDirectory, r.repo_embedded AS repoEmbedded,
              r.analyzer AS analyzer, r.visible AS visible,
              r.bundle_id AS bundleId, b.filename AS bundleFilename, r.bundle_integrity AS bundleIntegrity,
              r.uploaded_at AS uploadedAt, r.confirmed_offered AS confirmedOffered, r.confirmed_default AS confirmedDefault
         FROM managed_report r
         LEFT JOIN managed_user u ON u.id = r.uploaded_by
         LEFT JOIN managed_selected_repo sr ON sr.repo_id = r.repo_id
         LEFT JOIN managed_bundle b ON b.id = r.bundle_id
        WHERE ${managerReads('r')}
        ORDER BY r.uploaded_at DESC, r.filename ASC`,
    ),
    findingCatalogReportsStmt: db.prepare(`SELECT id, byte_size AS byteSize, repo_id AS repoId, repo_directory AS repoDirectory
      FROM managed_report WHERE id > ? ORDER BY id LIMIT ?`),
    selectReportStmt: db.prepare(
      `SELECT id, slug, filename, content_type AS contentType, byte_size AS byteSize,
              sha256, uploaded_by AS uploadedBy, uploaded_at AS uploadedAt,
              repo_id AS repoId, repo_directory AS repoDirectory, repo_embedded AS repoEmbedded,
              analyzer AS analyzer, visible AS visible, bundle_id AS bundleId,
              confirmed_offered AS confirmedOffered, confirmed_default AS confirmedDefault
         FROM managed_report WHERE id = ?`,
    ),
    selectReportByHashStmt: db.prepare(
      `SELECT id FROM managed_report WHERE sha256 = ? AND COALESCE(analyzer, '') = COALESCE(?, '')
       ORDER BY uploaded_at, id LIMIT 1`,
    ),
    // One statement, so one database snapshot answers all: the session's user,
    // the requested reports (a JSON array of ids) they may read with their teams'
    // grants, and the enabled link reports (linkRevision).
    selectReportSnapshotStmt: db.prepare(
      `WITH ${VIEWER_SQL}, requested AS (SELECT value AS id FROM json_each(?)), report_grants AS (
         SELECT r.id AS id, MAX(tu.view_dependencies) AS dependencies, MAX(tu.view_security) AS security
           FROM managed_report r JOIN requested q ON q.id = r.id
           JOIN managed_team_repo tr ON tr.repo_id = r.repo_id AND ${REPORT_IN_TEAM_PATH_SQL}
           JOIN managed_team_user tu ON tu.team_id = tr.team_id AND tu.user_id = (SELECT uid FROM viewer)
           JOIN managed_team t ON t.id = tu.team_id AND t.hidden = 0
          GROUP BY r.id
       )
       SELECT v.uid AS uid, v.login AS login, v.name AS name, v.avatar AS avatar, v.role AS role,
              (SELECT json_group_array(json_object('id', r.id, 'filename', r.filename, 'byteSize', r.byte_size, 'sha256', r.sha256,
                        'repoDirectory', r.repo_directory, 'repoFullName', sr.full_name,
                        'dependencies', COALESCE(g.dependencies, 0), 'security', COALESCE(g.security, 0)) ORDER BY r.id)
                 FROM managed_report r JOIN requested q ON q.id = r.id
                 LEFT JOIN managed_selected_repo sr ON sr.repo_id = r.repo_id
                 LEFT JOIN report_grants g ON g.id = r.id
                WHERE v.role = 'admin' OR (v.role = 'manage' AND r.uploaded_by = v.uid)
                   OR (g.id IS NOT NULL AND (v.role = 'manage' OR r.visible = 1))) AS reports,
              ${ENABLED_LINKS_SQL} AS links
         FROM viewer v`,
    ),
    // One statement, so one database snapshot answers all: the user, whether they
    // see the team, its reports in their scopes with grants (and a hidden one they
    // may preview), its repositories, and the enabled link reports (linkRevision).
    selectTeamSnapshotStmt: db.prepare(
      `WITH ${VIEWER_SQL}
       SELECT v.uid AS uid, v.login AS login, v.name AS name, v.avatar AS avatar, v.role AS role,
              EXISTS(SELECT 1 FROM managed_team_user tu JOIN managed_team t ON t.id = tu.team_id
                      WHERE tu.user_id = v.uid AND tu.team_id = ? AND t.hidden = 0) AS member,
              (SELECT json_group_array(json_object('id', x.id, 'filename', x.filename, 'byteSize', x.byteSize, 'sha256', x.sha256,
                        'visible', x.visible, 'bundleId', x.bundleId, 'repoId', x.repoId, 'repoDirectory', x.repoDirectory, 'repoFullName', x.repoFullName,
                        'confirmedDefault', x.confirmedDefault, 'dependencies', x.dependencies, 'security', x.security) ORDER BY x.id)
                 FROM (SELECT DISTINCT r.id AS id, r.filename AS filename, r.byte_size AS byteSize, r.sha256 AS sha256, r.visible AS visible,
                              r.bundle_id AS bundleId, r.repo_id AS repoId, r.repo_directory AS repoDirectory, sr.full_name AS repoFullName,
                              r.confirmed_default AS confirmedDefault,
                              tu.view_dependencies AS dependencies, tu.view_security AS security
                         FROM managed_team_user tu
                         JOIN managed_team t ON t.id = tu.team_id AND t.hidden = 0
                         JOIN managed_team_repo tr ON tr.team_id = tu.team_id
                         JOIN managed_report r ON r.repo_id = tr.repo_id AND ${REPORT_IN_TEAM_PATH_SQL}
                         LEFT JOIN managed_selected_repo sr ON sr.repo_id = r.repo_id
                        WHERE tu.user_id = v.uid AND tu.team_id = ? AND (r.visible = 1 OR (v.role IN ('admin', 'manage') AND r.id = ?))) AS x) AS reports,
              (SELECT json_group_array(json_object('repoId', tr.repo_id, 'github', sr.full_name, 'path', tr.path) ORDER BY tr.repo_id, tr.path)
                 FROM managed_team_repo tr JOIN managed_selected_repo sr ON sr.repo_id = tr.repo_id
                WHERE tr.team_id = ?) AS repositories,
              ${ENABLED_LINKS_SQL} AS links
         FROM viewer v`,
    ),
    reportFilenamesWithBundleHashStmt: db.prepare(`SELECT DISTINCT filename FROM managed_report WHERE bundle_id = ? AND sha256 = ?`),
    reportsForBundleStmt: db.prepare(
      `SELECT r.id AS id, r.filename AS filename, r.bundle_id AS bundleId,
              ${managerReads('r')} AS readable
         FROM managed_report r WHERE r.bundle_id = ? OR r.bundle_integrity = ?
        ORDER BY r.uploaded_at DESC, r.filename ASC, r.id ASC`,
    ),
    deleteReportStmt: db.prepare(`DELETE FROM managed_report WHERE id = ?`),
    setReportRepoStmt: db.prepare(`UPDATE managed_report SET repo_id = ?, repo_directory = ? WHERE id = ?`),
    setReportVisibleStmt: db.prepare(`UPDATE managed_report SET visible = ? WHERE id = ?`),
    setReportConfirmedDefaultStmt: db.prepare(`UPDATE managed_report SET confirmed_default = ? WHERE id = ? AND confirmed_default <> ?`),
    setReportsConfirmedOfferedStmt: db.prepare(`UPDATE managed_report SET confirmed_offered = ?
      WHERE confirmed_offered IS NULL AND id IN (SELECT value FROM json_each(?))`),
    upsertTriageStmt: db.prepare(
      `INSERT INTO managed_finding_triage (finding_id, color, triage, comment, fix, flagged, updated_by, updated_by_login, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(finding_id) DO UPDATE SET
         color = excluded.color, triage = excluded.triage, comment = excluded.comment,
         fix = excluded.fix, flagged = excluded.flagged, updated_by = excluded.updated_by,
         updated_by_login = excluded.updated_by_login, updated_at = excluded.updated_at`,
    ),
    selectTriageStateStmt: db.prepare(
      `SELECT color, triage, comment, fix, flagged FROM managed_finding_triage WHERE finding_id = ?`,
    ),
    insertTriageEventStmt: db.prepare(
      `INSERT INTO managed_finding_triage_event (finding_id, batch_id, color, triage, comment, fix, flagged, actor_id, actor_login, at, report_id, report, repo)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?,
         (SELECT filename FROM managed_report WHERE id = ?),
         (SELECT p.full_name FROM managed_report r JOIN managed_selected_repo p ON p.repo_id = r.repo_id WHERE r.id = ?))`,
    ),
    // With a retention limit set: keep the newest N events of a finding.
    trimTriageEventsStmt: db.prepare(
      `DELETE FROM managed_finding_triage_event
        WHERE finding_id = ?
          AND seq NOT IN (SELECT seq FROM managed_finding_triage_event WHERE finding_id = ? ORDER BY seq DESC LIMIT ?)`,
    ),
    selectTriageHistoryStmt: db.prepare(
      `SELECT e.seq AS seq, e.finding_id AS findingId, e.batch_id AS batchId, e.color AS color, e.triage AS triage,
              e.comment AS comment, e.fix AS fix, e.flagged AS flagged,
              u.id AS actorId, COALESCE(u.login, e.actor_login) AS actorLogin, u.name AS actorName, e.at AS at
         FROM managed_finding_triage_event e
         LEFT JOIN managed_user u ON u.id = e.actor_id
        WHERE e.finding_id = ?
        ORDER BY e.seq DESC
        LIMIT ?`,
    ),
    // The ids arrive as one JSON array (json_each), so a report's worth of
    // them is one statement, not a chunked IN list. COALESCE the live login
    // over the durable snapshot, like selectReportsStmt.
    selectTriageStmt: db.prepare(
      `SELECT t.finding_id AS findingId, t.color AS color, t.triage AS triage,
              t.comment AS comment, t.fix AS fix, t.flagged AS flagged,
              COALESCE(u.login, t.updated_by_login) AS updatedByLogin, t.updated_at AS updatedAt
         FROM managed_finding_triage t
         LEFT JOIN managed_user u ON u.id = t.updated_by
        WHERE t.finding_id IN (SELECT value FROM json_each(?))
        ORDER BY t.finding_id ASC`,
    ),
    // A set of annotation keys' triage (selectTriageStmt) and comments (comments.ts
    // listComments), and a set of findings' issues (managed-issues.ts
    // listManagedIssues), which are kept by finding ID: each a JSON array of the
    // rows those read, in their order, from one snapshot.
    selectAnnotationsStmt: db.prepare(
      `WITH requested AS (SELECT value AS id FROM json_each(?)), issue_findings AS (SELECT value AS id FROM json_each(?))
       SELECT (SELECT json_group_array(json_object('findingId', t.finding_id, 'color', t.color, 'triage', t.triage, 'comment', t.comment,
                        'fix', t.fix, 'flagged', t.flagged, 'updatedByLogin', COALESCE(u.login, t.updated_by_login), 'updatedAt', t.updated_at)
                        ORDER BY t.finding_id ASC)
                 FROM managed_finding_triage t LEFT JOIN managed_user u ON u.id = t.updated_by
                WHERE t.finding_id IN (SELECT id FROM requested)) AS triage,
              (SELECT json_group_array(json_object('id', c.id, 'findingId', c.finding_id, 'body', c.body, 'authorId', c.author_id,
                        'authorLogin', COALESCE(u.login, c.author_login), 'authorName', u.name,
                        'createdAt', c.created_at, 'updatedAt', c.updated_at, 'version', c.version)
                        ORDER BY c.created_at NULLS FIRST, c.id)
                 FROM managed_finding_comment c LEFT JOIN managed_user u ON u.id = c.author_id
                WHERE c.finding_id IN (SELECT id FROM requested)) AS comments,
              (SELECT json_group_array(json_object('findingId', i.finding_id, 'repoId', i.repo_id, 'repository', i.repository, 'requestId', i.request_id,
                        'issueUrl', i.issue_url, 'autoFixUrl', i.auto_fix_url, 'autoFixCheckedAt', i.auto_fix_checked_at,
                        'duplicateOfUrl', i.duplicate_of_url, 'createdBy', i.created_by, 'createdAt', i.created_at) ORDER BY i.finding_id)
                 FROM managed_finding_issue i WHERE i.finding_id IN (SELECT id FROM issue_findings)) AS issues`,
    ),
    selectTriageFixesStmt: db.prepare(`SELECT DISTINCT fix FROM managed_finding_triage
      WHERE finding_id IN (SELECT value FROM json_each(?)) AND fix IS NOT NULL ORDER BY fix`),
    // Each finding's latest triage batch, comment versions and linked issues,
    // in one statement.
    annotationRevisionStmt: db.prepare(
      `WITH requested AS (SELECT value AS id FROM json_each(?)), issue_findings AS (SELECT value AS id FROM json_each(?))
       SELECT (SELECT json_group_array(json_object('id', t.finding_id, 'revision', (SELECT e.batch_id FROM managed_finding_triage_event e
                        WHERE e.finding_id = t.finding_id ORDER BY e.seq DESC LIMIT 1)) ORDER BY t.finding_id)
                 FROM managed_finding_triage t WHERE t.finding_id IN (SELECT id FROM requested)) AS triage,
              (SELECT json_group_array(json_object('id', c.id, 'version', c.version) ORDER BY c.id)
                 FROM managed_finding_comment c WHERE c.finding_id IN (SELECT id FROM requested)) AS comments,
              (SELECT json_group_array(json_object('findingId', i.finding_id, 'issueUrl', i.issue_url, 'autoFixUrl', i.auto_fix_url,
                        'duplicateOfUrl', i.duplicate_of_url) ORDER BY i.finding_id)
                 FROM managed_finding_issue i WHERE i.finding_id IN (SELECT id FROM issue_findings) AND i.issue_url IS NOT NULL) AS issues`,
    ),
    insertBundleStmt: db.prepare(
      `WITH candidate(id, slug) AS (VALUES (?, ?))
       INSERT INTO managed_bundle (id, slug, integrity, filename, kind, byte_size, uploaded_by, uploaded_by_login, repo_id, repo_directory, visible, uploaded_at, data_key, storage_encrypted, provenance, build_conditions)
       SELECT id, CASE WHEN EXISTS (SELECT 1 FROM managed_bundle WHERE slug = candidate.slug) THEN id ELSE slug END,
              ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ? FROM candidate`,
    ),
    // SET reads the pre-update row. Unchanged rows match nothing, so identical
    // retries do not bump the catalog revision. Conditions that rebuild the same
    // bytes describe them equally, so the first recorded ones stay.
    reuseBundleStmt: db.prepare(
      `UPDATE managed_bundle SET
         filename = CASE WHEN ${BUNDLE_RENAMED_SQL} THEN :filename ELSE filename END,
         kind = CASE WHEN ${BUNDLE_RENAMED_SQL} THEN :kind ELSE kind END,
         provenance = CASE WHEN :provenance = 'build' THEN 'build' ELSE provenance END,
         build_conditions = CASE WHEN :provenance = 'build' THEN COALESCE(build_conditions, :buildConditions) ELSE build_conditions END
       WHERE id = :id AND (${BUNDLE_RENAMED_SQL} OR (:provenance = 'build' AND (provenance IS DISTINCT FROM 'build'
         OR build_conditions IS DISTINCT FROM COALESCE(build_conditions, :buildConditions))))`,
    ),
    selectBundleByIntegrityStmt: db.prepare(`SELECT ${bundleColumns('b')} FROM managed_bundle b WHERE b.integrity = ?`),
    selectBundleStmt: db.prepare(`SELECT ${bundleColumns('b')} FROM managed_bundle b WHERE b.id = ?`),
    selectBundlesStmt: db.prepare(
      `SELECT b.id AS id, b.slug AS slug, b.integrity AS integrity, b.filename AS filename, b.kind AS kind,
              b.byte_size AS byteSize, COALESCE(u.login, b.uploaded_by_login) AS uploadedByLogin,
              b.repo_id AS repoId, b.repo_directory AS repoDirectory, b.visible, sr.full_name AS repoFullName, b.uploaded_at AS uploadedAt, b.provenance
         FROM managed_bundle b
         LEFT JOIN managed_user u ON u.id = b.uploaded_by
         LEFT JOIN managed_selected_repo sr ON sr.repo_id = b.repo_id
        WHERE ${managerReads('b')}
        ORDER BY b.uploaded_at DESC, b.filename ASC`,
    ),
    selectBundleReadableStmt: db.prepare(
      `SELECT 1 FROM managed_bundle b WHERE b.id = ? AND ${uploadedOrInScope('b')}`,
    ),
    selectReadableBundleIdsStmt: db.prepare(
      `SELECT b.id FROM managed_bundle b WHERE b.id IN (SELECT value FROM json_each(?)) AND ${uploadedOrInScope('b')}`,
    ),
    selectRepoReadableStmt: db.prepare(
      `SELECT 1 FROM managed_team_repo tr JOIN managed_team_user tu ON tu.team_id = tr.team_id
         JOIN managed_team t ON t.id = tu.team_id AND t.hidden = 0
        WHERE tr.repo_id = ? AND tu.user_id = ? LIMIT 1`,
    ),
    selectRepoPathReadableStmt: db.prepare(
      `WITH r(repo_directory) AS (VALUES (?))
        SELECT 1 FROM r JOIN managed_team_repo tr ON tr.repo_id = ? AND ${REPORT_IN_TEAM_PATH_SQL}
        JOIN managed_team_user tu ON tu.team_id = tr.team_id
        JOIN managed_team t ON t.id = tu.team_id AND t.hidden = 0
        WHERE tu.user_id = ? LIMIT 1`,
    ),
    deleteBundleStmt: db.prepare(`DELETE FROM managed_bundle WHERE id = ?`),
    setBundleRepoStmt: db.prepare(`UPDATE managed_bundle SET repo_id = ?, repo_directory = ? WHERE id = ?`),
    setBundleVisibleStmt: db.prepare(`UPDATE managed_bundle SET visible = ? WHERE id = ?`),
    // Attach a freshly-stored bundle to the reports that declared its integrity
    // but haven't been linked yet (bundle uploaded after the report).
    linkReportsToBundleStmt: db.prepare(
      `UPDATE managed_report AS r SET bundle_id = ? WHERE bundle_integrity = ? AND bundle_id IS NULL
       AND ${managerReads('r')}`,
    ),
    // OR IGNORE: a duplicate name (UNIQUE) is the "taken" signal (0 changes); the
    // uuid PK never collides.
    insertTeamStmt: db.prepare(`WITH candidate(id, slug) AS (VALUES (?, ?))
      INSERT OR IGNORE INTO managed_team (id, slug, name, created_at, updated_at)
      SELECT id, CASE WHEN EXISTS (SELECT 1 FROM managed_team WHERE slug = candidate.slug) THEN id ELSE slug END,
             ?, ?, ? FROM candidate`),
    deleteTeamStmt: db.prepare(`DELETE FROM managed_team WHERE id = ?`),
    selectTeamStmt: db.prepare(`SELECT id, slug, name, hidden, icon_github_id AS iconId, icon_login AS iconLogin FROM managed_team WHERE id = ?`),
    selectTeamByNameStmt: db.prepare(`SELECT id FROM managed_team WHERE name = ?`),
    renameTeamStmt: db.prepare(`UPDATE managed_team SET name = ?, updated_at = ? WHERE id = ?`),
    setTeamHiddenStmt: db.prepare(`UPDATE managed_team SET hidden = ?, updated_at = ? WHERE id = ?`),
    setTeamIconStmt: db.prepare(`UPDATE managed_team SET icon_github_id = ?, icon_login = ?, updated_at = ? WHERE id = ?`),
    selectUserTeamIconStmt: db.prepare(`SELECT 1 AS shown FROM managed_team_user tu JOIN managed_team t ON t.id = tu.team_id AND t.hidden = 0
      WHERE tu.user_id = ? AND t.icon_github_id = ? LIMIT 1`),
    selectTeamsStmt: db.prepare(`SELECT id, slug, name, hidden, icon_github_id AS iconId, icon_login AS iconLogin FROM managed_team ORDER BY name ASC`),
    selectTeamsForUserStmt: db.prepare(`${USER_TEAMS_SQL('?')} ORDER BY t.name ASC, t.id ASC`),
    selectUserTeamScopesStmt: db.prepare(`${USER_TEAM_SCOPES_SQL('?')} ORDER BY tr.team_id, tr.repo_id, tr.path`),
    selectUserTeamReportsStmt: db.prepare(`${USER_TEAM_REPORTS_SQL('?')} ORDER BY r.uploaded_at DESC, r.filename ASC, r.id ASC`),
    selectUserTeamBundlesStmt: db.prepare(`${USER_TEAM_BUNDLES_SQL('?')} ORDER BY b.uploaded_at DESC, b.filename ASC, b.id ASC`),
    // getFeedState's and listTeamsForUser's reads in one statement, so one
    // database snapshot answers them all; the lists are JSON arrays. With them,
    // the user's landing counts as last counted (team-progress-store.ts).
    selectUserTeamFeedStmt: db.prepare(
      `WITH viewer AS (
         SELECT u.id AS id, u.role AS role, r.catalog AS catalog, r.annotations AS annotations
           FROM managed_session s JOIN managed_user u ON u.id = s.user_id JOIN managed_change_revision r ON r.id = 1
          WHERE s.id = ? AND s.expires_at > ?
       )
       SELECT v.id AS id, v.role AS role, v.catalog AS catalog, v.annotations AS annotations,
              (SELECT p.progress FROM managed_team_progress p WHERE p.user_id = v.id) AS progress,
              (SELECT json_group_array(json_object('id', x.id, 'slug', x.slug, 'name', x.name, 'iconId', x.iconId, 'iconLogin', x.iconLogin, 'dependencyReview', x.dependencyReview,
                        'dependencies', x.dependencies, 'security', x.security) ORDER BY x.name ASC, x.id ASC)
                 FROM (${USER_TEAMS_SQL('v.id')}) AS x) AS teams,
              (SELECT json_group_array(json_object('teamId', x.teamId, 'repoId', x.repoId, 'path', x.path, 'fullName', x.fullName)
                        ORDER BY x.teamId, x.repoId, x.path)
                 FROM (${USER_TEAM_SCOPES_SQL('v.id')}) AS x) AS scopes,
              ${ENABLED_LINKS_SQL} AS links,
              (SELECT json_group_array(json_object('teamId', x.teamId, 'id', x.id, 'slug', x.slug, 'filename', x.filename, 'analyzer', x.analyzer,
                        'visible', x.visible, 'sha256', x.sha256, 'bundleId', x.bundleId, 'repoId', x.repoId, 'repoDirectory', x.repoDirectory,
                        'repoFullName', x.repoFullName, 'confirmedDefault', x.confirmedDefault, 'dependencies', x.dependencies, 'security', x.security, 'role', x.role)
                        ORDER BY x.uploaded_at DESC, x.filename ASC, x.id ASC)
                 FROM (${USER_TEAM_REPORTS_SQL('v.id')}) AS x) AS reports,
              (SELECT json_group_array(json_object('teamId', x.teamId, 'id', x.id, 'slug', x.slug, 'integrity', x.integrity, 'filename', x.filename,
                        'kind', x.kind, 'visible', x.visible, 'byteSize', x.byteSize, 'repoId', x.repoId, 'repoDirectory', x.repoDirectory,
                        'repoFullName', x.repoFullName, 'provenance', x.provenance)
                        ORDER BY x.uploaded_at DESC, x.filename ASC, x.id ASC)
                 FROM (${USER_TEAM_BUNDLES_SQL('v.id')}) AS x) AS bundles
         FROM viewer v`,
    ),
    selectUserRepoScopesStmt: db.prepare(
      `SELECT DISTINCT tr.repo_id AS repoId, NULLIF(tr.path, '') AS path
         FROM managed_team_repo tr JOIN managed_team_user tu ON tu.team_id = tr.team_id
         JOIN managed_team t ON t.id = tu.team_id AND t.hidden = 0
        WHERE tu.user_id = ?`,
    ),
    // A report is readable iff one of the user's team scopes contains it.
    selectReportReadableStmt: db.prepare(`SELECT 1 FROM managed_report r WHERE r.id = ? AND ${inUserTeamScope('?', 'r')}`),
    selectReportViewStmt: db.prepare(
      `SELECT r.uploaded_by AS uploadedBy, r.visible AS visible, ${inUserTeamScope('?', 'r')} AS readable,
              r.repo_id AS repoId, r.repo_directory AS repoDirectory
         FROM managed_report r WHERE r.id = ?`,
    ),
    selectBundleSecurityStmt: db.prepare(`SELECT 1 FROM managed_bundle b WHERE b.id = ? AND ${bundleAdvisories('?')}`),
    // One statement, so one database snapshot answers all: the user (view sessions
    // included), the bundle (NULL for none), whether a team scope of theirs holds
    // it, and where the flag asks, whether a team (any, where NULL) shows its advisories.
    selectBundleAccessStmt: db.prepare(
      `WITH ${VIEWER_SQL}
       SELECT v.uid AS uid, v.role AS role, ${bundleColumns('b')},
              ${inUserTeamScope('v.uid', 'b')} AS granted, (? = 1 AND ${bundleAdvisories('v.uid')}) AS security
         FROM viewer v LEFT JOIN managed_bundle b ON b.id = ?`,
    ),
    // The viewer's effective visibility permissions for a report: OR'd (MAX over
    // 0/1) across memberships whose repository path contains the report. NULLs
    // (no such membership) read as 0 = no permission.
    selectReportPermsStmt: db.prepare(
      `SELECT MAX(tu.view_dependencies) AS dependencies, MAX(tu.view_security) AS security
         FROM managed_report r
         JOIN managed_team_repo tr ON tr.repo_id = r.repo_id AND ${REPORT_IN_TEAM_PATH_SQL}
         JOIN managed_team_user tu ON tu.team_id = tr.team_id AND tu.user_id = ?
         JOIN managed_team t ON t.id = tu.team_id AND t.hidden = 0
        WHERE r.id = ?`,
    ),
    selectUserOptionsStmt: db.prepare(`SELECT id, login, name, role FROM managed_user ORDER BY login ASC`),
    selectTeamReposStmt: db.prepare(
      `SELECT tr.team_id AS teamId, tr.repo_id AS repoId, sr.full_name AS fullName, NULLIF(tr.path, '') AS path
         FROM managed_team_repo tr JOIN managed_selected_repo sr ON sr.repo_id = tr.repo_id
        ORDER BY sr.full_name ASC, tr.path ASC`,
    ),
    selectTeamMembersStmt: db.prepare(
      `SELECT tu.team_id AS teamId, tu.user_id AS userId, u.login AS login,
              tu.view_dependencies AS viewDependencies, tu.view_security AS viewSecurity
         FROM managed_team_user tu JOIN managed_user u ON u.id = tu.user_id
        ORDER BY u.login ASC`,
    ),
    upsertTeamRepoStmt: db.prepare(
      `INSERT OR IGNORE INTO managed_team_repo (team_id, repo_id, path)
       SELECT ?, ?, ? WHERE NOT EXISTS (SELECT 1 FROM managed_team_repo WHERE team_id = ? AND repo_id = ? AND path = '')`,
    ),
    deleteTeamRepoStmt: db.prepare(`DELETE FROM managed_team_repo WHERE team_id = ? AND repo_id = ?`),
    deleteTeamRepoPathStmt: db.prepare(`DELETE FROM managed_team_repo WHERE team_id = ? AND repo_id = ? AND path = ?`),
    upsertTeamMemberStmt: db.prepare(
      `INSERT INTO managed_team_user (team_id, user_id, view_dependencies, view_security) VALUES (?, ?, ?, ?)
       ON CONFLICT(team_id, user_id) DO UPDATE SET
         view_dependencies = excluded.view_dependencies, view_security = excluded.view_security`,
    ),
    deleteTeamMemberStmt: db.prepare(`DELETE FROM managed_team_user WHERE team_id = ? AND user_id = ?`),
  }
}

type RepoRow = {
  repoId: number; fullName: string; priv: number; installId: number | null
  branch: string; cachedDefaultBranch: string | null; htmlUrl: string; addedBy: string | null; addedAt: number; active: number
}

// Split out to keep createManagedMethods within the per-function line budget.
function selectedRepoMethods(stmts: ReturnType<typeof prepareStatements>) {
  const { upsertRepoStmt, deleteRepoStmt, deactivateRepoStmt, reactivateRepoStmt, selectReposStmt, selectAllReposStmt,
    selectReportsForRepoStmt, selectBundlesForRepoStmt, deleteReportsForRepoStmt, deleteBundlesForRepoStmt } = stmts
  const readRepo = (r: RepoRow): SelectedRepo => ({
    repoId: r.repoId, fullName: r.fullName, private: r.priv === 1,
    installationId: r.installId, defaultBranch: r.branch, cachedDefaultBranch: r.cachedDefaultBranch, htmlUrl: r.htmlUrl,
    addedBy: r.addedBy, addedAt: r.addedAt,
  })
  const readManagedRepo = (r: RepoRow): ManagedRepo => ({ ...readRepo(r), active: r.active === 1 })
  return {
    async selectRepo(repo: SelectedRepoInput, now: number): Promise<void> {
      await upsertRepoStmt.run(
        repo.repoId, repo.fullName, repo.private ? 1 : 0, repo.installationId,
        repo.defaultBranch, repo.htmlUrl, repo.addedBy, now, now,
      )
    },
    async cacheRepoDefaultBranch(repo: SelectedRepo, branch: string | null): Promise<boolean> {
      return anyChanged(await stmts.cacheRepoDefaultBranchStmt.run(branch, repo.repoId, repo.fullName, repo.addedAt))
    },
    async deselectRepo(repoId: number): Promise<boolean> {
      return anyChanged(await deleteRepoStmt.run(repoId))
    },
    async connectRepoInstallation(repo: SelectedRepo, installationId: number, sessionId: string, now: number): Promise<boolean> {
      return anyChanged(await stmts.connectRepoInstallationStmt.run(installationId, now, repo.repoId, repo.fullName, repo.addedAt, sessionId, now))
    },
    async listSelectedRepos(): Promise<SelectedRepo[]> {
      const rows = (await selectReposStmt.all()) as RepoRow[]
      return rows.map(readRepo)
    },
    async listAllRepos(): Promise<ManagedRepo[]> {
      const rows = (await selectAllReposStmt.all()) as RepoRow[]
      return rows.map(readManagedRepo)
    },
    async getRepoFullName(repoId: number): Promise<string | null> {
      return ((await stmts.selectRepoFullNameStmt.get(repoId)) as { fullName: string } | undefined)?.fullName ?? null
    },
    async deactivateRepo(repoId: number): Promise<boolean> {
      return anyChanged(await deactivateRepoStmt.run(repoId))
    },
    async reactivateRepo(repoId: number): Promise<boolean> {
      return anyChanged(await reactivateRepoStmt.run(repoId))
    },
    async deleteRepo(repoId: number): Promise<boolean> {
      return anyChanged(await deleteRepoStmt.run(repoId))
    },
    async listReportsForRepo(repoId: number): Promise<RepoReportItem[]> {
      return (await selectReportsForRepoStmt.all(repoId)) as unknown as RepoReportItem[]
    },
    async listBundlesForRepo(repoId: number): Promise<RepoDataItem[]> {
      return (await selectBundlesForRepoStmt.all(repoId)) as unknown as RepoDataItem[]
    },
    async deleteReportsForRepo(repoId: number): Promise<number> {
      return Number((await deleteReportsForRepoStmt.run(repoId)).changes)
    },
    async deleteBundlesForRepo(repoId: number): Promise<number> {
      return Number((await deleteBundlesForRepoStmt.run(repoId)).changes)
    },
  }
}

type ReportListRow = {
  id: string; slug: string; filename: string; contentType: string; byteSize: number
  sha256: string; uploadedByLogin: string | null
  repoId: number | null; repoFullName: string | null
  repoDirectory: string; repoEmbedded: number; analyzer: string | null; visible: number
  bundleId: string | null; bundleFilename: string | null; bundleIntegrity: string | null
  uploadedAt: number; confirmedOffered: number | null; confirmedDefault: number
}
type ReportRow = {
  id: string; slug: string; filename: string; contentType: string; byteSize: number
  sha256: string; uploadedBy: string | null; uploadedAt: number
  repoId: number | null; repoDirectory: string; repoEmbedded: number; analyzer: string | null; visible: number
  bundleId: string | null; confirmedOffered: number | null; confirmedDefault: number
}
const reportOpening = (row: { confirmedOffered: number | null; confirmedDefault: number }) =>
  ({ confirmedOffered: row.confirmedOffered == null ? null : row.confirmedOffered === 1, confirmedDefault: row.confirmedDefault === 1 })

// With every permission where the reader's role sees `whole` reports.
type AccessRow = Pick<ReportAccessRecord, 'id' | 'filename' | 'byteSize' | 'sha256'> & {
  repoDirectory: string; repoFullName: string | null; dependencies: number; security: number; confirmedDefault?: number
}
const accessRecord = (row: AccessRow, whole: boolean): ReportAccessRecord => ({
  id: row.id, filename: row.filename, byteSize: row.byteSize, sha256: row.sha256,
  repo: { github: row.repoFullName, directory: row.repoDirectory },
  permissions: { dependencies: whole || row.dependencies === 1, security: whole || row.security === 1 },
  ...row.confirmedDefault === 1 ? { confirmedDefault: true as const } : {},
})

// Byte storage may outlast a logout or grant change. HTTP uploads reauthorize
// inside the metadata writer transaction after their bytes have been stored;
// a scheduled build, which has no session, as its uploader (BundleUploader).
async function authorizeUpload(stmts: ReturnType<typeof prepareStatements>, by: string | BundleUploader | undefined,
  item: { uploadedBy: string | null; repoId: number | null; repoDirectory?: string }) {
  if (by === undefined) return // Trusted imports and fixtures use the raw store API.
  const user = typeof by === 'string' ? await stmts.selectOwnSessionStmt.get(by, Date.now()) as SessionRow | undefined
    : await uploaderRow(stmts, item.uploadedBy)
  if (!user) throw new ManagedMutationError(401, 'unauthenticated')
  if (user.uid !== item.uploadedBy || !roleAtLeast(user.role, 'manage')) throw new ManagedMutationError(403, 'forbidden')
  if (item.repoId === null) return
  if (!(await stmts.selectReposStmt.all() as RepoRow[]).some(repo => repo.repoId === item.repoId)) throw new ManagedMutationError(400, 'repo-not-selected')
  if (user.role !== 'admin' && !await stmts.selectRepoPathReadableStmt.get(item.repoDirectory ?? '', item.repoId, user.uid)) throw new ManagedMutationError(403, 'repo-forbidden')
}

async function uploaderRow(stmts: ReturnType<typeof prepareStatements>, uploadedBy: string | null): Promise<Pick<SessionRow, 'uid' | 'role'> | undefined> {
  if (uploadedBy === null) return undefined
  const user = await stmts.selectUserStmt.get(uploadedBy) as { id: string; role: Role } | undefined
  return user && { uid: user.id, role: user.role }
}

// Deletes every annotation, and its trail, whose key begins with `prefix`.
async function deleteAnnotationsUnder(db: ManagedSql, prefix: string): Promise<void> {
  for (const table of ANNOTATION_TABLES) await db.prepare(`DELETE FROM ${table} WHERE ${UNDER_PREFIX}`).run(prefix.length, prefix)
}

function reportMethods(stmts: ReturnType<typeof prepareStatements>, db: ManagedSql, key: StorageKey | null) {
  const { insertReportStmt, selectReportsStmt, selectReportStmt, deleteReportStmt, setReportRepoStmt, setReportVisibleStmt } = stmts
  async function getReport(id: string): Promise<ReportRecord | null> {
    const row = (await selectReportStmt.get(id)) as ReportRow | undefined
    if (row == null) return null
    return { ...row, repoEmbedded: row.repoEmbedded === 1, visible: row.visible === 1, ...reportOpening(row) }
  }
  // Whether a report sits in no repository: only then are annotations kept under its own scope.
  const unfiled = async (id: string): Promise<boolean> => (await getReport(id))?.repoId === null
  async function getReportByHash(sha256: string, analyzer: string | null): Promise<ReportRecord | null> {
    const row = await stmts.selectReportByHashStmt.get(sha256, analyzer) as { id: string } | undefined
    return row ? getReport(row.id) : null
  }
  async function insertReport(report: ReportRecordInput, now: number): Promise<void> {
    await validateStorageUpload(db, key, 'report', report.id, report.dataKey)
    await insertReportStmt.run(
      report.id, preferredSlug(report.id), report.filename, report.contentType, report.byteSize,
      report.sha256, report.uploadedBy, report.uploadedByLogin ?? null, report.repoId,
      report.repoDirectory ?? '', report.repoEmbedded ? 1 : 0, report.analyzer ?? null, report.visible ? 1 : 0, report.bundleId ?? null,
      report.bundleIntegrity ?? null, now, report.dataKey ?? null, report.dataKey ? 1 : 0,
      report.confirmedOffered == null ? null : report.confirmedOffered ? 1 : 0,
    )
  }
  return {
    insertReport,
    getReport,
    resolveReportUpload: getReport,
    getReportByHash,
    async insertOrReuseReport(report: ReportRecordInput, now: number, sessionId?: string): Promise<ReportRecord> {
      await authorizeUpload(stmts, sessionId, report)
      // The driver holds its writer lock for this whole operation. Checking
      // again here closes the race between the HTTP lookup and blob upload.
      const existing = await getReportByHash(report.sha256, report.analyzer ?? null)
      if (existing) return existing
      await insertReport(report, now)
      return (await getReport(report.id))!
    },
    async listReports(userId?: string): Promise<AdminReport[]> {
      const rows = (await selectReportsStmt.all(...asManager(userId))) as ReportListRow[]
      return rows.map(r => ({ ...r, repoEmbedded: r.repoEmbedded === 1, visible: r.visible === 1, ...reportOpening(r) }))
    },
    async listFindingCatalogReports(after: string, limit: number): Promise<Pick<ReportRecord, 'id' | 'byteSize' | 'repoId' | 'repoDirectory'>[]> {
      const rows = await stmts.findingCatalogReportsStmt.all(after, limit) as { id: string; byteSize: number; repoId: number | string | null; repoDirectory: string }[]
      return rows.map(row => ({ ...row, repoId: row.repoId == null ? null : Number(row.repoId) }))
    },
    async getTeamReportAccessSnapshot(sessionId: string, now: number, teamId: string, reportId: string | null = null): Promise<TeamReportAccessSnapshot | null> {
      const session = await stmts.selectTeamSnapshotStmt.get(sessionId, now, teamId, teamId, reportId, teamId) as
        SessionRow & { member: unknown; reports: unknown; repositories: unknown; links: unknown } | undefined
      if (!session) return null
      const user = storedUser(session)
      if (user.role === 'none' || !session.member) return { user, teamId: null, reports: [], repositories: [] }
      const whole = roleAtLeast(user.role, 'manage')
      const rows = jsonRows<CatalogReportRow & { id: string; byteSize: number; visible: number }>(session.reports)
      // Only privileged callers can receive a hidden row from this query. Give
      // that individual preview its own capacity; published report selections
      // still use the complete workspace for cross-report classification.
      const hidden = rows.find(row => row.id === reportId && row.visible === 0)
      const selected = hidden ? [hidden] : rows
      const repositories = jsonRows<TeamReportAccessSnapshot['repositories'][number]>(session.repositories)
      const links = linkRevisionOf(jsonRows(session.links))
      return { user, teamId, reportId, hiddenReportId: hidden?.id ?? null, repositories, linkRevision: links,
        reports: selected.map(row => accessRecord(row, whole)),
        catalogKeys: Object.fromEntries(selected.map(row => [row.id, reportCatalogKey(row, user.role, links)])) }
    },
    async getReportAccessSnapshot(sessionId: string, now: number, ids: readonly string[]): Promise<ReportAccessSnapshot | null> {
      const session = await stmts.selectReportSnapshotStmt.get(sessionId, now, JSON.stringify([...new Set(ids)])) as
        SessionRow & { reports: unknown; links: unknown } | undefined
      if (!session) return null
      const user = storedUser(session)
      if (user.role === 'none' || ids.length === 0) return { user, reports: [] }
      const whole = roleAtLeast(user.role, 'manage')
      const reports = jsonRows<AccessRow>(session.reports).map(row => accessRecord(row, whole))
      return { user, linkRevision: linkRevisionOf(jsonRows(session.links)), reports }
    },
    async listReportFilenamesWithBundleHash(bundleId: string, sha256: string): Promise<string[]> {
      const rows = (await stmts.reportFilenamesWithBundleHashStmt.all(bundleId, sha256)) as { filename: string }[]
      return rows.map(row => row.filename)
    },
    async listReportsForBundle(bundleId: string, integrity: string, userId?: string): Promise<BundleReportItem[]> {
      const rows = await stmts.reportsForBundleStmt.all(...asManager(userId), bundleId, integrity) as
        (Omit<BundleReportItem, 'readable'> & { readable: unknown })[]
      return rows.map(row => ({ id: row.id, filename: row.filename, bundleId: row.bundleId, readable: Boolean(row.readable) }))
    },
    async deleteReport(id: string): Promise<boolean> {
      // What was written on a report in no repository is reachable through it alone.
      if (await unfiled(id)) await deleteAnnotationsUnder(db, `${unassignedScope(id)}:`)
      return anyChanged(await deleteReportStmt.run(id))
    },
    async setReportRepo(id: string, repoId: number | null, repoDirectory = ''): Promise<boolean> {
      const directory = repoId == null ? '' : repoDirectory
      // A report placed in a repository brings what was written on it while it
      // had none. Where that place already has a finding's triage, its own stays.
      // A report moved between places leaves annotations where they were written.
      const from = `${unassignedScope(id)}:`, to = repoId == null ? from : `${locationScope(repoId, directory)}:`
      if (to !== from && await unfiled(id)) {
        const scoped = [from.length, from]
        const moved = [to, from.length + 1, ...scoped]
        await db.prepare(`INSERT INTO managed_finding_triage (finding_id, color, triage, comment, fix, flagged, updated_by, updated_by_login, updated_at)
          SELECT CAST(? AS TEXT) || substr(finding_id, CAST(? AS INTEGER)), color, triage, comment, fix, flagged, updated_by, updated_by_login, updated_at
          FROM managed_finding_triage WHERE ${UNDER_PREFIX} ON CONFLICT(finding_id) DO NOTHING`).run(...moved)
        await db.prepare(`DELETE FROM managed_finding_triage WHERE ${UNDER_PREFIX}`).run(...scoped)
        for (const table of ANNOTATION_TABLES.slice(1)) {
          await db.prepare(`UPDATE ${table} SET finding_id = CAST(? AS TEXT) || substr(finding_id, CAST(? AS INTEGER))
            WHERE ${UNDER_PREFIX}`).run(...moved)
        }
      }
      return anyChanged(await setReportRepoStmt.run(repoId, directory, id))
    },
    async setReportVisible(id: string, visible: boolean): Promise<boolean> {
      return anyChanged(await setReportVisibleStmt.run(visible ? 1 : 0, id))
    },
    async setReportConfirmedDefault(id: string, on: boolean): Promise<boolean> {
      return anyChanged(await stmts.setReportConfirmedDefaultStmt.run(on ? 1 : 0, id, on ? 1 : 0))
    },
    async setReportsConfirmedOffered(read: readonly { id: string; offered: boolean }[]): Promise<void> {
      for (const offered of [true, false]) {
        const ids = read.filter(entry => entry.offered === offered).map(entry => entry.id)
        if (ids.length > 0) await stmts.setReportsConfirmedOfferedStmt.run(offered ? 1 : 0, JSON.stringify(ids))
      }
    },
  }
}

type TriageDbRow = {
  findingId: string; color: string | null; triage: string | null
  comment: string | null; fix: string | null; flagged: number | null
  updatedByLogin: string | null; updatedAt: number
}
const triageRow = (r: TriageDbRow): TriageRow => ({ ...r, flagged: r.flagged == null ? null : r.flagged === 1 })
type TriageStateDbRow = { color: string | null; triage: string | null; comment: string | null; fix: string | null; flagged: number | null }
// An entry as its row stores it. `flagged: false` is a real value (the
// explicit un-flag tombstone), so it is 0 here and only null/absent maps to NULL.
function triageState(entry: TriageEntryPatch | null): TriageStateDbRow {
  const e = entry ?? {}
  return { color: e.color ?? null, triage: e.triage ?? null, comment: e.comment ?? null,
    fix: e.fix ?? null, flagged: e.flagged == null ? null : (e.flagged ? 1 : 0) }
}
const sameTriageState = (a: TriageStateDbRow, b: TriageStateDbRow) =>
  a.color === b.color && a.triage === b.triage && a.comment === b.comment && a.fix === b.fix && a.flagged === b.flagged
type TriageEventDbRow = TriageStateDbRow & {
  seq: number; findingId: string; batchId: string; actorId: string | null; actorLogin: string | null; actorName: string | null; at: number
}

// A cleared entry is a stamped tombstone, so readers learn it was cleared rather
// than never set. A write equal to the current row is skipped, trail included.
// `historyLimit` > 0 keeps only that many events per finding; 0 keeps everything.
function triageMethods(stmts: ReturnType<typeof prepareStatements>, historyLimit: number, db: ManagedSql) {
  const { upsertTriageStmt, selectTriageStmt, selectTriageStateStmt, insertTriageEventStmt, trimTriageEventsStmt, selectTriageHistoryStmt,
    deleteTriageStmt, deleteTriageHistoryStmt, deleteCommentsStmt, deleteCommentHistoryStmt, countAnnotationsStmt, countRepositoryAnnotationsStmt } = stmts
  async function writeEntry(findingId: string, entry: TriageEntryPatch | null, batchId: string, updatedBy: string | null, updatedByLogin: string | null, now: number, reportId: string | null = null): Promise<void> {
    const next = triageState(entry)
    const cur = (await selectTriageStateStmt.get(findingId)) as TriageStateDbRow | undefined
    if (cur != null && sameTriageState(cur, next)) return
    await upsertTriageStmt.run(findingId, next.color, next.triage, next.comment, next.fix, next.flagged, updatedBy, updatedByLogin, now)
    await insertTriageEventStmt.run(findingId, batchId, next.color, next.triage, next.comment, next.fix, next.flagged, updatedBy, updatedByLogin, now, reportId, reportId, reportId)
    if (historyLimit > 0) await trimTriageEventsStmt.run(findingId, findingId, historyLimit)
  }
  async function getRepositoryTriageCount(repoId: number): Promise<number> {
    const prefix = repositoryPrefix(repoId), under = [prefix.length, prefix]
    return ((await countRepositoryAnnotationsStmt.get(...under, ...under, ...under)) as { total: number }).total
  }
  return {
    async getAnnotationRevision(keys: readonly string[], findingIds: readonly string[]): Promise<string> {
      if (keys.length === 0 && findingIds.length === 0) return '[]'
      // Batch UUIDs survive history trimming and distinguish same-timestamp
      // writes, even if SQLite reuses a sequence after an annotation purge.
      const row = await stmts.annotationRevisionStmt.get(JSON.stringify(keys), JSON.stringify(findingIds)) as { triage: unknown; comments: unknown; issues: unknown }
      return JSON.stringify([jsonRows(row.triage), jsonRows(row.comments), jsonRows(row.issues)])
    },
    async deleteTriage(findingIds: readonly string[]): Promise<number> {
      if (findingIds.length === 0) return 0
      const ids = JSON.stringify(findingIds)
      const { total: deleted } = (await countAnnotationsStmt.get(ids, ids, ids)) as { total: number }
      await deleteTriageStmt.run(ids)
      await deleteTriageHistoryStmt.run(ids)
      await deleteCommentsStmt.run(ids)
      await deleteCommentHistoryStmt.run(ids)
      return deleted
    },
    async deleteRepositoryTriage(repoId: number): Promise<number> {
      const deleted = await getRepositoryTriageCount(repoId)
      await deleteAnnotationsUnder(db, repositoryPrefix(repoId))
      return deleted
    },
    getRepositoryTriageCount,
    async listTriageHistory(findingId: string, limit: number): Promise<TriageEventRow[]> {
      const rows = (await selectTriageHistoryStmt.all(findingId, limit)) as TriageEventDbRow[]
      return rows.map(r => ({ ...r, flagged: r.flagged == null ? null : r.flagged === 1 }))
    },
    async listTriageFixes(findingIds: readonly string[]): Promise<string[]> {
      if (findingIds.length === 0) return []
      return ((await stmts.selectTriageFixesStmt.all(JSON.stringify(findingIds))) as { fix: string }[]).map(row => row.fix)
    },
    async listTriage(findingIds: readonly string[]): Promise<TriageRow[]> {
      if (findingIds.length === 0) return []
      return ((await selectTriageStmt.all(JSON.stringify(findingIds))) as TriageDbRow[]).map(triageRow)
    },
    async setTriage(findingId: string, entry: TriageEntryPatch | null, updatedBy: string | null, updatedByLogin: string | null, now: number): Promise<void> {
      // A single write is its own batch. The row and its event go together.
      await writeEntry(findingId, entry, randomUUID(), updatedBy, updatedByLogin, now)
    },
    async setTriageEntries(entries: readonly (readonly [string, TriageEntryPatch | null])[], updatedBy: string | null, updatedByLogin: string | null, now: number, reportId?: string): Promise<void> {
      // One transaction, so a batch is never half-applied by a mid-loop error
      // (and costs one fsync under synchronous = FULL, not one per row); one
      // batch id groups its rows in the trail.
      const batchId = randomUUID()
      if (new Set(entries.map(([id]) => id)).size !== entries.length) {
        // Preserve the ordered history of callers that supply repeated IDs.
        for (const [id, entry] of entries) await writeEntry(id, entry, batchId, updatedBy, updatedByLogin, now, reportId)
        return
      }
      const current = new Map((await selectTriageStmt.all(JSON.stringify(entries.map(([id]) => id))) as TriageDbRow[])
        .map(row => [row.findingId, row]))
      const changed = entries.flatMap(([id, entry]) => {
        const next = triageState(entry), previous = current.get(id)
        if (previous && sameTriageState(previous, next)) return []
        return [[id, next.color, next.triage, next.comment, next.fix, next.flagged]]
      })
      // Bound SQL parameters while keeping the entire batch/history atomic.
      for (let offset = 0; offset < changed.length; offset += 200) {
        const rows = changed.slice(offset, offset + 200), values = rows.flat()
        const input = `WITH changes(finding_id, color, triage, comment, fix, flagged, ordinal) AS
          (VALUES ${rows.map((_, index) => `(?, ?, ?, ?, ?, CAST(? AS INTEGER), ${index})`).join(',')})`
        await db.prepare(`${input}
          INSERT INTO managed_finding_triage (finding_id, color, triage, comment, fix, flagged, updated_by, updated_by_login, updated_at)
          SELECT finding_id, color, triage, comment, fix, flagged, ?, ?, CAST(? AS BIGINT) FROM changes WHERE TRUE
          ON CONFLICT(finding_id) DO UPDATE SET color = excluded.color, triage = excluded.triage,
            comment = excluded.comment, fix = excluded.fix, flagged = excluded.flagged, updated_by = excluded.updated_by,
            updated_by_login = excluded.updated_by_login, updated_at = excluded.updated_at`).run(...values, updatedBy, updatedByLogin, now)
        await db.prepare(`${input}
          INSERT INTO managed_finding_triage_event (finding_id, batch_id, color, triage, comment, fix, flagged, actor_id, actor_login, at, report_id, report, repo)
          SELECT c.finding_id, ?, c.color, c.triage, c.comment, c.fix, c.flagged, ?, ?, CAST(? AS BIGINT), ?, r.filename, p.full_name
          FROM changes c LEFT JOIN managed_report r ON r.id = ? LEFT JOIN managed_selected_repo p ON p.repo_id = r.repo_id ORDER BY c.ordinal`)
          .run(...values, batchId, updatedBy, updatedByLogin, now, reportId ?? null, reportId ?? null)
        if (historyLimit > 0) {
          await db.prepare(`DELETE FROM managed_finding_triage_event WHERE seq IN (
          SELECT seq FROM (SELECT seq, ROW_NUMBER() OVER (PARTITION BY finding_id ORDER BY seq DESC) AS position
            FROM managed_finding_triage_event WHERE finding_id IN (SELECT value FROM json_each(?))) ranked WHERE position > ?)`)
          .run(JSON.stringify(rows.map(row => row[0])), historyLimit)
        }
      }
    },
  }
}

type BundleRow = {
  visible: number
  id: string; slug: string; integrity: string; filename: string; kind: string | null; byteSize: number
  uploadedBy: string | null; repoId: number | null; repoDirectory: string; uploadedAt: number; provenance: BundleProvenance | null
  buildConditions: string | null
}
type BundleListRow = {
  visible: number
  id: string; slug: string; integrity: string; filename: string; kind: string | null; byteSize: number
  uploadedByLogin: string | null; repoId: number | null; repoFullName: string | null; repoDirectory: string; uploadedAt: number
  provenance: BundleProvenance | null
}

function mapBundle(r: BundleRow): ManagedBundle {
  return {
    id: r.id, slug: r.slug, integrity: r.integrity, filename: r.filename, kind: r.kind,
    byteSize: r.byteSize, uploadedBy: r.uploadedBy, repoId: r.repoId, repoDirectory: r.repoDirectory, uploadedAt: r.uploadedAt, visible: r.visible === 1,
    provenance: r.provenance, buildConditions: r.buildConditions == null ? null : JSON.parse(r.buildConditions) as BundleBuildConditions,
  }
}

function bundleMethods(stmts: ReturnType<typeof prepareStatements>, db: ManagedSql, key: StorageKey | null) {
  const {
    insertBundleStmt, selectBundleByIntegrityStmt, selectBundleStmt,
    selectBundlesStmt, deleteBundleStmt, setBundleRepoStmt, linkReportsToBundleStmt, selectBundleReadableStmt, selectRepoReadableStmt, selectRepoPathReadableStmt,
  } = stmts
  async function getBundleByIntegrity(integrity: string): Promise<ManagedBundle | null> {
    const row = (await selectBundleByIntegrityStmt.get(integrity)) as BundleRow | undefined
    return row == null ? null : mapBundle(row)
  }
  return {
    async insertBundle(bundle: BundleInput, now: number, by?: string | BundleUploader): Promise<void> {
      await authorizeUpload(stmts, by, bundle)
      await validateStorageUpload(db, key, 'bundle', bundle.id, bundle.dataKey)
      await insertBundleStmt.run(
        bundle.id, preferredSlug(bundle.id), bundle.integrity, bundle.filename, bundle.kind,
        bundle.byteSize, bundle.uploadedBy, bundle.uploadedByLogin ?? null, bundle.repoId, bundle.repoId == null ? '' : bundle.repoDirectory ?? '', bundle.visible === false ? 0 : 1, now, bundle.dataKey ?? null, bundle.dataKey ? 1 : 0,
        bundle.provenance ?? null, bundle.buildConditions == null ? null : JSON.stringify(bundle.buildConditions),
      )
    },
    async reuseBundle(id: string, { provenance, filename, kind, rename, buildConditions }: BundleReuse): Promise<boolean> {
      return anyChanged(await stmts.reuseBundleStmt.run({ id, provenance, filename, kind, rename: rename ? 1 : 0,
        buildConditions: buildConditions == null ? null : JSON.stringify(buildConditions) }))
    },
    getBundleByIntegrity,
    // The distinct method name selects a writer-locked reconciliation scope.
    resolveBundleUpload: getBundleByIntegrity,
    async getBundle(id: string): Promise<ManagedBundle | null> {
      const row = (await selectBundleStmt.get(id)) as BundleRow | undefined
      return row == null ? null : mapBundle(row)
    },
    async getBundleAccessSnapshot(sessionId: string, now: number, id: string, advisoriesTeamId?: string | null) {
      const team = advisoriesTeamId ?? null
      const row = await stmts.selectBundleAccessStmt.get(sessionId, now, advisoriesTeamId === undefined ? 0 : 1, team, team, id) as
        { uid: string; role: Role; granted: unknown; security: unknown } & (BundleRow | { id: null }) | undefined
      if (!row) return null
      const denied = { bundle: null, canReadAdvisories: false }
      if (!roleAtLeast(row.role, 'view') || row.id === null) return denied
      const manager = roleAtLeast(row.role, 'manage')
      if (!manager && row.visible !== 1) return denied
      // Admins read every bundle, managers their own uploads too.
      if (row.role !== 'admin' && !(row.granted || (manager && row.uploadedBy === row.uid))) return denied
      return { bundle: mapBundle(row), canReadAdvisories: manager || Boolean(row.security) }
    },
    async listBundles(userId?: string): Promise<AdminBundle[]> {
      const rows = (await selectBundlesStmt.all(...asManager(userId))) as BundleListRow[]
      return rows.map((r) => ({
        id: r.id, slug: r.slug, integrity: r.integrity, filename: r.filename, kind: r.kind, byteSize: r.byteSize,
        uploadedByLogin: r.uploadedByLogin, repoId: r.repoId, repoFullName: r.repoFullName, repoDirectory: r.repoDirectory, visible: r.visible === 1,
        uploadedAt: r.uploadedAt, provenance: r.provenance,
      }))
    },
    async userCanReadBundle(userId: string, id: string): Promise<boolean> {
      return (await selectBundleReadableStmt.get(id, userId, userId)) != null
    },
    async listReadableBundleIds(userId: string, ids: readonly string[]): Promise<string[]> {
      if (ids.length === 0) return []
      const rows = await stmts.selectReadableBundleIdsStmt.all(JSON.stringify([...new Set(ids)]), userId, userId) as { id: string }[]
      return rows.map(row => row.id)
    },
    async userCanReadRepo(userId: string, repoId: number): Promise<boolean> {
      return (await selectRepoReadableStmt.get(repoId, userId)) != null
    },
    async userCanReadRepoPath(userId: string, repoId: number, directory: string): Promise<boolean> {
      return (await selectRepoPathReadableStmt.get(directory, repoId, userId)) != null
    },
    async deleteBundle(id: string): Promise<boolean> {
      return anyChanged(await deleteBundleStmt.run(id))
    },
    async setBundleVisible(id: string, visible: boolean): Promise<boolean> {
      return anyChanged(await stmts.setBundleVisibleStmt.run(visible ? 1 : 0, id))
    },
    async setBundleRepo(id: string, repoId: number | null, directory?: string): Promise<boolean> {
      return anyChanged(await setBundleRepoStmt.run(repoId, repoId == null ? '' : directory ?? '', id))
    },
    async linkReportsToBundle(integrity: string, bundleId: string, userId?: string): Promise<void> {
      await linkReportsToBundleStmt.run(bundleId, integrity, ...asManager(userId))
    },
  }
}

type TeamRow = { id: string; slug: string; name: string; hidden: number; iconId: number | null; iconLogin: string | null }
type TeamRepoRow = { teamId: string; repoId: number; fullName: string; path: string | null }
type TeamMemberRow = { teamId: string; userId: string; login: string; viewDependencies: number; viewSecurity: number }

// listTeams reads the three tables in full and groups in JS (3 queries, not N+1),
// fine for the handful of teams a managed workspace has.
function teamMethods(stmts: ReturnType<typeof prepareStatements>, db: ManagedSql) {
  const {
    insertTeamStmt, selectTeamByNameStmt, renameTeamStmt, setTeamHiddenStmt, setTeamIconStmt, selectUserTeamIconStmt, deleteTeamStmt, selectTeamStmt,
    selectUserRepoScopesStmt, selectTeamsStmt, selectTeamsForUserStmt, selectUserTeamReportsStmt, selectUserTeamBundlesStmt, selectReportReadableStmt,
    selectReportPermsStmt, selectUserOptionsStmt, selectTeamReposStmt, selectTeamMembersStmt,
    upsertTeamRepoStmt, deleteTeamRepoStmt, deleteTeamRepoPathStmt, upsertTeamMemberStmt, deleteTeamMemberStmt,
  } = stmts
  return {
    async createTeam(id: string, name: string, now: number): Promise<boolean> {
      return anyChanged(await insertTeamStmt.run(id, preferredSlug(id), name, now, now))
    },
    async renameTeam(id: string, name: string, now: number): Promise<'ok' | 'name-taken' | 'not-found'> {
      // The operation transaction serializes the existence/name checks and rename.
      if ((await selectTeamStmt.get(id)) == null) return 'not-found'
      const clash = (await selectTeamByNameStmt.get(name)) as { id: string } | undefined
      if (clash != null && clash.id !== id) return 'name-taken'
      await renameTeamStmt.run(name, now, id)
      return 'ok'
    },
    async deleteTeam(id: string): Promise<boolean> {
      return anyChanged(await deleteTeamStmt.run(id))
    },
    async setTeamHidden(id: string, hidden: boolean, now: number): Promise<boolean> {
      return anyChanged(await setTeamHiddenStmt.run(hidden ? 1 : 0, now, id))
    },
    async setTeamIcon(id: string, icon: TeamIcon | null, now: number): Promise<boolean> {
      return anyChanged(await setTeamIconStmt.run(icon?.id ?? null, icon?.login ?? null, now, id))
    },
    async userCanReadTeamIcon(userId: string, githubId: number): Promise<boolean> {
      return (await selectUserTeamIconStmt.get(userId, githubId)) != null
    },
    async getTeam(id: string): Promise<{ id: string; slug: string; name: string; hidden: boolean; icon?: TeamIcon } | null> {
      const row = (await selectTeamStmt.get(id)) as TeamRow | undefined
      return row == null ? null : { id: row.id, slug: row.slug, name: row.name, hidden: row.hidden === 1, ...teamIcon(row) }
    },
    async listUserOptions(): Promise<UserOption[]> {
      return ((await selectUserOptionsStmt.all()) as UserOption[]).map((u) => ({ id: u.id, login: u.login, name: u.name, role: u.role }))
    },
    async listRepoScopesForUser(userId: string): Promise<{ repoId: number; path: string | null }[]> {
      return (await selectUserRepoScopesStmt.all(userId)) as { repoId: number; path: string | null }[]
    },
    async listTeamsForUser(userId: string): Promise<UserTeam[]> {
      return userTeams(await selectTeamsForUserStmt.all(userId) as UserTeamRows['teams'], await stmts.selectUserTeamScopesStmt.all(userId) as UserTeamRows['scopes'],
        await linkRevision(db), await selectUserTeamReportsStmt.all(userId) as UserTeamRows['reports'], await selectUserTeamBundlesStmt.all(userId) as UserTeamRows['bundles'])
    },
    async getFeedState(sessionId: string, now: number) {
      const row = await db.prepare(`SELECT u.id, u.role, r.catalog, r.annotations FROM managed_session s
        JOIN managed_user u ON u.id = s.user_id JOIN managed_change_revision r ON r.id = 1
        WHERE s.id = ? AND s.expires_at > ?`).get(sessionId, now) as { id: string; role: Role; catalog: number; annotations: number } | undefined
      return row ? { user: { id: row.id, role: row.role }, catalog: row.catalog, annotations: row.annotations } : null
    },
    async getUserTeamFeedSnapshot(sessionId: string, now: number) {
      // Never touch last-seen timestamps or include other users' memberships.
      const row = await stmts.selectUserTeamFeedStmt.get(sessionId, now) as {
        id: string; role: Role; catalog: number; annotations: number; progress: string | null; teams: unknown; scopes: unknown; links: unknown; reports: unknown; bundles: unknown
      } | undefined
      if (!row) return null
      const teams = row.role === 'none' ? [] : userTeams(jsonRows(row.teams), jsonRows(row.scopes), linkRevisionOf(jsonRows(row.links)), jsonRows(row.reports), jsonRows(row.bundles))
      return { user: { id: row.id, role: row.role }, catalog: row.catalog, teams, revision: teamCatalogRevision(teams), progress: row.progress ?? null }
    },
    async userCanReadReport(userId: string, reportId: string): Promise<boolean> {
      return (await selectReportReadableStmt.get(reportId, userId)) != null
    },
    async getReportView(userId: string, reportId: string) {
      const row = await stmts.selectReportViewStmt.get(userId, reportId) as { uploadedBy: string | null; visible: number; readable: unknown; repoId: number | string | null; repoDirectory: string } | undefined
      return row ? { uploadedBy: row.uploadedBy, visible: row.visible === 1, readable: Boolean(row.readable),
        repoId: row.repoId == null ? null : Number(row.repoId), repoDirectory: row.repoDirectory } : null
    },
    async userCanReadBundleAdvisories(userId: string, bundleId: string, teamId: string | null): Promise<boolean> {
      return (await stmts.selectBundleSecurityStmt.get(bundleId, userId, teamId, teamId)) != null
    },
    async reportPermissionsFor(userId: string, reportId: string): Promise<TeamUserPermissions> {
      const row = (await selectReportPermsStmt.get(userId, reportId)) as { dependencies: number | null; security: number | null } | undefined
      return { dependencies: row?.dependencies === 1, security: row?.security === 1 }
    },
    async listTeams(): Promise<AdminTeam[]> {
      const teams = (await selectTeamsStmt.all()) as TeamRow[]
      const reposByTeam = Map.groupBy((await selectTeamReposStmt.all()) as TeamRepoRow[], r => r.teamId)
      const membersByTeam = Map.groupBy((await selectTeamMembersStmt.all()) as TeamMemberRow[], m => m.teamId)
      return teams.map((t) => ({
        id: t.id, slug: t.slug, name: t.name,
        hidden: t.hidden === 1,
        ...teamIcon(t),
        repos: (reposByTeam.get(t.id) ?? []).map(r => ({ repoId: r.repoId, fullName: r.fullName, path: r.path })),
        members: (membersByTeam.get(t.id) ?? []).map(m => ({ userId: m.userId, login: m.login,
          dependencies: m.viewDependencies === 1, security: m.viewSecurity === 1 })),
      }))
    },
    async setTeamRepo(teamId: string, repoId: number, path: string | null): Promise<void> {
      // A whole-repository grant supersedes all its path grants atomically.
      // Adding a redundant path to an existing whole-repo grant is a no-op.
      if (path == null || path === '') await deleteTeamRepoStmt.run(teamId, repoId)
      await upsertTeamRepoStmt.run(teamId, repoId, path ?? '', teamId, repoId)
    },
    async removeTeamRepo(teamId: string, repoId: number, path?: string | null): Promise<boolean> {
      const result = path === undefined ? (await deleteTeamRepoStmt.run(teamId, repoId)) : (await deleteTeamRepoPathStmt.run(teamId, repoId, path ?? ''))
      return anyChanged(result)
    },
    async setTeamMember(teamId: string, userId: string, perms: TeamUserPermissions): Promise<void> {
      await upsertTeamMemberStmt.run(teamId, userId, perms.dependencies ? 1 : 0, perms.security ? 1 : 0)
    },
    async removeTeamMember(teamId: string, userId: string): Promise<boolean> {
      return anyChanged(await deleteTeamMemberStmt.run(teamId, userId))
    },
  }
}

// `triageHistoryLimit`: events kept per finding in the triage trail; 0 (the
// default) keeps everything. See ManagedConfig.
export interface ManagedDbOptions {
  storageEncryptionKey?: StorageKey | null
  triageHistoryLimit?: number
}

export function createManagedMethods(db: ManagedSql, options: ManagedDbOptions = {}): ManagedDb {
  const key = options.storageEncryptionKey ?? null
  const comments = commentMethods(db)
  const activity = activityMethods(db)
  const stmts = prepareStatements(db)
  const reports = reportMethods(stmts, db, key)
  const triage = triageMethods(stmts, options.triageHistoryLimit ?? 0, db)
  const {
    upsertUserStmt, selectLinkedStmt, selectUserIdStmt, promoteInitialAdminStmt, selectGithubIdStmt, insertSessionStmt, selectOwnSessionStmt, selectUsersStmt,
    selectUserStmt, touchOwnSessionStmt, touchUserSeenStmt, updateRoleStmt, updateTokensStmt, ensureUploadKeyStmt, deleteSessionStmt, deleteExpiredStmt,
    selectViewSessionStmt, deleteOtherViewsStmt, insertViewSessionStmt, deleteDemotedViewsStmt,
  } = stmts

  // Claimed at every automatic reap: prepared once.
  const claimLeaseStmt = db.prepare(`INSERT INTO managed_maintenance_lease (id, owner, expires_at) VALUES (?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET owner = excluded.owner, expires_at = excluded.expires_at
    WHERE managed_maintenance_lease.expires_at <= ? RETURNING id`)
  const finishLeaseStmt = db.prepare('UPDATE managed_maintenance_lease SET expires_at = ? WHERE owner = ?')

  const methods: Omit<ManagedDb, keyof ManagementStore | keyof ManagementCatalogStore> = {
    ...storageMethods(db, key),
    ...linkReportMethods(db, key),
    ...repositoryAliasMethods(db),
    ...scanScheduleMethods(db),
    ...teamNpmScopeMethods(db),
    ...githubLinkMethods(db),
    ...dependencyReviewMethods(db),
    ...repositoryDependencyReviewMethods(db),
    ...bundleBuildLeaseMethods(db),
    ...upstreamCacheMethods(db),
    ...teamAppSummaryMethods(db),
    ...teamProgressMethods(db),
    async claimMaintenanceLease(owner, now, until, migration = false) {
      return !!await claimLeaseStmt.get(migration ? 2 : 1, owner, until, now)
    },
    async finishMaintenanceLease(owner, until) {
      await finishLeaseStmt.run(until, owner)
    },
    async upsertUser(user, now, initialAdminGithubId = null) {
      if (await selectLinkedStmt.get(user.githubUserId)) return null
      // New row → a fresh id; ON CONFLICT(github_user_id) keeps an existing
      // user's id (DO UPDATE leaves it untouched), so re-read to return it.
      await upsertUserStmt.run(randomUUID(), user.githubUserId, user.login, user.name, user.name, user.avatarUrl, now, now)
      const row = (await selectUserIdStmt.get(user.githubUserId)) as { id: string; role: Role }
      // Avoid the population check unless this login matches the configured
      // identity and still needs approval. NOT EXISTS stops at any other user.
      if (initialAdminGithubId != null && Number.isSafeInteger(initialAdminGithubId) && initialAdminGithubId > 0
        && user.githubUserId === initialAdminGithubId && row.role === 'none') {
        await promoteInitialAdminStmt.run(row.id, row.id)
      }
      return row.id
    },
    async createSession(session, now) {
      await insertSessionStmt.run(session.id, session.userId, session.csrfToken, now, session.expiresAt)
      await touchUserSeenStmt.run(now, session.userId, now)
    },
    async sessionWithUser(id, now) {
      const row = (await touchOwnSessionStmt.get(now, now, id, now, id, id, id, id)) as SessionRow | undefined
      return row == null ? null : ownSession(row)
    },
    async getSessionWithUser(id, now) {
      const row = (await selectOwnSessionStmt.get(id, now)) as SessionRow | undefined
      return row == null ? null : ownSession(row)
    },
    async createViewSession(view, now) {
      if (!anyChanged(await insertViewSessionStmt.run(view.id, view.csrfToken, now, view.userId, view.viewerSessionId, now))) return false
      await deleteOtherViewsStmt.run(view.viewerSessionId, view.id)
      return true
    },
    async viewSessionWithUser(id, viewerSessionId, now) {
      const row = (await selectViewSessionStmt.get(id, viewerSessionId, now, now)) as ViewSessionRow | undefined
      if (row == null) return null
      await touchUserSeenStmt.run(now, row.viewerId, now)
      return viewSession(row)
    },
    async getViewSessionWithUser(id, viewerSessionId, now) {
      const row = (await selectViewSessionStmt.get(id, viewerSessionId, now, now)) as ViewSessionRow | undefined
      return row == null ? null : viewSession(row)
    },
    async ensureSessionUploadKey(id, candidate) {
      const row = (await ensureUploadKeyStmt.get(candidate, id)) as { uploadKey: string } | undefined
      return row?.uploadKey ?? null
    },
    async deleteSession(id) {
      await deleteSessionStmt.run(id)
    },
    async deleteExpiredSessions(now) {
      return Number((await deleteExpiredStmt.run(now)).changes)
    },
    async listUsers() {
      const rows = (await selectUsersStmt.all()) as UserRow[]
      return rows.map((r) => ({ id: r.id, login: r.login, name: r.name, role: r.role, createdAt: r.created, lastSeenAt: r.lastSeen, lastActivityAt: r.lastActivity }))
    },
    async getUser(id) {
      const row = (await selectUserStmt.get(id)) as StoredUser | undefined
      return row == null ? null : { id: row.id, login: row.login, name: row.name, avatarUrl: row.avatarUrl, role: row.role }
    },
    async setUserRole(id, role) {
      if (role !== 'admin') await deleteDemotedViewsStmt.run(id)
      return anyChanged(await updateRoleStmt.run(role, Date.now(), id))
    },
    async setUserTokens(id, tokens) {
      const state = await storageState(db, key)
      const value = state ? encodeStorageTokens(key!, id, tokens.accessToken, tokens.refreshToken) : { access: tokens.accessToken, refresh: tokens.refreshToken }
      await updateTokensStmt.run(value.access, value.refresh, tokens.expiresAt, state ? 1 : 0, Date.now(), id)
    },
    async getUserTokens(id) {
      // The tokens and the storage encryption state they were kept under, in
      // one read: a user missing reads as no tokens, no encryption row as none.
      const read = (await stmts.selectTokensStateStmt.get(id)) as StoredTokens & Parameters<typeof storageStateOf>[0] & { userId: string | null; stateId: number | null }
      const state = storageStateOf(read.stateId == null ? undefined : read, key)
      if (read.userId == null || read.access == null) return null
      if (read.encrypted && !state) throw new Error('Encrypted tokens without storage encryption state')
      if (!read.encrypted && state?.complete) throw new Error('Unexpected plaintext GitHub tokens')
      const value = read.encrypted ? decodeStorageTokens(key!, id, read) : read
      return { accessToken: value.access!, refreshToken: value.refresh, expiresAt: read.exp }
    },
    async getUserGithubId(id) {
      const row = (await selectGithubIdStmt.get(id)) as { githubId: number } | undefined
      return row?.githubId ?? null
    },
    ...githubMetadataMethods(db),
    ...githubCommitMethods(db),
    ...managedIssueMethods(db),
    ...selectedRepoMethods(stmts),
    ...activity,
    ...comments,
    async getAnnotations(keys, findingIds) {
      // listTriage, listComments and listManagedIssues in one statement.
      const row = await stmts.selectAnnotationsStmt.get(JSON.stringify(keys), JSON.stringify(findingIds)) as { triage: unknown; comments: unknown; issues: unknown }
      return { triage: keys.length > 0 ? jsonRows<TriageDbRow>(row.triage).map(triageRow) : [], comments: keys.length > 0 ? jsonRows<Awaited<ReturnType<CommentStore['listComments']>>[number]>(row.comments) : [],
        issues: jsonRows<ManagedIssue>(row.issues) }
    },
    async applyManagedIssueFixes(sessionId, snapshot, updates) {
      // Recheck access inside the same write transaction as the derived field.
      const current = await methods.getTeamReportAccessSnapshot(sessionId, Date.now(), snapshot.teamId!, snapshot.reportId)
      if (!current?.teamId || JSON.stringify(current) !== JSON.stringify(snapshot)) return false
      for (const update of updates) await methods.setManagedIssueTracking(update.findingId, update.issueUrl, update.previous, update.next, update.checkedAt)
      return true
    },
    ...workspaceShareMethods(db),
    ...reports,
    ...triage,
    ...importTriageMethods({ getReport: reports.getReport, ...triage, ...comments }),
    ...bundleMethods(stmts, db, key),
    ...teamMethods(stmts, db),
    async close() {
      await db.close()
    },
  }
  return { ...methods, ...managementMethods(methods), ...managementCatalogMethods(methods) }
}
