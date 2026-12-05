// Compare's diff of a minified JavaScript file with renamed names hidden, worked out by the
// server from both sides pretty-printed (server-managed/rename-diff.ts). A comparison's pairs
// come in one request; a pair it lacks, or one the view shows first meanwhile, is asked alone.
import { computeFileHash } from '@preventive/report'
import { bundleFilesAsMap } from '../../common/bundle-sources.js'
import { fetchBundleRenameDiff, fetchBundleRenameDiffs, fetchNpmRenameDiff, fetchNpmRenameDiffs } from './client-managed.js'
import { aborted, evict, failureOf, later, limiter, retryWait, retryable, teller, touch } from './server-asks.js'
import { weakNotify } from './weak-notify.js'

const KEPT_COMPARISONS = 2
// As many at once as the server works out.
const inTurn = limiter(2)
// Diffs coming close together are told to the view at once.
const tell = teller(30)

// For an answer misshapen, of other files than asked about, or of other copies than drawn.
const MISMATCH = "The server's diff doesn't match this file as shown."

// Both managed bundles, or two versions of one npm package as the registry has them: a pnpm
// patch (`npmPatch`) changes files the server doesn't have.
export const renameDiffable = (base, other) => !!(base?.managedId && other?.managedId)
  || (!!base?.npm && !!other?.npm && !base.npmPatch && !other.npmPatch && base.npm.name === other.npm.name)

// Comparisons by both sides' integrity: `diffs` by both paths, each loading, ready (with
// `copies`, the hashes it was worked out from, and `settings`, as a view reads it with
// whitespace shown and hidden) or an error; `rest` the failure of pairs the request lacked.
const comparisons = new Map()

// An answer as a diff kept: null where misshapen or of other files than `hash` and `otherHash`.
function readAnswer(answer, hash, otherHash) {
  const { before, reason, reads, assumed, prettyHash, otherPrettyHash, ignoringWhitespace } = answer ?? {}
  const sets = [answer, ignoringWhitespace].map(set => (Array.isArray(set?.blocks) && Array.isArray(set.marks) ? { blocks: set.blocks, marks: set.marks } : null))
  const strings = list => Array.isArray(list) && list.every(item => typeof item === 'string')
  if (!(answer?.hash === hash && answer.otherHash === otherHash && typeof before === 'string' && (reason == null || typeof reason === 'string')
    && strings(reads) && strings(assumed) && sets.every(Boolean)
    && typeof prettyHash === 'string' && typeof otherPrettyHash === 'string')) return null
  const settings = sets.map(set => ({ status: 'ready', before, ...set, reason: reason ?? null, reads, assumed }))
  return { status: 'ready', before, reason: reason ?? null, reads, assumed, copies: [prettyHash, otherPrettyHash], settings }
}

const fileHash = (details, path, text) => details.fileHashes?.get(path) ?? computeFileHash(text)

// A failure that may pass (the server busy, a timeout): due again after a wait growing with
// `tries`, the view repainted then.
function due(comparison, failure, tries = 0) {
  const wait = retryWait(tries)
  Object.assign(failure, { until: Date.now() + wait, tries: tries + 1 })
  later(wait, () => { comparison.notify?.() })
  return failure
}

// Every pair of a comparison in one request, each kept as it comes unless the pair has an
// answer already or was asked again meanwhile; one the server was too busy for is left to be
// asked alone once this ends.
async function loadComparison(key, comparison, base, other, scope) {
  let rest = null
  try {
    const line = async ({ path, otherPath, hash, otherHash, status, message, ...answer }) => {
      if (typeof path !== 'string' || typeof otherPath !== 'string') return
      const pair = `${path}\0${otherPath}`
      const found = comparison.diffs.get(pair)
      if ((found?.status ?? 'loading') !== 'loading') return
      const [olds, news] = [bundleFilesAsMap(base).get(path), bundleFilesAsMap(other).get(otherPath)]
      const diff = message === undefined
        ? typeof olds === 'string' && typeof news === 'string' && readAnswer({ ...answer, hash, otherHash }, await fileHash(base, path, olds), await fileHash(other, otherPath, news))
        : !retryable(status) && { status: 'error', message, retry: false }
      // Asked again while this was read, the pair is the newer ask's to answer.
      if (!diff || comparison.diffs.get(pair) !== found) return
      diff.tries = found?.tries
      comparison.diffs.set(pair, diff)
      tell(comparison.notify)
    }
    await (base.npm ? fetchNpmRenameDiffs(base.npm.name, base.npm.version, other.npm.version, line)
      : fetchBundleRenameDiffs(base.managedId, other.managedId, line, { scope }))
  } catch (err) {
    if (aborted(err)) {
      if (comparisons.get(key) === comparison) comparisons.delete(key)
      return
    }
    rest = failureOf(err)
  }
  Object.assign(comparison, { ended: true, rest })
  if (rest?.retry) due(comparison, rest, comparison.tries)
  tell(comparison.notify)
  evict(comparisons, KEPT_COMPARISONS, ended => ended.ended)
}

