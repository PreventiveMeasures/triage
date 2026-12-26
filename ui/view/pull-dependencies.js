// The package versions a pull request's lockfiles add (GET /api/admin/repositories/
// pull-dependencies), read READ_AT_ONCE at a time, one repository's waiting ones together, and
// held for the session a while. While Stasis still builds (`stasis-pending`), held PENDING_MS.
import { html, nothing } from 'lit'
import { fetchPullDependencies, fetchPullDependenciesOf } from './client-managed.js'
import { knowGithubUsers } from './github-users.js'
import { reviewBase, seedNpmDeltas } from './npm-delta.js'
import { isRepositoryPath } from '../../common/managed/npm-packages.js'
import { KEEP_MS, RETRY_MS, sessionKept } from './activity-reads.js'
import { grouped } from './count.js'
import { keep, remembered } from './kept-entries.js'
import { subscribers } from './while-connected.js'

const PENDING_MS = 30_000
const READ_AT_ONCE = 2
const SHOWN_TOGETHER = 5
const READ_TOGETHER = 20

const held = new Map()
// Those waiting their turn, those asked in the background after (`behind`), by key (`queued`).
const waiting = []
const behind = []
const queued = new Map()
let reading = 0

// Calls `notify` with the pull request (`{ repoId, number }`, none where all may have) whose
// answer changed, till the returned function is called.
const { tell: changed, subscribe } = subscribers()
export { subscribe as subscribePullDependencies }

// What is held and waiting, forgotten as another session or role reads.
const queues = { clear: () => { waiting.length = 0; behind.length = 0 } }
const sessionHeld = sessionKept(held, queues, queued)
// A repository's review set anew (the admin's repository page): all held asked again.
globalThis.addEventListener?.('dependency-review-changed', () => {
  for (const kept of [held, queues, queued]) kept.clear()
  changed()
})

// Whether a pull request's new packages are read: one GitHub says changes a lockfile, or may.
export const readsDependencies = item => item?.touchesLockfile === true || item?.touchesLockfile === null

const count = value => Number.isSafeInteger(value) && value >= 0 ? value : null
// Why a version can't be reviewed, as its row says it.
export const UNSUPPORTED_WHY = { git: 'From git, which isn’t reviewed', tarball: 'A tarball not npm’s registry’s of its version, which isn’t reviewed',
  integrity: 'Locked with no integrity, which its reviews are held to',
  unlocked: 'Locked by none of the lockfiles read for it at its commit, so nothing holds its reviews to an integrity' }
const UNSUPPORTED = new Set(Object.keys(UNSUPPORTED_WHY))
// A directory telling a stasis.config.json Stasis is still building, which fails nothing yet.
export const isPending = dir => dir.error === 'stasis-pending'

// A version as one is told once: by name, version and patch hash, each patch reviewed apart.
export const versionKey = pkg => `${pkg.name}@${pkg.version ?? ''}\0${pkg.patch?.hash ?? ''}`

// A version as an answer names it, checked: what it `was`, its `patch`, its review, whether
// only its lockfile asks for it (`unreached`), its `base`, the reader's own latest published
// review (`yours`) and their `draft`, counting the files it checks.
function checkedVersion(pkg) {
  if (typeof pkg?.name !== 'string') return []
  const { was, base, reviews, rejected, commented, reviewers, baseline, reviewed, unsupported, patch, unreached, yours, draft, ...version } = pkg
  const by = checkedReviewers(reviewers)
  return [{ ...version, ...Array.isArray(was) && was.length > 0 && was.every(other => typeof other === 'string') ? { was } : {},
    ...VERDICTS.has(yours?.status) ? { yours: { status: yours.status, ...yours.partial === true ? { partial: true } : {} } } : {},
    ...count(draft?.checked) === null ? {} : { draft: { checked: draft.checked } },
    ...typeof base?.name === 'string' && typeof base.version === 'string' ? { base: { name: base.name, version: base.version } } : {},
    ...typeof patch?.hash === 'string' ? { patch: { hash: patch.hash, ...isRepositoryPath(patch.path) ? { path: patch.path } : {} } } : {},
    ...unreached === true ? { unreached } : {},
    ...UNSUPPORTED.has(unsupported) ? { unsupported } : baseline === true ? { baseline } : reviewed === true ? { reviewed }
      : count(reviews) === null ? {} : { reviews, ...rejected === true ? { rejected } : {}, ...count(commented) > 0 ? { commented } : {}, ...by.length > 0 ? { reviewers: by } : {} } }]
}
// Each reviewer of a version; a `comment` one reviewed in the pull request's comments alone.
const VERDICTS = new Set(['accept', 'accept-with-nits', 'request-changes', 'reject'])
const checkedReviewers = list => Array.isArray(list) ? list.flatMap(one => typeof one?.login === 'string' && VERDICTS.has(one.status)
  ? [{ login: one.login, status: one.status, ...one.passes === true ? { passes: true } : {}, ...one.comment === true ? { comment: true } : {} }] : []) : []
