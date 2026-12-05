import { managedFetch } from '../../client/managed/request.js'
import { managedAppState } from './state.js'
import { reportRepoGithub } from '@preventive/report'
import { commonFileDirectory } from '../../common/managed/repository-alias.ts'

// `signal` and the managed session's end, whichever comes first.
const sessionSignal = signal => signal ? AbortSignal.any([signal, managedAppState.sessionController.signal]) : managedAppState.sessionController.signal
const sessionChanged = () => new DOMException('Managed session changed', 'AbortError')
const json = response => response.json()

export async function fetchManagedBundleCatalog({ signal } = {}) {
  signal = sessionSignal(signal)
  signal.throwIfAborted()
  const response = await managedFetch('/api/admin/bundles', { credentials: 'same-origin', signal })
  signal.throwIfAborted()
  if (!response.ok) throw Object.assign(new Error(`Bundle catalogue request failed (${response.status})`), { status: response.status })
  const data = await response.json()
  signal.throwIfAborted()
  return data.bundles ?? []
}

// Metadata may survive navigation in managed app memory. Source bodies belong
// only to the active view; neither is persisted to browser storage.
async function requestBundle(id, part, signal) {
  const generation = managedAppState.generation
  const response = await managedFetch(`/api/bundles/${encodeURIComponent(id)}/${part}`, { credentials: 'same-origin', signal })
  signal?.throwIfAborted()
  if (!response.ok) throw Object.assign(new Error(`Bundle ${part} request failed (${response.status})`), { status: response.status })
  const data = part === 'contents' ? await response.text() : await response.json()
  signal?.throwIfAborted()
  if (generation !== managedAppState.generation) throw sessionChanged()
  return data
}
export function fetchBundleMetadata(id, { signal } = {}) {
  return managedAppState.load(`bundle-metadata:${id}`, 'bundle metadata', requestSignal => requestBundle(id, 'metadata', requestSignal), { signal, retryInvalidated: true })
}

// The location editor handles failures inline. Its reference read must stop
// with that editor instead of leaving a shared request that can raise a toast.
export async function fetchBundleOrigin(id, { signal } = {}) {
  signal = sessionSignal(signal)
  const data = await requestBundle(id, 'metadata', signal)
  const repo = data?.bundle?.repo ?? null
  const github = reportRepoGithub({ repo })
  if (!github) return repo
  const params = new URLSearchParams({ repo: github, directory: repo.directory ?? '' })
  // The metadata already has file paths; resources count, directory captures
  // do not. No source bodies need to be requested to refine this suggestion.
  const unsized = new Set(data.unsized ?? [])
  const filePrefix = commonFileDirectory((data.files ?? []).filter(([path, size]) => size != null || unsized.has(path)).map(([path]) => path))
  if (filePrefix) params.set('filePrefix', filePrefix)
  const response = await managedFetch(`/api/admin/repositories/resolve?${params}`, { credentials: 'same-origin', cache: 'no-store', signal })
  signal.throwIfAborted()
  if (!response.ok) throw new Error(`Repository suggestion request failed (${response.status})`)
  const { location } = await response.json()
  signal.throwIfAborted()
  if (!location) return repo
  return { ...repo, github: location.github, ...(location.mapped ? { directory: location.directory } : {}), repoId: location.repoId }
}

export async function fetchBundleContents(id, { signal } = {}) {
  signal = sessionSignal(signal)
  try { return await requestBundle(id, 'contents', signal) }
  catch (err) {
    if (err.name !== 'AbortError') managedAppState.notify(`Couldn't load bundle contents: ${err.message}`)
    throw err
  }
}

// Advisory queries send only the bundle identity; inventory stays server-owned.
// Of one scope where given (bundleScopes): a reason's, or an entry point's (`entry:<path>`) instead.
export function fetchBundleAdvisories(id, teamId, scope = '', repoAdvisories = false, details = false) {
  const asked = scope ? `${scope.startsWith('entry:') ? 'entry' : 'reason'}=${encodeURIComponent(scope.slice(scope.indexOf(':') + 1))}` : ''
  const params = [teamId ? `team=${encodeURIComponent(teamId)}` : '', asked, repoAdvisories ? 'repoAdvisories=true' : '', details ? 'details=true' : ''].filter(Boolean).join('&')
  const part = `advisories${params ? `?${params}` : ''}`
  return requestBundle(id, part, managedAppState.sessionController.signal)
}

