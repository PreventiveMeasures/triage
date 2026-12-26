// What risk asks npm for, kept in the caller's `cache` (upstream's CacheStore)
// under `risk/npm/*`, tarballs under `npm/tarballs` as getTarball keeps them.
// A caller may supply `packument` and `tarball` readers itself.
import { advisories } from '@preventive/upstream/advisories.js'
import { getTarball } from '@preventive/upstream/npm.js'
import { getRepo } from '@preventive/upstream/package.js'
import { compareVersions, satisfies, validRange } from '@preventive/upstream/semver.js'
import { npmTokenFor } from '../../common/npm-token.js'
import { npmVersionManifest } from './manifest.js'
import { npmAlias } from './specs.js'
import { npmPlaceholder } from './malware.js'
import { npmOldVersion, npmOldVersionSettles } from './old-version.js'
import { npmTarballVersion } from './tarball.js'
import { DAY_MS } from './downloads.js'

const REGISTRY = 'https://registry.npmjs.org'
const DOWNLOADS = 'https://api.npmjs.org/downloads/range'
const PACKAGE_MS = 60 * 60_000
// As the managed server keeps advisories: a new one may come any time.
const ADVISORIES_MS = 60 * 60_000
// As server-managed/npm-packages.ts PACKUMENT_BYTES.
const PACKUMENT_BYTES = 64 * 1024 * 1024
const DOWNLOADS_BYTES = 1024 * 1024
// A tier hardly moves in a week, and npm's downloads API answers only some 40
// lookups a minute.
const DOWNLOADS_MS = 7 * DAY_MS
// Packages per bulk downloads lookup, which refuses scoped names.
const BULK_DOWNLOADS = 128
const BULK_DOWNLOADS_BYTES = 8 * 1024 * 1024
// As server-managed/npm-packages.ts askUpstream waits.
const REQUEST_MS = 30_000

export class NpmRiskError extends Error {
  constructor(code, message = code) { super(message); this.code = code }
}

const isTime = value => typeof value === 'string' && value.length <= 40 && !Number.isNaN(Date.parse(value))
const plainObject = value => Boolean(value) && typeof value === 'object' && !Array.isArray(value)

// A scoped name in a downloads API path.
const encoded = name => name.replace('/', '%2f')

// The cached value, unless missing or not `fresh`, else `ask`ed and cached.
async function kept({ cache }, type, key, ask, fresh = () => true) {
  const hit = cache ? await cache.read(type, key) : null
  if (hit != null && fresh(hit)) return hit
  const value = await ask()
  if (cache && value != null) await cache.write(type, key, value)
  return value
}

const readEach = (cache, entries) => cache.readEach ? cache.readEach(entries) : Promise.all(entries.map(([type, key]) => cache.read(type, key)))

async function jsonOf(res, limit, what) {
  const tooLarge = () => new NpmRiskError('upstream-too-large', `npm's answer for ${what} is over ${limit} bytes`)
  if (Number(res.headers.get('content-length')) > limit) { await res.body?.cancel(); throw tooLarge() }
  const chunks = []
  let size = 0
  for await (const chunk of res.body ?? []) {
    size += chunk.byteLength
    if (size > limit) throw tooLarge()
    chunks.push(chunk)
  }
  try { return JSON.parse(await new Blob(chunks).text()) } catch { throw new NpmRiskError('upstream-invalid', `npm's answer for ${what} isn't JSON`) }
}

// Called before anything is asked upstream but by the caller's hooks: `not-kept`
// where the caller wants what is kept alone (`keptOnly`).
function mayAsk({ keptOnly = false }, what) {
  if (keptOnly) throw new NpmRiskError('not-kept', `${what} would have to be asked for`)
}

// npm's JSON answer, or null for 404 or a conditional ask's 304. The caller's
// abort is rethrown as is; 429 is `upstream-busy`, any other failure
// `upstream-unavailable`. `answered` sees the response first.
async function askNpm(url, headers, limit, what, context, answered = () => {}) {
  mayAsk(context, what)
  const { signal } = context
  try {
    const res = await fetch(url, { headers: { accept: 'application/json', ...headers }, redirect: 'error', signal: AbortSignal.any([AbortSignal.timeout(REQUEST_MS), ...signal ? [signal] : []]) })
    answered(res)
    if (res.status === 404 || res.status === 304) { await res.body?.cancel(); return null }
    if (!res.ok) { await res.body?.cancel(); throw new NpmRiskError(res.status === 429 ? 'upstream-busy' : 'upstream-unavailable', `npm answered ${res.status} for ${what}`) }
    return await jsonOf(res, limit, what)
  } catch (error) {
    if (error instanceof NpmRiskError || signal?.aborted) throw error
    throw new NpmRiskError('upstream-unavailable', `npm couldn't be asked for ${what}: ${error.message}`)
  }
}

