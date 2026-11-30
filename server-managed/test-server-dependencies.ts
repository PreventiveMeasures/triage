// The fixture server's (test-server.ts) dependency review: a team's
// Dependencies tab, one pull request of its first repository's bumping a few
// small npm packages, those versions compared as the managed server compares
// them (comparison.ts, of npm's own tarballs), and their reviews, kept in
// memory as server-managed/dependency-reviews.ts keeps them, published to the
// fixture teams and formatted to copy as a host's formatDependencyReviews
// might, a pull request's of the reader's latest published review of each
// version it adds. Two of its versions pnpm patches, as patch files of the
// repository's name them (FIXTURE_PATCHES): one updated, one whose patch alone
// is new. Enough to review a version alone or a pull request's versions
// together; nothing of it is checked as the managed server checks it.
import type { IncomingMessage, ServerResponse } from 'node:http'
import { randomUUID } from 'node:crypto'
import { pipeline } from 'node:stream/promises'
import type { OpenedBlob } from './blob-store.ts'
import { prepareComparison } from '../common/bundle-comparison.js'
import { REVIEW_VERDICTS, type ReviewVerdict, allowedReviewVerdicts, isReviewableFile, summarizeReview } from '../common/dependency-reviews.js'
import { comparisonBody, emptySide, npmComparedSide, patchedVersionBody } from './comparison.ts'
import { loadNpmFiles } from './npm-loads.ts'
import { NpmPackageError, type NpmPackageFile, type NpmVersionDocument, readNpmVersion } from './npm-packages.ts'
import { hashOfPatch, parsePatch, patchedFiles } from './npm-patch.ts'

type Send = (res: ServerResponse, status: number, body: unknown) => void
export interface DependencyFixtureContext {
  user: { id: string; login: string; name: string }
  teams: { id: string; name: string; repoIds: number[] }[]
  readJson: (req: IncomingMessage) => Promise<unknown>
  sendJson: Send
}

// The pull request, its head and the versions it adds, each against the one it replaced.
export const DEPENDENCY_PULL = { repoId: 101, number: 850, head: 'e'.repeat(40), title: 'Bump dependencies' }
// The patch files of its head, by their paths: as git writes a diff of the package's files.
const [MS_PATCH, ESR_PATCH] = ([['patches/ms@2.1.3.patch', "diff --git a/index.js b/index.js\nindex ea734fb..4fb2ff3 100644\n--- a/index.js\n+++ b/index.js\n@@ -2,7 +2,7 @@\n  * Helpers.\n  */\n \n-var s = 1000;\n+var s = 1000; // patched: milliseconds in a second\n var m = s * 60;\n var h = m * 60;\n var d = h * 24;\n@@ -31,7 +31,7 @@ module.exports = function (val, options) {\n   } else if (type === 'number' && isFinite(val)) {\n     return options.long ? fmtLong(val) : fmtShort(val);\n   }\n-  throw new Error(\n+  throw new TypeError(\n     'val is not a non-empty string or a valid number. val=' +\n       JSON.stringify(val)\n   );\n"], ['patches/escape-string-regexp@4.0.0.patch', "diff --git a/index.js b/index.js\nindex 387c561..7754882 100644\n--- a/index.js\n+++ b/index.js\n@@ -2,7 +2,7 @@\n \n module.exports = string => {\n \tif (typeof string !== 'string') {\n-\t\tthrow new TypeError('Expected a string');\n+\t\tthrow new TypeError(`Expected a string, got ${typeof string}`);\n \t}\n \n \t// Escape characters with special meaning either inside or outside character sets.\n"]] as [string, string][]).map(([path, text]) => ({ path, text, hash: hashOfPatch(text) }))
const FIXTURE_PATCHES = new Map([MS_PATCH!, ESR_PATCH!].map(patch => [patch.hash, patch]))
const BUMPS: { name: string; version: string; was: string | null; patch?: { path: string; hash: string } }[] = [{ name: 'debug', version: '4.3.7', was: '4.3.4' },
  { name: 'ms', version: '2.1.3', was: '2.1.2', patch: MS_PATCH! }, { name: 'is-number', version: '7.0.0', was: null },
  { name: 'escape-string-regexp', version: '4.0.0', was: '4.0.0', patch: ESR_PATCH! }]
