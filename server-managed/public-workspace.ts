import type { IncomingMessage, ServerResponse } from 'node:http'
import { pipeline } from 'node:stream/promises'
import { Buffer } from 'node:buffer'
import type { ManagedHttpDeps } from './http.ts'
import type { ManagedBundle } from './db.ts'
import type { OpenedBlob } from './blob-store.ts'
import type { WorkspaceShareSnapshot } from './workspace-shares.ts'
import type { ManagedComment } from '../common/managed/comments.ts'
import { sendJson, sendLines, writeResponse } from './http-response.ts'
import { hashToken } from './crypto.ts'
import { TeamReportsError, loadTeamAnnotations, loadTeamReportsResponse, teamReportVisibility, teamResponsePart } from './team-reports.ts'
import { keyFinding, teamReportKeys, unscoped } from './annotation-scope.ts'
import { triageWireEntry } from './triage-response.ts'
import { MAX_PACKAGE_INVENTORY_BYTES } from './bundle-cache.ts'
import { backfillBundleSummaries, bundleSummaries } from './bundle-catalog.ts'
import { advisoriesTimeout, fetchKnownBundleAdvisories } from './bundle-advisories.ts'
import { serveTeamFeed } from './team-feed.ts'
import { type ComparedSide, PrettyError, compared, prettyRequest, prettyText } from './pretty-print.ts'
import { renameDiffOf, renameDiffRequest, renamedPairs } from './rename-diff.ts'
import { runsAsked, typeOnlyFiles } from './type-only.ts'
import { comparisonBody } from './comparison.ts'
import { sharedTeamApp, withWorkspaceSummary } from './team-app.ts'

function json(res: ServerResponse, status: number, body: unknown): void {
  sendJson(res, status, body, { 'cache-control': 'private, no-store', 'referrer-policy': 'no-referrer' })
}

// An answer's comments as a link's readers have them: their authors by login
// alone. A name is chosen to show to the app's users, and may be a linked
// account's, which a login doesn't tell of.
const unnamed = <T extends { comments: ManagedComment[] }>(answer: T): T =>
  ({ ...answer, comments: answer.comments.map(comment => ({ ...comment, authorName: null })) })

// A blob sent as the response, the link checked again first (handlePublicWorkspace).
type Stream = (stored: OpenedBlob, encoding: string | null, contentType?: string) => Promise<void>

// What `work` answers, or undefined where it fails as a PrettyError, which is
// answered as its status tells.
async function prettyOr<T>(res: ServerResponse, work: () => Promise<T>): Promise<T | undefined> {
  try { return await work() } catch (err) {
    if (err instanceof PrettyError) { json(res, err.status, { error: err.message }); return undefined }
    throw err
  }
}

