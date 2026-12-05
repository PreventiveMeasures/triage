// Minified files pretty-printed while the toggle is on (state.bundleSourcePretty), formatted by
// the server (server-managed/pretty-print.ts): a managed bundle's a file at a time, an npm
// version's or a comparison's all in one request. JSON and source maps are formatted here.
import { html } from 'lit'
import { computeFileHash } from '@preventive/report'
import { state } from '#client/index.js'
import { bundleFilesAsMap } from '../../common/bundle-sources.js'
import { copiesFold, offersFold } from '../../common/pretty-json.js'
import { viewerKind, viewerPrintable } from '../../common/pretty-kinds.js'
import { layoutBlankList, needsPrettyPrint, prettyExtension, printableSize, runRangeList } from '../../common/pretty-print.js'
import { fetchPrettyBundleChanges, fetchPrettyBundleFile, fetchPrettyNpmChanges, fetchPrettyNpmFile, fetchPrettyNpmFiles } from './client-managed.js'
import { npmFileReadabilityRead } from './file-readability.js'
import { renameDiffable } from './rename-diff.js'
import { aborted, evict, failureOf, limiter, retrier, retryable, teller, touch } from './server-asks.js'
import { weakNotify } from './weak-notify.js'

// The pretty-print toggles' icon, for the Code tab's bar and Compare's.
export const PRETTY_ICON = html`<svg viewBox="0 0 16 16" width="13" height="13" fill="none" stroke="currentColor" stroke-width="1.3" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M5.5 2.5c-1.4 0-2 .6-2 2v1.6c0 .9-.5 1.6-1.5 1.9 1 .3 1.5 1 1.5 1.9v1.6c0 1.4.6 2 2 2M10.5 2.5c1.4 0 2 .6 2 2v1.6c0 .9.5 1.6 1.5 1.9-1 .3-1.5 1-1.5 1.9v1.6c0 1.4-.6 2-2 2"/></svg>`

// A pretty-print toggle's tooltip for the copy it shows, a failure telling how many of a
// view's files failed (`failed` of `of`); for JSON, its layout and what pressing it does.
export const prettyTooltip = (copy, json = false, folds = false) => copy?.status === 'loading' ? 'Pretty-printing…'
  : copy?.status === 'error' ? `Couldn't pretty-print${copy.of > 1 ? ` ${copy.failed} of ${copy.of} files` : ''}: ${copy.message}`
  : json && state.bundleSourcePretty ? `${JSON_LAYOUTS[state.bundleSourcePretty]} Press to ${folds && state.bundleSourcePretty === 'indented' ? 'fold what fits on one' : 'show as published'}.`
  : 'Pretty-print'

const JSON_LAYOUTS = {
  indented: 'Pretty-printed, each value on a line of its own.',
  folded: 'Pretty-printed, what fits on a line folded onto it.',
}

// Whether a toggle shows JSON's third state, folded.
export const prettyFolded = json => json && state.bundleSourcePretty === 'folded'

// Bundle copies kept; each can run to megabytes.
const KEPT_COPIES = 8
// npm versions whose copies are kept: Compare shows two.
const KEPT_VERSIONS = 4
const KEPT_COMPARISONS = 2
// Copies coming close together are told to the view at once.
const tell = teller(30)
// As many at once as the server formats.
const inTurn = limiter(2)

const MISMATCH = "The server's copy is of another file than the one open."
const UNLISTED = "The server didn't pretty-print this file."

// A failure that may pass is asked again a while after.
const retried = retrier()

// A copy ready: `blank` its layout-only blank lines, which Compare leaves out where one side
// alone has them; `runs` a declaration file's lines that run.
const ready = async ({ text, blank, runs }) => ({ status: 'ready', text, hash: await computeFileHash(text), blank: layoutBlankList(blank) ?? [],
  ...runRangeList(runs) ? { runs } : {} })

// A copy the server sent: ready where it is of the file shown (`own`), else an error.
const received = (own, line) => own ? ready(line)
  : typeof line.text === 'string' ? { status: 'error', message: MISMATCH, retry: true }
  : { status: 'error', message: line.message, retry: retryable(line.status) }

