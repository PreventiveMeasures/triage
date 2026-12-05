import { randomUUID } from 'node:crypto'
import type { ScheduleScan } from '../common/managed/scan-schedule.ts'
import { BUNDLE_BUILD_TIMEOUT_MS } from './bundle-build-leases.ts'
import type { ScanScheduleStore, ScheduledOutcome, ScheduledTarget } from './scan-schedules.ts'

// Each due schedule's targets are queued once, then built one at a time, each
// by whichever runner takes it, so a run outlasting one invocation goes on in the next.

// Past a build's own limit, so a target whose runner crashed is taken again.
const CLAIM_MS = BUNDLE_BUILD_TIMEOUT_MS + 5 * 60_000
// A target that kills its runner each time (a build past the process's memory) is given up.
export const MAX_SCHEDULE_ATTEMPTS = 3
// What a target needs besides its build: GitHub's reads before it, keeping the bundle after.
const TARGET_MARGIN_MS = 60_000

// The scan service's part. Scans can't be sent yet, so each build is kept and
// its scans recorded as not sent.
export type SubmitScans = (build: { bundleId: string; target: ScheduledTarget }, scans: ScheduleScan[]) => Promise<string>
export const submitScheduledScans: SubmitScans = () => Promise.resolve('unsupported')

// Null: not run now (the build slot is another's, or the server is stopping),
// to be queued again.
export type RunScheduledTarget = (target: ScheduledTarget, signal: AbortSignal) => Promise<ScheduledOutcome | null>

type Finished = ScheduledOutcome['state']
// `more`: it stopped with targets perhaps still queued, so the next run should come soon.
export type ScheduleRun = { queued: number; more: boolean } & Record<Finished, number>

interface RunnerOptions {
  db: Pick<ScanScheduleStore, 'queueDueScanSchedules' | 'claimScheduledTarget' | 'finishScheduledTarget'>
  runTarget: RunScheduledTarget
  signal: AbortSignal
  now?: () => number
}

export function scanScheduleRunner({ db, runTarget, signal, now = Date.now }: RunnerOptions) {
  let running: Promise<ScheduleRun> | null = null

  // A target is started only where its build can finish within `budgetMs`.
  async function run(budgetMs: number): Promise<ScheduleRun> {
    const started = now()
    const done: ScheduleRun = { queued: await db.queueDueScanSchedules(started), more: false, built: 0, unchanged: 0, skipped: 0, failed: 0 }
    while (!signal.aborted) {
      if (now() - started + BUNDLE_BUILD_TIMEOUT_MS + TARGET_MARGIN_MS > budgetMs) { done.more = true; break }
      const target = await db.claimScheduledTarget(now(), randomUUID(), now() + CLAIM_MS, MAX_SCHEDULE_ATTEMPTS)
      if (!target) break
      const outcome = await runTarget(target, signal).catch((error: unknown): ScheduledOutcome => {
        console.warn('managed: scheduled build failed:', error)
        return { state: 'failed', commit: null, bundleId: null, error: 'run-failed', scanStatus: null }
      })
      await db.finishScheduledTarget(target, outcome, now())
      if (!outcome) { done.more = true; break }
      done[outcome.state]++
    }
    return done
  }

  return {
    // One run at a time here: asked again meanwhile, the one under way answers.
    run(budgetMs = Infinity): Promise<ScheduleRun> {
      running ??= run(budgetMs).finally(() => { running = null })
      return running
    },
  }
}
