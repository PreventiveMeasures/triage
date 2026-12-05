import { type Advisory, type CacheStore, type Package, advisories } from '@preventive/upstream/advisories.js'
import { type Client, HttpError, createClient } from '@preventive/upstream/github.js'
import { getRepo } from '@preventive/upstream/package.js'
import { USER_AGENT } from './github-requests.ts'
import { knownListings } from './known-listings.ts'
import { lru } from './lru.ts'
import type { NpmVersionStore } from './npm-packages.ts'
import { LISTINGS, type UpstreamCacheStore, auditedKeys } from './upstream-cache.ts'

export const ADVISORIES_TIMEOUT_MS = 30_000
// How long a reader's recheck waits on GitHub for its repositories' listings
// (fetchKnownBundleAdvisories), and an audit's whole time with one.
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

// Why upstream's audit failed: past its deadline or a request's
// (`upstream-timeout`), refused as busy (`upstream-busy`), else
// `upstream-unavailable`; and, where it is known, how (`detail`): which
// service answered what, by its host, the connection that failed, or what
// upstream found wrong with an answer. Never an answer's text.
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
// remain anonymous. Upstream sends this credential only to GitHub and returns
// published advisories, matching versions across npm, OSV and repository rows:
// OSV's for npm packages anyone may read too, the malicious packages' records
// among them, which npm's registry hasn't, each row of malware told so
// (`malware`); and of a `github` package, OSV's only where github.com serves
// its repository to anyone (asked with no credentials), so a private one, or
// one gone, has its own published advisories read alone, as a private npm
// package's name never reaches OSV either. One the caller says is
// `internal` is never asked of OSV. `cache` keeps each repository's listing,
// and the npm packages and github.com's repositories anyone may read
// (upstream-cache.ts), across audits; `github`, a client of the caller's, asks
// GitHub in place of one with `githubToken`.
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
    // npm packages anyone may read are asked of OSV too (upstream's `osv`),
    // for the malicious packages' records npm's registry hasn't: upstream
    // sends OSV only the names npm's registry serves without a token, so a
    // private one's never leaves for OSV, as it never does for Socket; nor a
    // `github` package's github.com serves to no one without credentials. Kept
    // in the caller's store, or without one in upstream's disk cache, where
    // the server set one (auditCache).
    const client = github ?? advisoryGithubClient(githubToken, signal)
    const options = { github: client, repoAdvisories, details, osv: true, ...(cache && { cache }) }
    return { status: 200, body: await Promise.race([advisories(packages, options), deadline]) }
  } catch (error) {
    // Answered as upstream's failure alone (`why` for the server's own
    // telling, auditFailure): logged, its message, or with `debug` the whole
    // error, but for a request its client gave up on. One past its deadline
    // (aborted with a TimeoutError, as AbortSignal.timeout and the bundle
    // route's timer abort) is the server giving up: logged.
    const cancelled = signal.aborted && !isNamed(signal.reason, 'TimeoutError')
    if (!cancelled) console.warn('managed: advisories failed:', debug || !(error instanceof Error) ? error : error.message)
    return { status: 502, body: { error: 'upstream-unavailable' }, why: auditFailure(error, signal) }
  } finally {
    if (onAbort) signal.removeEventListener('abort', onAbort)
  }
}

// advisoryGithubClient with the token `token` gives, asked for once as it is
// first needed (none where that fails), so that an answer asking GitHub only
// behind it asks for none before it.
export function lazyGithubClient(token: () => Promise<string | null>): Client {
  let client: Promise<Client> | undefined
  const ready = () => client ??= token().catch(() => null).then(value => advisoryGithubClient(value, new AbortController().signal))
  return Object.fromEntries(Object.keys(createClient({ token: null })).map(name => [name, async (...args: unknown[]) =>
    await ((await ready()) as unknown as Record<string, (...args: unknown[]) => Promise<unknown>>)[name]!(...args)])) as unknown as Client
}