// A `packument` hook's answer with npm's ETag, so risk next asks only whether
// it changed: `document` undefined where npm answers it hasn't.
const TAGGED = Symbol('npm packument')
export const npmPackument = (document, etag) => ({ [TAGGED]: true, document, etag })

// The caller's `packument` hook's answer where given, else risk's own. Only the
// assessed package (`authorized`) is read with the environment's npm token.
async function taggedDocument(name, context, authorized, etag = null) {
  if (context.packument) {
    const answer = await context.packument(name, { authorized, signal: context.signal, ...etag === null ? {} : { etag } })
    return answer?.[TAGGED] ? answer : npmPackument(answer, null)
  }
  const secret = authorized && name.startsWith('@') ? npmTokenFor(name) : null
  let res
  const document = await askNpm(`${REGISTRY}/${name}`, { ...secret && { authorization: `Bearer ${secret}` }, ...etag !== null && { 'if-none-match': etag } }, PACKUMENT_BYTES, name, context,
    answered => { res = answered })
  return npmPackument(res.status === 304 && etag !== null ? undefined : document, res.headers.get('etag'))
}
const packageDocument = async (name, context, authorized) => (await taggedDocument(name, context, authorized)).document ?? null

// The earliest time a document lists, unpublished versions included.
const firstPublished = doc => Object.entries(doc?.time ?? {}).filter(([key, at]) => key !== 'modified' && isTime(at)).map(([, at]) => at)
  .reduce((first, at) => first === null || Date.parse(at) < Date.parse(first) ? at : first, null)

// Rows for old-version.js npmOldVersion, versions only in `time` as `removed`.
// `time`'s other keys (`created`, `modified`) start with a letter, as no version does.
const versionsOf = doc => [...new Set([...Object.keys(doc.versions ?? {}), ...Object.keys(doc.time ?? {}).filter(key => /^\d/u.test(key))])]
const releasesOf = (doc, deprecated = {}) => versionsOf(doc).map(version => {
  const json = doc.versions?.[version]
  const { publisher = null, knownAccounts } = json ? npmVersionManifest(json) : {}
  return { version, published: isTime(doc.time?.[version]) ? doc.time[version] : null, publisher, known: Boolean(knownAccounts),
    deprecated: Object.hasOwn(deprecated, version), removed: !json }
})

