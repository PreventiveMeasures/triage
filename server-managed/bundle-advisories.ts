import { type Advisory, type CacheStore, type Package, advisories } from '@preventive/upstream/advisories.js'
import { type Client, HttpError, createClient } from '@preventive/upstream/github.js'
import { getRepo } from '@preventive/upstream/package.js'
import { USER_AGENT } from './github-requests.ts'
import { knownListings } from './known-listings.ts'
import { lru } from './lru.ts'
import type { NpmVersionStore } from './npm-packages.ts'
import { LISTINGS, type UpstreamCacheStore, auditedKeys } from './upstream-cache.ts'

export const ADVISORIES_TIMEOUT_MS = 30_000
// How long a recheck waits on GitHub for repositories' listings.
export const RECHECK_WAIT_MS = 30_000
export const advisoriesTimeout = (recheck: boolean) => ADVISORIES_TIMEOUT_MS + (recheck ? RECHECK_WAIT_MS : 0)

function advisoryGithubClient(token: string | null, signal: AbortSignal): Client {
  const authenticated = createClient({ token, userAgent: USER_AGENT })
  let client = authenticated
  // Published advisories, and where a moved repository is now, remain
  // readable after a token is revoked. Reuse anonymous access for subsequent
  // repositories in this audit as well.
  async function retried<T>(ask: (current: Client) => Promise<T>): Promise<T> {
    const current = client
    try { return await ask(current) } catch (error) {
      if (token === null || current !== authenticated || !(error instanceof HttpError) || error.status !== 401) throw error
      signal.throwIfAborted()
      if (client === authenticated) client = createClient({ token: null, userAgent: USER_AGENT })
      return await ask(client)
    }
  }
  return {
    ...authenticated,
    listRepoAdvisories: options => retried(current => current.listRepoAdvisories(options)),
    getRepo: options => retried(current => current.getRepo(options)),
  }
}

// `detail`, where known, names which service answered what, the connection that
// failed, or what upstream found wrong with an answer: never an answer's text.
export type AuditFailure = { error: 'upstream-timeout' | 'upstream-busy' | 'upstream-unavailable'; detail?: string }
const SERVICES: Record<string, string> = { 'registry.npmjs.org': 'npm’s registry', 'api.osv.dev': 'OSV', 'osv-vulnerabilities.storage.googleapis.com': 'OSV',
  'api.github.com': 'GitHub', 'github.com': 'GitHub', 'raw.githubusercontent.com': 'GitHub' }
const isNamed = (value: unknown, name: string) => (value as { name?: unknown } | null | undefined)?.name === name
function auditFailure(error: unknown, signal: AbortSignal): AuditFailure {
  if (isNamed(error, 'TimeoutError') || (signal.aborted && isNamed(signal.reason, 'TimeoutError'))) return { error: 'upstream-timeout' }
  const message = error instanceof Error ? error.message : ''
  // Upstream names the URL it asked in its HTTP errors, and in those of an answer it couldn't read.
  const host = /^[A-Z]+ https?:\/\/([^/\s:]+)/u.exec(message)?.[1] ?? /\bfrom https?:\/\/([^/\s:]+)/u.exec(message)?.[1]
  const service = host === undefined ? undefined : SERVICES[host] ?? host
  if (error instanceof HttpError) return { error: error.status === 429 ? 'upstream-busy' : 'upstream-unavailable', ...service !== undefined && { detail: `${service} answered ${error.status}` } }
  const code = (error as { cause?: { code?: unknown } } | null | undefined)?.cause?.code
  if (error instanceof TypeError && typeof code === 'string') return { error: 'upstream-unavailable', detail: `No connection (${code})` }
  // Upstream's own checks of an answer say what was wrong with it, not what it said.
  if ((error as { code?: unknown } | null | undefined)?.code === 'ERR_ASSERTION') return { error: 'upstream-unavailable', detail: message.replace(/^advisories: /u, '').slice(0, 200) }
  return { error: 'upstream-unavailable', ...service !== undefined && { detail: `${service} answered unexpectedly` } }
}