const REQUIRED = 2
const ACCEPTING = new Set(['accept', 'accept-with-nits'])
const VERDICTS = new Set(Object.keys(REVIEW_VERDICTS))
const CONTEXT = ['ecosystem', 'package', 'version', 'integrity', 'patchHash', 'basePackage', 'baseVersion', 'baseIntegrity', 'basePatchHash'] as const

interface Entry { id: string; file: string; comment: string; status: ReviewVerdict | null; time: number }
interface Review {
  id: string; user: string; userLogin: string; userName: string; context: Record<string, string | null>; time: number; revision: number
  publishedAt: number | null; revokedAt: number | null; entries: Entry[]; teams: string[]; files: string[] | null; nonTextFiles: string[] | null
  status: ReviewVerdict | null; comment: string
}
type Changed = { path: string; basePath?: string }[]
const reviews: Review[] = []

const sameContext = (a: Record<string, string | null>, b: Record<string, string | null>) => CONTEXT.every(key => (a[key] ?? null) === (b[key] ?? null))
const contextOf = (from: (key: string) => unknown): Record<string, string | null> => Object.fromEntries(CONTEXT.map(key => {
  const value = from(key)
  return [key, typeof value === 'string' && value !== '' ? value : null]
}))

// A review as the server answers it (dependency-reviews.ts DependencyReview).
function shown(review: Review, context: DependencyFixtureContext) {
  const named = new Map(context.teams.map(team => [team.id, team.name]))
  return { id: review.id, user: review.user, userLogin: review.userLogin, userName: review.userName, ...review.context, shasum: null, baseShasum: null, patchSource: review.context['patchHash'] ? sourceOf(review.context['patchHash']) : null,
    time: review.time, revision: review.revision, publishedAt: review.publishedAt, revokedAt: review.revokedAt, entries: review.entries,
    teams: review.teams.map(id => ({ id, name: named.get(id) ?? id })), files: review.files, nonTextFiles: review.nonTextFiles, status: review.status, comment: review.comment,
    ...summarizeReview(review.entries, review.files, review.nonTextFiles) }
}

// What a host might format of `of`, its reader's published reviews, to copy.
function formatted(of: Review[]): string | null {
  if (of.length === 0) return null
  return ['Dependency reviews:', ...of.map(review => {
    const { coverage } = summarizeReview(review.entries, review.files, review.nonTextFiles)
    const base = review.context['basePackage'] ? ` (from ${review.context['baseVersion']})` : ''
    return `- ${review.context['package']}@${review.context['version']}${base}: ${review.status} (${coverage})${review.comment.trim() ? `: ${review.comment.trim()}` : ''}`
  })].join('\n')
}

// The latest published review of each reviewer of `name@version`, as `patchHash` changes it where given.
function latestOf(name: string, version: string, patchHash: string | null) {
  const latest = new Map<string, Review>()
  for (const review of reviews) {
    if (review.publishedAt === null || review.revokedAt !== null || review.context['package'] !== name || review.context['version'] !== version
      || review.context['patchHash'] !== patchHash) continue
    const had = latest.get(review.user)
    if (!had || had.publishedAt! < review.publishedAt) latest.set(review.user, review)
  }
  return latest
}

