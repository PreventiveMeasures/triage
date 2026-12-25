// Team content is filtered as one workspace, with separate report envelopes.
// Bounded snapshots retain filtered content and visibility for repeated reads.
import { mergeLinkGroups } from './link-reports.ts'
import { Buffer } from 'node:buffer'
import { createHash } from 'node:crypto'
import { setImmediate } from 'node:timers/promises'
import { backfillFindingIds, reportEntries, stampSecurityGroups } from '@preventive/report'
import { managedFindingSourcePaths, readManagedReport } from '../common/managed/report-content.ts'
import { filterReportData, projectFinding } from '../common/managed/report-filter.ts'
import { revalidationLinks, securityLinks } from '../common/security-links.js'
import { advisoryLinks } from '../common/advisory-links.js'
import { treeDependencyDirectory } from '../client/dependency-paths.js'
import { liteWorkspace } from '../common/managed/finding-detail.js'
import { type FindingRow, managedTeamView } from '../common/managed/team-app.js'
import { teamReportPacker, unpackTeamReport } from '../common/managed/finding-values.js'
import type { BlobStore } from './blob-store.ts'
import type { ManagedDb, TeamReportAccessSnapshot } from './db.ts'
import { type TeamAnnotationKeys, annotationKey, teamAnnotationKeys, teamReportScope, teamScopes, unscoped, workspaceTriage } from './annotation-scope.ts'
import type { TeamWorkspaceSummary } from './team-app.ts'
import { type ReportVisibility, type Visibility, type WorkspaceBuild, keptVisibility, keptWorkspace, retainVisibility, retainWorkspace, storeWorkspace, storedBody, storedOpening } from './team-workspace-cache.ts'
import { plainObject } from './npm-manifest.ts'
import { triageWireEntry } from './triage-response.ts'
import { visibleManagedIssues } from './managed-issues.ts'
import { MAX_REPORT_QUERY_BYTES, MAX_REPORT_QUERY_COUNT } from './report-query.ts'
import { ourRepoSlugs, withoutStrayRepos } from '../common/finding-repo.js'

type Finding = Record<string, unknown>
// `confirmedDefault` where a manager switched the report to open on Confirmed;
// `opensAsApp` where it opens as an App view on its own (common/managed/team-app.js).
type TeamReport = { id: string; filename: string; data: unknown; repo: { github: string | null; directory: string }; confirmedDefault?: true; opensAsApp?: true }
export type TeamResponsePart = 'reports' | 'lite' | 'trees'
export const teamResponsePart = (route: string, url: URL): TeamResponsePart =>
  route === 'trees' ? 'trees' : url.searchParams.get('lite') === '1' ? 'lite' : 'reports'
