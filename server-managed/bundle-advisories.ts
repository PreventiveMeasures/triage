import { type Advisory, type CacheStore, type Package, advisories } from '@preventive/upstream/advisories.js'
import { type Client, HttpError, createClient } from '@preventive/upstream/github.js'
import { USER_AGENT } from './github-requests.ts'
import { knownListings } from './known-listings.ts'
import { LISTINGS, type UpstreamCacheStore, auditedKeys } from './upstream-cache.ts'

export const ADVISORIES_TIMEOUT_MS = 30_000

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
  { status: 200; body: Advisory[] } | { status: 502; body: { error: string } }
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
    // Answered as upstream's failure alone: logged, its message, or with
    // `debug` the whole error, but for a request its client gave up on. One
    // past its deadline (aborted with a TimeoutError, as AbortSignal.timeout
    // and the bundle route's timer abort) is the server giving up: logged.
    const cancelled = signal.aborted && (signal.reason as { name?: unknown } | undefined)?.name !== 'TimeoutError'
    if (!cancelled) console.warn('managed: advisories failed:', debug || !(error instanceof Error) ? error : error.message)
    return { status: 502, body: { error: 'upstream-unavailable' } }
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
// listing is asked of GitHub first, waited on for half the audit's time at
// most, and each package's repository looked up where it names none, as
// upstream's `repoAdvisories` does; those not had by then `unchecked`, and
// answered as known. GitHub is asked with the token `githubToken` gives.
export async function fetchKnownBundleAdvisories(packages: Package[], signal: AbortSignal, { recheck = false, details = false, debug = false, githubToken = () => Promise.resolve(null), db, behind }: {
  recheck?: boolean; details?: boolean; debug?: boolean; githubToken?: () => Promise<string | null>; db: UpstreamCacheStore; behind: (work: Promise<unknown>) => void
}): Promise<{ status: 200; body: Advisory[]; unchecked?: string[] } | { status: 502; body: { error: string } }> {
  const github = lazyGithubClient(githubToken)
  const cache = knownListings(db, signal, { github, behind, keys: auditedKeys(packages, true),
    recheck: recheck ? AbortSignal.any([signal, AbortSignal.timeout(ADVISORIES_TIMEOUT_MS / 2)]) : undefined })
  const named = (pkg: Package) => recheck || pkg.github !== undefined
  const audit = (part: Package[], repoAdvisories: boolean) => fetchBundleAdvisories(part, signal, { debug, repoAdvisories, details, github, cache })
  const [repositories, rest] = await Promise.all([audit(packages.filter(named), true), audit(packages.filter(pkg => !named(pkg)), false)])
  if (repositories.status !== 200) return repositories
  if (rest.status !== 200) return rest
  const unchecked = recheck ? [...cache.unchecked].toSorted() : []
  return { status: 200, body: [...repositories.body, ...rest.body].toSorted(byPackage), ...unchecked.length > 0 ? { unchecked } : {} }
}

// What packages' repositories (`github`) publish of their versions, as
// upstream's `repoAdvisories` tells them, their listings as known
// (known-listings.ts): upstream asked of those a listing names alone, its
// registry's and OSV's ones left out. GitHub not waited on, but with `wait`,
// which asks each listing not fresh first, until `signal` aborts. `again`
// where one wasn't had fresh.
export async function fetchKnownRepositoryAdvisories(packages: (Package & { github: string })[], signal: AbortSignal, { db, github, behind, wait = false, debug = false }: {
  db: UpstreamCacheStore; github: Client; behind: (work: Promise<unknown>) => void; wait?: boolean; debug?: boolean
}): Promise<{ advisories: Advisory[]; again: boolean }> {
  const cache = knownListings(db, signal, { github, behind, keys: auditedKeys(packages, true), wait: wait ? signal : undefined })
  const listed = await Promise.all(packages.map(pkg => cache.read(LISTINGS, pkg.github.toLowerCase()) as Promise<{ advisories: { ranges?: { ecosystem?: string; name?: string }[] }[] }>))
  const named = packages.filter((pkg, at) => listed[at]!.advisories.some(({ ranges }) => ranges?.some(range => range.ecosystem === pkg.ecosystem && range.name === pkg.name)))
  const audited = named.length === 0 ? null : await fetchBundleAdvisories(named, signal, { debug, repoAdvisories: true, github, cache })
  if (audited && audited.status !== 200) throw new Error(audited.body.error)
  return { advisories: audited?.body.filter(row => row.source === 'repository') ?? [], again: cache.unchecked.size > 0 }
}
