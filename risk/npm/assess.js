// A package version's risk, as the managed server asks it: findings against
// an older version (given or picked), file stamps and dependencies, read from
// npm and kept in the caller's cache (registry.js).
import { npmBaseFilesTell, npmCompareFindings } from './compare.js'
import { PUBLISHING, npmCombinedFindings, npmHeldDependencyFindings } from './combined.js'
import { npmHeldFindings, npmVersionFindings } from './held.js'
import { npmVersionFileRisk } from './files.js'
import { npmDependencyChanges, npmDependencyOrder, npmDependencyRepointed, npmFlagDependencyChanges, npmUnusedDependencyCounted } from './dependencies.js'
import { npmDownloadMonths, npmDownloadTier, npmSettledDownloads, npmTierLevel } from './downloads.js'
import { NpmRiskError, npmDownloads, npmPackageFacts, npmPackageReleases, npmPublicFacts, npmVersionAdvisories, npmVersionFiles } from './registry.js'
import { npmMalwareFinding } from './malware.js'
import { npmKnownScope } from './manifest.js'
import { DEFAULT_MINIMUM_RELEASE_AGE, npmAccountStanding } from './release.js'
import { npmAddedDependency, npmNewDependencySeverity, npmScopeOf, npmSiblingDependency, npmUnusedDependencySeverity } from './new-dependency.js'
import { SEVERITIES } from '../files/stamps.js'
import { npmRiskScore } from './score.js'

// Bump whenever a heuristic changes what it finds, so cached assessments
// (`risk/npm/assessments`) are read anew.
const RISK_VERSION = 30

// A cap on a cached assessment's JSON, and on either version's file reads,
// checked as they are read. Real packages need a few MiB at most.
const MAX_ASSESSMENT_LENGTH = 16 * 1024 * 1024
const tooLarge = what => new NpmRiskError('package-too-large', `what risk tells of ${what} is past ${MAX_ASSESSMENT_LENGTH} characters`)

// Maps as objects, for JSON.
const plain = value => value instanceof Map ? Object.fromEntries([...value].map(([key, item]) => [key, plain(item)]))
  : Array.isArray(value) ? value.map(plain)
  : value && typeof value === 'object' ? Object.fromEntries(Object.entries(value).map(([key, item]) => [key, plain(item)])) : value

// `{ tier, level }`, `tier` null for unpopular.
const tierOf = tier => ({ tier: Number.isFinite(tier) ? tier : null, level: npmTierLevel(tier) })

// Each file's risk by path, as JSON, given up on past MAX_ASSESSMENT_LENGTH.
function filesRisk(version, what) {
  let length = 0
  return Object.fromEntries(version.json.sources.map(path => {
    const { readability, runsCode, exfiltration, hosts, stamps } = npmVersionFileRisk(version, path)
    const risk = plain({ stamps, readability, runsCode, exfiltration, hosts })
    length += path.length + JSON.stringify(risk).length
    if (length > MAX_ASSESSMENT_LENGTH) throw tooLarge(what)
    return [path, risk]
  }))
}

// The part of an assessment that doesn't change over time, as JSON: held and
// compared findings combined, file risks, and flagged dependencies. Findings
// that do change come fresh (npmAssessmentOf).
export const npmLastingRisk = (other, base = null, standing = null) => lastingOf(other, base, filesRisk(other, `${other.npm.name}@${other.npm.version}`), standing)

// `base`'s files are bounds-checked too before findings read them all.
function lastingOf(other, base, files, standing) {
  if (base?.json) filesRisk(base, `${base.npm.name}@${base.npm.version}`)
  const all = npmFlagDependencyChanges(npmDependencyChanges(undefined, other.npm.manifest), null, other)
  const held = [...npmHeldFindings(other), ...npmHeldDependencyFindings(all)]
  const { added, changed } = base ? npmFlagDependencyChanges(npmDependencyChanges(base.npm.manifest, other.npm.manifest), base, other) : all
  const findings = base ? npmCombinedFindings(held, npmCompareFindings(base, other, { added, changed }, standing)) : held
  const kept = { findings: plain(findings), files, dependencies: plain({ added, changed, ...base ? { held: all.added } : {} }) }
  if (JSON.stringify(kept).length > MAX_ASSESSMENT_LENGTH) throw tooLarge(`${other.npm.name}@${other.npm.version}`)
  return kept
}