// Bundle copies by integrity and path: loading, ready or `{ status: 'error', message, retry }`,
// `retry` where asking again may succeed.
const copies = new Map()
// Copies come or failed so far, for a view to tell its own work stale by.
let settled = 0
export const prettySettled = () => settled
// The view that last asked for each copy.
const notifiers = new Map()
const copyKey = (details, path) => `${details.integrity}\0${path}`
// npm versions' copies by integrity; `rest` the error of files their request brought none of.
const versions = new Map()
// Compare's copies by both sides' integrity, asked whether or not the toggle is on, as Compare
// tells from them where printing changes a diff. A file they lack is asked alone (fileCopy).
const comparisons = new Map()

// Files formatted here, by details and path.
const viewerFiles = new WeakMap()

function viewerFile(details, kind, path, content) {
  let files = viewerFiles.get(details)
  if (!files) viewerFiles.set(details, files = new Map())
  let file = files.get(path)
  if (file?.content !== content) files.set(path, file = { content, printable: viewerPrintable(kind, content), copies: new Map(), folds: null })
  return file
}

// A file's copy in `layout`, made here once: ready, or an error where it would read otherwise
// than the file; null where it can't be.
function viewerCopy(details, kind, path, content, layout = kind.layouts ? state.bundleSourcePretty : 'listed') {
  const file = viewerFile(details, kind, path, content)
  if (!file.printable) return null
  if (!file.copies.has(layout)) {
    try {
      file.copies.set(layout, { status: 'ready', text: kind.copy(content, layout) })
    } catch (err) {
      file.copies.set(layout, { status: 'error', message: err?.message ?? String(err), retry: false })
    }
  }
  return file.copies.get(layout)
}

// A JSON file's copies' texts, `[indented, folded]`; null where it isn't JSON, or either can't be made.
export function layoutCopies(details, path, content) {
  const kind = viewerKind(path)
  if (!kind?.layouts) return null
  const made = ['indented', 'folded'].map(layout => viewerCopy(details, kind, path, content, layout))
  return made.every(copy => copy?.status === 'ready') ? made.map(copy => copy.text) : null
}

// Whether a file's toggle, on and indented, goes on to fold it: JSON but a package.json, where
// folding saves enough of its lines.
export function prettyFolds(details, path, content) {
  if (state.bundleSourcePretty !== 'indented' || typeof content !== 'string' || !offersFold(path)) return false
  const kind = viewerKind(path)
  if (!kind?.layouts) return false
  const file = viewerFile(details, kind, path, content)
  if (file.folds === null) {
    const texts = layoutCopies(details, path, content)
    file.folds = texts !== null && copiesFold(texts)
  }
  return file.folds
}

// Whether each file of a bundle or npm version can be formatted, by its details.
const formattable = new WeakMap()

export function prettyPrintable(details, entry, path, content) {
  if (typeof content !== 'string') return false
  const kind = viewerKind(path)
  if (kind) return viewerFile(details, kind, path, content).printable
  if (!(entry?.managedId || entry?.npm)) return false
  let files = formattable.get(details)
  if (!files) formattable.set(details, files = new Map())
  if (!files.has(path)) files.set(path, needsPrettyPrint(path, content, () => npmFileReadabilityRead(details, path, content)))
  return files.get(path)
}

// Copies asked for in the task now running and the last one that asked, kept past
// KEPT_COPIES with those still coming, so a view showing more never drops and re-asks one.
let asking = false, wanted = new Set(), wantedBefore = new Set()

function keep(key, copy) {
  copies.delete(key)
  copies.set(key, copy)
  if (!asking) {
    asking = true
    wantedBefore = wanted
    wanted = new Set()
    setTimeout(() => { asking = false })
  }
  wanted.add(key)
  evictCopies()
}

// Past KEPT_COPIES, drops the least recent no view waits for.
function evictCopies() {
  for (const [old, kept] of copies) {
    if (copies.size <= KEPT_COPIES) break
    if (wanted.has(old) || wantedBefore.has(old) || kept.status === 'loading') continue
    copies.delete(old)
    notifiers.delete(old)
  }
}

