import type { AdminReport, BundleReuse, ManagedBundle, ManagedDb, ManagedRepo, RepoDataItem, RepoReportItem, ReportRecord, StoredUser } from './db-methods.ts'
import { roleAtLeast } from '../common/managed/roles.ts'
import type { ManagedSql } from './sql.ts'

export class ManagedMutationError extends Error {
  status: number
  constructor(status: number, message: string) { super(message); this.status = status }
}

// The admin owning live session `sessionId`, read in the caller's transaction:
// 401 without one, 403 for any other role.
export async function sessionAdmin(db: ManagedSql, sessionId: string): Promise<{ id: string; login: string; role: string }> {
  const user = await db.prepare(`SELECT u.id, u.login, u.role FROM managed_session s JOIN managed_user u ON u.id = s.user_id
    WHERE s.id = ? AND s.expires_at > ?`).get(sessionId, Date.now()) as { id: string; login: string; role: string } | undefined
  if (!user) throw new ManagedMutationError(401, 'unauthenticated')
  if (user.role !== 'admin') throw new ManagedMutationError(403, 'forbidden')
  return user
}

export type ContentMutation = { type: 'delete' } | { type: 'repo'; repoId: number | null; directory: string } | { type: 'visibility'; visible: boolean }
// A report's alone: whether it opens on Confirmed whatever Confirmed hides,
// switched on only where its content offers it (report-opening.ts).
export type ReportMutation = ContentMutation | { type: 'opening'; confirmedDefault: boolean }
type RemovalRepo = Pick<ManagedRepo, 'repoId' | 'fullName' | 'addedAt'>
// Given, a removal also deletes the repository's annotations, provided the
// reports are still those of this snapshot (reportReferenceSnapshot).
type RemovalAnnotations = { reports: string }
export interface ManagementStore {
  mutateReport(sessionId: string, id: string, change: ReportMutation): Promise<{ report: ReportRecord; user: StoredUser }>
  mutateBundle(sessionId: string, id: string, change: ContentMutation): Promise<{ bundle: ManagedBundle; user: StoredUser }>
  // A repeated upload/build of stored bytes (see reuseBundle). Renames need the
  // access other bundle mutations need; a server build labels the row anyway.
  reuseBundleUpload(sessionId: string, id: string, reuse: Omit<BundleReuse, 'rename'>): Promise<boolean>
  removeRepository(sessionId: string, expected: RemovalRepo, annotations: RemovalAnnotations | null): Promise<{
    reports: RepoReportItem[]; bundles: RepoDataItem[]; deletedReports: number; deletedBundles: number; deletedTriage: number
  }>
}
type ManagementDb = Pick<ManagedDb, 'sessionWithUser' | 'getReport' | 'getBundle' | 'listReports' | 'listReportsForRepo'
  | 'listBundlesForRepo' | 'listAllRepos' | 'listSelectedRepos' | 'userCanReadReport' | 'userCanReadBundle' | 'userCanReadRepoPath'
  | 'deleteReport' | 'setReportRepo' | 'setReportVisible' | 'setReportConfirmedDefault' | 'deleteBundle' | 'setBundleRepo' | 'setBundleVisible' | 'reuseBundle'
  | 'deleteReportsForRepo' | 'deleteBundlesForRepo' | 'deleteRepo' | 'deleteRepositoryTriage' | 'recordActivity'>

// What a removal that deletes annotations compares: a report filed in the
// repository since the request read them brings annotations no one chose to delete.
// Ignore publication, user display names, and unrelated bundle links.
export function reportReferenceSnapshot(reports: readonly Pick<AdminReport, 'id' | 'sha256' | 'filename' | 'repoId'>[]): string {
  return JSON.stringify(reports.map(r => [r.id, r.sha256, r.filename, r.repoId]).toSorted((a, b) => String(a[0]).localeCompare(String(b[0]))))
}