// Why a pnpm patch of a version couldn't be read of its repository, or
// applied (server-managed/npm-patch.ts), as Review reads one.
export const PATCH_ERRORS = {
  'patch-not-found': 'The patch isn’t at the commit it was looked for at.',
  'patch-mismatch': 'The file at the commit the patch was read at isn’t the patch its lockfile names.',
  'patch-unreadable': 'The patch is written so that pnpm versions, or macOS and Windows, may apply it differently.',
  'patch-unsupported': 'The patch changes a file’s bytes, or gives it a mode other than 644 or 755, which isn’t reviewed here.',
  'patch-does-not-apply': 'The patch doesn’t apply to this version, though pnpm may still install part of it.',
  'patch-too-large': 'The patch is too large to read here.',
  'no-repository': 'The repository the patch is in isn’t available to you.',
  'no-directory': 'Only some of the repository the patch is in is available to you.',
  'github-token-required': 'Reading the patch needs your GitHub sign-in.',
  'patch-not-kept': 'The patch isn’t kept here: a review of a version it patches keeps it, as does a team’s Dependencies tab of its repository’s default branch.',
}
// A patch's fields as the npm endpoints take them, where `patch` names one
// (`{ hash, repoId, commit, path }`).
const patchParams = patch => patch ? { patchHash: patch.hash,
  ...patch.repoId == null ? {} : { patchRepoId: String(patch.repoId), patchCommit: patch.commit }, ...patch.path == null ? {} : { patchPath: patch.path } } : {}

const NPM_ERRORS = {
  ...PATCH_ERRORS,
  'bad-tarball': "This package's tarball couldn't be read.",
  'tarball-conflict': "This package's tarball isn't shown, as it doesn't install as one set of files: it holds two different files at one path, or at paths that are one on macOS or Windows, or a file within another, which installers each install their own way.",
  'upstream-invalid': "The npm registry's answer for this package couldn't be read.",
  'upstream-too-large': "The npm registry's answer for this package is too large to read here.",
  400: 'Not an npm package name and version.',
  404: 'No such package version, or it is not available to you.',
  413: 'This package is too large to open here.',
  429: 'Too many packages are loading. Try again shortly.',
  502: "The npm registry couldn't be reached.",
}

// Reads made ahead of their readers, by URL. The first request() for one
// within PREFETCH_MS, in the same session, takes its answer; a failed or
// refused one is read anew; one nobody takes in time is aborted.
const PREFETCH_MS = 15_000
const prefetched = new Map()

function prefetch(url) {
  if (prefetched.has(url)) return
  const unread = new AbortController()
  const reading = managedFetch(url, { credentials: 'same-origin', signal: AbortSignal.any([unread.signal, managedAppState.sessionController.signal]) })
  reading.catch(() => {})
  const entry = { reading, until: Date.now() + PREFETCH_MS, generation: managedAppState.generation }
  prefetched.set(url, entry)
  setTimeout(() => {
    if (prefetched.get(url) !== entry) return
    prefetched.delete(url)
    unread.abort()
  }, PREFETCH_MS)
}
function takePrefetched(url, generation) {
  const entry = prefetched.get(url)
  if (!entry) return null
  prefetched.delete(url)
  return entry.until > Date.now() && entry.generation === generation ? entry.reading : null
}
// `promise`, or `signal`'s abort, whichever comes first.
const abortable = (promise, signal) => new Promise((resolve, reject) => {
  const abort = () => reject(signal.reason)
  if (signal.aborted) { abort(); return }
  signal.addEventListener('abort', abort, { once: true })
  promise.then(resolve, reject).finally(() => signal.removeEventListener('abort', abort))
})

// A read that a session change aborts, its failures named by `errors` (by
// error code, else status); a prefetched answer is taken for a GET.
export async function request(url, errors, read, signal, init = {}) {
  signal = sessionSignal(signal)
  const generation = managedAppState.generation
  const ask = () => managedFetch(url, { credentials: 'same-origin', ...init, signal })
  const ahead = init.method ? null : takePrefetched(url, generation)
  const taken = ahead && await abortable(ahead, signal).then(answer => answer.ok ? answer : null, err => { if (signal.aborted) throw err; return null })
  const response = taken || await ask()
  signal.throwIfAborted()
  if (!response.ok) {
    const body = await response.json().catch(() => null)
    const code = body?.error ?? null
    // A failure naming the commit it was read at (a directory too large) keeps it.
    throw Object.assign(new Error(errors[code] ?? errors[response.status] ?? `Request failed (${response.status})`), { status: response.status, code,
      ...typeof body?.commit === 'string' ? { commit: body.commit } : {} })
  }
  const data = await read(response)
  signal.throwIfAborted()
  if (generation !== managedAppState.generation) throw sessionChanged()
  return data
}

// npm package reads are never kept: the server checks access, against the
// registry, on every one.
// An npm read's address, as its read and one read ahead name it.
const npmUrl = (part, params) => `/api/npm/${part}?${new URLSearchParams(params)}`
const requestNpm = (part, params, signal) => request(npmUrl(part, params), NPM_ERRORS, json, signal)