// Facts on `version`, the one it's compared with (`oldVersion`: a version, null,
// or true to pick one) and the package. The document is read only when the cache
// isn't fresh and npm's ETag doesn't say it's unchanged; npm may remove a version.
export async function npmPackageFacts(name, version, oldVersion, context) {
  const { cache, now } = context
  const fresh = hit => hit != null && now - hit.at < PACKAGE_MS
  const picked = cache && oldVersion === true ? await cache.read('risk/npm/old-versions', `${name}@${version}`) : null
  const lasts = picked?.etag != null && (picked.settles === null || now < picked.settles)
  const given = oldVersion === true ? fresh(picked) || lasts ? picked.oldVersion : undefined : oldVersion
  let tagged = null
  if (cache && given !== undefined) {
    const wanted = given === null ? [version] : [version, given]
    const [pkg, ...held] = await readEach(cache, [['risk/npm/packages', name], ...wanted.map(at => ['risk/npm/versions', `${name}@${at}`])])
    // One kept when CircleCI, which npm trusts, was taken for an account is read anew.
    const facts = held.map(fact => fact?.manifest?.publisher === 'CircleCI' ? null : fact)
    const gone = at => Object.hasOwn(pkg.removed, at)
    const stands = oldVersion !== true || fresh(picked) || picked.etag === pkg?.etag
    // A pick npm has since removed is picked again.
    if (pkg && 'removed' in pkg && stands && wanted.every((at, i) => facts[i] || gone(at)) && (oldVersion !== true || given === null || !gone(given))) {
      const known = () => ({ versions: new Map(wanted.flatMap((at, i) => gone(at) ? [] : [[at, facts[i]]])), removed: new Map(wanted.filter(gone).map(at => [at, pkg.removed[at]])),
        removals: Object.keys(pkg.removed).length, deprecated: pkg.deprecated, takenDown: pkg.takenDown, oldVersion: given })
      if (fresh(pkg)) return known()
      if (pkg.etag) {
        tagged = await taggedDocument(name, context, true, pkg.etag)
        if (tagged.document === undefined) { await cache.write('risk/npm/packages', name, { ...pkg, at: now }); return known() }
      }
    }
  }
  const { document: doc, etag } = tagged ?? await taggedDocument(name, context, true)
  if (!doc) throw new NpmRiskError('package-not-found', `npm has no package ${name}`)
  const removed = new Map()
  const factsOf = at => {
    const json = doc.versions?.[at]
    if (!json && isTime(doc.time?.[at])) { removed.set(at, doc.time[at]); return null }
    if (!json) throw new NpmRiskError('version-not-found', `npm has no ${name}@${at}`)
    const { deprecated: _, ...manifest } = npmVersionManifest(json)
    let repo = null
    try { repo = getRepo(json).github ?? null } catch {}
    return { manifest, published: isTime(doc.time?.[at]) ? doc.time[at] : null, dist: { tarball: json.dist?.tarball, integrity: json.dist?.integrity }, repo }
  }
  const opened = factsOf(version)
  const deprecated = Object.fromEntries(Object.entries(doc.versions ?? {}).filter(([, json]) => typeof json?.deprecated === 'string' && json.deprecated !== '').map(([at, json]) => [at, json.deprecated]))
  let releases = oldVersion === true && opened ? releasesOf(doc, deprecated) : null
  const old = oldVersion === true ? opened && npmOldVersion(version, releases, now) : oldVersion
  const read = new Map([...opened ? [[version, opened]] : [], ...old === null ? [] : [[old, factsOf(old)]]].filter(([, fact]) => fact))
  const takenDown = npmPlaceholder(doc.versions?.[doc['dist-tags']?.latest])
  const publishers = [version, old].map(at => read.get(at)?.manifest.publisher)
  if (publishers.every(Boolean) && publishers[0] !== publishers[1]) releases ??= releasesOf(doc, deprecated)
  const gone = Object.fromEntries(Object.entries(doc.time ?? {}).filter(([at, when]) => at !== 'created' && at !== 'modified' && isTime(when) && !doc.versions?.[at]))
  if (cache) {
    await Promise.all([...read].map(([at, fact]) => cache.write('risk/npm/versions', `${name}@${at}`, fact)))
    await cache.write('risk/npm/packages', name, { at: now, deprecated, takenDown, removed: gone, etag })
    if (oldVersion === true) await cache.write('risk/npm/old-versions', `${name}@${version}`, { at: now, oldVersion: old, etag, settles: releases && npmOldVersionSettles(version, releases, now) })
  }
  return { versions: read, removed, removals: Object.keys(gone).length, deprecated, takenDown, oldVersion: old, ...releases ? { releases } : {} }
}

// A version's advisories as `npm audit` asks them, plus OSV's where `osv`
// (npm lacks malware records like MAL-2025-41443). With `github`, also `repo`'s
// own advisories, falling back to npm's alone if that fails. Those kept with
// `repo`'s also answer a caller asking without them, as they hold npm's.
export async function npmVersionAdvisories(name, version, osv, context, repo = null, github = null) {
  const what = `${name}@${version}`
  const repository = repo !== null && github !== null
  const { rows } = await kept(context, 'risk/npm/advisories', what, async () => {
    mayAsk(context, `advisories of ${what}`)
    context.signal?.throwIfAborted()
    const ask = withRepository => untilAborted(advisories([{ ecosystem: 'npm', name, versions: [version], ...withRepository ? { github: repo } : {} }],
      withRepository ? { cache: context.cache || false, osv, github, repoAdvisories: true } : { cache: false, osv }), context.signal)
    const asked = await (repository ? ask(true).catch(() => { context.signal?.throwIfAborted(); return ask(false) }) : ask(false)).catch(error => {
      throw context.signal?.aborted ? error : new NpmRiskError(error?.status === 429 ? 'upstream-busy' : 'upstream-unavailable', `advisories of ${what} couldn't be had: ${error.message}`)
    })
    return { at: context.now, osv, repository, rows: asked.map(({ id, url, title, malware }) => ({ id, ...url ? { url } : {}, ...title ? { title } : {}, malware: malware === true })) }
  }, hit => context.now - hit.at < ADVISORIES_MS && hit.osv === osv && (Boolean(hit.repository) || !repository) && hit.rows.every(row => typeof row.malware === 'boolean'))
  return rows
}

