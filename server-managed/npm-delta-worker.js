// The lines a package's files change (npm-delta.ts), off the event loop, paired as Compare pairs them (rename-diff.ts
// comparedFiles); and each file's fewest (`best`): the least of the diffs Compare draws of it (drawn), one per setting of
// its toggles the comparison has (`proves` types, `prints` code), those needing proofs or copies smallest first.
import { parentPort, workerData } from 'node:worker_threads'
import { treeLayout } from '@preventive/compare'
import { renamedDiff } from '@preventive/compare/names.js'
import { hidesMixedWhitespace } from '@preventive/compare/view.js'
import { computeBundleDiff } from '../common/bundle-compare-diff.js'
import { bundlePkgOf } from '../common/bundle-pkg-of.js'
import { blocksHold, changeBlocks, diffSize, isLargeDiff, markedCounts, textLines, typeFolds, withSharedBlankLines } from '../common/line-diff.js'
import { JSON_LAYOUT_WIDTHS, jsonPrinted, prettyJsonText } from '../common/pretty-json.js'
import { prettyExtension, printableSize } from '../common/pretty-print.js'
import { listSourcemap, sourcemapDiffRebuilds, sourcemapPrinted } from '../common/pretty-sourcemap.js'
import { whitespaceInsensitive } from '../common/whitespace-insensitive.js'
import { npmFileReadability } from '../risk/files/readability.js'
import { isSourceMap } from '../risk/files/source-map-link.js'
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
// What a file makes once of `key`, as Compare keeps it once made.
const once = (file, key, make) => {
  if (!file.memo.has(key)) file.memo.set(key, make())
  return file.memo.get(key)
}

// As _fileState's diffed: indentation set aside where `ws`, but not where that hides blanks of more than one kind
// changing; the server's `blocks` where given, those of `marks` counted apart.
function diffed(file, key, before, after, ws, { blocks = null, marks = null } = {}) {
  return once(file, `${key}\0${ws}`, () => {
    let found = ws || !blocks ? changeBlocks(before, after, ws && 'leading') : blocks
    if (ws && hidesMixedWhitespace(before, after, found)) found = blocks ?? changeBlocks(before, after)
    return { blocks: found, ...markedCounts(found, marks) }
  })
}

// A side's file as Compare's toggle prints it in `layout` (pretty-source.js): JSON by its width, a source map
// listed, code as the server copies it where the comparison has copies; null where it can't be.
async function copyOf(at, path, text, layout) {
  if (text === '') return { text, blank: [] }
  if (!printableSize(text)) return null
  try {
    const json = jsonPrinted(path) ? prettyJsonText(text, { width: JSON_LAYOUT_WIDTHS[layout] }) : undefined
    if (json !== undefined) return json === null ? null : { text: json, blank: [] }
    if (sourcemapPrinted(path)) return isSourceMap(text) ? { text: listSourcemap(text), blank: [] } : null
    if (!prints || prettyExtension(path) === null) return null
    const known = kept.get(`${at}\0${path}`)
    const copy = known ?? await prettyFormat(text, prettyExtension(path))
    if ('error' in copy) return null
    if (!known) made.push([at, path, copy])
    return copy
  } catch {
    return null
  }
}

// As _printing: a file's sides printed and drawn (_drawn), where Compare's toggle applies to it (JSON and maps always,
// else either side minified, or its copies' diff smaller as drawn: _smaller); null where it doesn't.
async function printingOf(file, layout, ws) {
  const sides = [[0, file.basePath, file.before], [1, file.path, file.after]]
  const json = sides.every(([, path, text]) => text === '' || jsonPrinted(path)), map = sides.every(([, path, text]) => text === '' || sourcemapPrinted(path))
  const unreadable = !json && !map && sides.some(([, path, text]) => minified(path, text))
  if (!json && !map && !unreadable && (file.before === '' || file.after === '')) return null
  const [a, b] = [await once(file, `copy\0${layout}\0a`, () => copyOf(...sides[0], layout)), await once(file, `copy\0${layout}\0b`, () => copyOf(...sides[1], layout))]
  if (!a || !b) return null
  const shown = file.generated ? { before: a.text, after: b.text } : withSharedBlankLines(a.text, b.text, a.blank, b.blank)
  if (json || map || unreadable) return { ...shown, map, listings: [a.text, b.text] }
  if (isLargeDiff(file.before, file.after) || isLargeDiff(shown.before, shown.after)) return null
  const mode = ws && 'leading', now = diffSize(shown.before, shown.after, mode), was = diffSize(file.before, file.after, mode)
  return now.lines < was.lines || (now.lines === was.lines && now.marks < was.marks) ? shown : null
}