const REPOSITORY_CODE_ERRORS = {
  'no-repository': 'This repository is not available to you.',
  'no-directory': 'This directory is not at that commit, or not available to you.',
  'directory-too-large': 'This directory is too large to open here. Open one of its directories instead.',
  'directory-unreadable': 'GitHub’s archive of this directory couldn’t be read here, as when a symlink in it points outside the repository.',
  'repository-busy': 'Too many directories and packages are loading. Try again shortly.',
  'repository-changed': 'The repository changed while it was read. Try again.',
  'github-rate-limited': 'GitHub’s API rate limit has been reached. Try again later.',
  'github-unauthorized': 'GitHub authentication has expired or was revoked. Sign in again.',
  'github-status-403': 'GitHub denied this request. Check repository access and the GitHub App’s read permissions.',
  'github-malformed': 'GitHub’s archive of this directory could not be verified against its commit.',
  'github-unreachable': 'Could not connect to GitHub. Try again shortly.',
  'github-moved': 'GitHub moved this repository, as when it is renamed. Try again shortly.',
  'github-timeout': 'GitHub took too long to answer. Try again shortly.',
  400: 'Not a repository directory and commit.',
  403: 'Repository access is required to read its files.',
  404: 'This repository, commit or directory is unavailable.',
  413: 'This directory is too large to open here.',
  429: 'Too many directories and packages are loading. Try again shortly.',
  502: 'GitHub couldn’t be reached.',
}

// A repository's `part`, its failures named by `errors`.
const requestRepository = (part, params, signal, errors = REPOSITORY_CODE_ERRORS) =>
  request(`/api/admin/repositories/${part}?${new URLSearchParams(params)}`, errors, json, signal)

// A repository's directory at a revision (`ref`: a commit, `heads/<branch>`,
// `tags/<tag>`, or '' for the default branch's head), for the code viewer:
// never kept, as the server checks access, against GitHub, on every read.
export function fetchRepositoryCode(repoId, ref, path, { signal } = {}) {
  return requestRepository('code', { repoId, ref, path }, signal)
}

// The code viewer header's choices: browsable repositories, a repository's
// branches and tags, and a directory's entries.
export async function fetchBrowsableRepositories({ signal } = {}) {
  return (await requestRepository('browsable', {}, signal)).repos ?? []
}

export function fetchRepositoryRefs(repoId, { signal } = {}) {
  return requestRepository('refs', { repoId }, signal)
}

// With `commitOnly`, the commit alone, no entries listed.
export function fetchRepositoryContents(repoId, ref, path, { signal, commitOnly = false } = {}) {
  return requestRepository('contents', { repoId, ref, path, ...commitOnly ? { listing: 'none' } : {} }, signal)
}

const REPOSITORY_HISTORY_ERRORS = {
  ...REPOSITORY_CODE_ERRORS,
  'no-directory': 'This directory’s history is not available to you.',
  'github-malformed': 'GitHub answered with a history that couldn’t be read.',
  'github-token-required': 'Reading every branch needs your GitHub sign-in.',
  400: 'Not a repository’s history.',
}

// The History tab's commits, a `page` at a time from a revision, or across
// the most recently updated branches (`all`), on from those `from` names.
export function fetchRepositoryHistory(repoId, ref, path, { page = 1, all = false, fresh = false, from = null, signal } = {}) {
  return requestRepository('history', { repoId, ref, path, page, ...all ? { all: 'true' } : {}, ...fresh ? { fresh: 'true' } : {},
    ...from ? { from: from.join(',') } : {} }, signal, REPOSITORY_HISTORY_ERRORS)
}

const REPOSITORY_CHANGES_ERRORS = {
  ...REPOSITORY_HISTORY_ERRORS,
  'no-directory': 'This directory’s changes are not available to you.',
  'github-malformed': 'GitHub answered with a commit’s files that couldn’t be read.',
  400: 'Not a repository’s commits.',
}

// The files each of the commits `shas` names changes within `path`, as
// Replay plays them, fifty commits at most.
export function fetchRepositoryChanges(repoId, path, shas, { signal } = {}) {
  return requestRepository('changes', { repoId, path, shas: shas.join(',') }, signal, REPOSITORY_CHANGES_ERRORS)
}

// The files commit `commit` holds within `path`, which Replay starts from.
export function fetchRepositoryTree(repoId, path, commit, { signal } = {}) {
  return requestRepository('tree', { repoId, path, commit }, signal, REPOSITORY_CHANGES_ERRORS)
}

const REPOSITORY_ISSUES_ERRORS = {
  ...REPOSITORY_CODE_ERRORS,
  'no-directory': 'Issues and pull requests show only with access to the whole repository.',
  'github-malformed': 'GitHub answered with a list that couldn’t be read.',
  'github-token-required': 'Reading issues and pull requests needs your GitHub sign-in.',
  'github-status-403': 'GitHub refused to list these. The GitHub App reading this repository needs Issues: read and Pull requests: read, which an owner of its installation approves.',
  400: 'Not a repository’s issues or pull requests.',
}