// As upstream orders advisories: by ecosystem, then package.
const order = (a: string, b: string) => Number(a > b) - Number(a < b)
const byPackage = (a: Advisory, b: Advisory) => order(a.ecosystem, b.ecosystem) || order(a.name, b.name)

// A bundle's advisories, as fetchBundleAdvisories asks them, with those its
// packages' repositories publish as known (known-listings.ts): each listing
// as kept, however old, none asked of GitHub before the answer, nor any
// package's repository looked up where it names none. With `recheck`, each
// listing not rechecked lately is asked of GitHub first, waited on for
// RECHECK_WAIT_MS at most, and each package's repository looked up where it
// names none, as upstream's `repoAdvisories` does; those not had by then
// answered as known. GitHub is asked with the token `githubToken` gives.
// How each repository's listing was answered (`repositories`): how many
// fresh, and which cached or unknown, lowercased.
export type ListedRepositories = { fresh: number; cached: string[]; unknown: string[] }
export async function fetchKnownBundleAdvisories(packages: Package[], signal: AbortSignal, { recheck = false, details = false, debug = false, githubToken = () => Promise.resolve(null), db, behind }: {
  recheck?: boolean; details?: boolean; debug?: boolean; githubToken?: () => Promise<string | null>; db: UpstreamCacheStore; behind: (work: Promise<unknown>) => void
}): Promise<{ status: 200; body: Advisory[]; repositories?: ListedRepositories } | { status: 502; body: { error: string } }> {
  const github = lazyGithubClient(githubToken)
  const cache = knownListings(db, signal, { github, behind, keys: auditedKeys(packages, true),
    recheck: recheck ? AbortSignal.any([signal, AbortSignal.timeout(RECHECK_WAIT_MS)]) : undefined })
  const named = (pkg: Package) => recheck || pkg.github !== undefined
  const audit = (part: Package[], repoAdvisories: boolean) => fetchBundleAdvisories(part, signal, { debug, repoAdvisories, details, github, cache })
  const [repositories, rest] = await Promise.all([audit(packages.filter(named), true), audit(packages.filter(pkg => !named(pkg)), false)])
  if (repositories.status !== 200) return repositories
  if (rest.status !== 200) return rest
  const of = (state: string) => [...cache.states].flatMap(([repo, told]) => told === state ? [repo] : []).toSorted()
  return { status: 200, body: [...repositories.body, ...rest.body].toSorted(byPackage),
    ...cache.states.size > 0 ? { repositories: { fresh: of('fresh').length, cached: of('cached'), unknown: of('unknown') } } : {} }
}

// Those `asked` by the GitHub repository each version names, as its document
// kept (npm-kept.ts) does, as a scan keeps them assessing each: a package's
// versions naming one repository together, and those naming another apart;
// and whether any version's document isn't kept, its repository unknown. A
// version's never changes once published, so each is held here too (null
// where it names none).
const versionRepositories = lru<string | null>(50_000)
export async function versionsRepositories(store: NpmVersionStore, asked: { name: string; versions: string[] }[]): Promise<{ packages: { name: string; versions: string[]; github: string }[]; unknown: boolean }> {
  const versions = asked.flatMap(({ name, versions: each }) => each.map(version => ({ name, version })))
  const unread = versions.filter(({ name, version }) => versionRepositories.get(`${name}@${version}`) === undefined)
  const kept = unread.length > 0 ? await store.readMany?.(unread).catch(() => null) : null
  for (const [key, { json }] of kept ?? []) {
    try { versionRepositories.set(key, getRepo(json).github ?? null) } catch {}
  }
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

// What packages' repositories (`github`) publish of their versions, as
// upstream's `repoAdvisories` tells them, their listings as known
// (known-listings.ts): upstream asked of those a listing names alone, its
// registry's and OSV's ones left out. GitHub not waited on, but with `wait`,
// which asks each listing not fresh first, until `wait` aborts: one not had
// by then as known. `again` where one wasn't had fresh. A name given with
// more than one repository, its versions naming each, is asked of each.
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
