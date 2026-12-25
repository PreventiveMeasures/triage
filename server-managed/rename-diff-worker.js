// Compare's diff with renamed names hidden (rename-diff.ts RenameDiff), worked out off the
// server's event loop: the old side given the new side's names, diffed with whitespace changes
// shown. `marks` are blocks differing in renamed names alone.
import { parentPort, workerData } from 'node:worker_threads'
import { renamedDiff } from '@preventive/compare/names.js'

const { before, after, extension, otherExtension } = workerData
const { warnings, ...answer } = await renamedDiff(before, after, { extension, otherExtension })
// A check that should never fail did, or a step gave way: told, the file shown with its names.
for (const warning of warnings) console.warn(`managed: rename diff: ${warning}`)
// Node worker messages have no browser target origin.
// oxlint-disable-next-line unicorn/require-post-message-target-origin
parentPort.postMessage(answer)