// The Issues and Pull requests tabs' tiles (`kind` 'issues' or 'pulls'): those
// open or closed (`state`), a page at a time, on from the cursor `after`.
const issuesUrl = (repoId, kind, state, after) => `/api/admin/repositories/issues?${new URLSearchParams({ repoId, kind, state, ...after ? { after } : {} })}`
export function fetchRepositoryIssues(repoId, kind, { state = 'open', after = null, signal } = {}) {
  return request(issuesUrl(repoId, kind, state, after), REPOSITORY_ISSUES_ERRORS, json, signal)
}

const REPOSITORY_AGENTS_ERRORS = {
  ...REPOSITORY_ISSUES_ERRORS,
  'no-directory': 'Agents show only with access to the whole repository.',
  'github-token-required': 'Reading what the agents did needs your GitHub sign-in.',
  400: 'Not a repository’s agents.',
}

// The Agents tab's artifacts: a page of pull requests and of the default
// branch's commits, on from the cursors `pulls` and `commits` (the first
// page, naming neither, with issues and branches).
const agentsUrl = (repoId, pulls, commits) => `/api/admin/repositories/agents?${new URLSearchParams({ repoId, ...pulls ? { pulls } : {}, ...commits ? { commits } : {} })}`
export function fetchRepositoryAgents(repoId, { pulls = null, commits = null, signal } = {}) {
  return request(agentsUrl(repoId, pulls, commits), REPOSITORY_AGENTS_ERRORS, json, signal)
}

const REPOSITORY_ITEM_ERRORS = {
  ...REPOSITORY_ISSUES_ERRORS,
  'github-not-found': 'GitHub has no issue or pull request of that number here.',
  400: 'Not an issue or pull request of a repository.',
}

// An issue or pull request, as its popup shows it, with its description.
export function fetchRepositoryItem(repoId, number, { signal } = {}) {
  return requestRepository('item', { repoId, number }, signal, REPOSITORY_ITEM_ERRORS)
}

const REPOSITORY_PULL_ERRORS = {
  ...REPOSITORY_CODE_ERRORS,
  'no-directory': 'A pull request’s changes show only with access to the whole repository.',
  'github-not-found': 'GitHub has no pull request of that number here.',
  'github-malformed': 'GitHub answered with a pull request that couldn’t be read.',
  'github-token-required': 'Reading a pull request needs your GitHub sign-in.',
  'github-status-403': 'GitHub refused to read this pull request. The GitHub App reading this repository needs Contents: read and Pull requests: read, which an owner of its installation approves.',
  400: 'Not a pull request of a repository.',
}

// A pull request as its diff page shows it, with the commits its changes
// read between: its merge base (`baseCommit`) and its head (`headCommit`).
export function fetchRepositoryPull(repoId, number, { signal } = {}) {
  return requestRepository('pull', { repoId, number }, signal, REPOSITORY_PULL_ERRORS)
}

const PULL_DEPENDENCIES_ERRORS = {
  ...REPOSITORY_ITEM_ERRORS,
  'github-not-found': 'GitHub has no pull request of that number here.',
  'github-malformed': 'GitHub answered with a pull request or lockfile that couldn’t be read.',
  'github-status-403': 'GitHub refused to read its lockfiles. The GitHub App reading this repository needs Contents: read and Pull requests: read, which an owner of its installation approves.',
  400: 'Not a pull request of a repository.',
}

// The versions a pull request's lockfiles add against its base, by directory,
// an update's with its old version; with `review`, each's review where its
// repository reviews dependencies; with `listed`, by the commits the Pull
// requests page it is listed on names; with `remaining` too, but those
// its reader reviewed.
const pullDependencyFlags = ({ review, listed, remaining }) => ({ ...review ? { review: '1' } : {}, ...listed ? { listed: '1' } : {},
  ...review && remaining ? { remaining: '1' } : {} })
export function fetchPullDependencies(repoId, number, { review = false, listed = false, remaining = false, signal } = {}) {
  return requestRepository('pull-dependencies', { repoId, number, ...pullDependencyFlags({ review, listed, remaining }) }, signal, PULL_DEPENDENCIES_ERRORS)
}
// Several pull requests' at once, by number: each answer, or why GitHub failed it.
export async function fetchPullDependenciesOf(repoId, numbers, { review = false, listed = false, remaining = false, signal } = {}) {
  const { pulls, users, deltas } = await requestRepository('pull-dependencies', { repoId, numbers: numbers.join(','), ...pullDependencyFlags({ review, listed, remaining }) },
    signal, PULL_DEPENDENCIES_ERRORS)
  return pullAnswers(pulls, users, deltas)
}
// Each with the users the answer names and the counted `deltas`.
const pullAnswers = (pulls, users, deltas) => new Map((Array.isArray(pulls) ? pulls : []).filter(pull => Number.isSafeInteger(pull?.number)).map(pull => [pull.number,
  typeof pull.error === 'string' ? Object.assign(new Error(PULL_DEPENDENCIES_ERRORS[pull.error] ?? `It couldn’t be read (${pull.error}).`), { code: pull.error })
    : { ...pull, ...users ? { users } : {}, ...Array.isArray(deltas) && deltas.length > 0 ? { deltas } : {} }]))

