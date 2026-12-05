// A turn of a risk scan's assessments: each package given is assessed once,
// MAX_SPARE_ASSESSMENTS at a time, `first` (Stasis's) ones ahead, after its
// downloads are readied (scan-downloads.ts). One that becomes `first` later is hurried.
import { MAX_SPARE_ASSESSMENTS } from './npm-risk.ts'
import { type Queue, queue } from './queue.ts'
import { type AssessedPackage, BUSY_RETRIES, BUSY_WAIT_MS, isBusy } from './repository-risk-assess.ts'
import { type DownloadsSource, readyingDownloads } from './scan-downloads.ts'

export interface Turn {
  // Packages to assess: those given it before not again. False, none taken,
  // once the turn is over.
  give(packages: AssessedPackage[]): boolean
  // Those of `packages` given it that are `first` now, hurried.
  hurry(packages: AssessedPackage[]): void
}

export interface TurnOptions {
  signal: AbortSignal
  downloads: DownloadsSource | undefined
  // A package as the scan tells it apart (repository-risk.ts seenKey).
  key(pkg: AssessedPackage): string
  first(pkg: AssessedPackage): boolean
  assess(pkg: AssessedPackage): Promise<void>
}

// Where a package given is: its downloads being readied, waiting for an
// assessor, or taken by one.
type Given = 'readying' | 'pending' | 'taken'

async function assessor({ key, assess }: TurnOptions, pending: Queue<AssessedPackage>, given: Map<string, Given>, done: () => void) {
  for (let next = await pending.take(); next !== undefined; next = await pending.take()) {
    // One hurried is in line twice: assessed once.
    if (given.get(key(next)) === 'taken') continue
    given.set(key(next), 'taken')
    try { await assess(next) } finally { done() }
  }
}

// Settles once `feed` ends and every package given, even after it, is assessed.
export async function assessingTurn(options: TurnOptions, feed: (turn: Turn) => Promise<void>): Promise<void> {
  const { signal, downloads, key, first } = options
  const pending = queue<AssessedPackage>(signal)
  const given = new Map<string, Given>()
  // Whether an assessor failed; what waits for the last of those given once
  // `feed` is over; whether it is; how many given are still to be assessed;
  // and whether the turn is over.
  let broken = false, drained = () => {}, fed = false, left = 0, over = false
  const done = () => { left--; if (fed && left === 0) drained() }
  const toAssessors = (pkg: AssessedPackage) => { given.set(key(pkg), 'pending'); pending.add(pkg, first(pkg)) }
  const readying = downloads ? readyingDownloads<AssessedPackage>(downloads, signal, toAssessors, { busy: isBusy, retries: BUSY_RETRIES, waitMs: BUSY_WAIT_MS }) : null
  // One failing ends the wait for the rest, its failure thrown as the turn ends.
  const assessors = Array.from({ length: MAX_SPARE_ASSESSMENTS }, () => assessor(options, pending, given, done).catch((error: unknown) => { broken = true; drained(); throw error }))
  const turn: Turn = {
    give(packages) {
      if (over) return false
      const fresh = packages.filter(pkg => !given.has(key(pkg)))
      left += fresh.length
      if (!readying) { for (const pkg of fresh) toAssessors(pkg); return true }
      for (const pkg of fresh) given.set(key(pkg), 'readying')
      const firsts = fresh.filter(first)
      if (firsts.length > 0) readying.add(firsts, true)
      if (firsts.length < fresh.length) readying.add(fresh.filter(pkg => !first(pkg)))
      return true
    },
    hurry(packages) {
      if (over) return
      const names: string[] = []
      for (const pkg of packages) {
        if (!first(pkg)) continue
        const at = given.get(key(pkg))
        if (at === 'readying') names.push(pkg.name)
        else if (at === 'pending') pending.add(pkg, true)
      }
      if (names.length > 0) readying?.hurry(names)
    },
  }
  try { await feed(turn) } finally {
    fed = true
    if (left > 0 && !signal.aborted && !broken) {
      await new Promise<void>(resolve => {
        drained = resolve
        signal.addEventListener('abort', () => { resolve() }, { once: true })
      })
    }
    over = true
    await readying?.close()
    pending.close()
  }
  await Promise.all(assessors)
}
