// The lines a package's files change (npm-delta.ts), off the event loop, paired as Compare pairs them; and each file's
// fewest (`best`): the least of the diffs Compare draws of it (drawn), one per setting of its toggles the comparison has
// (`proves` types, `prints` code, JSON folded where offered), those needing proofs or copies smallest first.
import { parentPort, workerData } from 'node:worker_threads'
import { treeLayout } from '@preventive/compare'
import { renamedDiff } from '@preventive/compare/names.js'
import { hidesMixedWhitespace } from '@preventive/compare/view.js'
import { computeBundleDiff } from '../common/bundle-compare-diff.js'
import { bundlePkgOf } from '../common/bundle-pkg-of.js'
import { blocksHold, changeBlocks, copiesRuns, diffSize, isLargeDiff, markedCounts, textLines, typeFolds, withSharedBlankLines } from '../common/line-diff.js'
import { comparisonFolds, offersFold } from '../common/pretty-json.js'
import { viewerKind, viewerPrintable } from '../common/pretty-kinds.js'
import { prettyExtension, printableSize } from '../common/pretty-print.js'
import { whitespaceInsensitive } from '../common/whitespace-insensitive.js'
import { npmFileReadability } from '../risk/files/readability.js'
import { prettyFormat } from './pretty-format.js'
import { typeOnlyRuns, typeOnlyStamped } from './type-only-proof.js'

const { base, copies, other, prettyUntil, prints, proves } = workerData
const kept = new Map(copies.map(([at, path, copy]) => [`${at}\0${path}`, copy])), made = []
const NONE = { additions: 0, deletions: 0 }
const least = (a, b) => (b.additions < a.additions || (b.additions === a.additions && b.deletions < a.deletions) ? b : a)
// Node worker messages have no browser target origin.
// oxlint-disable-next-line unicorn/require-post-message-target-origin
const tell = told => parentPort.postMessage(told)
const TYPESCRIPT = new Set(['ts', 'mts', 'cts'])
const RENAMABLE = /\.[cm]?js$/iu
const minified = (path, text) => text !== '' && npmFileReadability(path, text).category === 'minified'
const once = (file, key, make) => {
  if (!file.memo.has(key)) file.memo.set(key, make())
  return file.memo.get(key)
}
// A file's sides, `[at, path, text]` each, and a side's copy in `layout`, made once.
const sidesOf = file => [[0, file.basePath, file.before], [1, file.path, file.after]]
const sideCopy = (file, [at, path, text], layout) => once(file, `copy\0${layout}\0${at}`, () => copyOf(at, path, text, layout))

// As _fileState's diffed: indentation set aside where `ws`, but not where that hides blanks of more than one kind
// changing; the server's `blocks` where given, those of `marks` counted apart.
function diffed(file, key, before, after, ws, { blocks = null, marks = null } = {}) {
  return once(file, `${key}\0${ws}`, () => {
    let found = ws || !blocks ? changeBlocks(before, after, ws && 'leading') : blocks
    if (ws && hidesMixedWhitespace(before, after, found)) found = blocks ?? changeBlocks(before, after)
    return { blocks: found, ...markedCounts(found, marks) }
  })
}

// A side's file as Compare's toggle prints it in `layout`: as the viewer prints its kind (pretty-kinds.js), else
// as the server copies code where the comparison has copies; null where it can't be.
async function copyOf(at, path, text, layout) {
  if (text === '') return { text, blank: [] }
  const kind = viewerKind(path)
  try {
    if (kind) return viewerPrintable(kind, text) ? { text: kind.copy(text, layout), blank: [] } : null
    if (!prints || prettyExtension(path) === null || !printableSize(text)) return null
    const known = kept.get(`${at}\0${path}`)
    const copy = known ?? await prettyFormat(text, prettyExtension(path), path)
    if ('error' in copy) return null
    if (!known) made.push([at, path, copy])
    return copy
  } catch {
    return null
  }
}

// As _smaller: whether `printed` changes less than `was` as drawn, fewer lines, else as many with fewer marks.
function smaller(printed, was, ws) {
  if (isLargeDiff(was.before, was.after) || isLargeDiff(printed.before, printed.after)) return false
  const mode = ws && 'leading', now = diffSize(printed.before, printed.after, mode), then = diffSize(was.before, was.after, mode)
  return now.lines < then.lines || (now.lines === then.lines && now.marks < then.marks)
}