async function load(comparison, pair, asked, base, basePath, before, other, path, after) {
  let next
  try {
    const [hash, otherHash] = await Promise.all([fileHash(base, basePath, before), fileHash(other, path, after)])
    const params = { path: basePath, hash, otherPath: path, otherHash }
    const answer = await inTurn(() => (base.npm
      ? fetchNpmRenameDiff(base.npm.name, base.npm.version, other.npm.version, params)
      : fetchBundleRenameDiff(base.managedId, other.managedId, params)))
    next = readAnswer(answer, hash, otherHash) ?? { status: 'error', message: MISMATCH, retry: true }
    next.tries = asked.tries
  } catch (err) {
    if (aborted(err)) {
      if (comparison.diffs.get(pair) === asked) comparison.diffs.delete(pair)
      return
    }
    next = failureOf(err)
  }
  if (comparison.diffs.get(pair) !== asked) return
  if (next.status === 'error' && next.retry) due(comparison, next, asked.tries)
  comparison.diffs.set(pair, next)
  tell(comparison.notify)
}

// A file's diff with renamed names hidden, `notify` called once it comes; asked alone where
// its comparison's came without it, or while they come (`alone`). Taken only where worked
// out from the copies the view draws (`drawn`, their hashes); a text not its side's has none.
export function renameDiff(base, basePath, before, other, path, after, ignoreWhitespace, notify, drawn, alone = false, scope = '') {
  const key = `${base.integrity}\0${other.integrity}\0${scope}`
  // One whose request failed for a reason that may have passed is asked again once due.
  const comparison = touch(comparisons, key, KEPT_COMPARISONS, ended => ended.ended, was => {
    const made = { diffs: was?.diffs ?? new Map(), notify: null, ended: false, rest: null, tries: was?.rest?.tries }
    loadComparison(key, made, base, other, scope)
    return made
  }, was => !was || (was.rest?.until !== undefined && Date.now() >= was.rest.until))
  comparison.notify = weakNotify(notify)
  if (before !== bundleFilesAsMap(base).get(basePath) || after !== bundleFilesAsMap(other).get(path)) return { status: 'error', message: MISMATCH, retry: false }
  const pair = `${basePath}\0${path}`
  let diff = comparison.diffs.get(pair)
  if (!diff && !comparison.ended && !alone) return { status: 'loading' }
  if (!diff && comparison.rest) return comparison.rest
  // From other copies than drawn (a formatter changed since), asked again alone as a failure
  // that may pass is.
  if (diff?.status === 'ready') {
    if (diff.copies[0] === drawn?.[0] && diff.copies[1] === drawn?.[1]) {
      diff.tries = 0
      return diff.settings[Number(ignoreWhitespace)]
    }
    diff = due(comparison, { status: 'error', message: MISMATCH, retry: true }, diff.tries)
    comparison.diffs.set(pair, diff)
  }
  if (diff && !(diff.status === 'error' && diff.until !== undefined && Date.now() >= diff.until)) return diff
  const asked = { status: 'loading', tries: diff?.tries }
  comparison.diffs.set(pair, asked)
  load(comparison, pair, asked, base, basePath, before, other, path, after)
  return asked
}

// "Hide renamed names" turned back on: diffs that failed for a reason that may have passed
// are asked again.
export function retryRenameDiffs() {
  for (const [key, comparison] of comparisons) {
    if (comparison.rest?.retry) comparisons.delete(key)
    else for (const [pair, diff] of comparison.diffs) if (diff.status === 'error' && diff.retry) comparison.diffs.delete(pair)
  }
}
