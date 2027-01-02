import type { IncomingMessage, ServerResponse } from 'node:http'
import { Buffer } from 'node:buffer'
import type { ManagedHttpDeps } from './http.ts'
import type { ManagedBundle } from './db.ts'
import type { OpenedBlob } from './blob-store.ts'
import type { WorkspaceShareSnapshot } from './workspace-shares.ts'
import type { ManagedComment } from '../common/managed/comments.ts'
import { BROTLI_JSON, sendBlob, sendJson, sendLines, writeResponse } from './http-response.ts'
import { hashToken } from './crypto.ts'
import { TeamReportsError, loadTeamAnnotations, loadTeamReportsResponse, teamReportVisibility, teamResponsePart } from './team-reports.ts'
import { triageWireEntry } from './triage-response.ts'
import { MAX_PACKAGE_INVENTORY_BYTES } from './bundle-cache.ts'
import { backfillBundleSummaries, bundleSummaries } from './bundle-catalog.ts'
import { advisoriesTimeout, fetchKnownBundleAdvisories } from './bundle-advisories.ts'
import { serveTeamFeed } from './team-feed.ts'
import { PrettyError, prettyRequest } from './pretty-print.ts'
import { bundlesCompared } from './comparison.ts'
import { sharedTeamApp, withWorkspaceSummary } from './team-app.ts'

function json(res: ServerResponse, status: number, body: unknown): void {
  sendJson(res, status, body, { 'cache-control': 'private, no-store', 'referrer-policy': 'no-referrer' })
}

// An answer's comments as a link's readers have them: their authors by login
// alone. A name is chosen to show to the app's users, and may be a linked
// account's, which a login doesn't tell of.
const unnamed = <T extends { comments: ManagedComment[] }>(answer: T): T =>
  ({ ...answer, comments: answer.comments.map(comment => ({ ...comment, authorName: null })) })

// A blob sent as the response, Brotli-encoded JSON unless `headers` tell otherwise, the
// link checked again first (handlePublicWorkspace).
type Stream = (stored: OpenedBlob, headers?: Record<string, string>) => Promise<void>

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
  const stream: Stream = async (stored, headers = BROTLI_JSON) => {
    try { await recheck() } catch (error) { stored.stream.destroy(); throw error }
    await sendBlob(req, res, stored, headers)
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
    const body = await loadTeamReportsResponse(deps.db, deps.reportStore, snapshot, teamResponsePart(teamRoute[2]!, url.searchParams))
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
    if (part === 'comments') { await send(unnamed({ comments: await deps.db.listComments([...visible.ids]) })); return }
    const entries = Object.fromEntries((await deps.db.listTriage([...visible.ids])).map(row => [row.findingId, triageWireEntry(row)]))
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

// A bundle compared with `other`, another of the link's bundles (bundlesCompared), the link
// checked again before a body or each line is sent.
async function serveCompared(res: ServerResponse, deps: ManagedHttpDeps, bundle: ManagedBundle, other: ManagedBundle | undefined, part: string, url: URL,
  recheck: () => Promise<void>, stream: Stream) {
  const compare = bundlesCompared(part, url.searchParams), { prettyCache } = deps
  if (!compare) { json(res, 400, { error: 'bad-file' }); return }
  if (!other) { json(res, 404, { error: 'no-bundle' }); return }
  if (!prettyCache) { json(res, 503, { error: 'unavailable' }); return }
  const told = await prettyOr(res, () => compare(prettyCache, bundle, other))
  if (told === undefined) return
  if ('stream' in told) { await stream(told); return }
  await recheck()
  await sendLines(res, told, () => recheck().then(() => true, () => false))
}

async function serveBundle(res: ServerResponse, deps: ManagedHttpDeps, bundle: ManagedBundle, part: string, url: URL,
  recheck: () => Promise<void>, stream: Stream) {
  if (part === 'download') {
    const stored = await deps.bundleStore.open(bundle.id, bundle.kind)
    if (!stored) { json(res, 503, { error: 'unavailable' }); return }
    await stream(stored, { 'content-type': 'application/octet-stream', ...bundle.kind === 'sourcemap' ? { 'content-encoding': 'br' } : {} }); return
  }
  if (part === 'pretty') {
    const file = prettyRequest(url.searchParams)
    if (!file) { json(res, 400, { error: 'bad-file' }); return }
    const { prettyCache } = deps
    if (!prettyCache) { json(res, 503, { error: 'unavailable' }); return }
    const pretty = await prettyOr(res, () => prettyCache.bundle(bundle, file))
    if (pretty === undefined) return
    await stream(pretty); return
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
  await stream(cached)
}

async function sources(res: ServerResponse, deps: ManagedHttpDeps, snapshot: WorkspaceShareSnapshot,
  id: string, paths: Set<string>, recheck: () => Promise<void>, stream: Stream) {
  const report = await deps.db.getReport(id)
  const bundle = report?.bundleId ? await deps.db.getBundle(report.bundleId) : null
  const empty = async () => { await recheck(); res.writeHead(204, { 'cache-control': 'private, no-store' }); res.end() }
  if (!report || !bundle?.visible || !['stasis', 'sourcemap'].includes(bundle.kind ?? '') || bundle.repoId !== report.repoId) { await empty(); return }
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
  await stream(cached, { 'content-type': 'application/json', 'content-encoding': 'gzip' })
}