// A version the pull request adds, as its answer tells it: its reviews, who
// they are by, and the reader's own.
function addedVersion({ name, version, was, patch }: (typeof BUMPS)[number], context: DependencyFixtureContext) {
  const latest = latestOf(name, version, patch?.hash ?? null)
  const reviewers = [...latest.values()].map(review => ({ login: review.userLogin, status: review.status,
    ...ACCEPTING.has(review.status ?? '') && summarizeReview(review.entries, review.files, review.nonTextFiles).coverage === 'full' ? { passes: true } : {} }))
  const yours = latest.get(context.user.id)
  return { name, version, source: 'registry', ...was ? { was: [was] } : {}, ...patch ? { patch: { hash: patch.hash, path: patch.path } } : {}, reviews: reviewers.filter(one => one.passes).length,
    ...reviewers.some(one => one.status === 'reject') ? { rejected: true } : {}, ...reviewers.length > 0 ? { reviewers } : {},
    ...yours ? { yours: { status: yours.status, ...summarizeReview(yours.entries, yours.files, yours.nonTextFiles).coverage === 'full' ? {} : { partial: true } } } : {} }
}

// The pull request's dependencies with their review (GET /api/admin/repositories/pull-dependencies?review=1).
function pullAnswer(context: DependencyFixtureContext) {
  const added = BUMPS.map(bump => addedVersion(bump, context))
  const mine = BUMPS.flatMap(({ name, version, patch }) => latestOf(name, version, patch?.hash ?? null).get(context.user.id) ?? [])
  const text = formatted(mine)
  return { number: DEPENDENCY_PULL.number, head: DEPENDENCY_PULL.head, cut: false,
    lockfiles: [{ paths: ['package-lock.json'], added, more: 0, moreLocked: 0, unreviewed: [], moreUnreviewed: 0, unsupported: [], moreUnsupported: 0 }],
    review: { required: REQUIRED, since: null, canReview: true, toReview: added.filter(pkg => pkg.reviews < REQUIRED || pkg.rejected).length, unreviewed: 0, unsupported: 0 },
    ...text ? { formatted: text } : {} }
}

// A version's files as its fixture patch (by `hash`) changes them, where it names one.
const patched = (files: NpmPackageFile[], hash: string | null) => {
  const patch = hash ? FIXTURE_PATCHES.get(hash) : null
  return patch ? patchedFiles(files, parsePatch(patch.text)) : files
}
// Where a fixture patch is read: the pull request's repository at its head.
const sourceOf = (hash: string) => ({ hash, repoId: DEPENDENCY_PULL.repoId, commit: DEPENDENCY_PULL.head, path: FIXTURE_PATCHES.get(hash)!.path })

// A version's sides compared with another's or none (`baseName`, null),
// as `patchHash` changes its files where given, as the server reads them of
// npm's tarballs; null where npm has either none.
async function comparedSides(name: string, version: string, baseName: string | null, baseVersion: string | null, patchHash: string | null) {
  const signal = AbortSignal.timeout(60_000)
  const [doc, base] = await Promise.all([readNpmVersion(name, version, false, signal), baseName ? readNpmVersion(baseName, baseVersion!, false, signal) : null])
  if (!doc || (baseName && !base)) return null
  const loads = [doc, ...base ? [base] : []].map(loadNpmFiles)
  try {
    const [files, baseFiles] = await Promise.all(loads.map(load => load.result))
    return { after: npmComparedSide(doc.dist.integrity, patched(files!, patchHash)), before: base ? npmComparedSide(base.dist.integrity, baseFiles!) : emptySide() }
  } finally { for (const load of loads) load.release() }
}
// Brotli-encoded JSON, as the managed server sends it (http.ts sendEncoded).
async function sendBrotli(res: ServerResponse, body: OpenedBlob) {
  res.writeHead(200, { 'content-type': 'application/json', 'content-encoding': 'br', 'cache-control': 'no-store' })
  try { await pipeline(body.stream, res) } catch { res.destroy() }
}