// Sizes are bounded together before any read and each report is held parsed
// till the build ends, so more at once costs only the raw bytes in flight.
const WORKSPACE_READS_AT_ONCE = 64
export class TeamReportsError extends Error {
  status: number
  constructor(status: number, error: string) { super(error); this.status = status }
}
export function teamSnapshotKey(snapshot: TeamReportAccessSnapshot): string {
  return JSON.stringify([snapshot.user.id, snapshot.user.role, snapshot.teamId, snapshot.hiddenReportId ?? null, snapshot.reports, snapshot.repositories, snapshot.linkRevision])
}
// Everything the build reads and nothing of who asked (role and grants show in
// the snapshot's reports and permissions), so members whose snapshots agree share one.
function workspaceKey(snapshot: TeamReportAccessSnapshot): string {
  return JSON.stringify([snapshot.teamId, snapshot.hiddenReportId ?? null, snapshot.reports, snapshot.repositories, snapshot.linkRevision])
}
export async function teamSnapshot(db: ManagedDb, sessionId: string, teamId: string, reportId: string | null = null): Promise<TeamReportAccessSnapshot> {
  const snapshot = await db.getTeamReportAccessSnapshot(sessionId, Date.now(), teamId, reportId)
  if (!snapshot) throw new TeamReportsError(401, 'unauthenticated')
  if (!snapshot.teamId) throw new TeamReportsError(404, 'no-team')
  if (reportId !== null && !snapshot.reports.some(report => report.id === reportId)) throw new TeamReportsError(404, 'no-report')
  return snapshot
}
export async function recheckTeam(db: ManagedDb, sessionId: string, snapshot: TeamReportAccessSnapshot): Promise<void> {
  if (teamSnapshotKey(await teamSnapshot(db, sessionId, snapshot.teamId!, snapshot.reportId)) !== teamSnapshotKey(snapshot)) throw new TeamReportsError(404, 'workspace-changed')
}
function groupsOf(data: unknown): Finding[][] {
  return (reportEntries(data) ?? []).map(entry => (Array.isArray(entry) ? entry : [entry]).filter(
    (finding): finding is Finding => finding !== null && typeof finding === 'object' && !Array.isArray(finding),
  ))
}
// A links document counts by its links, every other report by its findings.
function hasContent(data: unknown): boolean {
  const links = linksOf(data)
  if (links) return links.length > 0
  return (reportEntries(data) ?? []).some(entry => !Array.isArray(entry) || entry.length > 0)
}
function linksOf(data: unknown): string[][] | null {
  const record = data as { source?: string; links?: string[][] }
  if (record?.source !== 'links' || !Array.isArray(record.links)) return null
  if (!record.links.every(ids => Array.isArray(ids) && ids.every(id => typeof id === 'string'))) throw new TeamReportsError(422, 'unreadable-links')
  return record.links
}
// A report's file tree goes apart, asked for by its graph or Files alone; in its
// place `treeFiles` and `treeDependencies`, which classifies findings as the tree
// would (client/dependency-paths.js).
type ReportTree = { id: string; tree: Finding }
function takeTree(report: TeamReport): ReportTree | null {
  const tree = (report.data as { tree?: unknown } | null)?.tree
  if (!tree || typeof tree !== 'object' || Array.isArray(tree)) return null
  const { tree: _tree, ...data } = report.data as Finding
  const named = treeDependencyDirectory(tree)
  report.data = { ...data, treeFiles: Object.keys(tree).length, ...(named ? { treeDependencies: named } : {}) }
  return { id: report.id, tree: tree as Finding }
}
// No team view reads `treeHash`, so JSON leaves it out.
async function encodeTrees(trees: readonly ReportTree[]): Promise<Buffer> {
  const parts: Buffer[] = []
  for (const { id, tree } of trees) {
    await setImmediate()
    for (const entry of Object.values(tree)) if (plainObject(entry) && entry['treeHash'] !== undefined) entry['treeHash'] = undefined
    parts.push(Buffer.from(`${parts.length > 0 ? ',' : '{"trees":{'}${JSON.stringify(id)}:${JSON.stringify(tree)}`))
  }
  return Buffer.concat([...parts, Buffer.from(parts.length > 0 ? '}}' : '{"trees":{}}')])
}
async function readWorkspaceReports(store: BlobStore, snapshot: TeamReportAccessSnapshot): Promise<TeamReport[]> {
  const reports: TeamReport[] = []
  let inputBytes = 0, next = 0
  // Bound both remote reads and raw buffers, retaining stable report order for
  // the cross-report classification that follows. Finish workers on failure.
  const results = await Promise.allSettled(Array.from({ length: Math.min(WORKSPACE_READS_AT_ONCE, snapshot.reports.length) }, async () => {
    while (next < snapshot.reports.length) {
      const index = next++
      const access = snapshot.reports[index]!

      const bytes = await store.get(access.id)
      if (!bytes) throw new TeamReportsError(503, 'unavailable')
      inputBytes += bytes.length
      if (inputBytes > MAX_REPORT_QUERY_BYTES) throw new TeamReportsError(413, 'batch-too-large')
      const parsed = readManagedReport(bytes.toString('utf8'), access.filename)
      if (!parsed.data) throw new TeamReportsError(422, 'unreadable-report')
      // Backfill before filtering so links, annotations and the client agree on
      // IDs even when hiding a component would change the original row shape.
      await backfillFindingIds(groupsOf(parsed.data).flat())
      reports[index] = { id: access.id, filename: access.filename, data: parsed.data, repo: access.repo, ...access.confirmedDefault ? { confirmedDefault: true as const } : {} }
    }
  }))
  for (const result of results) if (result.status === 'rejected') throw result.reason
  return reports
}
async function openTeamWorkspace(db: ManagedDb, store: BlobStore, snapshot: TeamReportAccessSnapshot) {
  if (snapshot.reports.length > MAX_REPORT_QUERY_COUNT || snapshot.reports.reduce((n, r) => n + r.byteSize, 0) > MAX_REPORT_QUERY_BYTES) throw new TeamReportsError(413, 'batch-too-large')
  const reports = await readWorkspaceReports(store, snapshot)
  // A finding's `repo` none of the team's (common/finding-repo.js
  // isStrayRepo) is removed before anything reads it.
  const oursOf = (index: number) => ourRepoSlugs([...snapshot.repositories.map(repo => repo.github), snapshot.reports[index]!.repo.github])
  // Findings on one advisory on one repository and directory are linked as
  // the deduplication reports link them (common/advisory-links.js), each where
  // the reader will see it.
  const globalLinks = [...snapshot.linkRevision ? await db.getEnabledLinkGroups(snapshot.linkRevision) : [],
    ...advisoryLinks(reports.map((report, index) => ({ data: withoutStrayRepos(report.data, oursOf(index)), repo: report.repo })))]
  const groups = reports.flatMap(report => groupsOf(report.data).map(group => group.map(f => projectFinding(f, report.data as Finding)!)))
  // Unknown IDs can connect known findings. App findings link to the inputs
  // they revalidated in other reports, as the App view counts them.
  stampSecurityGroups(groups, { linkedIds: securityLinks([
    ...globalLinks, ...reports.flatMap(report => linksOf(report.data) ?? []), ...revalidationLinks(groups.flat()),
  ]).linkedIds })
  const securityIds = new Set(groups.flat().filter(f => f['isSecurity'] === true).map(f => String(f['id'])))
  const allIds = new Set<string>(), visible: Visibility['reports'] = new Map()
  for (let i = 0; i < reports.length; i++) {
    const access = snapshot.reports[i]!, report = reports[i]!
    report.data = filterReportData(report.data, access.permissions, access.repo, securityIds, oursOf(i))
    if (report.data && typeof report.data === 'object' && ('think' in report.data || 'reportRepo' in report.data)) {
      const { think: _think, reportRepo: _reportRepo, ...data } = report.data as Finding
      report.data = data
    }
    const ids = new Set<string>()
    for (const finding of groupsOf(report.data).flat()) {
      // Preserve linked security classification for the UI lens, including a
      // linked component that a dependency permission will hide from the UI.
      finding['isSecurity'] = securityIds.has(String(finding['id']))
      // Nothing a team view reads, nor an export (@preventive/report
      // write-md-finding.js) writes.
      delete finding['treeHash']
      delete finding['_idBasis']
      delete finding['think']
      delete finding['reportRepo']
      if (typeof finding['id'] === 'string') { ids.add(finding['id']); allIds.add(finding['id']) }
    }
    visible.set(report.id, { ids, sourcePaths: managedFindingSourcePaths(groupsOf(report.data).flat()) })
  }
  for (const report of reports) {
    const links = linksOf(report.data)
    // Hidden previews are independently authorized; preserve a hidden links
    // document even though its referenced findings are outside this response.
    if (links && !snapshot.hiddenReportId) report.data = { source: 'links', findings: [], links: links.map(ids => [...new Set(ids.filter(id => allIds.has(id)))]).filter(ids => ids.length >= 2) }
  }
  const trees = reports.map(takeTree).filter(tree => tree !== null)
  const links = mergeLinkGroups(globalLinks, allIds)
  // Rows read once for both the catalog entry and the board's copy
  // (common/managed/finding-detail.js).
  const view = managedTeamView(Object.assign(reports.map(({ filename, data, confirmedDefault }) => ({ filename, data, confirmedDefault })), { links }))
  // As the reader's own grants leave each report, which they would open alone.
  view.opensAsApp.forEach((opens, index) => { if (opens) reports[index]!.opensAsApp = true })
  const board = liteWorkspace(reports, links, view)
  const lite = await encodeReports(board.reports, links, 0, { folded: board.folded, lens: board.lens })
  const restricted = snapshot.reports.some(report => !report.permissions.dependencies || !report.permissions.security)
  // Its App classification, the reports a restricted reader finds nothing
  // in, which its catalog leaves out, how many findings each shows, and
  // each one's own `type` where it names one.
  const summary: TeamWorkspaceSummary = { app: view.app, empty: restricted ? reports.filter(report => !hasContent(report.data)).map(report => report.id) : [],
    findings: Object.fromEntries(reports.map(report => [report.id, visible.get(report.id)?.ids.size ?? 0])),
    types: Object.fromEntries(reports.flatMap(report => {
      const type = (report.data as { type?: unknown } | null)?.type
      return typeof type === 'string' ? [[report.id, type]] : []
    })) }
  const kept: Visibility = { reports: visible, rows: view.findingRows() }
  retainVisibility(db, workspaceKey(snapshot), kept)
  retainWorkspace(db, workspaceKey(snapshot), { lite, summary })
  return { lite, summary, visible: kept, reports, links, trees }
}
function buildTeamWorkspace(db: ManagedDb, store: BlobStore, snapshot: TeamReportAccessSnapshot): WorkspaceBuild {
  const opening = openTeamWorkspace(db, store, snapshot)
  const bodies = (async () => {
    const { lite, summary, reports, links, trees: taken } = await opening
    const trees = await encodeTrees(taken)
    // Bounded together, as when the trees were sent with their reports.
    const encoded = { reports: await encodeReports(reports, links, trees.length), trees }
    retainWorkspace(db, workspaceKey(snapshot), { lite, summary, ...encoded })
    return encoded
  })()
  // Those who ask for the opening alone learn nothing of the bodies' failure.
  bodies.catch(() => {})
  return { opening, bodies }
}
// `spent` bytes are already counted against the bound. Repeated values and
// field names go once each in `values` and `keys` (common/managed/finding-values.js).
// Other requests are served between reports: a team's board and its annotations
// before the whole reports encoded behind them.
async function encodeReports(reports: readonly TeamReport[], links: readonly string[][], spent: number,
  { folded = false, lens = null }: { folded?: false | 'rows' | 'app'; lens?: unknown } = {}): Promise<Buffer> {
  let outputBytes = spent + 14
  const parts = [Buffer.from('{"reports":[')]
  const packer = teamReportPacker<TeamReport>()
  for (const report of reports) { await setImmediate(); packer.count(report) }
  const packed = packer.pools()
  for (const [index, report] of reports.entries()) {
    await setImmediate()
    const bytes = Buffer.from(JSON.stringify(packer.pack(report)))
    outputBytes += bytes.length + 1
    if (outputBytes > MAX_REPORT_QUERY_BYTES) throw new TeamReportsError(413, 'batch-too-large')
    if (index) parts.push(Buffer.from(','))
    parts.push(bytes)
  }
  const tail = JSON.stringify({ ...links.length > 0 ? { links } : {}, ...folded ? { folded, lens } : {}, ...packed.values ? { values: packed.values } : {}, ...packed.keys ? { keys: packed.keys } : {} })
  const suffix = Buffer.from(tail === '{}' ? ']}' : `],${tail.slice(1)}`)
  if (outputBytes + suffix.length > MAX_REPORT_QUERY_BYTES) throw new TeamReportsError(413, 'batch-too-large')
  parts.push(suffix)
  return Buffer.concat(parts)
}
const pendingWorkspaces = new WeakMap<ManagedDb, Map<string, WorkspaceBuild>>()
// One build at a time of each workspace, shared till its bodies are encoded.
function teamWorkspace(db: ManagedDb, store: BlobStore, snapshot: TeamReportAccessSnapshot): WorkspaceBuild {
  let pending = pendingWorkspaces.get(db)
  if (!pending) { pending = new Map(); pendingWorkspaces.set(db, pending) }
  const key = workspaceKey(snapshot)
  const existing = pending.get(key)
  if (existing) return existing
  const build = buildTeamWorkspace(db, store, snapshot), forget = () => { pending.delete(key) }
  pending.set(key, build)
  // A failed one is gone before those waiting on it could ask again.
  build.opening.catch(forget)
  build.bodies.then(forget, forget)
  storeWorkspace(db, key, snapshot.reports, build)
  return build
}
// A part of the workspace: as this instance holds it in memory, else as another stored it, else
// from its build, asked at once where one is under way.
async function workspacePart<T>(db: ManagedDb, store: BlobStore, snapshot: TeamReportAccessSnapshot, held: (key: string) => T | undefined,
  stored: (key: string) => Promise<T | null>, built: (build: WorkspaceBuild) => Promise<T>): Promise<T> {
  const key = workspaceKey(snapshot)
  const kept = held(key)
  if (kept !== undefined) return kept
  if (!pendingWorkspaces.get(db)?.has(key)) {
    // One built here while storage was asked is held by now.
    const found = await stored(key) ?? held(key)
    if (found !== undefined) return found
  }
  return built(teamWorkspace(db, store, snapshot))
}
// Treat the encoded body as immutable and recheck access before sending it.
// Warm HTTP reads need neither a parsed copy nor another serialization pass.
export function loadTeamReportsResponse(db: ManagedDb, store: BlobStore, snapshot: TeamReportAccessSnapshot,
  part: TeamResponsePart = 'reports'): Promise<Buffer> {
  return workspacePart(db, store, snapshot, key => keptWorkspace(db, key)?.[part], key => storedBody(db, key, snapshot.reports, part),
    async build => part === 'lite' ? (await build.opening).lite : (await build.bodies)[part])
}
export function loadTeamSummary(db: ManagedDb, store: BlobStore, snapshot: TeamReportAccessSnapshot): Promise<TeamWorkspaceSummary> {
  return workspacePart(db, store, snapshot, key => keptWorkspace(db, key)?.summary, async key => (await storedOpening(db, key, snapshot.reports))?.summary ?? null,
    // Classifying many teams, one's bodies are encoded before another is read.
    async build => { await build.bodies; return (await build.opening).summary })
}
export async function loadTeamReports(db: ManagedDb, store: BlobStore, snapshot: TeamReportAccessSnapshot): Promise<TeamReport[]> {
  // Object consumers get their own copy, including when sharing a cold load.
  const body = JSON.parse((await loadTeamReportsResponse(db, store, snapshot)).toString('utf8')) as { reports: TeamReport[]; values?: unknown; keys?: unknown }
  return body.reports.map(report => unpackTeamReport(report, body)!)
}
function teamVisibility(db: ManagedDb, store: BlobStore, snapshot: TeamReportAccessSnapshot): Promise<Visibility> {
  // A large snapshot may deliberately remain uncached, or be evicted by
  // another request. Authorization uses this load's result in either case.
  return workspacePart(db, store, snapshot, key => keptVisibility(db, key), async key => (await storedOpening(db, key, snapshot.reports))?.visible ?? null,
    async build => (await build.opening).visible)
}
// The findings `reports` show, each once.
const findingIdsOf = (reports: Visibility['reports']) => new Set([...reports.values()].flatMap(report => [...report.ids]))
export async function teamWorkspaceFindingIds(db: ManagedDb, store: BlobStore, snapshot: TeamReportAccessSnapshot): Promise<Set<string>> {
  return findingIdsOf((await teamVisibility(db, store, snapshot)).reports)
}
// Those, and its rows as its findings view merges them, each of the IDs of
// the findings its triage speaks for (common/managed/team-app.js).
export async function teamWorkspaceRows(db: ManagedDb, store: BlobStore, snapshot: TeamReportAccessSnapshot): Promise<{ ids: Set<string>; rows: readonly FindingRow[] }> {
  const visible = await teamVisibility(db, store, snapshot)
  return { ids: findingIdsOf(visible.reports), rows: visible.rows }
}

