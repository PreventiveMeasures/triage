// OPFS-wide finding index over every stored report (not just the loaded
// state.reports), keyed by fileHash, package and repository. Walks are
// incremental: already-indexed reports skip the read on later walks.
import { stampIndexedFindings, usesReportIgnore } from './ignored-triage.js'
import { isManagedUiMode, loadRepoUrlFor, onRepoUrlChanged } from './state.ts'
import { dropReportRows, indexReportRow } from './bundle-finding-rows.js'
export { findingTitleForId, reportRowsCitingFindingIds, reportRowsForFindingIds, reportsForFindingId } from './bundle-finding-rows.js'
import { addFindingToBucket, dropKeyFromBucket, indexFindingByVersion, isPlaceholderNpmPackage, newBucket, packageVersionOf, pruneVersionSlot, recomputeBucketReports } from './bundle-finding-versions.js'
import { listFiles, onFileMutated, readFile } from './storage.js'
import { npmPackageAt } from '../common/bundle-pkg-of.js'
import { dropForeignRepo } from '../common/finding-repo.js'
import { reportCommit } from '../common/repo-commit.js'
import { findingTitle, isAppFinding, loadFindings, repoDirectory, reportEntries, reportRepoGithub, revalidateKindOf, stampSecurityGroups } from '@preventive/report'

const byHash = new Map()
const byPackage = new Map()
// Own-source findings (not under node_modules/ or dependencies/), keyed by
// repo URL. Own-source findings the analyzer stamped a package name on
// appear in both byPackage and byRepo.
const byRepo = new Map()
// Report name → the (hash|pkg|repo, key) entries it contributed, so
// `invalidateName` prunes precisely without re-scanning every report.
const contributionsByName = new Map()

// The stamped `package.npm.name` (unless it's the placeholder), else the
// package dir under node_modules/ or dependencies/. Null for own source: the
// Packages view only aggregates deps.
function packageOf(f) {
  const npm = f?.package?.npm
  if (typeof npm?.name === 'string' && npm.name && !isPlaceholderNpmPackage(npm)) return npm.name
  if (typeof f?.file !== 'string') return null
  return npmPackageAt(f.file) ?? /(?:^|\/)dependencies\/(@[^/]+\/[^/]+|[^/]+)/u.exec(f.file)?.[1] ?? null
}

// Path-only, unlike packageOf: analyzers often stamp the user's own project
// name on own-source findings, which still belong under its repo bucket.
function fileIsInDepsPath(f) {
  if (typeof f?.file !== 'string') return false
  return /(?:^|\/)(?:node_modules|dependencies)\//u.test(f.file)
}

// The analyzer-stamped `repo.github`, else ingest's `_repoFallback`, else
// the walker's per-report repo (findings read from OPFS skip ingest).
function repoOf(f, reportFallback) {
  if (typeof f.repo?.github === 'string' && f.repo.github) return f.repo.github
  if (typeof f._repoFallback === 'string' && f._repoFallback) return f._repoFallback
  if (typeof reportFallback === 'string' && reportFallback) return reportFallback
  return null
}
const indexed = new Set()
const listeners = new Set()
let activeRun = null
// Set when `indexOne` rolls back a mid-flight invalidation, so the walk
// re-runs rather than leaving that report unindexed.
let needsRescan = false

export function subscribeToBundleFindingIndex(callback) {
  listeners.add(callback)
  return () => listeners.delete(callback)
}

function notify() {
  for (const cb of listeners) {
    try { cb() } catch {}
  }
}

export function findingsForFileHash(hash) {
  return byHash.get(hash)?.list ?? []
}

// Lets the bundle Issues tab's empty state tell "nothing indexed yet" (0)
// from "nothing references this bundle".
export function indexedHashFindingCount() {
  let n = 0
  for (const bucket of byHash.values()) n += bucket.list.length
  return n
}

// The live Map<pkg, bucket>, not a copy.
export function getPackagesIndex() {
  return byPackage
}

export function getRepositoriesIndex() {
  return byRepo
}

// Names of the OPFS reports holding `finding` under `hash`.
export function reportsForFinding(hash, finding) {
  return [...byHash.get(hash)?.reports.get(findingDedupeKey(finding)) ?? []]
}

// Hash-free lookups, for findings without a `fileHash` (mostly markdown-parsed).
export function reportsForFindingByPackage(pkg, finding) {
  return [...byPackage.get(pkg)?._keyReports.get(findingDedupeKey(finding)) ?? []]
}
export function reportsForFindingByRepo(repo, finding) {
  return [...byRepo.get(repo)?._keyReports.get(findingDedupeKey(finding)) ?? []]
}

// Those of a bucket (a package's, one of its versions' or a repository's) that hold any of `findings`.
export function reportsInBucket(bucket, findings) {
  const reports = new Set()
  for (const f of findings) for (const name of bucket._keyReports.get(findingDedupeKey(f)) ?? []) reports.add(name)
  return reports
}

