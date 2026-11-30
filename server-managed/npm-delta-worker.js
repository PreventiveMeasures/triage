// The lines a package's files change from one side to another (npm-delta.ts),
// as @preventive/compare's compareTrees counts them (git's --numstat), off
// the server's event loop: of its text files, renames found as git finds
// them, a side not there empty; and each file's fewest (`best`), as Compare
// can draw it: as published, without type-only and whitespace changes, or
// pretty-printed too.
import { parentPort, workerData } from 'node:worker_threads'
import { compareTrees } from '@preventive/compare'
import { format, layoutBlankLines } from '@preventive/compare/pretty.js'
import { changeBlocks, indentHiddenBlocks, withSharedBlankLines } from '../common/line-diff.js'
import { jsonPrinted, prettyJsonText } from '../common/pretty-json.js'
import { prettyExtension, printableSize } from '../common/pretty-print.js'
import { whitespaceInsensitive } from '../common/whitespace-insensitive.js'

const { base, other, prettyUntil } = workerData
const NONE = { additions: 0, deletions: 0 }
const least = (a, b) => (b.additions < a.additions || (b.additions === a.additions && b.deletions < a.deletions) ? b : a)
const counted = (before, after, insensitive) => (insensitive ? indentHiddenBlocks(before, after) : changeBlocks(before, after))
  .reduce((sum, { a0, a1, b0, b1 }) => ({ additions: sum.additions + b1 - b0, deletions: sum.deletions + a1 - a0 }), NONE)

// As Compare's pretty-print toggle prints it, with its layout blank lines (none for JSON), or null.
async function printed(path, text) {
  try {
    if (!printableSize(text)) return null
    const extension = prettyExtension(path), json = jsonPrinted(path) ? prettyJsonText(text, { width: 0 }) : null
    if (json !== null) return { text: json, blank: [] }
    const result = extension && await format(text, extension)
    return result && 'code' in result ? { text: result.code, blank: await layoutBlankLines(result.code, extension) } : null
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
for (const file of printing.toSorted((a, b) => a.before.length + a.after.length - b.before.length - b.after.length)) {
  if (Date.now() >= prettyUntil) break
  const [a, b] = [await printed(file.from, file.before), await printed(file.to, file.after)]
  if (a === null || b === null) continue
  const { before, after } = withSharedBlankLines(a.text, b.text, a.blank, b.blank)
  const now = least(file.fewest, counted(before, after, file.insensitive))
  best.additions += now.additions - file.fewest.additions
  best.deletions += now.deletions - file.fewest.deletions
}
// Node worker messages have no browser target origin.
// oxlint-disable-next-line unicorn/require-post-message-target-origin
parentPort.postMessage({ ...total, best })