// Called before ALL other routing, including OAuth, discovery, static and the
// combined server fallback. A supplied capability never inherits cookie auth.
export async function handlePublicWorkspace(req: IncomingMessage, res: ServerResponse, deps: ManagedHttpDeps, url: URL): Promise<void> {
  const token = req.headers['x-deepview-share']
  if (!deps.config.allowShare || typeof token !== 'string' || !/^[A-Za-z0-9_-]{43}$/u.test(token)) {
    json(res, 401, { error: 'invalid-share' }); return
  }
  const method = req.method ?? 'GET'
  if (method !== 'GET' && method !== 'HEAD') { json(res, 403, { error: 'share-read-only' }); return }
  const shareRoute = /^\/api\/shares\/([A-Za-z0-9_-]+)\/workspace$/u.exec(url.pathname)
  const teamRoute = /^\/api\/teams\/([^/]+)\/(shared|reports|trees|feed|annotations)$/u.exec(url.pathname)
  const reportRoute = /^\/api\/reports\/([^/]+)\/(triage|comments|sources)$/u.exec(url.pathname)
  const bundleRoute = /^\/api\/bundles\/([^/]+)\/(metadata|contents|download|advisories|pretty|rename-diff|type-only|comparison)$/u.exec(url.pathname)
  if (!shareRoute && !teamRoute && !reportRoute && !bundleRoute) { json(res, 403, { error: 'share-scope-required' }); return }
  const tokenHash = hashToken(token)
  const snapshot = await deps.db.getWorkspaceShare(tokenHash)
  if (!snapshot) { json(res, 401, { error: 'invalid-share' }); return }
  const recheck = async () => {
    const current = deps.config.allowShare && await deps.db.getWorkspaceShare(tokenHash)
    if (!current || JSON.stringify(current) !== JSON.stringify(snapshot)) throw new TeamReportsError(404, 'workspace-changed')
  }
  const send = async (body: unknown) => { await recheck(); json(res, 200, body) }
  const sendTeam = async () => {
    const [summaries, workspace] = await Promise.all([bundleSummaries(snapshot.team.bundles, deps.bundleCache), sharedTeamApp(deps.db, deps.reportStore, snapshot)])
    await send({ user: snapshot.user, team: { ...withWorkspaceSummary(snapshot.team, workspace),
      bundles: snapshot.team.bundles.map(bundle => ({ ...bundle, ...(summaries.get(bundle.integrity) ?? { summary: null, summaryRetryAt: null }) })),
    } })
    await backfillBundleSummaries(snapshot.team.bundles, deps.bundleCache)
  }
  const stream: Stream = async (stored, encoding, contentType = 'application/json') => {
    try { await recheck() } catch (error) { stored.stream.destroy(); throw error }
    res.writeHead(200, { 'content-type': contentType, 'cache-control': 'private, no-store',
      'x-content-type-options': 'nosniff', ...(encoding ? { 'content-encoding': encoding } : {}),
      ...(stored.size == null ? {} : { 'content-length': String(stored.size) }),
    })
    if (method === 'HEAD') { stored.stream.destroy(); res.end(); return }
    try { await pipeline(stored.stream, res) } catch { res.destroy() }
  }
  if (url.searchParams.has('team') && (url.searchParams.getAll('team').length !== 1 || url.searchParams.get('team') !== snapshot.teamId)) {
    json(res, 404, { error: 'no-team' }); return
  }
  if (shareRoute) {
    // The short hash is a recognizable link ID, never an access grant. Resolve
    // with the full token so colliding IDs or slugs cannot broaden its scope.
    // Existing links used the team ID as their fragment prefix.
    if (shareRoute[1] !== tokenHash.slice(0, 8) && shareRoute[1] !== snapshot.teamId) {
      json(res, 404, { error: 'no-share' }); return
    }
    await sendTeam(); return
  }
  if (teamRoute) {
    if (teamRoute[1] !== snapshot.teamId) { json(res, 404, { error: 'no-team' }); return }
    if (teamRoute[2] === 'feed') {
      if (method !== 'GET') { json(res, 405, { error: 'method-not-allowed' }); return }
      await serveTeamFeed(res, deps, snapshot, recheck, { readState: () => deps.db.getWorkspaceShareFeedState(tokenHash) }); return
    }
    if (teamRoute[2] === 'annotations') {
      await send(unnamed(await loadTeamAnnotations(deps.db, deps.reportStore, snapshot, url.searchParams.get('reportId')))); return
    }
    if (teamRoute[2] === 'shared') { await sendTeam(); return }
    const body = await loadTeamReportsResponse(deps.db, deps.reportStore, snapshot, teamResponsePart(teamRoute[2]!, url))
    await recheck()
    res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'private, no-store', 'referrer-policy': 'no-referrer' })
    writeResponse(res, body); return
  }
  if (reportRoute) {
    const id = reportRoute[1]!, part = reportRoute[2]!
    if (!snapshot.reports.some(report => report.id === id)) { json(res, 404, { error: 'no-report' }); return }
    const visible = await teamReportVisibility(deps.db, deps.reportStore, snapshot, id)
    await recheck()
    if (part === 'sources') { await sources(res, deps, snapshot, id, visible.sourcePaths, recheck, stream); return }
    // Annotations are kept where the report sits (annotation-scope.ts).
    if (part === 'comments') { await send(unnamed({ comments: (await deps.db.listComments(teamReportKeys(snapshot, id, visible.ids))).map(unscoped) })); return }
    const entries = Object.fromEntries((await deps.db.listTriage(teamReportKeys(snapshot, id, visible.ids))).map(row => [keyFinding(row.findingId), triageWireEntry(row)]))
    await send({ entries }); return
  }
  const id = bundleRoute![1]!, part = bundleRoute![2]!
  const bundle = snapshot.bundles.find(item => item.id === id)
  if (!bundle) { json(res, 404, { error: 'no-bundle' }); return }
  if (part === 'advisories' && !snapshot.permissions.security) { json(res, 403, { error: 'security-access-required' }); return }
  if (part === 'rename-diff' || part === 'type-only' || part === 'comparison' || (part === 'pretty' && url.searchParams.has('other'))) {
    if (method !== 'GET') { json(res, 405, { error: 'method-not-allowed' }); return }
    await serveCompared(res, deps, bundle, snapshot.bundles.find(item => item.id === url.searchParams.get('other')), part, url, recheck, stream); return
  }
  await serveBundle(res, deps, bundle, part, url, recheck, stream)
}