async function load(key, copy, entry, path, content, known) {
  let next
  try {
    const hash = known ?? await computeFileHash(content)
    const line = await inTurn(() => (entry.npm ? fetchPrettyNpmFile(entry.npm.name, entry.npm.version, path, hash) : fetchPrettyBundleFile(entry.managedId, path, hash)))
    next = line.source === hash && typeof line.text === 'string' ? await ready(line) : { status: 'error', message: MISMATCH, retry: true }
  } catch (err) {
    if (aborted(err)) {
      if (copies.get(key) === copy) {
        copies.delete(key)
        notifiers.delete(key)
      }
      return
    }
    next = failureOf(err)
  }
  if (copies.get(key) !== copy) return
  copies.set(key, next)
  settled++
  const notify = notifiers.get(key)
  // One to be asked again keeps the view that last asked, to be told then.
  const retry = next.status === 'error' && next.retry
  if (!retry) notifiers.delete(key)
  retried(`file ${key}`, retry, () => copies.get(key) === next && copies.delete(key), () => notifiers.get(key))
  notify?.()
  evictCopies()
}

function notifyOf(version, path) {
  const notify = version.notifiers.get(path)
  version.notifiers.delete(path)
  notify?.()
}

// Every file of an npm version that needs pretty-printing, in one request, each checked
// against the version's own file.
async function loadVersion(key, version, details, { npm }) {
  const files = bundleFilesAsMap(details)
  let rest
  try {
    await fetchPrettyNpmFiles(npm.name, npm.version, async line => {
      const { path, source, text } = line, file = files.get(path)
      const own = typeof text === 'string' && typeof file === 'string' && source === await computeFileHash(file)
      version.copies.set(path, await received(own, line))
      settled++
      notifyOf(version, path)
    })
    rest = { status: 'error', message: UNLISTED, retry: false }
  } catch (err) {
    if (aborted(err)) {
      if (versions.get(key) === version) versions.delete(key)
      return
    }
    rest = failureOf(err)
  }
  version.rest = rest
  settled++
  for (const path of [...version.notifiers.keys()]) notifyOf(version, path)
  evict(versions, KEPT_VERSIONS, ended => ended.rest)
}

// An npm version's file's copy. A text other than the version's file, as Compare shows one
// side's for both where an importer was captured on one, has none.
function versionCopy(details, entry, path, content, notify) {
  const key = details.integrity
  const version = touch(versions, key, KEPT_VERSIONS, ended => ended.rest, () => {
    const made = { copies: new Map(), notifiers: new Map(), rest: null }
    loadVersion(key, made, details, entry)
    return made
  })
  if (content !== bundleFilesAsMap(details).get(path)) return { status: 'error', message: MISMATCH, retry: false }
  const copy = version.copies.get(path) ?? version.rest
  if (copy) return copy
  version.notifiers.set(path, notify)
  return { status: 'loading' }
}

// A printable file's pretty-printed copy, `notify` called once it comes; null while the toggle is off.
export function prettyCopy(details, entry, path, content, notify) {
  if (!state.bundleSourcePretty) return null
  const kind = viewerKind(path)
  if (kind) return viewerCopy(details, kind, path, content)
  if (entry.npm) return versionCopy(details, entry, path, content, notify)
  return fileCopy(details, path, content, notify, entry)
}

// A file's copy asked for alone by its path and hash: a managed bundle's, or an npm version's
// that Compare's request brought none of.
function fileCopy(details, path, content, notify, entry = details) {
  const key = copyKey(details, path)
  const asked = copies.get(key)
  const copy = asked ?? { status: 'loading' }
  keep(key, copy)
  if (copy.status === 'loading' || copy.retry) notifiers.set(key, notify)
  if (!asked) load(key, copy, entry, path, content, details.fileHashes?.get(path))
  return copy
}