// Wrapped by scopeManagedMethods: authorization, comparison, metadata changes and the removal
// audit share the writer transaction; blob reads and deletes stay outside it. Use the raw store
// here, never nested scopes.
export function managementMethods(db: ManagementDb): ManagementStore {
  async function authorize(sessionId: string, role: 'admin' | 'manage') {
    const s = await db.sessionWithUser(sessionId, Date.now())
    if (!s) throw new ManagedMutationError(401, 'unauthenticated')
    if (!roleAtLeast(s.user.role, role)) throw new ManagedMutationError(403, 'forbidden')
    return s.user
  }
  async function destination(user: { id: string; role: string }, change: ReportMutation) {
    if (change.type !== 'repo' || change.repoId === null) return
    if (!(await db.listSelectedRepos()).some(repo => repo.repoId === change.repoId)) throw new ManagedMutationError(400, 'bad-repo')
    if (user.role !== 'admin' && !await db.userCanReadRepoPath(user.id, change.repoId, change.directory)) throw new ManagedMutationError(403, 'repo-forbidden')
  }
  return {
    async mutateReport(sessionId, id, change) {
      const user = await authorize(sessionId, 'manage')
      const report = await db.getReport(id)
      if (!report || (user.role !== 'admin' && report.uploadedBy !== user.id && !await db.userCanReadReport(user.id, id))) throw new ManagedMutationError(404, 'no-report')
      if (user.role !== 'admin' && report.repoId !== null && !await db.userCanReadReport(user.id, id)) throw new ManagedMutationError(403, 'repo-forbidden')
      if (change.type === 'repo' && report.repoEmbedded) throw new ManagedMutationError(409, 'repo-in-report')
      // Off is always allowed, even of one whose content no longer offers it.
      if (change.type === 'opening' && change.confirmedDefault && report.confirmedOffered !== true) throw new ManagedMutationError(409, 'not-offered')
      if (change.type !== 'visibility') await destination(user, change)
      if (change.type === 'delete') await db.deleteReport(id)
      else if (change.type === 'visibility') await db.setReportVisible(id, change.visible)
      else if (change.type === 'opening') await db.setReportConfirmedDefault(id, change.confirmedDefault)
      else await db.setReportRepo(id, change.repoId, change.directory)
      return { report, user }
    },
    async mutateBundle(sessionId, id, change) {
      const user = await authorize(sessionId, 'manage')
      const bundle = await db.getBundle(id)
      if (!bundle || (user.role !== 'admin' && !await db.userCanReadBundle(user.id, id))) throw new ManagedMutationError(404, 'no-bundle')
      if (user.role !== 'admin' && bundle.repoId !== null && !await db.userCanReadRepoPath(user.id, bundle.repoId, bundle.repoDirectory)) throw new ManagedMutationError(403, 'repo-forbidden')
      await destination(user, change)
      if (change.type === 'delete') await db.deleteBundle(id)
      else if (change.type === 'visibility') await db.setBundleVisible(id, change.visible)
      else await db.setBundleRepo(id, change.repoId, change.directory)
      return { bundle, user }
    },
    async reuseBundleUpload(sessionId, id, reuse) {
      const user = await authorize(sessionId, 'manage')
      const bundle = await db.getBundle(id)
      if (!bundle) return false
      const rename = user.role === 'admin' || (await db.userCanReadBundle(user.id, id)
        && (bundle.repoId === null || await db.userCanReadRepoPath(user.id, bundle.repoId, bundle.repoDirectory)))
      if (!rename && reuse.provenance !== 'build') return false
      return db.reuseBundle(id, { ...reuse, rename })
    },
    async removeRepository(sessionId, expected, annotations) {
      const user = await authorize(sessionId, 'admin')
      const repo = (await db.listAllRepos()).find(r => r.repoId === expected.repoId)
      if (!repo) throw new ManagedMutationError(404, 'no-repo')
      if (repo.fullName !== expected.fullName || repo.addedAt !== expected.addedAt) throw new ManagedMutationError(409, 'repository-changed')
      if (annotations && reportReferenceSnapshot(await db.listReports()) !== annotations.reports) throw new ManagedMutationError(409, 'repository-changed')
      const reports = await db.listReportsForRepo(repo.repoId)
      const bundles = await db.listBundlesForRepo(repo.repoId)
      const deletedReports = await db.deleteReportsForRepo(repo.repoId)
      const deletedBundles = await db.deleteBundlesForRepo(repo.repoId)
      const deletedTriage = annotations ? await db.deleteRepositoryTriage(repo.repoId) : 0
      await db.deleteRepo(repo.repoId)
      await db.recordActivity({ kind: 'delete', actor: user.login, actorId: user.id, repo: repo.fullName,
        action: `removed a repository (${deletedReports} reports, ${deletedBundles} bundles, ${deletedTriage} triage entries)` }, Date.now())
      return { reports, bundles, deletedReports, deletedBundles, deletedTriage }
    },
  }
}