// As _printing: a file's sides printed and drawn (_drawn), `always` where Compare's toggle applies to it whatever (a
// kind the viewer prints always, else either side minified); null where they can't both be, or one is missing.
async function copiesOf(file, layout) {
  const sides = sidesOf(file)
  const kinds = sides.filter(([, , text]) => text !== '').map(([, path]) => viewerKind(path))
  const viewed = kinds.every(kind => kind && kind === kinds[0])
  const unreadable = !viewed && sides.some(([, path, text]) => minified(path, text))
  if (!viewed && !unreadable && (file.before === '' || file.after === '')) return null
  const a = await sideCopy(file, sides[0], layout), b = a && await sideCopy(file, sides[1], layout)
  if (!a || !b) return null
  return { ...file.generated ? { before: a.text, after: b.text } : withSharedBlankLines(a.text, b.text, a.blank, b.blank), copies: [a.text, b.text], runs: copiesRuns(a, b),
    kind: viewed && kinds[0], always: viewed || unreadable }
}

// Its copies where Compare's toggle applies to it: always, else where their diff is smaller as drawn (_smaller).
async function printingOf(file, layout, ws) {
  const printed = await once(file, `copies\0${layout}`, () => copiesOf(file, layout))
  return printed && (printed.always || smaller(printed, file, ws)) ? printed : null
}

// A JSON file's two sides' copies in both its layouts, `[indented, folded]` each, '' both for a side it lacks, as
// Compare's _folds reads them; null where a side isn't JSON or can't be printed.
async function layoutsOf(file) {
  const sides = []
  for (const side of sidesOf(file)) {
    const [, path, text] = side
    if (text !== '' && !viewerKind(path)?.layouts) return null
    const pair = []
    for (const layout of ['indented', 'folded']) {
      const copy = await sideCopy(file, side, layout)
      if (!copy) return null
      pair.push(copy.text)
    }
    sides.push(pair)
  }
  return sides
}

// Whether Compare's Diff view offers JSON folded, whitespace hidden (`ws`) or not: where any JSON file but a
// package.json folds enough (comparisonFolds), counted as Compare's _folds counts; its folded setting then draws every
// JSON file folded, a package.json too. Those smallest first, and none once past `prettyUntil`, as the count then ends,
// not `complete`: folded, a file might have counted fewer.
const offered = new Map()
let complete = true
function foldsOffered(ws) {
  if (!offered.has(ws)) {
    offered.set(ws, (async () => {
      for (const file of ordered) {
        if (Date.now() >= prettyUntil) { complete = false; return false }
        if (!file.layouts || !offersFold(file.path) || !offersFold(file.basePath)) continue
        const mode = ws && file.insensitive && 'leading', sides = await layoutsOf(file)
        if (sides && comparisonFolds(sides, (before, after) => (isLargeDiff(before, after) ? null : diffSize(before, after, mode).lines))) return true
      }
      return false
    })())
  }
  return offered.get(ws)
}

// The diff Compare draws of a file with its toggles so (_fileState): whitespace hidden (`ws`), type-only changes
// (`types`), renamed names (`renames`), printed in `layout` or not (null); null where it draws none, or the same as
// another setting: folded where the comparison doesn't offer it (foldsOffered), drawn indented.
async function drawn(file, { ws, types, layout, renames }) {
  if (layout === 'folded' && !await foldsOffered(ws)) return null
  const proof = types ? (file.stamped || once(file, 'runs', () => typeOnlyRuns(file.from, file.to))) : null
  if (proof === true) return NONE
  const folds = proof && once(file, 'folds', () => typeFolds(file.before, file.after, proof))
  let printing = layout && await once(file, `printing\0${layout}\0${ws}`, () => printingOf(file, layout, ws))
  if (folds) {
    // As _byPrinted: by its copies' own lines that run where they kept them, and that changes less than its folds as
    // published or the toggle applies whatever: none apart its types alone changed, drawn as printed where their types
    // read alike; else as published.
    const both = layout && await once(file, `copies\0${layout}`, () => copiesOf(file, layout))
    const printed = both?.runs ? once(file, `printed folds\0${layout}`, () => typeFolds(...both.copies, both.runs)) : undefined
    if (printed === false) return NONE
    if (printed === undefined || !(both.always || smaller(printed || both, folds, ws))) return diffed(file, 'folds', folds.before, folds.after, ws)
    if (printed) return diffed(file, `printed folds\0${layout}`, printed.before, printed.after, ws)
    printing = both
  }
  if (!printing) return diffed(file, 'texts', file.before, file.after, ws)
  if (file.generated) {
    const diff = await once(file, `renamed\0${layout}`, () => renamedDiff(printing.before, printing.after,
      { extension: prettyExtension(file.basePath), otherExtension: prettyExtension(file.path) }).catch(() => null))
    if (renames) return diff && blocksHold(diff.before, printing.after, diff.blocks) ? diffed(file, `hidden\0${layout}`, diff.before, printing.after, ws, { blocks: diff.blocks }) : null
    if (diff) return diffed(file, `marked\0${layout}`, printing.before, printing.after, ws, { marks: diff.marks })
  }
  const found = diffed(file, `printed\0${layout}`, printing.before, printing.after, ws)
  // Drawn as published where its kind refuses the diff of its copies (comparedListingRefusal).
  const refused = printing.kind?.refusal?.({ a: textLines(printing.before), b: textLines(printing.after), blocks: found.blocks }, [file.before, file.after], printing.copies)
  return refused == null ? found : diffed(file, 'texts', file.before, file.after, ws)
}