export async function npmPackageReleases(name, context) {
  const doc = await packageDocument(name, context, true)
  if (!doc) throw new NpmRiskError('package-not-found', `npm has no package ${name}`)
  return releasesOf(doc)
}

// Rejects on abort for promises that take no signal, left to settle unheeded.
function untilAborted(promise, signal) {
  if (!signal) return promise
  if (signal.aborted) return Promise.reject(signal.reason)
  return new Promise((resolve, reject) => {
    const onAbort = () => reject(signal.reason)
    signal.addEventListener('abort', onAbort, { once: true })
    promise.then(resolve, reject).finally(() => signal.removeEventListener('abort', onAbort))
  })
}

// A version as compare.js takes one, from the caller's `tarball` reader
// (its failures thrown as they are) or upstream's.
export async function npmVersionFiles(name, version, { manifest, published, dist }, context) {
  const { cache, tarball: read, signal } = context
  const what = `${name}@${version}`
  signal?.throwIfAborted()
  if (!read) mayAsk(context, `npm's tarball of ${what}`)
  const tarball = read ? await read(name, version, { signal }) : await untilAborted(getTarball(name, version, dist, cache === undefined ? {} : { cache }), signal).catch(error => {
    throw signal?.aborted ? error : new NpmRiskError('upstream-unavailable', `npm's tarball of ${what} couldn't be had: ${error.message}`)
  })
  try { return { npm: { name, version, manifest, published }, ...await npmTarballVersion(tarball) } } catch (error) {
    const code = error.message === 'package-too-large' || error.message === 'tarball-conflict' ? error.message : 'upstream-invalid'
    throw new NpmRiskError(code, `npm's tarball of ${what}: ${error.message}`)
  }
}

// The version npm picks for a spec: its tag, else `latest` if it satisfies
// and isn't deprecated, else the highest match, non-deprecated first; null for
// none or a spec that's no range or tag.
function installedVersion(doc, spec) {
  const alias = npmAlias(spec)
  const range = (alias ? alias.spec : String(spec)).trim()
  const tags = plainObject(doc['dist-tags']) ? doc['dist-tags'] : {}, versions = plainObject(doc.versions) ? doc.versions : {}
  if (Object.hasOwn(tags, range) && Object.hasOwn(versions, tags[range])) return tags[range]
  if (validRange(range || '*') === null) return null
  if (Object.hasOwn(versions, tags.latest) && typeof versions[tags.latest]?.deprecated !== 'string' && ((range || '*') === '*' || satisfies(tags.latest, range))) return tags.latest
  const matching = Object.keys(versions).filter(version => satisfies(version, range || '*'))
  const current = matching.filter(version => typeof versions[version]?.deprecated !== 'string')
  return (current.length > 0 ? current : matching).reduce((best, version) => best === null || compareVersions(version, best) > 0 ? version : best, null)
}

// A public package's `{ created }`, or null where npm has none for anyone;
// also `missing` where it was unpublished (npm still answers with its times)
// or taken down (with a placeholder). With `spec`, also `installs`: the version
// npm picks and whether it has install scripts (its manifest's, node-gyp's, or
// as the registry says).
export async function npmPublicFacts(name, context, spec = null) {
  const facts = await kept(context, 'risk/npm/public', spec === null ? name : `${name}@${spec}`, async () => {
    const doc = await packageDocument(name, context, false)
    if (!doc) return { at: context.now, missing: true }
    const created = firstPublished(doc), versions = plainObject(doc.versions) ? doc.versions : {}
    if (Object.keys(versions).length === 0 || npmPlaceholder(versions[doc['dist-tags']?.latest])) return { at: context.now, created, missing: true, installs: null }
    if (spec === null) return { at: context.now, created }
    const version = installedVersion(doc, spec)
    if (version === null) return { at: context.now, created, installs: null }
    const json = doc.versions[version], latest = doc['dist-tags']?.latest
    return { at: context.now, created, installs: { version, latest: typeof latest === 'string' ? latest : null, published: isTime(doc.time?.[version]) ? doc.time[version] : null,
      scripts: Boolean(npmVersionManifest(json).installScripts) || json?.gypfile === true || json?.hasInstallScript === true } }
  }, hit => context.now - hit.at < PACKAGE_MS)
  return facts.missing && !facts.created ? null : { created: facts.created, ...facts.missing ? { missing: true } : {}, ...spec === null ? {} : { installs: facts.installs } }
}

