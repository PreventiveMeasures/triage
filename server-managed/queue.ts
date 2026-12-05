// Items in the order they are added, those added `first` before the rest,
// each taken once by whichever reader asks first: none once closed and all
// taken, or once `signal` aborts, but those added by then where `drain`, none
// waited for.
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

// Work done `count` at a time, in the order asked, the rest waiting their
// turn.
export function inTurns(count: number): <T>(work: () => Promise<T>) => Promise<T> {
  let active = 0
  const waiting: (() => void)[] = []
  return async work => {
    if (active < count) active++
    else await new Promise<void>(resolve => { waiting.push(resolve) })
    try { return await work() } finally {
      const next = waiting.shift()
      if (next) next()
      else active--
    }
  }
}

// Runs `run` for each of `items`, as many at once as `parallel`, each's
// result in its place.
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