export async function teamWorkspaceAnnotationKeys(db: ManagedDb, store: BlobStore, snapshot: TeamReportAccessSnapshot): Promise<TeamAnnotationKeys> {
  return teamAnnotationKeys(snapshot, (await teamVisibility(db, store, snapshot)).reports)
}

// Shared by the team feed and loadTeamAnnotations, so a client holding one
// answer knows the other tells nothing new.
export async function teamAnnotationRevision(db: ManagedDb, snapshot: TeamReportAccessSnapshot, wanted: TeamAnnotationKeys): Promise<string> {
  return JSON.stringify([teamSnapshotKey(snapshot), await db.getAnnotationRevision(wanted.keys, wanted.ids)])
}

// A revision as the client is told it: a digest, telling only whether what it
// covers changed, none of the finding IDs, batches or issues it is read from.
export const annotationRevisionDigest = (revision: string): string => createHash('sha256').update(revision).digest('base64url')
export async function teamReportVisibility(db: ManagedDb, store: BlobStore, snapshot: TeamReportAccessSnapshot, reportId: string): Promise<ReportVisibility> {
  if (!snapshot.reports.some(r => r.id === reportId)) throw new TeamReportsError(404, 'no-report')
  const visible = await teamVisibility(db, store, snapshot)
  return visible.reports.get(reportId)!
}
// A workspace built, waited for or read from storage here outlives the snapshot's read, so
// access is read again after it; one kept in memory is answered with no read in between.
// `scope`: where the report's annotations are kept, as the same snapshot places it.
async function sessionReportVisibility(db: ManagedDb, store: BlobStore, sessionId: string, teamId: string, reportId: string): Promise<ReportVisibility & { scope: string | null }> {
  const snapshot = await teamSnapshot(db, sessionId, teamId, reportId)
  const scope = teamReportScope(snapshot, reportId)
  const kept = keptVisibility(db, workspaceKey(snapshot))?.reports.get(reportId)
  if (kept) return { ...kept, scope }
  const visible = await teamReportVisibility(db, store, snapshot, reportId)
  await recheckTeam(db, sessionId, snapshot)
  return { ...visible, scope }
}
export async function teamFindingIds(db: ManagedDb, store: BlobStore, sessionId: string, teamId: string, reportId: string): Promise<Set<string>> {
  return (await sessionReportVisibility(db, store, sessionId, teamId, reportId)).ids
}
// A report's shown findings with the scope their annotations are kept in.
export async function teamReportAnnotations(db: ManagedDb, store: BlobStore, sessionId: string, teamId: string, reportId: string): Promise<{ ids: Set<string>; scope: string | null }> {
  const { ids, scope } = await sessionReportVisibility(db, store, sessionId, teamId, reportId)
  return { ids, scope }
}
export async function teamSourcePaths(db: ManagedDb, store: BlobStore, sessionId: string, teamId: string, reportId: string): Promise<Set<string>> {
  return (await sessionReportVisibility(db, store, sessionId, teamId, reportId)).sourcePaths
}