// A bundle compared with `other`, another of the link's bundles: their files paired; one JavaScript
// file diffed with renamed names hidden; or, a line each, the files that changed, their rename-diff
// pairs, or those that changed in types alone.
function serveCompared(res: ServerResponse, deps: ManagedHttpDeps, bundle: ManagedBundle, other: ManagedBundle | undefined, part: string, url: URL,
  recheck: () => Promise<void>, stream: Stream) {
  if (part === 'comparison') return serveComparison(res, deps, bundle, other, url, stream)
  if (part === 'rename-diff' && url.searchParams.has('path')) return serveRenameDiff(res, deps, bundle, other, url, stream)
  if (part === 'pretty') return serveChanges(res, deps, bundle, other, recheck, compared, '')
  const typeOnly = (sides: [ComparedSide, ComparedSide]) => typeOnlyFiles(sides, runsAsked(url.searchParams))
  return serveChanges(res, deps, bundle, other, recheck, part === 'type-only' ? typeOnly : renamedPairs, url.searchParams.get('scope') ?? '')
}

// One of a bundle's JavaScript files diffed with one of `other`, another of
// the link's bundles (rename-diff.ts).
async function serveRenameDiff(res: ServerResponse, deps: ManagedHttpDeps, bundle: ManagedBundle, other: ManagedBundle | undefined, url: URL, stream: Stream) {
  const request = renameDiffRequest(url.searchParams)
  if (!request) { json(res, 400, { error: 'bad-file' }); return }
  if (!other) { json(res, 404, { error: 'no-bundle' }); return }
  const { prettyCache } = deps
  if (!prettyCache) { json(res, 503, { error: 'unavailable' }); return }
  const diff = await prettyOr(res, () => renameDiffOf(request, async () => [await prettyText(await prettyCache.bundle(bundle, request.base)),
    await prettyText(await prettyCache.bundle(other, request.other))]))
  if (diff === undefined) return
  await stream(diff, 'br')
}

// A bundle's files paired with `other`'s, another of the link's bundles, as
// Compare pairs them (comparison.ts), within a reason `scope` where given.
async function serveComparison(res: ServerResponse, deps: ManagedHttpDeps, bundle: ManagedBundle, other: ManagedBundle | undefined, url: URL, stream: Stream) {
  if (!other) { json(res, 404, { error: 'no-bundle' }); return }
  const { prettyCache } = deps
  if (!prettyCache) { json(res, 503, { error: 'unavailable' }); return }
  const body = await prettyOr(res, async () => comparisonBody(await prettyCache.bundleDetails(bundle), await prettyCache.bundleDetails(other), url.searchParams.get('scope') ?? ''))
  if (body === undefined) return
  await stream(body, 'br')
}

// The lines `linesOf` tells of a bundle and `other`, another of the link's bundles, within a
// reason `scope` where given, the link checked again before each line.
async function serveChanges(res: ServerResponse, deps: ManagedHttpDeps, bundle: ManagedBundle, other: ManagedBundle | undefined, recheck: () => Promise<void>,
  linesOf: (sides: [ComparedSide, ComparedSide]) => AsyncIterable<unknown>, scope: string) {
  if (!other) { json(res, 404, { error: 'no-bundle' }); return }
  const { prettyCache } = deps
  if (!prettyCache) { json(res, 503, { error: 'unavailable' }); return }
  const lines = await prettyOr(res, async () => linesOf(await prettyCache.bundleSides(bundle, other, scope)))
  if (lines === undefined) return
  await recheck()
  await sendLines(res, lines, () => recheck().then(() => true, () => false))
}