// npmLastingRisk, cached per reading and pair, its summary (no `files`) beside
// it; `base`'s files are fetched only where they could change findings.
// Standing changes only as npm removes versions, so it's keyed by removals.
async function lasting(name, version, oldVersion, facts, context, fromEmpty, files) {
  const old = oldVersion === null ? null : facts.versions.get(oldVersion)
  const publishers = [old, facts.versions.get(version)].map(fact => fact?.manifest.publisher)
  const changed = publishers.every(Boolean) && publishers[0] !== publishers[1]
  const key = `${RISK_VERSION}/${name}@${version}${fromEmpty ? '..(empty)' : oldVersion === null ? '' : `..${oldVersion}`}${changed ? `~${facts.removals}` : ''}`
  const { cache } = context
  const summary = cache && !files ? await cache.read('risk/npm/summaries', key) : null
  if (summary) return summary
  const hit = cache ? await cache.read('risk/npm/assessments', key) : null
  if (hit) {
    if (!files) await cache.write('risk/npm/summaries', key, summaryOf(hit))
    return hit
  }
  const other = await npmVersionFiles(name, version, facts.versions.get(version), context)
  const fileRisk = filesRisk(other, `${name}@${version}`)
  const base = fromEmpty ? { npm: { name, version: '', manifest: {} }, json: { sources: [], sourcesContent: [] } } : old === null ? null : npmBaseFilesTell(other, old.manifest) ? await npmVersionFiles(name, oldVersion, old, context)
    : { npm: { name, version: oldVersion, manifest: old.manifest, published: old.published }, json: null }
  const standing = changed ? npmAccountStanding(facts.releases ?? await npmPackageReleases(name, context), other.npm.published) : null
  const kept = lastingOf(other, base, fileRisk, standing)
  if (cache) await Promise.all([cache.write('risk/npm/assessments', key, kept), cache.write('risk/npm/summaries', key, summaryOf(kept))])
  return kept
}
const summaryOf = kept => { const { files: _, ...summary } = kept; return summary }

// Each costs npm a request or two; the rest are left as they are.
const MAX_TOLD_DEPENDENCIES = 100

// Added registry dependencies but the caller's `owned` ones, with their package's
// facts (new-dependency.js npmAddedDependency), the version its spec installs
// among them wherever its document is read. Four workers; all stop once one
// fails.
async function addedDependencies(added, published, context, owned, unusedKeys = new Set()) {
  const told = [...added]
  const asked = told.flatMap((row, at) => row.opens ? [at] : [])
  let next = 0, taken = 0
  const tell = async row => {
    const downloads = await npmDownloads(row.opens, context)
    const unused = (row.flags.some(flag => flag.check === 'unimported') || unusedKeys.has(keyOf(row))) && npmUnusedDependencyCounted(row)
    let facts = npmAddedDependency({ downloads, published, unused }, context.now), missing = false
    if (facts.wanted) {
      const listed = await npmPublicFacts(row.opens, context, row.range)
      missing = listed === null || listed.missing === true
      facts = npmAddedDependency({ downloads, listed: listed && { ...listed, private: false }, published, unused }, context.now)
    }
    const settled = npmSettledDownloads(downloads, context.now)
    const month = npmDownloadMonths(settled).at(-1)
    return { ...row, ...facts.tier === null ? {} : { ...tierOf(facts.tier), ...settled ? month && { month: { total: month.total, from: month.from.toISOString().slice(0, 10) } } : { uncounted: true } },
      ...facts.created ? { created: facts.created, gap: facts.gap } : {}, ...facts.installs ? { installs: facts.installs } : {}, ...missing ? { missing } : {} }
  }
  await Promise.all(Array.from({ length: 4 }, async () => {
    while (next < asked.length && taken < MAX_TOLD_DEPENDENCIES) {
      const at = asked[next++]
      try {
        if (await owned(told[at].opens)) continue
        if (taken >= MAX_TOLD_DEPENDENCIES) break
        taken++
        told[at] = await tell(told[at])
      } catch (error) { next = asked.length; throw error }
    }
  }))
  return told
}

// assessNpm's malware finding alone, reading no files or dependencies; null
// for none. Throws as assessNpm does.
export async function npmMalware(name, version, { cache, packument, now = Date.now(), signal, osv = true, github = null } = {}) {
  const context = { cache, packument, now, signal }
  const facts = await npmPackageFacts(name, version, null, context)
  const advised = await npmVersionAdvisories(name, version, osv, context, facts.versions.get(version)?.repo ?? null, github)
  const malware = npmMalwareFinding({ takenDown: facts.takenDown, advisories: advised })
  if (!malware && !facts.versions.has(version)) throw new NpmRiskError('version-not-found', `npm has no ${name}@${version}`)
  return malware
}