const versionsOf = list => Array.isArray(list) ? list.flatMap(checkedVersion) : []

// The versions the reader's reviews to copy are of; none where one isn't a version.
const formattedOf = list => Array.isArray(list) && list.every(one => typeof one?.name === 'string' && typeof one.version === 'string'
  && (one.patch === undefined || typeof one.patch?.hash === 'string'))
  ? { formattedVersions: list.map(({ name, version, patch }) => ({ name, version, ...patch ? { patch: { hash: patch.hash } } : {} })) } : {}

// A server's answer checked: its directories with their versions, the commit its lockfiles
// were read at (`head`), its review's terms, the reader's reviews formatted to copy, and
// whether Stasis still builds one (`pending`).
export function checked(answer) {
  if (!Array.isArray(answer?.lockfiles)) throw new TypeError('The server answered with no lockfiles.')
  const lockfiles = answer.lockfiles.filter(dir => Array.isArray(dir?.paths) && (Array.isArray(dir.added) || typeof dir.error === 'string')).map(dir => dir.error ? dir
    : { ...dir, added: dir.added.flatMap(checkedVersion), more: count(dir.more) ?? 0, unreviewed: versionsOf(dir.unreviewed),
      moreUnreviewed: count(dir.moreUnreviewed) ?? 0, unsupported: versionsOf(dir.unsupported), moreUnsupported: count(dir.moreUnsupported) ?? 0,
      moreLocked: count(dir.moreLocked) ?? 0 })
  const review = answer.review
  return { lockfiles, cut: answer.cut === true, pending: lockfiles.some(isPending), ...typeof answer.head === 'string' && /^[\da-f]{40}$/u.test(answer.head) ? { head: answer.head } : {},
    ...typeof answer.formatted === 'string' && answer.formatted.trim() !== '' ? { formatted: answer.formatted, ...formattedOf(answer.formattedVersions) } : {},
    ...answer.intoOther === true ? { intoOther: true } : {},
    ...count(review?.required) > 0 ? { review: { required: review.required,
    since: typeof review.since === 'string' ? review.since : null, canReview: review.canReview === true,
    ...fieldsOf(review, ['toReview', 'unreviewed', 'unsupported'], value => count(value) !== null),
    ...fieldsOf(review, ['unasked', 'commentReviews'], value => count(value) > 0),
    ...fieldsOf(review, ['reviewedDependencies', 'reviewedBases', 'commentsFailed', 'byComments'], value => value === true),
    ...Array.isArray(review.baselineUnread) && review.baselineUnread.every(path => typeof path === 'string') ? { baselineUnread: review.baselineUnread } : {},
    ...typeof review.baselineError === 'string' ? { baselineError: review.baselineError } : {},
    ...['exclude', 'include'].includes(review.lockfiles?.mode) && Array.isArray(review.lockfiles.paths) && review.lockfiles.paths.every(path => typeof path === 'string')
      ? { lockfiles: { mode: review.lockfiles.mode, paths: review.lockfiles.paths } } : {} } } : {} }
}
// The `keys` of `from` whose values are `valid`.
const fieldsOf = (from, keys, valid) => Object.fromEntries(keys.filter(key => valid(from[key])).map(key => [key, from[key]]))

// The next reads, READ_AT_ONCE at a time, each with its repository's alike waiting
// (SHOWN_TOGETHER, or READ_TOGETHER in the background).
function readNext() {
  while (reading < READ_AT_ONCE && waiting.length + behind.length > 0) {
    const first = waiting.shift() ?? behind.shift()
    const [queue, together] = first.background ? [behind, READ_TOGETHER] : [waiting, SHOWN_TOGETHER]
    const jobs = [first]
    for (let at = 0; at < queue.length && jobs.length < together;) {
      const job = queue[at]
      const alike = job.pull.repoId === first.pull.repoId && job.review === first.review && job.listed === first.listed && job.remaining === first.remaining
      if (alike) jobs.push(...queue.splice(at, 1))
      else at++
    }
    for (const job of jobs) queued.delete(job.key)
    reading++
    readOf(jobs).finally(() => readDone(jobs))
  }
}
function readDone(jobs) {
  reading--
  for (const job of jobs) changed(job.pull)
  readNext()
}
// `jobs`, one alone or a repository's together, each told its answer or why it failed.
function readOf(jobs) {
  const [{ pull: { repoId, number }, review, listed, remaining }] = jobs
  const flags = { review, listed, ...remaining ? { remaining } : {} }
  if (jobs.length === 1) return fetchPullDependencies(repoId, number, flags).then(jobs[0].settle, jobs[0].settle)
  return fetchPullDependenciesOf(repoId, jobs.map(job => job.pull.number), flags).then(answers => {
    for (const job of jobs) job.settle(answers.get(job.pull.number) ?? new Error('The server answered with none of it.'))
    return null
  }, err => { for (const job of jobs) job.settle(err) })
}