// Why the default branch's versions wanting review couldn't be read.
const BRANCH_DEPENDENCIES_ERRORS = {
  ...REPOSITORY_ITEM_ERRORS,
  'github-not-found': 'GitHub has none of a lockfile it lists on the default branch.',
  'github-malformed': 'GitHub answered with a lockfile that couldn’t be read.',
  'github-status-403': 'GitHub refused to read its lockfiles. The GitHub App reading this repository needs Contents: read, which an owner of its installation approves.',
  400: 'Not a repository.',
}
// What a bundle's npm versions want of review, as locked at the commit it
// was built from (GET /api/bundles/:id/dependency-review); `{ review: null }`
// where none is in effect for the reader.
const BUNDLE_DEPENDENCY_REVIEW_ERRORS = {
  ...BRANCH_DEPENDENCIES_ERRORS,
  'no-bundle': 'This bundle is not available to you.',
  'bundle-unavailable': 'This bundle’s packages couldn’t be read.',
  'directory-package-malformed': 'This bundle records a package installed from a directory with an integrity, or naming no directory.',
  'payload-too-large': 'This bundle holds too many packages to check here.',
  'repository-changed': 'The bundle or its repository changed while it was read. Try again.',
  'github-not-found': 'GitHub has none of the commit this bundle was built from, or of a lockfile it lists there.',
  400: 'Not a bundle.',
}
export function fetchBundleDependencyReview(id, { signal } = {}) {
  return request(`/api/bundles/${encodeURIComponent(id)}/dependency-review`, BUNDLE_DEPENDENCY_REVIEW_ERRORS, json, signal)
}

// A bundle's last validation (`{ validation }`, null for none); POSTed, it
// is validated anew: its code against GitHub, its dependencies upstream.
const BUNDLE_VALIDATION_ERRORS = {
  ...BUNDLE_DEPENDENCY_REVIEW_ERRORS,
  'unsupported-bundle': 'Only Stasis bundles are validated.',
  'validation-busy': 'Other bundles are being validated. Try again shortly.',
  'validation-failed': 'The validation failed. Try again.',
  'csrf-missing': 'Your session is missing its request token. Reload the page.',
  'csrf-mismatch': 'Your session changed. Reload the page.',
  429: 'Other bundles are being validated. Try again shortly.',
}
const validationUrl = id => `/api/bundles/${encodeURIComponent(id)}/validation`
export function fetchBundleValidation(id, { signal } = {}) {
  return request(validationUrl(id), BUNDLE_VALIDATION_ERRORS, json, signal)
}
export function runBundleValidation(id, csrfToken, { signal } = {}) {
  return request(validationUrl(id), BUNDLE_VALIDATION_ERRORS, response => response.json().catch(() => null), signal, { method: 'POST', headers: { 'x-csrf-token': csrfToken } })
}

// A team's Dependencies tab, of `repoIds` or all, in one request (GET
// /api/teams/:id/dependencies, http.ts handleTeamDependencies): `onLine` with
// each line as it comes, failures (`error`, `pulls.error`) said in words and
// `dependencies` as fetchPullDependenciesOf gives them; with `kept`, those
// kept of each repository from its last read first, a line each (`kept`).
const TEAM_DEPENDENCIES_ERRORS = { 'no-team': 'This team is not available to you.', 400: 'Not a team’s repositories.' }
const GITHUB_FAILED = 'GitHub failed to answer. Try again shortly.'
const UNREAD_PULLS_ERRORS = { ...REPOSITORY_ISSUES_ERRORS, 'github-status-502': GITHUB_FAILED, 'github-status-504': GITHUB_FAILED, 'time-up': 'Reading them took too long.' }
const unreadPulls = error => `Not all its open pull requests were read. ${UNREAD_PULLS_ERRORS[error] ?? `(${error})`}`
export function fetchTeamDependencies(teamId, onLine, { repoIds = null, kept = false, signal } = {}) {
  const params = new URLSearchParams({ ...repoIds ? { repoIds: repoIds.join(',') } : {}, ...kept ? { kept: '1' } : {} })
  const query = params.size > 0 ? `?${params}` : ''
  return request(`/api/teams/${encodeURIComponent(teamId)}/dependencies${query}`, TEAM_DEPENDENCIES_ERRORS, async response => {
    for await (const line of sessionLines(response)) {
      if (typeof line.error === 'string') {
        onLine({ ...line, error: BRANCH_DEPENDENCIES_ERRORS[line.error] ?? BRANCH_DEPENDENCIES_ERRORS[line.status] ?? `It couldn’t be read (${line.error}).`, code: line.error })
        continue
      }
      onLine({ ...line, ...Array.isArray(line.dependencies) ? { dependencies: pullAnswers(line.dependencies, line.users) } : {},
        ...typeof line.pulls?.error === 'string' ? { pulls: { ...line.pulls, error: unreadPulls(line.pulls.error) } } : {} })
    }
  }, signal)
}

