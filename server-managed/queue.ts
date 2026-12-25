// Items in the order added, those added `first` ahead of the rest, each taken by one reader.
// take() answers undefined once closed and empty, or once `signal` aborts (with `drain`, only
// after the items already added, without waiting for more).
export interface Queue<T> { add(item: T, first?: boolean): void; close(): void; take(): Promise<T | undefined> }
export function queue<T>(signal: AbortSignal, { drain = false } = {}): Queue<T> {
  const firsts: T[] = [], items: T[] = []
  const waiting: (() => void)[] = []
  let closed = false
  const wake = () => { for (const resolve of waiting.splice(0)) resolve() }
  signal.addEventListener('abort', wake, { once: true })
  return {
    add(item, first = false) { (first ? firsts : items).push(item); wake() },
    close() { closed = true; wake() },
    async take() {
      for (;;) {
        if (signal.aborted && !drain) return undefined
        const item = firsts.length > 0 ? firsts.shift() : items.shift()
        if (item !== undefined || closed || signal.aborted) return item
        await new Promise<void>(resolve => { waiting.push(resolve) })
      }
    },
  }
}

// Work done `count` at a time, in the order asked, the rest waiting their turn;
// past `most` of them waiting, refused with `busy`.
export function inTurns(count: number, { most = Infinity, busy = () => new Error('busy') }: { most?: number; busy?: () => Error } = {}): <T>(work: () => Promise<T>) => Promise<T> {
  let active = 0
  const waiting: (() => void)[] = []
  return async work => {
    if (active < count) active++
    else if (waiting.length >= most) throw busy()
    else await new Promise<void>(resolve => { waiting.push(resolve) })
    try { return await work() } finally {
      const next = waiting.shift()
      if (next) next()
      else active--
    }
  }
}

// Runs `run` for each of `items`, `parallel` at once, each result in its item's place.
export async function eachOf<T, R>(items: readonly T[], parallel: number, run: (item: T) => Promise<R>): Promise<R[]> {
  const results: R[] = []
  let next = 0
  await Promise.all(Array.from({ length: Math.min(parallel, items.length) }, async () => {
    while (next < items.length) {
      const at = next++
      results[at] = await run(items[at]!)
    }
  }))
  return results
}

// `work`, given up on, rejecting with its reason, once `signal` aborts; the work itself goes on.
export async function untilAborted<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  let onAbort = () => {}
  const aborted = new Promise<never>((_, reject) => {
    onAbort = () => { reject(signal.reason) }
    signal.addEventListener('abort', onAbort, { once: true })
  })
  try { return await Promise.race([work, aborted]) } finally { signal.removeEventListener('abort', onAbort) }
}

// `work`, which fails alone where it is no longer waited on (as a scan stops).
export function alone<T>(work: Promise<T>): Promise<T> {
  work.catch(() => {})
  return work
}

// The job under way for `key`, else `make`'s, shared by all asking until it settles.
export function sharedRead<T>(pending: Map<string, Promise<T>>, key: string, make: () => Promise<T>): Promise<T> {
  let job = pending.get(key)
  if (!job) pending.set(key, job = make().finally(() => pending.delete(key)))
  return job
}

// Made once for each owner (a database, a fetch) and dropped with it.
export function perOwner<T>(make: () => T): (owner: object) => T {
  const made = new WeakMap<object, T>()
  return owner => {
    let one = made.get(owner)
    if (one === undefined) made.set(owner, one = make())
    return one
  }
}