// What a pull request's answer is held by, as it was asked (pullDependencies).
const heldKey = (repoId, number, review, { listed = false, remaining = false } = {}) =>
  `${repoId}\0${number}\0${review}${listed ? '\0listed' : ''}${review && remaining ? '\0remaining' : ''}`

// What a pull request adds, held, else asked: 'loading', then 'ready' or 'error'; once old,
// asked again and shown as it was meanwhile (`refreshing`), or longer where that fails.
// `listed` (by the commits a tile's page names) and `remaining` (those its reader reviewed
// left out) answers are held apart.
export function pullDependencies(repoId, number, review = false, { background = false, listed = false, remaining = false } = {}) {
  const data = sessionHeld()
  const key = heldKey(repoId, number, review, { listed, remaining })
  const entry = data.get(key)
  if (entry && Date.now() < entry.until) {
    const job = queued.get(key)
    if (!background && job?.background) {
      behind.splice(behind.indexOf(job), 1)
      job.background = false
      waiting.push(job)
    }
    return entry
  }
  const loading = entry?.status === 'ready' ? { ...entry, until: Number.POSITIVE_INFINITY, refreshing: true } : { status: 'loading', until: Number.POSITIVE_INFINITY }
  data.set(key, loading)
  const settle = told => {
    if (data.get(key) !== loading) return
    const next = answered(told, entry)
    if (next) data.set(key, next)
    else data.delete(key)
    if (next?.pending) toldAgain({ repoId, number })
  }
  const job = { key, background, review, listed, remaining: review && remaining, pull: { repoId, number }, settle }
  queued.set(key, job)
  ;(background ? behind : waiting).push(job)
  readNext()
  return loading
}

// Those showing `pull` told again once what it awaits may be built.
const toldAgain = pull => { setTimeout(() => changed(pull), PENDING_MS).unref?.() }

// What `told` is held as; on a failure, `entry` as read before, asked again RETRY_MS later
// (on an abort at once), or else the failure (on an abort none). One the server kept (`kept`)
// may be a week old, which nothing would say: not shown once it can't be read.
function answered(told, entry) {
  let failure = told instanceof Error ? told : null
  if (!failure) {
    try {
      // Its line counts held before its rows ask for them (npm-delta.js).
      if (Array.isArray(told?.deltas)) seedNpmDeltas(told.deltas)
      // The app's users it names kept: one telling none forgets none.
      const answer = checked(told?.users ? knowGithubUsers(told) : told)
      return { status: 'ready', until: Date.now() + (answer.pending ? PENDING_MS : KEEP_MS), ...answer }
    } catch (err) { failure = err }
  }
  if (failure?.name === 'AbortError') return entry?.status === 'ready' ? entry : null
  if (entry?.status === 'ready' && !entry.kept) return { ...entry, until: Date.now() + RETRY_MS }
  return { status: 'error', until: Date.now() + RETRY_MS, error: failure?.message || 'Its lockfiles could not be read.' }
}

// A repository's pull requests' answers told together (`answers`, by number), held as those
// asked are. Those `kept` from an earlier read are held already old where none is, so any
// asking for them shows them while reading them again.
export function seedPullDependencies(repoId, answers, review = false, { kept = null, remaining = false } = {}) {
  const data = sessionHeld()
  for (const [number, told] of answers) {
    const key = heldKey(repoId, number, review, { remaining })
    if (kept !== null) {
      if (data.has(key) || told instanceof Error) continue
      const next = answered(told, null)
      if (next?.status === 'ready') data.set(key, { ...next, until: 0, kept })
      changed({ repoId, number })
      continue
    }
    const job = queued.get(key)
    if (job) {
      const list = job.background ? behind : waiting
      list.splice(list.indexOf(job), 1)
      queued.delete(key)
    }
    const next = answered(told, null)
    if (next) data.set(key, next)
    if (next?.pending) toldAgain({ repoId, number })
    changed({ repoId, number })
  }
}

