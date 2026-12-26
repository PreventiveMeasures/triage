// Bucket and per-version helpers for bundle-finding-index.js. Each package
// bucket's `byVersion` maps a version (null when unknown) to a sub-bucket.
// `keyOf` (the index's dedupe key) is passed in to avoid a circular import.

// `solidity-bundle@0.0.0` (or with no version) is the analyzer's "couldn't
// determine the package" stamp, treated as absent. A real release of that
// name at a concrete version is not.
const PLACEHOLDER_NPM_NAME = 'solidity-bundle'
const PLACEHOLDER_NPM_VERSION = '0.0.0'
export function isPlaceholderNpmPackage(npm) {
  if (npm?.name !== PLACEHOLDER_NPM_NAME) return false
  const version = npm.version
  return !version || version === PLACEHOLDER_NPM_VERSION
}

// The stamped `package.npm.version` (unless placeholder), else the version in
// pnpm's `.pnpm/<name>@<version>[_<peer-deps>]/node_modules/` dir, else null, as
// for a package nested in that one, whose version the dir doesn't tell.
// The version follows the first `@` past a scope's: the name may hold a `_`
// itself, and a peer brings its own `@`.
export function packageVersionOf(f) {
  const npm = f?.package?.npm
  const stamped = npm?.version
  if (typeof stamped === 'string' && stamped && !isPlaceholderNpmPackage(npm)) return stamped
  const file = f?.file
  if (!file) return null
  const m = /(?:^|\/)node_modules\/\.pnpm\/([^/]+)\/node_modules\/(?!.*\/node_modules\/)/u.exec(file)
  if (!m) return null
  const atIdx = m[1].indexOf('@', 1)
  if (atIdx < 0) return null
  return m[1].slice(atIdx + 1).split('_')[0] || null
}

// Package, repo and per-version buckets: `_keyReports` maps each dedupe key
// to its contributing reports, and `reports` is their recomputed union.
export function newBucket() {
  return { keys: new Set(), findings: [], files: new Map(), reports: new Set(), _keyReports: new Map() }
}

// True when `name` newly contributes `key`, even if the key already existed,
// so callers repaint on new attribution too.
export function addFindingToBucket(bucket, key, name, f) {
  bucket.reports.add(name)
  let krSet = bucket._keyReports.get(key)
  if (!krSet) bucket._keyReports.set(key, krSet = new Set())
  const wasNewReport = !krSet.has(name)
  krSet.add(name)
  if (bucket.keys.has(key)) return wasNewReport
  bucket.keys.add(key)
  bucket.findings.push(f)
  if (!bucket.files.has(f.file)) bucket.files.set(f.file, [])
  bucket.files.get(f.file).push(f)
  return wasNewReport
}

// The caller decides whether the bucket is now empty and recomputes `reports`.
// The path is the held finding's own: its reports may each give another one.
export function dropKeyFromBucket(bucket, key, keyOf) {
  bucket._keyReports.delete(key)
  bucket.keys.delete(key)
  const idx = bucket.findings.findIndex((f) => keyOf(f) === key)
  if (idx < 0) return
  const [{ file }] = bucket.findings.splice(idx, 1)
  const fileList = bucket.files.get(file)
  if (!fileList) return
  const fi = fileList.findIndex((f) => keyOf(f) === key)
  if (fi >= 0) fileList.splice(fi, 1)
  if (fileList.length === 0) bucket.files.delete(file)
}

// Cheaper to recompute on prune than to maintain a refcount.
export function recomputeBucketReports(bucket) {
  const stillContributing = new Set()
  for (const set of bucket._keyReports.values()) {
    for (const r of set) stillContributing.add(r)
  }
  bucket.reports = stillContributing
}

// Deduped per version, so one finding seen at two installed versions shows
// under each.
export function indexFindingByVersion(pBucket, version, f, key, name) {
  let vBucket = pBucket.byVersion.get(version)
  if (!vBucket) pBucket.byVersion.set(version, vBucket = newBucket())
  addFindingToBucket(vBucket, key, name, f)
}

// An emptied version slot is removed, so no phantom zero-finding version shows.
export function pruneVersionSlot(pBucket, version, key, name, keyOf) {
  const vBucket = pBucket.byVersion.get(version)
  if (!vBucket) return
  const vKrSet = vBucket._keyReports.get(key)
  if (vKrSet) {
    vKrSet.delete(name)
    if (vKrSet.size === 0) dropKeyFromBucket(vBucket, key, keyOf)
  }
  if (vBucket._keyReports.size === 0) {
    pBucket.byVersion.delete(version)
    return
  }
  recomputeBucketReports(vBucket)
}

// Semver-ish, descending: numeric segments compare numerically, a release
// beats its pre-releases, null (unknown) sorts last, and anything else falls
// back to localeCompare.
export function compareVersionsDesc(a, b) {
  if (a === b) return 0
  if (a === null) return 1
  if (b === null) return -1
  const [aBase, aPre = ''] = splitOnce(a, '-')
  const [bBase, bPre = ''] = splitOnce(b, '-')
  const aParts = aBase.split('.')
  const bParts = bBase.split('.')
  const len = Math.max(aParts.length, bParts.length)
  for (let i = 0; i < len; i++) {
    const ap = aParts[i] ?? '0'
    const bp = bParts[i] ?? '0'
    const aNumeric = /^\d+$/u.test(ap)
    const bNumeric = /^\d+$/u.test(bp)
    if (aNumeric && bNumeric) {
      const d = Number(bp) - Number(ap)
      if (d !== 0) return d
    } else {
      const c = bp.localeCompare(ap)
      if (c !== 0) return c
    }
  }
  if (aPre === '' && bPre !== '') return -1
  if (aPre !== '' && bPre === '') return 1
  return bPre.localeCompare(aPre)
}

function splitOnce(s, sep) {
  const i = s.indexOf(sep)
  if (i < 0) return [s, '']
  return [s.slice(0, i), s.slice(i + 1)]
}