// Each setting of Compare's toggles that may draw a file otherwise.
const SETTINGS = [false, true].flatMap(ws => [false, true].flatMap(types => [null, 'indented', 'folded'].flatMap(layout => [false, true].map(renames => ({ ws, types, layout, renames })))))
const settingsOf = file => SETTINGS.filter(({ ws, types, layout, renames }) => (!ws || file.insensitive) && (!types || file.ts)
  && (layout !== 'folded' || file.layouts) && (!renames || (layout && file.generated)))

const [olds, news] = [new Map(base), new Map(other)]
const { files } = computeBundleDiff(olds, news, path => bundlePkgOf(path), treeLayout(olds.keys(), news.keys()))
const best = { ...NONE }, later = [], total = { ...NONE }
for (const { path, basePath = path, side } of [...files.changed, ...files.onlyBase.map(row => ({ ...row, side: 0 })), ...files.onlyOther.map(row => ({ ...row, side: 1 }))]) {
  const after = side === 0 ? '' : news.get(path), before = side === 1 ? '' : olds.get(basePath)
  if (typeof before !== 'string' || typeof after !== 'string' || before === after) continue
  const from = side === 1 ? null : { path: basePath, text: before }, to = side === 0 ? null : { path, text: after }
  const ts = proves && [from, to].every(file => !file || TYPESCRIPT.has(prettyExtension(file.path)))
  const file = { path, basePath, before, after, from, to, ts, stamped: ts && typeOnlyStamped(from, to), memo: new Map(),
    insensitive: whitespaceInsensitive(path, after) && whitespaceInsensitive(basePath, before), layouts: [path, basePath].some(name => viewerKind(name)?.layouts),
    generated: prints && RENAMABLE.test(path) && RENAMABLE.test(basePath) && minified(basePath, before) && minified(path, after) }
  const published = diffed(file, 'texts', before, after, false)
  // Additions less deletions is the same for any diff of two texts, so hiding whitespace can't lower one adding or removing none.
  const fewest = file.stamped ? NONE : file.insensitive && published.additions && published.deletions ? least(published, diffed(file, 'texts', before, after, true)) : published
  for (const [sum, count] of [[total, published], [best, fewest]]) {
    sum.additions += count.additions
    sum.deletions += count.deletions
  }
  const printable = [basePath, path].some(name => viewerKind(name) || (prints && prettyExtension(name) !== null))
  if (fewest !== NONE && (ts || printable)) later.push({ ...file, fewest, size: before.length + after.length })
}
const count = whole => ({ ...total, best, complete: whole })
tell({ sofar: count(false) })

const ordered = later.toSorted((a, b) => a.size - b.size)
for (const file of ordered) {
  if (Date.now() >= prettyUntil) { complete = false; break }
  let now = file.fewest
  for (const setting of settingsOf(file)) {
    const counts = await drawn(file, setting)
    if (counts) now = least(now, counts)
  }
  if (now === file.fewest) continue
  best.additions += now.additions - file.fewest.additions
  best.deletions += now.deletions - file.fewest.deletions
  tell({ sofar: count(false) })
}
tell({ ...count(complete), made })