// The paths a review of `context` holds, as the server works them out of
// both versions' tarballs at publication, and those of them not text.
async function changedFiles(context: Record<string, string | null>) {
  const sides = await comparedSides(context['package']!, context['version']!, context['basePackage'] ?? null, context['baseVersion'] ?? null, context['patchHash'] ?? null)
  if (!sides) return null
  const contents = (side: typeof sides.before) => {
    const { sources, sourcesContent } = side.json as { sources: string[]; sourcesContent: (string | null)[] }
    return new Map(sources.map((path, at) => [path, sourcesContent[at] ?? undefined]))
  }
  const [old, now] = [contents(sides.before), contents(sides.after)]
  const diff = prepareComparison(sides.before, sides.after).files as unknown as { onlyBase: Changed; onlyOther: Changed; changed: Changed }
  const changed = [...diff.onlyBase, ...diff.onlyOther, ...diff.changed]
  return { files: changed.map(file => file.path), nonTextFiles: changed.filter(file => !isReviewableFile(old.get(file.basePath ?? file.path), now.get(file.path))).map(file => file.path) }
}

// GET and POST /api/npm/reviews: those of a context its reader reads, and a change to theirs.
async function npmReviews(req: IncomingMessage, url: URL, res: ServerResponse, context: DependencyFixtureContext) {
  const { user, sendJson } = context
  const teams = context.teams.map(({ id, name }) => ({ id, name }))
  if (req.method === 'GET') {
    const asked = contextOf(key => url.searchParams.get(key))
    const allBases = url.searchParams.get('allBases') === 'true'
    const of = reviews.filter(review => (allBases ? CONTEXT.slice(0, 5).every(key => (review.context[key] ?? null) === asked[key]) : sameContext(review.context, asked))
      && (review.user === user.id || review.publishedAt !== null))
    sendJson(res, 200, { reviews: of.map(review => ({ ...shown(review, context), ...review.user === user.id && review.publishedAt !== null && review.revokedAt === null
      ? { formatted: formatted([review]) } : {} })), teams }); return
  }
  const body = await context.readJson(req) as Record<string, unknown>
  const asked = contextOf(key => body[key])
  if ((asked['patchHash'] && !FIXTURE_PATCHES.has(asked['patchHash'])) || asked['basePatchHash']) { sendJson(res, 400, { error: 'bad-review-context' }); return }
  const current = typeof body['reviewId'] === 'string' ? reviews.find(review => review.id === body['reviewId'] && review.user === user.id && sameContext(review.context, asked)) : null
  if (body['reviewId'] != null && (!current || current.revision !== body['revision'])) { sendJson(res, 409, { error: 'review-conflict' }); return }
  const now = Date.now()
  const create = (): Review | null => {
    if (reviews.some(review => review.user === user.id && review.publishedAt === null && sameContext(review.context, asked))) return null
    const made = { id: randomUUID(), user: user.id, userLogin: user.login, userName: user.name, context: asked, time: now, revision: 1, publishedAt: null, revokedAt: null,
      entries: [], teams: [], files: null, nonTextFiles: null, status: null, comment: '' }
    reviews.push(made)
    return made
  }
  let review = current ?? null
  if (body['action'] === 'save') {
    if (review?.publishedAt != null) { sendJson(res, 409, { error: 'review-conflict' }); return }
    review ??= create()
    if (!review) { sendJson(res, 409, { error: 'review-conflict' }); return }
    const file = String(body['file']), status = VERDICTS.has(body['status'] as string) ? body['status'] as ReviewVerdict : null
    review.entries = review.entries.filter(entry => entry.file !== file)
    if (status !== null) review.entries.push({ id: randomUUID(), file, comment: String(body['comment'] ?? ''), status, time: now })
    review.time = now; review.revision++
  } else if (body['action'] === 'publish' && review) {
    const teamIds = Array.isArray(body['teamIds']) ? body['teamIds'].map(String) : []
    if (teamIds.length === 0 || teamIds.some(id => !teams.some(team => team.id === id))) { sendJson(res, 400, { error: 'bad-review-teams' }); return }
    if (review.publishedAt === null) {
      const changed = await changedFiles(review.context)
      if (!changed) { sendJson(res, 404, { error: 'package-not-found' }); return }
      const summary = summarizeReview(review.entries, changed.files, changed.nonTextFiles)
      if (!summary.checkedFiles) { sendJson(res, 400, { error: 'no-reviewed-files' }); return }
      const status = String(body['finalStatus']) as ReviewVerdict
      if (!allowedReviewVerdicts(review.entries.filter(entry => !changed.nonTextFiles.includes(entry.file))).includes(status)) { sendJson(res, 400, { error: 'bad-final-verdict' }); return }
      Object.assign(review, { ...changed, publishedAt: now, status, comment: String(body['finalComment'] ?? '') })
    }
    review.teams = [...new Set([...review.teams, ...teamIds])]; review.revision++
  } else if (body['action'] === 'continue' && review?.publishedAt != null) {
    const source: Review = review
    review = create()
    if (!review) { sendJson(res, 409, { error: 'review-conflict' }); return }
    review.entries = source.entries.map(entry => ({ ...entry, id: randomUUID() })); review.comment = source.comment
  } else if (body['action'] === 'revoke' && review?.publishedAt != null && review.revokedAt === null) {
    review.revokedAt = now; review.revision++
  } else { sendJson(res, 400, { error: 'bad-review' }); return }
  sendJson(res, 200, { review: { ...shown(review, context), ...review.publishedAt !== null && review.revokedAt === null ? { formatted: formatted([review]) } : {} } })
}