// The diff Compare draws of a file with its toggles so (_fileState): whitespace hidden (`ws`), type-only changes
// (`types`), renamed names (`renames`), printed in `layout` or not (null); null where it draws none.
async function drawn(file, { ws, types, layout, renames }) {
  const proof = types ? (file.stamped || once(file, 'runs', () => typeOnlyRuns(file.from, file.to))) : null
  if (proof === true) return NONE
  const folds = proof && once(file, 'folds', () => typeFolds(file.before, file.after, proof))
  if (folds) return diffed(file, 'folds', folds.before, folds.after, ws)
  const printing = layout && await once(file, `printing\0${layout}\0${ws}`, () => printingOf(file, layout, ws))
  if (!printing) return diffed(file, 'texts', file.before, file.after, ws)
  if (file.generated) {
    const diff = await once(file, `renamed\0${layout}`, () => renamedDiff(printing.before, printing.after,
      { extension: prettyExtension(file.basePath), otherExtension: prettyExtension(file.path) }).catch(() => null))
    if (renames) return diff && blocksHold(diff.before, printing.after, diff.blocks) ? diffed(file, `hidden\0${layout}`, diff.before, printing.after, ws, { blocks: diff.blocks }) : null
    if (diff) return diffed(file, `marked\0${layout}`, printing.before, printing.after, ws, { marks: diff.marks })
  }
  const found = diffed(file, `printed\0${layout}`, printing.before, printing.after, ws)
  // A map's listings are drawn only where their diff reads back to the new map (comparedListingRefusal).
  const [listed, listing] = printing.listings ?? []
  if (printing.map && sourcemapDiffRebuilds({ a: textLines(printing.before), b: textLines(printing.after), blocks: found.blocks },
    { text: file.before, listing: listed }, { text: file.after, listing }) !== null) return diffed(file, 'texts', file.before, file.after, ws)
  return found
}

// Each setting of Compare's toggles that may draw a file otherwise.
const SETTINGS = [false, true].flatMap(ws => [false, true].flatMap(types => [null, 'indented', 'folded'].flatMap(layout => [false, true].map(renames => ({ ws, types, layout, renames })))))
const settingsOf = file => SETTINGS.filter(({ ws, types, layout, renames }) => (!ws || file.insensitive) && (!types || file.ts)
  && (layout !== 'folded' || file.json) && (!renames || (layout && file.generated)))

const [olds, news] = [new Map(base), new Map(other)]
const { files } = computeBundleDiff(olds, news, path => bundlePkgOf(path), treeLayout(olds.keys(), news.keys()))
const best = { ...NONE }, later = [], total = { ...NONE }
for (const { path, basePath = path, side } of [...files.changed, ...files.onlyBase.map(row => ({ ...row, side: 0 })), ...files.onlyOther.map(row => ({ ...row, side: 1 }))]) {
  const after = side === 0 ? '' : news.get(path), before = side === 1 ? '' : olds.get(basePath)
  if (typeof before !== 'string' || typeof after !== 'string' || before === after) continue
  const from = side === 1 ? null : { path: basePath, text: before }, to = side === 0 ? null : { path, text: after }
  const ts = proves && [from, to].every(file => !file || TYPESCRIPT.has(prettyExtension(file.path)))
  const file = { path, basePath, before, after, from, to, ts, stamped: ts && typeOnlyStamped(from, to), memo: new Map(),
    insensitive: whitespaceInsensitive(path, after) && whitespaceInsensitive(basePath, before), json: jsonPrinted(path) || jsonPrinted(basePath),
    generated: prints && RENAMABLE.test(path) && RENAMABLE.test(basePath) && minified(basePath, before) && minified(path, after) }
  const published = diffed(file, 'texts', before, after, false)
  // Additions less deletions is the same for any diff of two texts, so hiding whitespace can't lower one adding or removing none.
  const fewest = file.stamped ? NONE : file.insensitive && published.additions && published.deletions ? least(published, diffed(file, 'texts', before, after, true)) : published
  for (const [sum, count] of [[total, published], [best, fewest]]) {
    sum.additions += count.additions
    sum.deletions += count.deletions
  }
  const printable = [basePath, path].some(name => jsonPrinted(name) || sourcemapPrinted(name) || (prints && prettyExtension(name) !== null))
  if (fewest !== NONE && (ts || printable)) later.push({ ...file, fewest, size: before.length + after.length })
}
const count = complete => ({ ...total, best, complete })
tell({ sofar: count(false) })

let complete = true
for (const file of later.toSorted((a, b) => a.size - b.size)) {
  if (Date.now() >= prettyUntil) { complete = false; break }
  let now = file.fewest
  for (const setting of settingsOf(file)) {
    const counts = await drawn(file, setting)
    if (counts) now = least(now, counts)
  }
  if (now.additions === file.fewest.additions && now.deletions === file.fewest.deletions) continue
  best.additions += now.additions - file.fewest.additions
  best.deletions += now.deletions - file.fewest.deletions
  tell({ sofar: count(false) })
}
tell({ ...count(complete), made })