// The managed caller supplies its user's token when available; public shares
// remain anonymous. Upstream sends the credential only to GitHub. `github`, a
// client of the caller's, replaces one made with `githubToken`.
export async function fetchBundleAdvisories(packages: Package[], signal: AbortSignal,
  { debug = false, repoAdvisories = false, details = false, githubToken = null, github, cache }: {
    debug?: boolean; repoAdvisories?: boolean; details?: boolean; githubToken?: string | null; github?: Client; cache?: CacheStore | undefined
  } = {}): Promise<
  { status: 200; body: Advisory[] } | { status: 502; body: { error: string }; why: AuditFailure }
> {
  let onAbort: (() => void) | undefined
  try {
    signal.throwIfAborted()
    if (packages.length === 0) return { status: 200, body: [] }
    // Upstream owns each transport's timeout and exposes no cancellation
    // option. Bound the caller's wait for the multi-request audit as well.
    const deadline = new Promise<never>((_resolve, reject) => {
      onAbort = () => reject(signal.reason)
      signal.addEventListener('abort', onAbort, { once: true })
    })
    // OSV has malicious packages' records npm's registry lacks. Upstream sends it
    // only names npm or github.com serve anonymously, so private ones never leave.
    const client = github ?? advisoryGithubClient(githubToken, signal)
    const options = { github: client, repoAdvisories, details, osv: true, ...(cache && { cache }) }
    return { status: 200, body: await Promise.race([advisories(packages, options), deadline]) }
  } catch (error) {
    // Logged unless the client gave up; a TimeoutError abort is the server
    // giving up, so it is logged.
    const cancelled = signal.aborted && !isNamed(signal.reason, 'TimeoutError')
    if (!cancelled) console.warn('managed: advisories failed:', debug || !(error instanceof Error) ? error : error.message)
    return { status: 502, body: { error: 'upstream-unavailable' }, why: auditFailure(error, signal) }
  } finally {
    if (onAbort) signal.removeEventListener('abort', onAbort)
  }
}

// The token is asked for once, when first needed (none where that fails), so
// an answer asking GitHub only in the background asks for none before it.
export function lazyGithubClient(token: () => Promise<string | null>): Client {
  let client: Promise<Client> | undefined
  const ready = () => client ??= token().catch(() => null).then(value => advisoryGithubClient(value, new AbortController().signal))
  return Object.fromEntries(Object.keys(createClient({ token: null })).map(name => [name, async (...args: unknown[]) =>
    await ((await ready()) as unknown as Record<string, (...args: unknown[]) => Promise<unknown>>)[name]!(...args)])) as unknown as Client
}

// As upstream orders advisories: by ecosystem, then package.
const order = (a: string, b: string) => Number(a > b) - Number(a < b)
const byPackage = (a: Advisory, b: Advisory) => order(a.ecosystem, b.ecosystem) || order(a.name, b.name)

// Repositories' listings are answered as kept (known-listings.ts), however old.
// With `recheck`, stale ones are asked of GitHub first, for RECHECK_WAIT_MS at
// most, and packages naming no repository have theirs looked up; with `wait`,
// those not fresh are asked first until it aborts, but none looked up.
export type ListedRepositories = { fresh: number; cached: string[]; unknown: string[] }
export async function fetchKnownBundleAdvisories(packages: Package[], signal: AbortSignal, { recheck = false, wait, details = false, debug = false, githubToken = () => Promise.resolve(null), db, behind }: {
  recheck?: boolean; wait?: AbortSignal | undefined; details?: boolean; debug?: boolean; githubToken?: () => Promise<string | null>; db: UpstreamCacheStore; behind: (work: Promise<unknown>) => void
}): Promise<{ status: 200; body: Advisory[]; repositories?: ListedRepositories } | { status: 502; body: { error: string }; why: AuditFailure }> {
  const github = lazyGithubClient(githubToken)
  const cache = knownListings(db, signal, { github, behind, keys: auditedKeys(packages, true),
    recheck: recheck ? AbortSignal.any([signal, AbortSignal.timeout(RECHECK_WAIT_MS)]) : undefined, wait })
  const named = (pkg: Package) => recheck || pkg.github !== undefined
  const audit = (part: Package[], repoAdvisories: boolean) => fetchBundleAdvisories(part, signal, { debug, repoAdvisories, details, github, cache })
  const [repositories, rest] = await Promise.all([audit(packages.filter(named), true), audit(packages.filter(pkg => !named(pkg)), false)])
  if (repositories.status !== 200) return repositories
  if (rest.status !== 200) return rest
  const of = (state: string) => [...cache.states].flatMap(([repo, told]) => told === state ? [repo] : []).toSorted()
  return { status: 200, body: [...repositories.body, ...rest.body].toSorted(byPackage),
    ...cache.states.size > 0 ? { repositories: { fresh: of('fresh').length, cached: of('cached'), unknown: of('unknown') } } : {} }
}