// `pulls` held with their review made old at once (`stale`), as reviews their versions count
// changed, so those showing them ask again; their `remaining` answers too unless told anew.
export function staleReviews(pulls, { remaining = true } = {}) {
  const data = sessionHeld()
  for (const pull of pulls) {
    const keys = [heldKey(pull.repoId, pull.number, true), ...remaining ? [heldKey(pull.repoId, pull.number, true, { remaining })] : []]
    const entries = keys.map(key => [key, data.get(key)]).filter(([, entry]) => entry?.status === 'ready' && !entry.refreshing)
    for (const [key, entry] of entries) data.set(key, { ...entry, until: 0, stale: true })
    if (entries.length > 0) changed(pull)
  }
}

// What a pull request adds as held, however old, nothing asked: null where nothing is.
export function heldPullDependencies(repoId, number, review = false) {
  return sessionHeld().get(heldKey(repoId, number, review)) ?? null
}

// `work` of an answer's lockfiles and review, worked out once, as they never change.
const worked = new WeakMap()
const once = (name, answer, work) => remembered(keep(worked, answer.lockfiles, () => new Map()), name, [answer.review], () => work(answer))

// Each version an answer adds, once across its directories, new packages (`fresh`) first.
// One new in one directory and an update in another is an update, its review the less
// passing of theirs, its draft one against the base it is reviewed against now.
export const addedVersions = answer => once('added', answer, ({ lockfiles, review }) => {
  const all = new Map(), drafted = []
  for (const pkg of lockfiles.flatMap(dir => dir.added ?? [])) {
    const key = versionKey(pkg)
    if (pkg.draft) drafted.push(pkg)
    const had = all.get(key)
    if (!had) { all.set(key, pkg); continue }
    const { reviews: _reviews, baseline: _baseline, reviewed: _reviewed, unsupported: _unsupported, reviewers: _reviewers, base: _base, draft: _draft, ...version } = had
    all.set(key, { ...version, ...pkg.was || had.was ? { was: [...new Set([...had.was ?? [], ...pkg.was ?? []])] } : {}, ...patchedOf(had, pkg),
      ...!had.yours && pkg.yours ? { yours: pkg.yours } : {}, ...bothReviewed(had, pkg, review) })
  }
  for (const pkg of drafted) {
    const key = versionKey(pkg), version = all.get(key)
    if (version !== pkg && !version.draft && draftedAs(pkg, version, review)) all.set(key, { ...version, draft: pkg.draft })
  }
  const versions = [...all.values()]
  const fresh = versions.filter(pkg => !pkg.was)
  return { versions: [...fresh, ...versions.filter(pkg => pkg.was)], fresh: fresh.length, updated: versions.length - fresh.length, more: lockfiles.some(dir => dir.more > 0),
    toReview: review?.toReview ?? versions.filter(pkg => reviewOf(pkg, review) === 'wanted').length }
})

// Whether a directory's row is reviewed against the same base as the merged `version`.
function draftedAs(pkg, version, review) {
  const [own, now] = [reviewBase(pkg, review), reviewBase(version, review)]
  return own?.name === now?.name && own?.version === now?.version
}

// The patch of a version two directories lock patched alike: the first's,
// else the other's where only it tells its file, which a review needs.
const patchedOf = (had, pkg) => !had.patch?.path && pkg.patch?.path ? { patch: pkg.patch } : {}

// The review of a version two directories lock: the less passing of theirs, of fewer reviews
// where both want them.
const PASSING = { unsupported: 0, wanted: 1, passed: 2, baseline: 3 }
function bothReviewed(had, pkg, review) {
  const passing = one => PASSING[reviewOf(one, review)] ?? 4
  const less = passing(pkg) < passing(had) || (passing(pkg) === passing(had) && (pkg.reviews ?? Infinity) < (had.reviews ?? Infinity)) ? pkg : had
  const { unsupported, baseline, reviewed, reviews, rejected, reviewers, base } = less
  const commented = Math.max(had.commented ?? 0, pkg.commented ?? 0)
  return { ...base ? { base } : {}, ...unsupported ? { unsupported } : baseline ? { baseline } : reviewed ? { reviewed }
    : reviews == null ? {} : { reviews, ...rejected ? { rejected } : {}, ...commented > 0 ? { commented } : {}, ...reviewers ? { reviewers } : {} } }
}