// Both sides of every file that changed between a comparison's sides, in one request, each
// checked against its side's own file.
async function loadComparison(key, comparison, base, other) {
  const sides = { base, other }
  let rest = null
  try {
    const line = async told => {
      const { side, path, source, text, status } = told
      // One the server couldn't make now, as it was busy, asked for alone once this ends.
      if (typeof text !== 'string' && retryable(status)) return
      const details = Object.hasOwn(sides, side) ? sides[side] : null
      const file = details && bundleFilesAsMap(details).get(path)
      const own = typeof text === 'string' && typeof file === 'string' && source === (details.fileHashes?.get(path) ?? await computeFileHash(file))
      comparison.copies.set(`${side}\0${path}`, await received(own, told))
      settled++
      tell(comparison.notify)
    }
    await (base.npm ? fetchPrettyNpmChanges(base.npm.name, base.npm.version, other.npm.version, line)
      : fetchPrettyBundleChanges(base.managedId, other.managedId, line))
  } catch (err) {
    if (aborted(err)) {
      if (comparisons.get(key) === comparison) comparisons.delete(key)
      return
    }
    rest = failureOf(err)
  }
  Object.assign(comparison, { ended: true, rest })
  settled++
  retried(`comparison ${key}`, rest?.retry, () => comparisons.get(key) === comparison && comparisons.delete(key), () => comparison.notify)
  tell(comparison.notify)
  evict(comparisons, KEPT_COMPARISONS, ended => ended.ended)
}

// JSON and source maps in any comparison; other code where the server can diff the two sides.
export function comparedPrintable(base, other, side, path, content) {
  const kind = viewerKind(path)
  return kind ? viewerFile(side === 'base' ? base : other, kind, path, content).printable
    : renameDiffable(base, other) && prettyExtension(path) !== null && printableSize(content)
}

// One side's file of a comparison pretty-printed, `side` `base` or `other`, `notify` called
// once it comes. A text other than the side's file has none.
export function comparedCopy(base, other, side, path, content, notify) {
  const details = side === 'base' ? base : other
  const kind = viewerKind(path)
  if (kind) return state.bundleSourcePretty ? viewerCopy(details, kind, path, content) : { status: 'off' }
  const key = `${base.integrity}\0${other.integrity}`
  const comparison = touch(comparisons, key, KEPT_COMPARISONS, ended => ended.ended, () => {
    const made = { copies: new Map(), notify: null, ended: false, rest: null }
    loadComparison(key, made, base, other)
    return made
  })
  if (content !== bundleFilesAsMap(details).get(path)) return { status: 'error', message: MISMATCH, retry: false }
  comparison.notify = weakNotify(notify)
  return comparison.copies.get(`${side}\0${path}`) ?? comparison.rest ?? (comparison.ended ? fileCopy(details, path, content, notify) : { status: 'loading' })
}

// Why a diff of a file's two copies printed here (`drawn`) doesn't show every change between
// its texts (a source map's listings), or null where it does.
export function comparedListingRefusal(base, other, basePath, path, { before, after }, drawn) {
  const copy = (details, file, text) => {
    const made = text === '' ? { status: 'ready', text: '' } : viewerCopy(details, viewerKind(file), file, text)
    return made?.status === 'ready' ? made.text : null
  }
  return viewerKind(path)?.refusal?.(drawn, [before, after], [copy(base, basePath, before), copy(other, path, after)]) ?? null
}

// The toggle cycles off → indented → off, or where folding is offered, → folded → off.
export function togglePrettySource(folds = false) {
  setPrettySource(state.bundleSourcePretty ? folds && state.bundleSourcePretty === 'indented' && 'folded' : 'indented')
}

// Pretty-printing set: false, `indented` or `folded`. Turned on from off, it asks again for
// copies that failed for a reason that may have passed.
export function setPrettySource(value) {
  const was = state.bundleSourcePretty
  state.bundleSourcePretty = value
  if (!value || was) return
  const failed = copy => copy.status === 'error' && copy.retry
  for (const [key, copy] of copies) if (failed(copy)) copies.delete(key)
  for (const [key, version] of versions) if (version.rest && (failed(version.rest) || [...version.copies.values()].some(failed))) versions.delete(key)
  for (const [key, comparison] of comparisons) if (comparison.ended && (comparison.rest ? failed(comparison.rest) : [...comparison.copies.values()].some(failed))) comparisons.delete(key)
}