// A version's assessment as JSON, against `oldVersion` (true to pick one). A
// version npm removed is told by its malware alone; `osv` false keeps a private
// name from OSV; `keptOnly` asks nothing upstream but by the caller's hooks (`not-kept`).
// Throws NpmRiskError, its `code` saying why.
export async function assessNpm(name, version, { oldVersion = null, fromEmpty = false, minimumReleaseAge = DEFAULT_MINIMUM_RELEASE_AGE, popularity = true, cache, packument, tarball, now = Date.now(), signal, downloads = true, dependencies = true, advisories = true, osv = true, github = null, owned = () => false, files = true, keptOnly = false } = {}) {
  const context = { cache, packument, tarball, now, signal, keptOnly }
  const facts = await npmPackageFacts(name, version, oldVersion, context)
  const old = facts.oldVersion
  if (old !== null && !facts.versions.has(old)) throw new NpmRiskError('version-not-found', `npm has no ${name}@${old}`)
  // Asked at once, awaited in order, so a failure surfaces as the first would.
  const listed = facts.versions.has(version)
  const advised = settledLater(advisories ? npmVersionAdvisories(name, version, osv, context, facts.versions.get(version)?.repo ?? null, github) : Promise.resolve([]))
  const keeping = listed ? settledLater(lasting(name, version, old, facts, context, fromEmpty, files)) : null
  const counting = listed && downloads && popularity ? settledLater(npmDownloads(name, context)) : null
  const malware = npmMalwareFinding({ takenDown: facts.takenDown, advisories: await advised })
  if (!listed) {
    if (!malware) throw new NpmRiskError('version-not-found', `npm has no ${name}@${version}`)
    return { name, version, oldVersion: null, published: facts.removed.get(version), removed: true, findings: [malware], files: {}, dependencies: { added: [], changed: [] },
      score: npmRiskScore([malware]) }
  }
  const { published, manifest } = facts.versions.get(version)
  const kept = await keeping
  const counted = await counting
  // A private package, whose name `osv` false keeps from OSV, npm counts none of.
  const uncounted = counting !== null && counted === null && osv
  const own = npmVersionFindings({ deprecated: facts.deprecated[version], published, minimumReleaseAge, now, known: Boolean(manifest.knownAccounts), scope: npmKnownScope(name),
    provenance: Boolean(manifest.provenance), downloads: counted, uncounted })
  const was = old === null ? null : facts.versions.get(old).published
  // Dependencies with a changed spec are told by their new one, like added
  // ones (`respecified`), where nothing imports them or the spec now installs
  // another package.
  const unusedKeys = unusedKeysOf(kept)
  const respecified = kept.dependencies.changed.filter(row => unusedKeys.has(keyOf(row)) || npmDependencyRepointed(row)).map(row => ({ ...row, range: row.to }))
  const told = downloads && dependencies ? await addedDependencies([...kept.dependencies.added, ...respecified], [was, published], context, owned, unusedKeys)
    : [...kept.dependencies.added, ...respecified]
  const added = told.slice(0, kept.dependencies.added.length)
  const assessment = npmAssessmentOf(files ? kept : summaryOf(kept), malware ? [malware, ...own] : own, added, told.slice(added.length), name)
  return { name, version, oldVersion: old, published, ...assessment, score: npmRiskScore(assessment.findings, { published, now, tier: counted ? npmDownloadTier(counted) : uncounted ? Infinity : null }) }
}

const keyOf = row => `${row.kind ?? ''}\0${row.name}`

// Awaited later; meanwhile a rejection isn't reported as unhandled.
const settledLater = promise => { promise.catch(() => {}); return promise }

const unusedKeysOf = kept => new Set((kept.findings.find(({ id }) => id === 'held-unused-deps')?.dependencies ?? []).filter(npmUnusedDependencyCounted).map(keyOf))

// What a graded dependency carries of its package's facts (`of`, a told row).
const factsOf = of => ({ ...of?.level ? { tier: of.tier, level: of.level } : {}, ...of?.created ? { created: of.created, gap: of.gap } : {}, ...of?.installs ? { installs: of.installs } : {},
  ...of?.missing ? { missing: true } : {} })