// The analyzer's `id` where present, else a content tuple. Copies of one id
// under different ignore scopes stay distinct.
function findingDedupeKey(f) {
  const identity = f.id ? `id:${f.id}` : `c:${f.severity ?? ''}|${f.description ?? ''}|${f.file ?? ''}|${f.line ?? ''}`
  return JSON.stringify([identity, usesReportIgnore(f)])
}

function rememberContribution(name, kind, ref) {
  let entry = contributionsByName.get(name)
  if (!entry) contributionsByName.set(name, entry = { hash: [], pkg: [], repo: [] })
  entry[kind].push(ref)
}

// True when the bucket gained a key or a new report for an existing key.
function indexFindingByHash(f, key, name) {
  let bucket = byHash.get(f.fileHash)
  if (!bucket) byHash.set(f.fileHash, bucket = { keys: new Set(), list: [], reports: new Map() })
  let reportSet = bucket.reports.get(key)
  if (!reportSet) bucket.reports.set(key, reportSet = new Set())
  const wasNewReport = !reportSet.has(name)
  reportSet.add(name)
  if (wasNewReport) rememberContribution(name, 'hash', { hash: f.fileHash, key })
  if (bucket.keys.has(key)) return wasNewReport
  bucket.keys.add(key)
  bucket.list.push(f)
  return true
}

// Independent of fileHash, so unhashed findings still reach the Packages
// view. Returns false when the file isn't part of a package.
function indexFindingByPackage(f, key, name) {
  const pkg = packageOf(f)
  if (!pkg) return false
  const version = packageVersionOf(f)
  let pBucket = byPackage.get(pkg)
  if (!pBucket) {
    // `repos` feeds the upstream link, shown only while it holds exactly one
    // entry; `_repoReports` refcounts each by report so a stale one is dropped.
    pBucket = { ...newBucket(), repos: new Set(), byVersion: new Map(), _repoReports: new Map() }
    byPackage.set(pkg, pBucket)
  }
  if (typeof f.repo?.github === 'string' && f.repo.github) {
    pBucket.repos.add(f.repo.github)
    let reps = pBucket._repoReports.get(f.repo.github)
    if (!reps) pBucket._repoReports.set(f.repo.github, reps = new Set())
    reps.add(name)
  }
  indexFindingByVersion(pBucket, version, f, key, name)
  const wasNewReport = addFindingToBucket(pBucket, key, name, f)
  // Unconditional, like the `_repoReports` add above: invalidateName's repo
  // sweep needs a `contrib.pkg` entry; duplicates are no-ops there.
  rememberContribution(name, 'pkg', { pkg, key, version })
  return wasNewReport
}

function indexFindingByRepo(f, key, name, reportFallback) {
  if (fileIsInDepsPath(f)) return false
  const repo = repoOf(f, reportFallback)
  if (!repo) return false
  let rBucket = byRepo.get(repo)
  if (!rBucket) byRepo.set(repo, rBucket = newBucket())
  const wasNewReport = addFindingToBucket(rBucket, key, name, f)
  if (wasNewReport) rememberContribution(name, 'repo', { repo, key })
  return wasNewReport
}

// Drop everything `name` contributed and un-mark it, so the next walk
// re-indexes it (overwrite) or skips it (delete). True when anything went.
function invalidateName(name) {
  const contrib = contributionsByName.get(name)
  contributionsByName.delete(name)
  indexed.delete(name)
  // Rows are tracked by name in bundle-finding-rows.js, contributions or not.
  const rowsDropped = dropReportRows(name)
  if (!contrib) return rowsDropped
  let dirty = rowsDropped
  for (const { hash, key } of contrib.hash) {
    const bucket = byHash.get(hash)
    if (!bucket) continue
    const reportSet = bucket.reports.get(key)
    if (!reportSet) continue
    if (reportSet.delete(name)) dirty = true
    if (reportSet.size === 0) {
      bucket.reports.delete(key)
      bucket.keys.delete(key)
      const idx = bucket.list.findIndex((f) => findingDedupeKey(f) === key)
      if (idx >= 0) bucket.list.splice(idx, 1)
    }
    if (bucket.keys.size === 0) byHash.delete(hash)
  }
  const cleanedPkgs = new Set()
  for (const { pkg, key, version } of contrib.pkg) {
    const pBucket = byPackage.get(pkg)
    if (!pBucket) continue
    // Gone already for a finding's second version, whose own slot still holds it.
    const krSet = pBucket._keyReports.get(key)
    if (krSet?.delete(name)) dirty = true
    if (krSet?.size === 0) dropKeyFromBucket(pBucket, key, findingDedupeKey)
    pruneVersionSlot(pBucket, version, key, name, findingDedupeKey)
    // A repo left in `repos` after its last report goes would break the
    // single-repo upstream-link rule.
    if (!cleanedPkgs.has(pkg)) {
      cleanedPkgs.add(pkg)
      for (const [repo, reps] of pBucket._repoReports) {
        if (!reps.delete(name)) continue
        if (reps.size === 0) {
          pBucket._repoReports.delete(repo)
          pBucket.repos.delete(repo)
          dirty = true
        }
      }
    }
    if (pBucket._keyReports.size === 0) byPackage.delete(pkg)
    else recomputeBucketReports(pBucket)
  }
  for (const { repo, key } of contrib.repo) {
    const rBucket = byRepo.get(repo)
    if (!rBucket) continue
    const krSet = rBucket._keyReports.get(key)
    if (!krSet) continue
    if (krSet.delete(name)) dirty = true
    if (krSet.size === 0) dropKeyFromBucket(rBucket, key, findingDedupeKey)
    if (rBucket._keyReports.size === 0) byRepo.delete(repo)
    else recomputeBucketReports(rBucket)
  }
  return dirty
}

