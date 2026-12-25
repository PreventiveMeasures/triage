// The TypeScript files of a comparison that changed in types alone, as
// compareTrees stamps `typeOnly`, proven in a worker; with `runs=1`, also those
// whose runtime lines changed, with those lines. Access is the caller's to check.
import { proveTypeOnly } from '@preventive/compare'
import { byCodeUnit } from './npm-packages.ts'
import { type ComparedSide, PrettyError, type PrettyRequest } from './pretty-print.ts'
import { comparedFiles } from './rename-diff.ts'
import { workerTurns } from './worker-turns.ts'

const TYPESCRIPT = new Set(['ts', 'mts', 'cts'])
const MAX_ACTIVE_PROOFS = 1
const MAX_WAITING_PROOFS = 16
const PROOF_TIMEOUT_MS = 60_000
// No runs proof starts this close to the deadline: one may take minutes (the
// proof is quadratic in module loads), and runs never cost a stamp.
const RUNS_MARGIN_MS = 15_000

type File = PrettyRequest & { text: string }
// A range of lines, `[from, to)`, counted from zero.
type Lines = [number, number]
export interface TypeOnlyLine { path: string | null; hash: string | null; otherPath: string | null; otherHash: string | null; runs?: Lines[]; otherRuns?: Lines[] }
type Proof = boolean | { runs: Lines[]; otherRuns: Lines[] }

export const runsAsked = (params: URLSearchParams) => params.get('runs') === '1'

const workers = workerTurns({ what: 'type-only proof', active: MAX_ACTIVE_PROOFS, waiting: MAX_WAITING_PROOFS, error: PrettyError,
  busy: 'proof-busy', timeout: 'proof-timeout', failed: 'unproven' })

const ranges = (told: unknown): told is Lines[] => Array.isArray(told)
  && told.every(range => Array.isArray(range) && range.length === 2 && range.every(Number.isSafeInteger) && range[0] >= 0 && range[0] < range[1])
const runsOf = (told: unknown): told is { runs: Lines[]; otherRuns: Lines[] } => typeof told === 'object' && told !== null
  && 'runs' in told && 'otherRuns' in told && ranges(told.runs) && ranges(told.otherRuns)
const proof = (told: unknown): told is Proof => typeof told === 'boolean' || runsOf(told)

// Accumulates a worker's progress messages (type-only-worker.js) into the
// answer so far, to settle for should the worker die before its final answer.
export function proofsSoFar(count: number): (told: unknown) => Proof[] | null {
  let sofar: Proof[] | null = null
  return told => {
    if (typeof told !== 'object' || told === null) return null
    if ('stamped' in told) {
      const { stamped } = told
      if (sofar !== null || !Array.isArray(stamped) || stamped.length !== count || !stamped.every(one => typeof one === 'boolean')) return null
      sofar = [...stamped]
      return sofar
    }
    if (sofar === null || !('at' in told) || typeof told.at !== 'number' || sofar[told.at] !== false || !runsOf(told)) return null
    sofar[told.at] = { runs: told.runs, otherRuns: told.otherRuns }
    return sofar
  }
}

// A worker gone before its answer (deadline or memory) is answered for as far
// as it told (proofsSoFar).
function proven(pairs: Array<[File | null, File | null]>, runs: boolean, deadline: number): Promise<Proof[]> {
  return workers.run(new URL('./type-only-worker.js', import.meta.url), {
    workerData: { pairs: pairs.map(sides => sides.map(file => file && { path: file.path, text: file.text })), runsUntil: runs ? deadline - RUNS_MARGIN_MS : null },
    // Node's type stripping, which the proof holds oxc's tree to, warns it is experimental.
    execArgv: ['--disable-warning=ExperimentalWarning'], resourceLimits: { maxOldGenerationSizeMb: 1024 },
  }, (told): Proof[] | null => (Array.isArray(told) && told.length === pairs.length && told.every(proof) ? told : null), deadline, proofsSoFar(pairs.length))
}

// Why this Node can prove nothing, or null: proveTypeOnly finds every text
// unsupported without native type stripping, a parser, or the exact stripping
// output the proof expects. An empty text is proven wherever proving works.
let unsupported: string | null | undefined
export function proofUnsupported(): string | null {
  if (unsupported === undefined) {
    unsupported = proveTypeOnly('').proven ? null : `Node ${process.version}, amaro ${process.versions['amaro'] ?? 'none'}`
    if (unsupported !== null) console.warn(`managed: no file can be proven to change in types alone on ${unsupported}: @preventive/compare's proveTypeOnly finds it unsupported`)
  }
  return unsupported
}

// Pairs files as the viewer does (rename-diff.ts); a line each, in path order.
// Where this Node proves nothing, TypeScript changes are refused (501), not told as none.
export function typeOnlyFiles([base, other]: readonly [ComparedSide, ComparedSide], runs = false): AsyncGenerator<TypeOnlyLine> {
  const typescript = ({ files }: ComparedSide) => new Map(files.filter(file => TYPESCRIPT.has(file.extension)).map(file => [file.path, file]))
  const [olds, news] = [typescript(base), typescript(other)]
  const { changed, onlyBase, onlyOther } = comparedFiles([base, other])
  // A side there not a TypeScript file this reads leaves its pair out; one not there is null.
  const pairs = [...changed.map(({ path, basePath = path }) => [olds.get(basePath), news.get(path)]),
    ...onlyBase.map(({ path, basePath = path }) => [olds.get(basePath), null]), ...onlyOther.map(({ path }) => [null, news.get(path)])]
    .filter((sides): sides is [File | null, File | null] => sides.every(file => file !== undefined) && sides.some(file => file !== null) && sides[0]?.hash !== sides[1]?.hash)
    .toSorted(([a, b], [c, d]) => byCodeUnit((b ?? a)!.path, (d ?? c)!.path))
  // Thrown before any line is streamed, so that its status is sent.
  if (pairs.length > 0 && proofUnsupported() !== null) throw new PrettyError(501, 'proof-unsupported')
  return (async function* () {
    if (pairs.length === 0) return
    const deadline = Date.now() + PROOF_TIMEOUT_MS
    const stamped = await workers.inTurn(deadline, () => proven(pairs, runs, deadline))
    for (const [i, [from, to]] of pairs.entries()) {
      const told = stamped[i]
      if (told) yield { path: from?.path ?? null, hash: from?.hash ?? null, otherPath: to?.path ?? null, otherHash: to?.hash ?? null, ...told !== true && told }
    }
  })()
}