// Those of `versions` (`{ name, version }` each), the npm versions team
// `teamId`'s Dependencies tab shows, whose reviews counting for its
// repositories were published or revoked since `since`, the server's `now`
// an earlier answer told (POST /api/teams/:id/dependency-reviews/changed):
// `{ now, versions }`, or, with no `since`, `{ now }` alone.
export function fetchTeamReviewChanges(teamId, since, versions, csrfToken, { signal } = {}) {
  const body = JSON.stringify({ since, versions: versions.map(({ name, version }) => [name, version]) })
  return request(`/api/teams/${encodeURIComponent(teamId)}/dependency-reviews/changed`, TEAM_DEPENDENCIES_ERRORS, response => response.json().then(told => ({
    now: Number.isSafeInteger(told?.now) ? told.now : null,
    versions: Array.isArray(told?.versions) ? told.versions.flatMap(one => Array.isArray(one) && typeof one[0] === 'string' && typeof one[1] === 'string' ? [{ name: one[0], version: one[1] }] : []) : [],
  })), signal, { method: 'POST', headers: { 'content-type': 'application/json', 'x-csrf-token': csrfToken }, body })
}

const REPOSITORY_PULSE_ERRORS = {
  ...REPOSITORY_ISSUES_ERRORS,
  'no-directory': 'Pulse shows only with access to the whole repository.',
  'github-malformed': 'GitHub answered with statistics that couldn’t be read.',
  'github-token-required': 'Reading a repository’s pulse needs your GitHub sign-in.',
  'github-status-403': 'GitHub refused to read these. The GitHub App reading this repository needs Contents, Issues and Pull requests: read, which an owner of its installation approves.',
  400: 'Not a repository’s pulse.',
}

// The Pulse tab's: the default branch's statistics over the last year, and
// the pull requests and issues of the last `weeks` weeks.
const pulseUrl = (repoId, weeks) => `/api/admin/repositories/pulse?${new URLSearchParams({ repoId, weeks })}`
export function fetchRepositoryPulse(repoId, weeks, { signal } = {}) {
  return request(pulseUrl(repoId, weeks), REPOSITORY_PULSE_ERRORS, json, signal)
}

// The first read an Activity view opening on `tab` makes, prefetched while
// its bundle loads (repository-code.js).
export function prefetchActivity(repoId, tab, { state = 'open', weeks = 4 } = {}) {
  if (tab === 'issues' || tab === 'pulls') prefetch(issuesUrl(repoId, tab, state, null))
  else if (tab === 'agents') prefetch(agentsUrl(repoId, null, null))
  else if (tab === 'pulse') prefetch(pulseUrl(repoId, weeks))
}

// The Pulse tab's pull requests and issues of the days `from` to `to`
// (YYYY-MM-DD; none, on) and of any of `authors` (GitHub logins).
export function fetchRepositoryPulseItems(repoId, weeks, { from, to = null, authors = [] }, { signal } = {}) {
  return requestRepository('pulse/items', { repoId, weeks, from, ...to === null ? {} : { to }, ...authors.length > 0 ? { authors: authors.join(',') } : {} },
    signal, REPOSITORY_PULSE_ERRORS)
}

// A version's manifest and files; with `patch`, its files alone, as the
// patch changes them, and the patch.
export function fetchNpmPackage(name, version, { signal, patch = null } = {}) {
  return requestNpm('package', { name, version, ...patchParams(patch) }, signal)
}
// A version read ahead of the fetchNpmPackage that takes it, as a review
// reads the one it is against while it reads the one reviewed.
export const prefetchNpmPackage = (name, version) => { prefetch(npmUrl('package', { name, version })) }

export function fetchNpmVersions(name, { signal } = {}) {
  return requestNpm('versions', { name }, signal)
}

export function fetchNpmStats(name, { signal } = {}) {
  return requestNpm('stats', { name }, signal)
}

export function fetchNpmAdvisories(name, { signal } = {}) {
  return requestNpm('advisories', { name }, signal)
}

export function fetchNpmTags(name, version, { signal } = {}) {
  return requestNpm('tags', { name, version }, signal)
}

export function fetchNpmSocket(name, version, { signal } = {}) {
  return requestNpm('socket', { name, version }, signal)
}