// A version's files compared with another's, as GET /api/npm/comparison answers them.
async function npmComparison(url: URL, res: ServerResponse, sendJson: Send) {
  const name = url.searchParams.get('name') ?? '', otherSpec = url.searchParams.get('otherVersion') ?? '(empty)'
  const sides = await comparedSides(name, url.searchParams.get('version') ?? '', otherSpec === '(empty)' ? null : url.searchParams.get('otherName') ?? name, otherSpec,
    url.searchParams.get('patchHash'))
  if (!sides) { sendJson(res, 404, { error: 'package-not-found' }); return }
  await sendBrotli(res, await comparisonBody(sides.before, sides.after))
}

// A version's files as a fixture patch changes them, as GET /api/npm/package?patchHash= answers them.
async function patchedPackage(doc: NpmVersionDocument, hash: string, res: ServerResponse) {
  const load = loadNpmFiles(doc)
  try { await sendBrotli(res, await patchedVersionBody(doc, sourceOf(hash), patched(await load.result, hash))) } finally { load.release() }
}

// A team's Dependencies, a line each (GET /api/teams/:id/dependencies): the
// pull request's repository with its branch and open pull request, then its
// dependencies; the rest reviewing none for the reader.
function teamDependencies(teamId: string, res: ServerResponse, context: DependencyFixtureContext) {
  const team = context.teams.find(one => one.id === teamId)
  if (!team) { context.sendJson(res, 404, { error: 'no-team' }); return }
  const now = Date.now()
  const lines = team.repoIds.flatMap((repoId): Record<string, unknown>[] => repoId === DEPENDENCY_PULL.repoId ? [
    { repoId, branch: { lockfiles: [], cut: false, head: 'a'.repeat(40), review: { required: REQUIRED, since: null, canReview: true, toReview: 0, unreviewed: 0, unsupported: 0 } },
      pulls: { items: [{ number: DEPENDENCY_PULL.number, title: DEPENDENCY_PULL.title, state: 'open', draft: false, base: 'main', touchesLockfile: true,
        createdAt: now - 86_400_000, updatedAt: now - 3_600_000, author: 'dependabot[bot]' }], more: false, defaultBranch: 'main' } },
    { repoId, dependencies: [pullAnswer(context)] },
  ] : [{ repoId, branch: null }])
  res.writeHead(200, { 'content-type': 'application/x-ndjson', 'cache-control': 'no-store' })
  res.end([...lines, { done: true }].map(line => `${JSON.stringify(line)}\n`).join(''))
}

