// A turn of a repository risk scan's assessments (repository-risk.ts): the
// packages given it, each assessed once, as many at a time as npm-risk.ts
// makes spare assessments, those `first` (the scan's Stasis's) before the
// rest, each given to the assessors once its downloads are readied, where
// the scan readies them (scan-downloads.ts); once all it is given are
// assessed, or the scan stops. One given that is `first` only since, as a
// Stasis build another repository tells installs it, is hurried where it is
// still waiting: its downloads readied before the rest, or put before the
// rest waiting for an assessor.
import { MAX_SPARE_ASSESSMENTS } from './npm-risk.ts'
import { type Queue, queue } from './queue.ts'
import { type AssessedPackage, BUSY_RETRIES, BUSY_WAIT_MS, isBusy } from './repository-risk-assess.ts'
import { type DownloadsSource, readyingDownloads } from './scan-downloads.ts'

export interface Turn {
  // Packages to assess: those given it before not again.
  give(packages: AssessedPackage[]): void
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

async function assessor({ key, assess }: TurnOptions, pending: Queue<AssessedPackage>, given: Map<string, Given>) {
  for (let next = await pending.take(); next !== undefined; next = await pending.take()) {
    // One hurried is in line twice: assessed once.
    if (given.get(key(next)) === 'taken') continue
    given.set(key(next), 'taken')
    await assess(next)
  }
}

// The packages `feed` gives the turn assessed, once `feed` ends and all it
// gave are.
export async function assessingTurn(options: TurnOptions, feed: (turn: Turn) => Promise<void>): Promise<void> {
  const { signal, downloads, key, first } = options
  const pending = queue<AssessedPackage>(signal)
  const given = new Map<string, Given>()
  const toAssessors = (pkg: AssessedPackage) => { given.set(key(pkg), 'pending'); pending.add(pkg, first(pkg)) }
  const readying = downloads ? readyingDownloads<AssessedPackage>(downloads, signal, toAssessors, { busy: isBusy, retries: BUSY_RETRIES, waitMs: BUSY_WAIT_MS }) : null
  const assessors = Array.from({ length: MAX_SPARE_ASSESSMENTS }, () => assessor(options, pending, given))
  const turn: Turn = {
    give(packages) {
      const fresh = packages.filter(pkg => !given.has(key(pkg)))
      if (!readying) { for (const pkg of fresh) toAssessors(pkg); return }
      for (const pkg of fresh) given.set(key(pkg), 'readying')
      const firsts = fresh.filter(first)
      if (firsts.length > 0) readying.add(firsts, true)
      if (firsts.length < fresh.length) readying.add(fresh.filter(pkg => !first(pkg)))
    },
    hurry(packages) {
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
    await readying?.close()
    pending.close()
  }
  await Promise.all(assessors)
}
