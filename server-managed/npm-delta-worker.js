// The lines a package's files change from one side to another (npm-delta.ts),
// as @preventive/compare's compareTrees counts them (git's --numstat), off
// the server's event loop: of its text files, renames found as git finds
// them, a side not there empty; and each file's fewest (`best`), as Compare
// can draw it: as published, without type-only and whitespace changes, or
// pretty-printed too: by Compare's copies where kept (`copies`), else made and
// told (`made`), as `complete` where none was left for want of time.
import { parentPort, workerData } from 'node:worker_threads'
import { compareTrees } from '@preventive/compare'
import { changeBlocks, indentHiddenBlocks, withSharedBlankLines } from '../common/line-diff.js'
import { jsonPrinted, prettyJsonText } from '../common/pretty-json.js'
import { prettyExtension, printableSize } from '../common/pretty-print.js'
import { whitespaceInsensitive } from '../common/whitespace-insensitive.js'
import { prettyFormat } from './pretty-format.js'

const { base, copies, other, prettyUntil } = workerData
const kept = new Map(copies.map(([at, path, copy]) => [`${at}\0${path}`, copy])), made = []
const NONE = { additions: 0, deletions: 0 }
const least = (a, b) => (b.additions < a.additions || (b.additions === a.additions && b.deletions < a.deletions) ? b : a)
const counted = (before, after, insensitive) => (insensitive ? indentHiddenBlocks(before, after) : changeBlocks(before, after))
  .reduce((sum, { a0, a1, b0, b1 }) => ({ additions: sum.additions + b1 - b0, deletions: sum.deletions + a1 - a0 }), NONE)

// A side's file (`at` 0 the base, 1 the other) as Compare's pretty-print toggle prints it, or null.
async function printed(at, path, text) {
  const copy = kept.get(`${at}\0${path}`)
  if (copy) return copy
  try {
    if (!printableSize(text)) return null
    const extension = prettyExtension(path), json = jsonPrinted(path) ? prettyJsonText(text, { width: 0 }) : null
    if (json !== null) return { text: json, blank: [] }
    const result = extension && await prettyFormat(text, extension)
    if (!result || 'error' in result) return null
    made.push([at, path, result])
    return result
  } catch {
    return null
  }
}

const tree = files => files.map(([name, data]) => ({ name, data }))
const best = { ...NONE }, printing = [], total = { ...NONE }
for (const change of compareTrees(tree(base), tree(other), { paths: 'keys', lines: true, renames: true })) {
  if (change.binary) continue
  const published = { additions: change.insertions ?? 0, deletions: change.deletions ?? 0 }
  const after = change.new?.data ?? '', before = change.old?.data ?? ''
  const insensitive = before !== '' && after !== '' && whitespaceInsensitive(change.old.path, before) && whitespaceInsensitive(change.new.path, after)
  // Additions less deletions is the same for any diff, so one with none of either is at its least.
  const fewest = change.typeOnly ? NONE : insensitive && published.additions && published.deletions ? least(published, counted(before, after, true)) : published
  for (const [sum, count] of [[total, published], [best, fewest]]) {
    sum.additions += count.additions
    sum.deletions += count.deletions
  }
  // Compare prints a file one side alone has only where that lengthens it.
  if (fewest.additions + fewest.deletions > 0 && before !== '' && after !== '') printing.push({ from: change.old.path, to: change.new.path, before, after, insensitive, fewest })
}
// Smallest first, so the time left goes to the most files.
let complete = true
for (const file of printing.toSorted((a, b) => a.before.length + a.after.length - b.before.length - b.after.length)) {
  if (Date.now() >= prettyUntil) { complete = false; break }
  const [a, b] = [await printed(0, file.from, file.before), await printed(1, file.to, file.after)]
  if (a === null || b === null) continue
  const { before, after } = withSharedBlankLines(a.text, b.text, a.blank, b.blank)
  const now = least(file.fewest, counted(before, after, file.insensitive))
  best.additions += now.additions - file.fewest.additions
  best.deletions += now.deletions - file.fewest.deletions
}
// Node worker messages have no browser target origin.
// oxlint-disable-next-line unicorn/require-post-message-target-origin
parentPort.postMessage({ ...total, best, complete, made })