async function indexOne(name) {
  if (indexed.has(name)) return false
  // Marked up front so a concurrent walk skips it.
  indexed.add(name)
  try {
    // Not kept: the walk reads every report on disk.
    const content = await readFile(name, { keep: false })
    // The same read ingest.js does, so every format is indexed and ids match
    // the viewer's copies.
    const report = await loadFindings(content)
    if (!report) return false
    const { data, findings } = report
    if (findings.length === 0) return false
    stampIndexedFindings(findings, data)
    const rows = reportEntries(data).map((entry) => Array.isArray(entry) ? entry : [entry])
    stampSecurityGroups(rows, { source: data.source })
    // A report-level `repo.github` wins over the URL the user typed, as in ingest.
    let reportFallback = reportRepoGithub(data) ?? ''
    if (!reportFallback) {
      try { reportFallback = loadRepoUrlFor(name) } catch {}
    }
    // What a finding's links resolve against, as ingest stamps it.
    const target = { _repoFallback: reportFallback, _repoDirectory: repoDirectory(data.repo), _repoCommit: reportCommit(data, reportFallback) }
    let added = false
    // A finding on an advisory may name the advised package's repository as
    // its own, which nothing reads (common/finding-repo.js).
    for (const raw of findings) {
      const f = Object.assign(dropForeignRepo(raw, reportFallback), target)
      const key = findingDedupeKey(f)
      if (f.fileHash && indexFindingByHash(f, key, name)) added = true
      if (f.file && indexFindingByPackage(f, key, name)) added = true
      if (f.file && indexFindingByRepo(f, key, name, reportFallback)) added = true
    }
    // The original entries keep the report's grouping; loadFindings derived
    // ids on these same objects in place.
    for (const [index, entry] of rows.entries()) {
      const members = entry.filter((f) => f?.id)
      if (members.length === 0) continue
      const row = { report: name, index,
        members: members.map((f) => {
          const source = f.source ?? data.source ?? null
          return { id: f.id, title: findingTitle(f), source, revalidate: revalidateKindOf(f), isApp: f.isApp ?? isAppFinding(f, source), isSecurity: f.isSecurity,
            ...(f.file ? { file: f.file, _depsDirectory: f._depsDirectory } : {}), ...(Array.isArray(f.revalidateInputs) ? { revalidateInputs: [...f.revalidateInputs] } : {}) }
        }),
      }
      if (indexReportRow(name, row)) added = true
    }
    // An invalidation landed mid-read: what was just indexed is stale, so
    // roll it back and have the walk re-run.
    if (!indexed.has(name)) {
      invalidateName(name)
      needsRescan = true
      return false
    }
    return added
  } catch {
    // Let the next walk retry rather than memoizing a transient failure.
    indexed.delete(name)
    return false
  }
}

// Concurrent callers share the in-flight walk; resolves once every listed
// report is indexed.
export function ensureBundleFindingsIndexed() {
  if (isManagedUiMode()) return Promise.resolve()
  if (activeRun) return activeRun
  activeRun = (async () => {
    try {
      do {
        needsRescan = false
        for (const name of await listFiles()) {
          if (await indexOne(name)) notify()
        }
      } while (needsRescan)
    } finally {
      activeRun = null
    }
  })()
  return activeRun
}

// The walk ensureBundleFindingsIndexed has in flight, or null: for a
// subscriber that would rather draw once when it settles than after
// every report it reaches.
export function bundleFindingsWalk() {
  return activeRun
}

// Saves and deletes drop the old contributions; the next walk re-indexes saves.
onFileMutated((name) => {
  if (invalidateName(name)) notify()
})

// The repo URL is read once per indexOne, so re-index on a change. Known gap:
// cross-tab changes and `importRepoUrls` don't fire this, leaving the index
// stale until the next file mutation or reload.
onRepoUrlChanged((name) => {
  if (invalidateName(name)) notify()
  ensureBundleFindingsIndexed().catch(() => {})
})
