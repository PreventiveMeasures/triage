// Compare's diff with renamed names hidden (rename-diff.ts RenameDiff), worked out off the
// server's event loop: the old side given the new side's names, diffed with whitespace changes
// shown and hidden (as diff -b hides them). `marks` are blocks differing in renamed names alone.
import { parentPort, workerData } from 'node:worker_threads'
import { renamedDiffs } from '@preventive/compare/names.js'

const { before, after, extension, otherExtension } = workerData
const diff = await renamedDiffs(before, after, { extension, otherExtension, whitespace: ['none', 'change'] })
// A check that should never fail did, or a step gave way: told, the file shown with its names.
for (const warning of diff.warnings) console.warn(`managed: rename diff: ${warning}`)
const [shown, hidden] = diff.diffs
const answer = { before: diff.before, blocks: shown.blocks, reason: diff.reason, reads: diff.reads, assumed: diff.assumed, marks: shown.marks,
  ignoringWhitespace: { blocks: hidden.blocks, marks: hidden.marks } }
// Node worker messages have no browser target origin.
// oxlint-disable-next-line unicorn/require-post-message-target-origin
parentPort.postMessage(answer)