// A version's risk, against `otherVersion` where given, as the server alone
// works it out (server-managed/npm-risk.ts).
export function fetchNpmRisk(name, version, otherVersion = null, { signal } = {}) {
  return requestNpm('risk', { name, version, ...otherVersion === null ? {} : { otherVersion } }, signal)
}

export function fetchNpmProvenance(name, version, { signal } = {}) {
  return requestNpm('provenance', { name, version }, signal)
}

const PRETTY_ERRORS = {
  404: 'This file is no longer available.',
  409: 'This file has changed since it was opened.',
  413: 'This file is too large to pretty-print.',
  422: "This file couldn't be read as code.",
  'pretty-mismatch': 'Pretty-printing would change more than its layout, so it is shown as published.',
  unsupported: "This kind of file can't be checked once pretty-printed, so it is shown as published.",
  429: 'Too many files are being pretty-printed. Try again shortly.',
  502: "The npm registry couldn't be reached.",
}

// A bundle's file pretty-printed by the server, which keeps the copy (the
// viewer only while it is open): `{ text, blank, source }`, `blank` the
// numbers of its blank lines that are its layout alone, `source` the hash of
// the file formatted.
export function fetchPrettyBundleFile(id, path, hash, { signal } = {}) {
  return request(`/api/bundles/${encodeURIComponent(id)}/pretty?${new URLSearchParams({ path, hash })}`, PRETTY_ERRORS, prettyFile, signal)
}

// One of an npm version's files pretty-printed, as a bundle's is.
export function fetchPrettyNpmFile(name, version, path, hash, { signal } = {}) {
  return request(`/api/npm/pretty?${new URLSearchParams({ name, version, path, hash })}`, { ...NPM_ERRORS, ...PRETTY_ERRORS }, prettyFile, signal)
}

// A copy alone as the server sends one, `{ text, blank }`.
const prettyFile = async response => ({ ...await response.json(), source: response.headers.get('x-source-hash') })

// A response's lines of JSON, as the server sends them (http.ts sendLines),
// each as it comes.
export async function* responseLines(response) {
  const reader = response.body.pipeThrough(new TextDecoderStream()).getReader()
  // The line being read, in the chunks it came in.
  let parts = []
  for (;;) {
    const { done, value } = await reader.read()
    if (done) return
    let start = 0
    for (let end = value.indexOf('\n'); end !== -1; start = end + 1, end = value.indexOf('\n', start)) {
      parts.push(value.slice(start, end))
      yield JSON.parse(parts.join(''))
      parts = []
    }
    parts.push(value.slice(start))
  }
}

// Those of the session they were asked in alone.
async function* sessionLines(response) {
  const generation = managedAppState.generation
  for await (const line of responseLines(response)) {
    if (generation !== managedAppState.generation) throw sessionChanged()
    yield line
  }
}

// Every file of an npm version needing it, pretty-printed in one request:
// `onLine` with each in path order, `{ path, source, text, blank }` (as a
// copy alone has them) or `{ path, source, status, message }`; resolves once
// all came.
export function fetchPrettyNpmFiles(name, version, onLine, { signal } = {}) {
  return requestPrettyLines(`/api/npm/pretty?${new URLSearchParams({ name, version })}`, NPM_ERRORS, onLine, signal)
}

// The changed files of two bundles or versions, both sides pretty-printed in
// one request, kept ones first: as above, with their `side`, `base` or `other`.
export function fetchPrettyBundleChanges(id, other, onLine, { signal } = {}) {
  return requestPrettyLines(`/api/bundles/${encodeURIComponent(id)}/pretty?${new URLSearchParams({ other })}`, PRETTY_ERRORS, onLine, signal)
}

export function fetchPrettyNpmChanges(name, version, otherVersion, onLine, { signal } = {}) {
  return requestPrettyLines(`/api/npm/pretty?${new URLSearchParams({ name, version, otherVersion })}`, NPM_ERRORS, onLine, signal)
}

// Each line to `onLine`, a failed one's error as `message` (by `told`); the
// request refused as `errors` name it.
function requestPrettyLines(url, errors, onLine, signal, told = PRETTY_ERRORS) {
  return request(url, errors, async response => {
    for await (const { error, status, ...line } of sessionLines(response)) {
      await onLine(error ? { ...line, status, message: told[error] ?? told[status] ?? `Request failed (${status})` } : line)
    }
  }, signal)
}

const RENAME_DIFF_ERRORS = {
  ...PRETTY_ERRORS,
  413: 'This file is too large to compare with renamed names hidden.',
  422: "This file couldn't be compared as code.",
  'diff-busy': 'Too many files are being compared. Try again shortly.',
  504: 'Comparing this file took too long.',
}

// A JavaScript file diffed by the server against another bundle's or
// version's, both pretty-printed, renamed names hidden (rename-diff.js): its
// change blocks and the removed lines left out as renamed.
const requestRenameDiff = (url, signal) => request(url, RENAME_DIFF_ERRORS, json, signal)

