// Cross-bundle index: a source file's hash → the bundles (by integrity)
// holding it, for the finding card's "Code →" link. Hashes arrive after
// reports have rendered, so views subscribe to re-ask.

const bundleFilesByHash = new Map()
const bundleHashesByIntegrity = new Map()
// integrity → (last path segment → the files ending in it), see basenamesFor.
const bundleFilesByBasename = new Map()
const listeners = new Set()

// Fires whenever the mapping gains or loses an integrity.
export function subscribeToBundleHashIndex(callback) {
  listeners.add(callback)
  return () => listeners.delete(callback)
}

function notify() {
  for (const cb of listeners) {
    try { cb() } catch {}
  }
}

// True when this integrity is new.
export function recordBundleFileHashes(integrity, fileHashes) {
  if (!integrity || !fileHashes) return false
  const fresh = !bundleHashesByIntegrity.has(integrity)
  bundleHashesByIntegrity.set(integrity, fileHashes)
  bundleFilesByBasename.delete(integrity)
  for (const [file, hash] of fileHashes) {
    if (!hash) continue
    let m = bundleFilesByHash.get(hash)
    if (!m) bundleFilesByHash.set(hash, m = new Map())
    m.set(integrity, file)
  }
  // A re-record is the same bundle hashing to the same map: nothing to repaint.
  if (fresh) notify()
  return fresh
}

export function dropBundleFromHashIndex(integrity) {
  const fileHashes = bundleHashesByIntegrity.get(integrity)
  bundleHashesByIntegrity.delete(integrity)
  bundleFilesByBasename.delete(integrity)
  if (!fileHashes) return
  for (const hash of fileHashes.values()) {
    const m = bundleFilesByHash.get(hash)
    if (!m) continue
    m.delete(integrity)
    if (m.size === 0) bundleFilesByHash.delete(hash)
  }
  notify()
}

// The bundle's key for `path`, synchronously (no bundle parse). Failing an
// exact match, a path relative to another root matches on a segment
// boundary, but only when exactly one file ends that way.
export function bundleFilePath(integrity, path) {
  const files = bundleHashesByIntegrity.get(integrity)
  if (!files || typeof path !== 'string' || path === '') return null
  if (files.has(path)) return path
  const candidates = basenamesFor(integrity, files).get(basename(path))
  if (!candidates) return null
  const suffix = path.startsWith('/') ? path : `/${path}`
  let hit = null
  for (const file of candidates) {
    if (!file.endsWith(suffix)) continue
    if (hit !== null) return null
    hit = file
  }
  return hit
}

function basename(path) {
  const slash = path.lastIndexOf('/')
  return slash < 0 ? path : path.slice(slash + 1)
}

// Every card asks once per code link on each render, so the suffix search
// compares only files sharing the basename. Built lazily, dropped whenever
// the file map it mirrors is replaced or removed.
function basenamesFor(integrity, files) {
  let index = bundleFilesByBasename.get(integrity)
  if (index) return index
  index = new Map()
  for (const file of files.keys()) {
    const base = basename(file)
    const seen = index.get(base)
    if (seen) seen.push(file)
    else index.set(base, [file])
  }
  bundleFilesByBasename.set(integrity, index)
  return index
}

export function bundlesForFileHash(hash) {
  return [...bundleFilesByHash.get(hash) ?? []].map(([integrity, file]) => ({ integrity, file }))
}

export function hasBundleFileHashes(integrity) {
  return bundleHashesByIntegrity.has(integrity)
}