// Whether `url` is one of these routes, answered.
export function serveDependencyFixtures(req: IncomingMessage, url: URL, res: ServerResponse, context: DependencyFixtureContext): boolean {
  // As the fixture's npm reads fail (test-server.ts serveFixtureNpm): npm's refusal as it is, else upstream's.
  const failed = (err: unknown) => {
    if (!res.headersSent) context.sendJson(res, err instanceof NpmPackageError ? err.status : 502, { error: err instanceof NpmPackageError ? err.message : 'upstream-unavailable' })
  }
  const team = /^\/api\/teams\/([^/]+)\/dependencies$/u.exec(url.pathname)
  if (team && req.method === 'GET') { teamDependencies(decodeURIComponent(team[1]!), res, context); return true }
  if (/^\/api\/teams\/[^/]+\/dependency-reviews\/changed$/u.test(url.pathname) && req.method === 'POST') {
    void context.readJson(req).then(() => context.sendJson(res, 200, { now: Date.now(), versions: [] }), failed); return true
  }
  if (url.pathname === '/api/admin/repositories/pull-dependencies' && req.method === 'GET') {
    const numbers = (url.searchParams.get('numbers') ?? url.searchParams.get('number') ?? '').split(',').map(Number), repoId = Number(url.searchParams.get('repoId'))
    const answer = (number: number) => repoId === DEPENDENCY_PULL.repoId && number === DEPENDENCY_PULL.number ? pullAnswer(context)
      : { number, lockfiles: [], cut: false, ...url.searchParams.get('review') === '1' ? { review: { required: REQUIRED, since: null, canReview: true, toReview: 0 } } : {} }
    context.sendJson(res, 200, url.searchParams.has('numbers') ? { pulls: numbers.map(answer) } : answer(numbers[0] ?? 0)); return true
  }
  const patchHash = url.searchParams.get('patchHash')
  if (url.pathname === '/api/npm/package' && req.method === 'GET' && patchHash) {
    if (!FIXTURE_PATCHES.has(patchHash)) { context.sendJson(res, 404, { error: 'no-patch' }); return true }
    readNpmVersion(url.searchParams.get('name') ?? '', url.searchParams.get('version') ?? '', false, AbortSignal.timeout(60_000))
      .then(doc => doc ? patchedPackage(doc, patchHash, res) : context.sendJson(res, 404, { error: 'package-not-found' })).catch(failed)
    return true
  }
  if (url.pathname === '/api/npm/comparison' && req.method === 'GET') { npmComparison(url, res, context.sendJson).catch(failed); return true }
  if (url.pathname === '/api/npm/reviews' && (req.method === 'GET' || req.method === 'POST')) { npmReviews(req, url, res, context).catch(failed); return true }
  if (url.pathname === '/api/npm/reviews/mine' && req.method === 'GET') {
    const own = reviews.filter(review => review.user === context.user.id).toSorted((a, b) => b.time - a.time)
    context.sendJson(res, 200, { reviews: own.map(review => shown(review, context)), next: null }); return true
  }
  if (url.pathname === '/api/npm/reviews/team' && req.method === 'GET') {
    const teamId = url.searchParams.get('teamId') ?? ''
    const of = reviews.filter(review => review.publishedAt !== null && review.teams.includes(teamId)).toSorted((a, b) => b.publishedAt! - a.publishedAt!)
    context.sendJson(res, 200, { reviews: of.map(review => shown(review, context)), next: null }); return true
  }
  if (url.pathname === '/api/npm/reviews/latest' && req.method === 'GET') {
    const [name, version] = ['package', 'version'].map(key => url.searchParams.get(key))
    const latest = reviews.filter(review => review.user === context.user.id && review.context['package'] === name && review.context['version'] === version)
      .toSorted((a, b) => b.time - a.time)[0]
    context.sendJson(res, 200, { review: latest ? shown(latest, context) : null }); return true
  }
  if (url.pathname === '/api/npm/reviews/discard' && req.method === 'POST') {
    void context.readJson(req).then(body => {
      const { reviewId } = body as { reviewId?: string }
      const at = reviews.findIndex(review => review.id === reviewId && review.user === context.user.id && review.publishedAt === null)
      if (at === -1) return context.sendJson(res, 409, { error: 'review-conflict' })
      reviews.splice(at, 1)
      return context.sendJson(res, 200, { ok: true })
    }, failed)
    return true
  }
  return false
}