// A version's review where its pull request's is in effect; null where it tells none (a
// file of the project's).
export function reviewOf(pkg, review) {
  if (!review) return null
  if (pkg.unsupported) return 'unsupported'
  if (pkg.baseline) return 'baseline'
  if (pkg.reviewed) return 'passed'
  if (pkg.reviews == null) return null
  return pkg.reviews >= review.required && !pkg.rejected ? 'passed' : 'wanted'
}

// The versions an answer adds that its reader may review: npm's, wanting reviews, a patched one's patch file known.
export const reviewableVersions = answer => answer.review?.canReview ? addedVersions(answer).versions.filter(pkg => pkg.source === 'registry' && pkg.version
  && reviewOf(pkg, answer.review) === 'wanted' && (!pkg.patch || Boolean(pkg.patch.path && answer.head))) : []

// The versions an answer lists wanting reviews, and how many it wants in
// all, some past those listed (`untold`).
export function wantedOf(answer) {
  const told = addedVersions(answer).versions.filter(pkg => reviewOf(pkg, answer.review) === 'wanted')
  const toReview = Math.max(answer.review.toReview ?? told.length, told.length)
  return { told, toReview, untold: toReview - told.length }
}

// How many versions an answer wants reviewed, where more than one or `always`; and where only
// a lockfile asks for some (`!`), how many Stasis reaches.
const STASIS_MARK = html`<img class="team-deps-stasis" src="./stasis.svg" alt="by Stasis">`
export function depsCount(answer, always = false) {
  const { told, toReview, untold: past } = wantedOf(answer), alone = told.filter(pkg => pkg.unreached).length
  if (!always && toReview < 2 && alone === 0) return nothing
  const reached = toReview - past - alone
  const said = `${grouped(reached)} by Stasis, ${grouped(alone)} only lockfile${past > 0 ? `, ${grouped(past)} more not listed` : ''}`
  return html`<span class="team-deps-count">${grouped(toReview)} ${toReview === 1 ? 'dep' : 'deps'}${alone > 0
    ? html`<span class="team-deps-reach" data-tooltip=${said}>(${grouped(reached)}${past > 0 ? '+' : ''} ${STASIS_MARK})</span>`
    : nothing}</span>`
}

// What a version only its lockfile asks for says of that, and its mark.
export const UNREACHED_SAID = 'only lockfile, not stasis.config.json'
export const unreachedMark = pkg => pkg.unreached ? html`<span class="team-deps-unreached" role="img" aria-label=${`Needed by ${UNREACHED_SAID}`}>!</span>` : nothing

// Whether `pkg` passes by its pull request's comments alone (`byComments`),
// which its reviewed dependencies take in only once merged.
export const passedByComments = (pkg, review) => Boolean(review?.byComments) && pkg.commented > 0 && !pkg.reviewed && reviewOf(pkg, review) === 'passed'

// The other versions an answer's lockfiles lock wanting reviews, each once,
// and how many in all (`count`, as its review tells, else its directories).
export const unreviewedVersions = answer => once('unreviewed', answer, ({ lockfiles, review }) => {
  const all = new Map()
  for (const pkg of lockfiles.flatMap(dir => dir.unreviewed ?? [])) {
    const key = versionKey(pkg)
    const had = all.get(key)
    all.set(key, had ? { ...had, ...patchedOf(had, pkg) } : pkg)
  }
  return { versions: [...all.values()], count: review?.unreviewed ?? all.size + lockfiles.reduce((more, dir) => more + (dir.moreUnreviewed ?? 0), 0) }
})

// What fails a pull request's review where in effect: the versions locked that can't be
// reviewed, the directories whose lockfiles couldn't be read (`unread`), how many versions
// past those checked (`unchecked`), and lockfiles left unread (`cut`). Null where nothing does.
export const reviewFailures = answer => once(answer.cut ? 'failures-cut' : 'failures', answer, ({ lockfiles, cut, review }) => {
  if (!review) return null
  const all = new Map()
  for (const pkg of lockfiles.flatMap(dir => dir.unsupported ?? [])) {
    const key = `${pkg.source}\0${pkg.name}@${pkg.version ?? ''}\0${pkg.from ?? ''}`
    if (!all.has(key)) all.set(key, pkg)
  }
  const sum = field => lockfiles.reduce((total, dir) => total + (dir[field] ?? 0), 0)
  const failed = { versions: [...all.values()], count: review.unsupported ?? all.size + sum('moreUnsupported'), unread: lockfiles.filter(dir => dir.error && !isPending(dir)), unchecked: sum('moreLocked'), cut }
  return failed.count > 0 || failed.unread.length > 0 || failed.unchecked > 0 || cut ? failed : null
})
