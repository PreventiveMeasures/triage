// Which of a comparison's files changed in types alone (or but for the lines
// that run), as the server proves it (server-managed/type-only.ts): asked once
// per comparison, when one of its TypeScript files is first drawn.
import { computeFileHash } from '@preventive/report'
import { prettyExtension, runRangeList } from '../../common/pretty-print.js'
import { bundleFilesAsMap } from '../../common/bundle-sources.js'
import { fetchBundleTypeOnly, fetchNpmTypeOnly } from './client-managed.js'
import { renameDiffable } from './rename-diff.js'
import { aborted, evict, retrier, retryable, touch } from './server-asks.js'
import { weakNotify } from './weak-notify.js'

const KEPT_COMPARISONS = 2
// The extensions the server proves; none other is.
const TYPESCRIPT = new Set(['ts', 'mts', 'cts'])

// A failure that may pass, but for a server whose Node proves nothing (501).
const provingMayPass = status => status !== 501 && retryable(status)
// Review's base where it has none (npm-review.js EMPTY_REVIEW_BASE).
const emptyBase = details => details?.integrity === '(empty)'
// Two managed bundles, two versions of one npm package, or a version alone.
const provable = (base, other) => renameDiffable(base, other) || (emptyBase(base) && !!other?.npm)
const pairOf = (path, otherPath) => `${path ?? ''}\0${otherPath ?? ''}`

// By both sides' integrity: `files` (pairOf → `true` or the lines that run),
// `notify` the view that last asked, `ended` once its request ended.
const comparisons = new Map()
const retried = retrier()

// Whether a side holds the file of that hash, or none where `path` is null.
async function named(details, path, hash) {
  if (path === null) return hash === null
  const text = typeof path === 'string' ? bundleFilesAsMap(details).get(path) : undefined
  return typeof text === 'string' && hash === await (details.fileHashes?.get(path) ?? computeFileHash(text))
}

// Whether `told` reads as lines (runRangeList); none for a side not there.
const ranges = (told, there) => (there || told?.length === 0) && runRangeList(told) !== null

// A comparison's proofs, each kept only where both sides' files are as it names
// them, all taken at once as its request ends.
async function load(key, comparison, base, other, scope) {
  let failed = false
  const files = new Map()
  try {
    const line = async ({ path, hash, otherPath, otherHash, runs, otherRuns }) => {
      if (path === undefined || otherPath === undefined || (path ?? otherPath) === null) return
      const lines = runs === undefined && otherRuns === undefined ? true : ranges(runs, path !== null) && ranges(otherRuns, otherPath !== null) && { runs, otherRuns }
      if (lines && await named(base, path, hash) && await named(other, otherPath, otherHash)) files.set(pairOf(path, otherPath), lines)
    }
    await (base.npm ? fetchNpmTypeOnly(base.npm.name, base.npm.version, other.npm.version, line)
      : emptyBase(base) ? fetchNpmTypeOnly(other.npm.name, other.npm.version, '(empty)', line)
      : fetchBundleTypeOnly(base.managedId, other.managedId, line, { scope }))
  } catch (err) {
    if (aborted(err)) {
      if (comparisons.get(key) === comparison) comparisons.delete(key)
      return
    }
    failed = provingMayPass(err?.status)
  }
  Object.assign(comparison, { files, ended: true })
  retried(key, failed, () => comparisons.get(key) === comparison && comparisons.delete(key), () => comparison.notify)
  comparison.notify?.()
  evict(comparisons, KEPT_COMPARISONS, ended => ended.ended)
}

// What the server proved of a compared file: `true` where it changed in types
// alone, else each side's `[from, to)` lines (0-based) that run, `{ runs,
// otherRuns }`, else undefined; `notify` once one comes. `scope`: bundle-comparison.js.
export function typeProof(base, other, path, { kind, basePath = path }, { before, after }, notify, scope = '') {
  if (kind === 'repointed' || !provable(base, other)) return undefined
  const sides = [kind === 'added' ? null : basePath, kind === 'removed' ? null : path]
  if (!sides.every(file => file === null || TYPESCRIPT.has(prettyExtension(file)))) return undefined
  if ((sides[0] !== null && before !== bundleFilesAsMap(base).get(basePath)) || (sides[1] !== null && after !== bundleFilesAsMap(other).get(path))) return undefined
  const key = `${base.integrity}\0${other.integrity}\0${scope}`
  const comparison = touch(comparisons, key, KEPT_COMPARISONS, ended => ended.ended, () => {
    const made = { files: new Map(), notify: null, ended: false }
    load(key, made, base, other, scope)
    return made
  })
  comparison.notify = weakNotify(notify)
  return comparison.files.get(pairOf(...sides))
}