async function serveBundle(res: ServerResponse, deps: ManagedHttpDeps, bundle: ManagedBundle, part: string, url: URL,
  recheck: () => Promise<void>, stream: Stream) {
  if (part === 'download') {
    const stored = await deps.bundleStore.open(bundle.id, bundle.kind)
    if (!stored) { json(res, 503, { error: 'unavailable' }); return }
    await stream(stored, bundle.kind === 'sourcemap' ? 'br' : null, 'application/octet-stream'); return
  }
  if (part === 'pretty') {
    const file = prettyRequest(url.searchParams)
    if (!file) { json(res, 400, { error: 'bad-file' }); return }
    const { prettyCache } = deps
    if (!prettyCache) { json(res, 503, { error: 'unavailable' }); return }
    const pretty = await prettyOr(res, () => prettyCache.bundle(bundle, file))
    if (pretty === undefined) return
    await stream(pretty, 'br', 'application/json'); return
  }
  if (!deps.bundleCache) { json(res, 503, { error: 'unavailable' }); return }
  if (part === 'advisories') {
    if (bundle.kind !== 'stasis') { json(res, 422, { error: 'unsupported-bundle' }); return }
    const entry = url.searchParams.get('entry') ?? ''
    const inventory = await deps.bundleCache.advisoryInventory(bundle, url.searchParams.get('reason') ?? '', entry)
    await recheck()
    if (inventory === null) { json(res, 413, { error: 'payload-too-large' }); return }
    if (inventory === undefined) { json(res, 400, { error: entry ? 'unknown-entry' : 'unknown-reason' }); return }
    if (Buffer.byteLength(JSON.stringify(inventory)) > MAX_PACKAGE_INVENTORY_BYTES) { json(res, 413, { error: 'payload-too-large' }); return }
    const repoAdvisories = url.searchParams.get('repoAdvisories') === 'true'
    const signal = AbortSignal.timeout(advisoriesTimeout(repoAdvisories))
    // As a member's (http.ts handleBundleAdvisories), GitHub asked anonymously.
    const result = await fetchKnownBundleAdvisories(inventory.packages, signal, {
      debug: deps.config.debug, recheck: repoAdvisories, details: url.searchParams.get('details') === 'true',
      db: deps.db, behind: work => { deps.track(work); deps.waitUntil?.(work) },
    })
    await recheck()
    json(res, result.status, result.status === 200 ? { ...inventory, advisories: result.body, repositories: result.repositories } : result.body); return
  }
  let cached
  try { cached = await deps.bundleCache.open(bundle, part as 'metadata' | 'contents') }
  catch { json(res, 422, { error: 'bundle-unavailable' }); return }
  await stream(cached, 'br')
}

async function sources(res: ServerResponse, deps: ManagedHttpDeps, snapshot: WorkspaceShareSnapshot,
  id: string, paths: Set<string>, recheck: () => Promise<void>, stream: Stream) {
  const report = await deps.db.getReport(id)
  const bundle = report?.bundleId ? await deps.db.getBundle(report.bundleId) : null
  const empty = async () => { await recheck(); res.writeHead(204, { 'cache-control': 'private, no-store' }); res.end() }
  if (!report || !bundle || !['stasis', 'sourcemap'].includes(bundle.kind ?? '') || bundle.repoId !== report.repoId) { await empty(); return }
  if (!deps.reportSourcesCache) { json(res, 503, { error: 'unavailable' }); return }
  let cached
  try { cached = await deps.reportSourcesCache.open(report, bundle, snapshot.permissions, paths) }
  catch { await empty(); return }
  if (!cached) { await empty(); return }
  const current = await deps.db.getReport(id), currentBundle = await deps.db.getBundle(bundle.id)
  if (JSON.stringify(current) !== JSON.stringify(report) || JSON.stringify(currentBundle) !== JSON.stringify(bundle)
      || snapshot.reports.find(item => item.id === id)?.repo.github !== cached.repo.github) {
    cached.stream.destroy(); throw new TeamReportsError(404, 'workspace-changed')
  }
  await stream(cached, 'gzip')
}
