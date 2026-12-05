// Proves type-only.ts's pairs off the event loop. Messages: `{ stamped }` first,
// so a slow runs proof can never cost a stamp; then, until `runsUntil`, `{ at,
// runs, otherRuns }` per unstamped pair, smallest first; last, the answer array.
import { parentPort, workerData } from 'node:worker_threads'
import { typeOnlyRuns, typeOnlyStamped } from './type-only-proof.js'

const { pairs, runsUntil } = workerData
// Node worker messages have no browser target origin.
// oxlint-disable-next-line unicorn/require-post-message-target-origin
const tell = told => parentPort.postMessage(told)
const answer = pairs.map(([from, to]) => typeOnlyStamped(from, to))
tell({ stamped: answer })
if (runsUntil !== null) {
  const size = ([from, to]) => (from?.text.length ?? 0) + (to?.text.length ?? 0)
  const rest = [...pairs.keys()].filter(at => !answer[at]).toSorted((a, b) => size(pairs[a]) - size(pairs[b]))
  for (const at of rest) {
    if (Date.now() >= runsUntil) break
    const runs = typeOnlyRuns(...pairs[at])
    if (!runs) continue
    answer[at] = runs
    tell({ at, ...runs })
  }
}
tell(answer)