// From the first of the month before last to yesterday, as the npm viewer asks.
const day = time => new Date(time).toISOString().slice(0, 10)
function rangeAt(now) {
  const today = new Date(now)
  return `${day(Date.UTC(today.getUTCFullYear(), today.getUTCMonth() - 2, 1))}:${day(now - DAY_MS)}`
}

function downloadsOf(json, asked) {
  if (json === null) return { at: asked, none: true }
  const start = Date.parse(json.start)
  const length = Math.round((Date.parse(json.end) - start) / DAY_MS) + 1
  const days = Array.from({ length: Number.isSafeInteger(length) && length > 0 && length <= 400 ? length : 0 }, () => 0)
  for (const row of json.downloads ?? []) {
    const at = Math.round((Date.parse(row.day) - start) / DAY_MS)
    if (at >= 0 && at < days.length && Number.isSafeInteger(row.downloads)) days[at] = row.downloads
  }
  return { at: asked, start: json.start, end: json.end, days }
}
const freshDownloads = (held, now) => held != null && now - held.at < DOWNLOADS_MS

// `{ start, end, days }`, or null where npm counts none.
export async function npmDownloads(name, context) {
  const answer = await kept(context, 'risk/npm/downloads', name,
    async () => downloadsOf(await askNpm(`${DOWNLOADS}/${rangeAt(context.now)}/${encoded(name)}`, {}, DOWNLOADS_BYTES, `${name}'s downloads`, context), context.now),
    hit => freshDownloads(hit, context.now))
  return answer.none ? null : answer
}

// Caches downloads for many packages so their assessments ask npm none:
// unscoped ones in bulk lookups, calling `ready` for each cached. Scoped ones
// and any a lookup missed are left for npmReadyDownload. Failures are thrown.
export async function npmReadyDownloads(names, ready, { cache, signal, now = Date.now() }) {
  const context = { cache, signal, now }
  const range = rangeAt(now)
  const unique = [...new Set(names)]
  const unscoped = []
  const ask = async part => {
    const json = await askNpm(`${DOWNLOADS}/${range}/${part.join(',')}`, {}, BULK_DOWNLOADS_BYTES, `${part.length} packages' downloads`, context)
    const answered = part.filter(name => json && Object.hasOwn(json, name))
    await keepMany(cache, answered.map(name => [name, downloadsOf(json[name], now)]))
    for (const name of answered) ready(name)
  }
  // Read the cache in batches, asking npm whenever a lookup fills.
  for (let at = 0; at < unique.length; at += BULK_DOWNLOADS) {
    const part = unique.slice(at, at + BULK_DOWNLOADS)
    const held = await keptMany(cache, part)
    for (const name of part) {
      if (freshDownloads(held.get(name), now)) ready(name)
      else if (!name.startsWith('@')) unscoped.push(name)
    }
    while (unscoped.length >= BULK_DOWNLOADS) await ask(unscoped.splice(0, BULK_DOWNLOADS))
  }
  // A bulk lookup of one would answer as that package's own, not keyed by name.
  if (unscoped.length > 1) await ask(unscoped)
}

const keptMany = async (cache, keys) => cache.readMany ? await cache.readMany('risk/npm/downloads', keys)
  : new Map(await Promise.all(keys.map(async key => [key, await cache.read('risk/npm/downloads', key)])))
const keepMany = async (cache, entries) => {
  if (cache.writeMany) await cache.writeMany('risk/npm/downloads', entries)
  else for (const [key, value] of entries) await cache.write('risk/npm/downloads', key, value)
}

export async function npmReadyDownload(name, { cache, signal, now = Date.now() }) {
  await npmDownloads(name, { cache, signal, now })
}