export function fetchBundleRenameDiff(id, other, { path, hash, otherPath, otherHash }, { signal } = {}) {
  return requestRenameDiff(`/api/bundles/${encodeURIComponent(id)}/rename-diff?${new URLSearchParams({ path, hash, other, otherPath, otherHash })}`, signal)
}

export function fetchNpmRenameDiff(name, version, otherVersion, { path, hash, otherPath, otherHash }, { signal } = {}) {
  return requestRenameDiff(`/api/npm/rename-diff?${new URLSearchParams({ name, version, path, hash, otherVersion, otherPath, otherHash })}`, signal)
}

// Every such pair of two bundles or versions in one request: `onLine` with
// each in path order, or `{ path, hash, otherPath, otherHash, status, message }`;
// two bundles' within a reason `scope` where given.
const scoped = (other, scope) => new URLSearchParams({ other, ...scope ? { scope } : {} })

export function fetchBundleRenameDiffs(id, other, onLine, { signal, scope = '' } = {}) {
  return requestPrettyLines(`/api/bundles/${encodeURIComponent(id)}/rename-diff?${scoped(other, scope)}`, PRETTY_ERRORS, onLine, signal, RENAME_DIFF_ERRORS)
}

export function fetchNpmRenameDiffs(name, version, otherVersion, onLine, { signal } = {}) {
  return requestPrettyLines(`/api/npm/rename-diff?${new URLSearchParams({ name, version, otherVersion })}`, NPM_ERRORS, onLine, signal, RENAME_DIFF_ERRORS)
}

// The files of two bundles or versions changed in types alone, as the server
// proves (compareTrees `typeOnly`), and those but for what runs (`runs=1`,
// type-only-proof.js, with `runs` and `otherRuns` lines): `onLine` with each
// `{ path, hash, otherPath, otherHash }`. `otherVersion` `(empty)` compares a
// version with no files.
export function fetchBundleTypeOnly(id, other, onLine, { signal, scope = '' } = {}) {
  return requestPrettyLines(`/api/bundles/${encodeURIComponent(id)}/type-only?${scoped(other, scope)}&runs=1`, PRETTY_ERRORS, onLine, signal)
}

export function fetchNpmTypeOnly(name, version, otherVersion, onLine, { signal } = {}) {
  return requestPrettyLines(`/api/npm/type-only?${new URLSearchParams({ name, version, otherVersion, runs: '1' })}`, NPM_ERRORS, onLine, signal)
}

// The lines each `[name, version, otherVersion]` changes (`(empty)`: all of
// it), and those but for declaration files changed in types alone, in one
// request: `onLine` with each `{ name, version, otherVersion, ...delta }` or
// its `error`.
const DELTA_ERRORS = { ...NPM_ERRORS, 'delta-busy': 'Too many packages are being counted. Try again shortly.',
  'delta-timeout': 'Counting its lines took too long.', 'delta-failed': 'Its lines couldn’t be counted.' }
export function fetchNpmDeltas(versions, onLine, { signal } = {}) {
  return request(`/api/npm/deltas?${new URLSearchParams({ versions: JSON.stringify(versions) })}`, DELTA_ERRORS, async response => {
    for await (const { error, status, ...line } of sessionLines(response)) {
      onLine(error ? { ...line, error: DELTA_ERRORS[error] ?? DELTA_ERRORS[status] ?? `Request failed (${status})` } : line)
    }
  }, signal)
}

const COMPARISON_ERRORS = {
  404: 'This bundle is no longer available.',
  422: "This bundle couldn't be read.",
  429: 'Too many bundles are being compared. Try again shortly.',
}

// A comparison as the server pairs its files (server-managed/comparison.ts),
// `files.basePaths` a Map again.
const readComparison = async response => {
  const comparison = await response.json()
  comparison.files.basePaths = new Map(comparison.files.basePaths)
  return comparison
}

// Two bundles', the one `id` names the base, within a reason `scope` where given.
export function fetchBundleComparison(id, other, { signal, scope = '' } = {}) {
  return request(`/api/bundles/${encodeURIComponent(id)}/comparison?${scoped(other, scope)}`, COMPARISON_ERRORS, readComparison, signal)
}

// Two versions' of a package: `version` the one shown, as `patch` changes it
// where given, compared with `otherVersion`, of `otherName` where another
// package's, or with none as `(empty)`.
export function fetchNpmComparison(name, version, otherVersion, { signal, otherName = name, patch = null, otherPatch = null } = {}) {
  const params = new URLSearchParams({ name, version, otherVersion, ...otherName === name ? {} : { otherName }, ...patchParams(patch),
    ...otherPatch ? { otherPatchHash: otherPatch.hash } : {} })
  return request(`/api/npm/comparison?${params}`, NPM_ERRORS, readComparison, signal)
}