// Versions grouped by the repository each one's kept document names, else as
// `known` tells it, and whether any's isn't known. A published version's repository
// never changes, so each is memoized (null where it names none).
const versionRepositories = lru<string | null>(50_000)
export async function versionsRepositories(store: NpmVersionStore, asked: { name: string; versions: string[] }[],
  known?: (versions: string[]) => Promise<Map<string, string | null>>): Promise<{ packages: { name: string; versions: string[]; github: string }[]; unknown: boolean }> {
  const versions = asked.flatMap(({ name, versions: each }) => each.map(version => ({ name, version })))
  const unread = versions.filter(({ name, version }) => versionRepositories.get(`${name}@${version}`) === undefined)
  const kept = unread.length > 0 ? await store.readMany?.(unread).catch(() => null) : null
  for (const [key, { json }] of kept ?? []) {
    try { versionRepositories.set(key, getRepo(json).github ?? null) } catch {}
  }
  const left = unread.map(({ name, version }) => `${name}@${version}`).filter(key => versionRepositories.get(key) === undefined)
  for (const [key, github] of left.length > 0 && known ? await known(left) : []) versionRepositories.set(key, github)
  const named = new Map<string, { name: string; versions: string[]; github: string }>()
  let unknown = false
  for (const { name, version } of versions) {
    const github = versionRepositories.get(`${name}@${version}`)
    unknown ||= github === undefined
    if (!github) continue
    const key = `${name}\0${github.toLowerCase()}`
    const pkg = named.get(key)
    if (pkg) pkg.versions.push(version)
    else named.set(key, { name, versions: [version], github })
  }
  return { packages: [...named.values()], unknown }
}

// Only repository rows, of packages their listing names, listings as known
// unless `wait` (until it aborts) has stale ones asked first. `again` where one
// wasn't had fresh.
export async function fetchKnownRepositoryAdvisories(packages: (Package & { github: string })[], signal: AbortSignal, { db, github, behind, wait, debug = false }: {
  db: UpstreamCacheStore; github: Client; behind: (work: Promise<unknown>) => void; wait?: AbortSignal | undefined; debug?: boolean
}): Promise<{ advisories: Advisory[]; again: boolean }> {
  const cache = knownListings(db, signal, { github, behind, keys: auditedKeys(packages, true), wait })
  const listed = await Promise.all(packages.map(pkg => cache.read(LISTINGS, pkg.github.toLowerCase()) as Promise<{ advisories: { ranges?: { ecosystem?: string; name?: string }[] }[] }>))
  const named = packages.filter((pkg, at) => listed[at]!.advisories.some(({ ranges }) => ranges?.some(range => range.ecosystem === pkg.ecosystem && range.name === pkg.name)))
  // Upstream takes a name with one repository an audit: one with more in as many.
  const audits: (typeof named)[] = [], seen = new Map<string, number>()
  for (const pkg of named) {
    const key = `${pkg.ecosystem}\0${pkg.name}`
    const at = seen.get(key) ?? 0
    seen.set(key, at + 1)
    ;(audits[at] ??= []).push(pkg)
  }
  const audited = await Promise.all(audits.map(part => fetchBundleAdvisories(part, signal, { debug, repoAdvisories: true, github, cache })))
  const failed = audited.find(each => each.status !== 200)
  if (failed) throw new Error((failed.body as { error: string }).error)
  return { advisories: audited.flatMap(each => (each.body as Advisory[]).filter(row => row.source === 'repository')), again: cache.unchecked.size > 0 }
}