// Callers revalidate access before sending. `revision` is read before the
// annotations, so a write between makes the feed's next differ and the client
// reads again, never the reverse.
export async function loadTeamAnnotations(db: ManagedDb, store: BlobStore, snapshot: TeamReportAccessSnapshot, reportId: string | null = null) {
  // Restrict annotation reads only after classifying the complete workspace:
  // links and findings in other reports can affect this report's visibility.
  if (reportId !== null && !snapshot.reports.some(r => r.id === reportId)) throw new TeamReportsError(404, 'no-report')
  const workspace = (await teamVisibility(db, store, snapshot)).reports
  const visible = reportId === null ? workspace : new Map([[reportId, workspace.get(reportId)!]])
  const wanted = teamAnnotationKeys(snapshot, visible)
  const revision = await teamAnnotationRevision(db, snapshot, teamAnnotationKeys(snapshot, workspace))
  const { triage, comments: stored, issues: savedIssues } = await db.getAnnotations(wanted.keys, wanted.ids)
  // A Fix or duplicate saved under a repository's name before GitHub renamed
  // it is the team's by its aliases, as its fixes are (handleWorkspaceFixes).
  const aliases = savedIssues.some(issue => issue.autoFixUrl || issue.duplicateOfUrl) ? await db.listRepositoryAliases() : []
  const issues = Object.fromEntries(visibleManagedIssues(savedIssues, snapshot, aliases)
    .map(issue => [issue.findingId, { url: issue.issueUrl!, autoFix: issue.autoFixUrl, duplicateOf: issue.duplicateOfUrl }]))
  const entries = Object.fromEntries(workspaceTriage(triage).map(row => [row.findingId, triageWireEntry(row)]))
  const comments = stored.map(unscoped)
  // A report's findings annotated where it sits: another place's triage of the same ID is not its own.
  const annotated = new Set([...triage.map(row => row.findingId), ...stored.map(comment => comment.findingId)])
  const scopes = teamScopes(snapshot)
  const reports = Object.fromEntries([...visible].map(([id, report]) => {
    const scope = scopes.get(id)
    return [id, [...report.ids].filter(finding => (scope !== undefined && annotated.has(annotationKey(scope, finding))) || Object.hasOwn(issues, finding))]
  }))
  return { reports, entries, comments, issues, revision: annotationRevisionDigest(revision) }
}
