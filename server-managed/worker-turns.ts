// Jobs each run in their own worker, off the event loop (npm-delta.ts,
// rename-diff.ts, type-only.ts): `active` at once per process, up to `waiting`
// queued, more refused (429 `busy`). Waiting and running both end at the
// deadline (504 `timeout`). A worker that can't start is 503 `unavailable`, one
// exiting without an answer 422 `failed`, unless it first sent an `early`
// fallback answer. Errors are built with `error`; `what` names jobs in the log.
import { Worker, type WorkerOptions } from 'node:worker_threads'

export function workerTurns({ what, active, waiting, error: Failure, busy, timeout, failed }: {
  what: string; active: number; waiting: number; error: new (status: number, code: string) => Error; busy: string; timeout: string; failed: string
}) {
  let running = 0
  const queued: Array<() => void> = []
  // Waits for a turn until `deadline`; a timed-out waiter leaves the queue.
  async function turn(deadline: number): Promise<void> {
    if (running < active) { running++; return }
    if (queued.length >= waiting) throw new Failure(429, busy)
    await new Promise<void>((resolve, reject) => {
      const next = () => { clearTimeout(timer); resolve() }
      const timer = setTimeout(() => {
        queued.splice(queued.indexOf(next), 1)
        reject(new Failure(504, timeout))
      }, deadline - Date.now())
      queued.push(next)
    })
  }
  function done() {
    const next = queued.shift()
    if (next) next()
    else running--
  }
  return {
    async inTurn<T>(deadline: number, work: () => Promise<T>): Promise<T> {
      await turn(deadline)
      try { return await work() } finally { done() }
    },
    // Settles once the worker exits, so a turn holding it ends only then.
    // `early` is asked first of each message: a fallback answer should the
    // worker exit before its own, or null to pass the message to `accept`.
    run<T>(url: URL, options: WorkerOptions, accept: (told: unknown) => T | null, deadline: number, early?: (told: unknown) => T | null): Promise<T> {
      let worker: Worker
      try { worker = new Worker(url, options) } catch (err) {
        console.warn(`managed: a ${what} could not start:`, err)
        throw new Failure(503, 'unavailable')
      }
      return new Promise((resolve, reject) => {
        let answer: T | null = null, answered = false, failure = new Failure(422, failed)
        const timer = setTimeout(() => { failure = new Failure(504, timeout); void worker.terminate() }, deadline - Date.now())
        worker.on('message', (told: unknown) => {
          // Nothing it tells past its answer, while it is being terminated, is taken.
          if (answered) return
          const settled = early?.(told) ?? null
          if (settled !== null) { answer = settled; return }
          answered = true
          answer = accept(told) ?? answer
          void worker.terminate()
        })
        worker.once('error', err => { console.warn(`managed: a ${what} failed:`, err) })
        // Gone: answered, run out of memory, or terminated.
        worker.once('exit', () => {
          clearTimeout(timer)
          if (answer === null) reject(failure)
          else resolve(answer)
        })
      })
    },
  }
}
