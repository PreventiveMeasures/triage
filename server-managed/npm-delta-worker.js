// The lines a package's files change (npm-delta.ts), off the event loop, paired and diffed as Compare
// does (rename-diff.ts comparedFiles), and each file's fewest (`best`) of Compare's ways to draw it:
// proofs of what runs and copies made smallest first till `prettyUntil`, the count told as it lowers.
import { parentPort, workerData } from 'node:worker_threads'
import { treeLayout } from '@preventive/compare'
import { renamedDiff } from '@preventive/compare/names.js'
import { computeBundleDiff } from '../common/bundle-compare-diff.js'
import { bundlePkgOf } from '../common/bundle-pkg-of.js'
import { blocksHold, changeBlocks, indentHiddenBlocks, typeFolds, withSharedBlankLines } from '../common/line-diff.js'
import { JSON_LAYOUT_WIDTHS, jsonPrinted, prettyJsonText } from '../common/pretty-json.js'
import { prettyExtension, printableSize } from '../common/pretty-print.js'
import { whitespaceInsensitive } from '../common/whitespace-insensitive.js'
import { npmFileReadability } from '../risk/files/readability.js'
import { prettyFormat } from './pretty-format.js'
import { typeOnlyRuns, typeOnlyStamped } from './type-only-proof.js'

const { base, copies, other, prettyUntil } = workerData
const kept = new Map(copies.map(([at, path, copy]) => [`${at}\0${path}`, copy])), made = []
const NONE = { additions: 0, deletions: 0 }
const least = (a, b) => (b.additions < a.additions || (b.additions === a.additions && b.deletions < a.deletions) ? b : a)
const counted = (before, after, insensitive) => (insensitive ? indentHiddenBlocks(before, after) : changeBlocks(before, after))
  .reduce((sum, { a0, a1, b0, b1 }) => ({ additions: sum.additions + b1 - b0, deletions: sum.deletions + a1 - a0 }), NONE)
// Node worker messages have no browser target origin.
// oxlint-disable-next-line unicorn/require-post-message-target-origin
const tell = told => parentPort.postMessage(told)
// Those Compare proves types of (type-only.ts), and hides renamed names in where minified on both sides.
const TYPESCRIPT = new Set(['ts', 'mts', 'cts'])
const RENAMABLE = /\.[cm]?js$/iu
const minified = file => RENAMABLE.test(file.path) && npmFileReadability(file.path, file.text).category === 'minified'

// A side's file (`at` 0 the base, 1 the other) as Compare's pretty-print toggle prints it: JSON in either layout.
async function printed(at, { path, text }) {
  const copy = kept.get(`${at}\0${path}`)
  if (copy) return [copy]
  try {
    if (!printableSize(text)) return []
    if (jsonPrinted(path)) return Object.values(JSON_LAYOUT_WIDTHS).map(width => prettyJsonText(text, { width })).filter(json => json !== null).map(json => ({ text: json, blank: [] }))
    const result = prettyExtension(path) && await prettyFormat(text, prettyExtension(path))
    if (!result || 'error' in result) return []
    made.push([at, path, result])
    return [result]
  } catch {
    return []
  }
}

// Two copies minified on both sides with renamed names hidden, as Compare draws them where its server finds them (rename-diff.ts).
async function renamesHidden(from, to, [a], [b]) {
  if (!a || !b || !minified(from) || !minified(to)) return null
  try {
    const diff = await renamedDiff(a.text, b.text, { extension: prettyExtension(from.path), otherExtension: prettyExtension(to.path) })
    return blocksHold(diff.before, b.text, diff.blocks) ? { before: diff.before, after: b.text } : null
  } catch {
    return null
  }
}

const [olds, news] = [new Map(base), new Map(other)]
const { files } = computeBundleDiff(olds, news, path => bundlePkgOf(path), treeLayout(olds.keys(), news.keys()))
const best = { ...NONE }, later = [], total = { ...NONE }
for (const { path, basePath = path, side } of [...files.changed, ...files.onlyBase.map(row => ({ ...row, side: 0 })), ...files.onlyOther.map(row => ({ ...row, side: 1 }))]) {
  const after = side === 0 ? '' : news.get(path), before = side === 1 ? '' : olds.get(basePath)
  if (typeof before !== 'string' || typeof after !== 'string' || before === after) continue
  const published = counted(before, after, false)
  const from = side === 1 ? null : { path: basePath, text: before }, to = side === 0 ? null : { path, text: after }
  const insensitive = whitespaceInsensitive(path, after) && whitespaceInsensitive(basePath, before)
  const types = [from, to].every(file => !file || TYPESCRIPT.has(prettyExtension(file.path)))
  // Additions less deletions is the same for any diff, so one with none of either is at its least.
  const fewest = types && typeOnlyStamped(from, to) ? NONE : insensitive && published.additions && published.deletions ? least(published, counted(before, after, true)) : published
  for (const [sum, count] of [[total, published], [best, fewest]]) {
    sum.additions += count.additions
    sum.deletions += count.deletions
  }
  // Compare prints a file one side alone has only where that lengthens it.
  if (fewest.additions + fewest.deletions > 0 && (types || (from && to))) later.push({ from, to, insensitive, types, fewest, size: before.length + after.length })
}
const count = complete => ({ ...total, best, complete })
tell({ sofar: count(false) })

// Smallest first, so the time left goes to the most files.
let complete = true
for (const { from, to, insensitive, types, fewest } of later.toSorted((a, b) => a.size - b.size)) {
  if (Date.now() >= prettyUntil) { complete = false; break }
  let now = fewest
  // Types but for what runs: those lines alone, as Compare draws them with type-only changes hidden.
  const runs = types && typeOnlyRuns(from, to)
  const folds = runs && typeFolds(from?.text ?? '', to?.text ?? '', runs)
  if (folds) now = least(now, counted(folds.before, folds.after, insensitive))
  const [as, bs] = from && to ? [await printed(0, from), await printed(1, to)] : [[], []]
  const drawn = as.flatMap((a, i) => (bs[i] ? [withSharedBlankLines(a.text, bs[i].text, a.blank, bs[i].blank)] : []))
  for (const { before, after } of [...drawn, await renamesHidden(from, to, as, bs)].filter(Boolean)) now = least(now, counted(before, after, insensitive))
  if (now === fewest) continue
  best.additions += now.additions - fewest.additions
  best.deletions += now.deletions - fewest.deletions
  tell({ sofar: count(false) })
}
tell({ ...count(complete), made })
