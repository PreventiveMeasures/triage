// The comparison Compare and Review show: paired by the server where it holds both
// sides, else worked out here in a chunk loaded only for that. The last few are kept;
// a failure that may pass is asked again a while after.
import { fetchBundleComparison, fetchNpmComparison } from './client-managed.js'
import { aborted, evict, later, retryWait, retryable, touch } from './server-asks.js'
import { weakNotify } from './weak-notify.js'

// Each comparison holds every file each side differs in.
const KEPT_COMPARISONS = 4

// Review's side for a package's first version, with no files.
const empty = details => details?.integrity === '(empty)'

// Keyed by both sides and scope: the server's by integrity, local ones by details read,
// as nothing else names their content. `notify` is the view that last asked, held weakly;
// `waiting` are those wanting the whole diff (bundleComparisonDiff).
const comparisons = new Map()
const settled = comparison => comparison.state.status !== 'loading'

function tell(comparison) {
  comparison.notify?.()
  for (const waiter of comparison.waiting.splice(0)) waiter()
}

// The local pairing module, once loaded: comparisons are then worked out synchronously.
let local = null

// The server pairs two managed bundles, or a package version (or one as a pnpm patch
// changes it) against another or against none.
const served = (base, other) => !!(base.managedId && other.managedId) || !!((other.npm || other.npmPatch) && (base.npm || empty(base)))

function pair(base, other, scope) {
  if (base.managedId && other.managedId) return fetchBundleComparison(base.managedId, other.managedId, { scope })
  if (served(base, other)) {
    const { name, version, patch } = other.npm ?? other.npmPatch
    return fetchNpmComparison(name, version, base.npm?.version ?? '(empty)', { otherName: base.npm?.name ?? name, ...patch ? { patch } : {},
      ...base.npmPatch ? { otherPatch: base.npmPatch.patch } : {} })
  }
  return import('../../common/bundle-comparison.js').then(module => {
    local = module
    return module.prepareComparison(base, other, scope)
  })
}

async function load(key, comparison, base, other, scope) {
  let state
  try { state = { status: 'ready', diff: await pair(base, other, scope) } }
  catch (err) {
    // Asked again under the new session, once its view, told, asks.
    if (aborted(err)) {
      if (comparisons.get(key) === comparison) comparisons.delete(key)
      tell(comparison)
      return
    }
    state = { status: 'error', message: err?.message ?? String(err) }
    if (retryable(err?.status)) {
      const wait = retryWait(comparison.failures)
      Object.assign(comparison, { retryAt: Date.now() + wait, failures: comparison.failures + 1 })
      later(wait, () => { comparison.notify?.() })
    }
  }
  if (state.status === 'ready') comparison.failures = 0
  comparison.state = state
  tell(comparison)
  evict(comparisons, KEPT_COMPARISONS, settled)
}

// A number for each details read, to key the comparisons worked out here.
const read = new WeakMap()
let reads = 0
const readOf = details => {
  if (!read.has(details)) read.set(details, ++reads)
  return read.get(details)
}

// Asked for where none is kept, where a retryable failure is due again, or where
// any failure is asked `again`.
function comparisonOf(base, other, scope, again = false) {
  const key = served(base, other) ? `${base.integrity}\0${other.integrity}\0${scope ?? ''}` : `${readOf(base)}\0${readOf(other)}\0${scope ?? ''}\0here`
  return touch(comparisons, key, KEPT_COMPARISONS, settled, was => {
    const made = { state: { status: 'loading' }, notify: was?.notify ?? null, waiting: [], failures: was?.failures ?? 0 }
    if (local && !served(base, other)) made.state = { status: 'ready', diff: local.prepareComparison(base, other, scope ?? '') }
    else load(key, made, base, other, scope ?? '')
    return made
  }, was => !was || (again && was.state.status === 'error') || (was.retryAt !== undefined && Date.now() >= was.retryAt))
}

// `scope` is a Stasis bundle's `reason:<tree>`; `notify` is called once the comparison comes.
export function bundleComparison(base, other, scope, notify) {
  const comparison = comparisonOf(base, other, scope)
  comparison.notify = weakNotify(notify)
  return comparison.state
}

// The same, as its `diff` once it comes: rejected where it fails, as no retry tells
// it, and asked again at once where it failed before, as the view's Retry asks.
export function bundleComparisonDiff(base, other, scope = null) {
  return new Promise((resolve, reject) => {
    const settle = (again = false) => {
      const comparison = comparisonOf(base, other, scope, again), { state } = comparison
      if (state.status === 'loading') comparison.waiting.push(() => settle())
      else if (state.status === 'ready') resolve(state.diff)
      else reject(new Error(state.message))
    }
    settle(true)
  })
}