// The scopes a dependency of the package `name` is a sibling in
// (npmSiblingDependency): the package's own, and those of the dependencies the
// compared version had already, neither added nor re-pointed since, as
// esbuild's `@esbuild` and rollup's `@rollup` are.
function siblingScopes(name, { added, changed, held = [] }) {
  const anew = new Set([...added, ...changed.filter(npmDependencyRepointed)].map(keyOf))
  return new Set([name, ...held.filter(row => !anew.has(keyOf(row))).map(row => row.opens)].map(npmScopeOf).filter(Boolean))
}

// A row's `severity` by `grade(sibling)`, marked `sibling` where being one
// (npmSiblingDependency) lowered it.
function gradedBy(grade, sibling) {
  const severity = grade(sibling)
  return { severity, ...sibling && severity !== grade(false) ? { sibling: true } : {} }
}

// Grades each `held-unused-deps` row by its package's fresh facts
// (npmUnusedDependencySeverity); `kept` only where the compared version had it
// by the same kind and spec. Uncounted ones are a notice. The finding takes the worst.
function unusedGraded(finding, told, compared, { added, changed }, scopes) {
  const facts = new Map(told.map(row => [keyOf(row), row])), was = new Map(changed.map(row => [keyOf(row), row.from]))
  const anew = new Set(added.map(keyOf))
  const dependencies = finding.dependencies.map(row => {
    const key = keyOf(row), of = facts.get(key)
    const kept = compared && !row.added && !anew.has(key) && !was.has(key)
    return { ...row, ...was.has(key) ? { was: was.get(key) } : {}, ...npmUnusedDependencyCounted(row)
      ? gradedBy(sibling => npmUnusedDependencySeverity(of, kept, sibling), npmSiblingDependency(scopes, of)) : { severity: 'notice' }, ...factsOf(of) }
  })
  return { ...finding, severity: worst(dependencies), dependencies }
}
const worst = rows => SEVERITIES[Math.min(...rows.map(row => SEVERITIES.indexOf(row.severity)))]

// `new-deps`: the dependencies new since the compared version whose packages
// call for a look, whether or not anything imports them (npmNewDependencySeverity),
// by fresh facts as unusedGraded's. New are those added, peers too, and those
// whose spec now installs another registry package (`was` its earlier spec).
// Not those `held-unused-deps` grades, nor their package by another kind or
// name, counted once. In name order, the finding taking the worst; null for none.
function newGraded(kept, told, scopes) {
  const unused = unusedKeysOf(kept)
  const graded = row => unused.has(keyOf(row))
  const counted = new Set(told.filter(row => graded(row) && row.opens).map(row => row.opens))
  const anew = told.filter(row => !graded(row) && !counted.has(row.opens) && (row.from === undefined || npmDependencyRepointed(row)))
  const dependencies = anew.flatMap(row => {
    const grade = gradedBy(sibling => npmNewDependencySeverity(row, sibling), npmSiblingDependency(scopes, row))
    return grade.severity === null ? [] : [{ name: row.name, kind: row.kind, range: row.range, ...row.from === undefined ? {} : { was: row.from }, ...grade, ...factsOf(row) }]
  }).toSorted(npmDependencyOrder)
  return dependencies.length > 0 ? { id: 'new-deps', severity: worst(dependencies), dependencies } : null
}

// Combines `kept` (npmLastingRisk) with fresh findings (`own`) and told
// dependencies; malware and deprecation first. Against a compared version,
// `new-deps` (of the package `name`) comes after what the version holds, else
// after who published it, before what only its files' change tells.
const FIRST = new Set(['malware', 'deprecated'])
export function npmAssessmentOf(kept, own, added = kept.dependencies.added, respecified = [], name = null) {
  const compared = Boolean(kept.dependencies.held), scopes = siblingScopes(name, kept.dependencies), told = [...added, ...respecified]
  const findings = kept.findings.map(finding => finding.id === 'held-unused-deps' ? unusedGraded(finding, told, compared, kept.dependencies, scopes) : finding)
  const fresh = compared ? newGraded(kept, told, scopes) : null
  if (fresh) findings.splice(findings.findLastIndex(({ id }) => id.startsWith('held-') || PUBLISHING.has(id)) + 1, 0, fresh)
  return {
    findings: [...own.filter(({ id }) => FIRST.has(id)), ...findings,
      ...own.filter(({ id }) => !FIRST.has(id)).map(finding => finding.id === 'popularity' ? { ...finding, ...tierOf(finding.tier) } : finding)],
    files: kept.files ?? {},
    dependencies: { ...kept.dependencies, added },
  }
}
