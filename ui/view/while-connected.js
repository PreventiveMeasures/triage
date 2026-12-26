// `start(signal)` each time `host` connects, `signal` aborted as it leaves: for
// listeners added with it. What it returns, if anything, is called then too.
export function whileConnected(host, start) {
  let leaving = null
  let end = null
  host.addController({
    hostConnected() {
      leaving = new AbortController()
      end = start(leaving.signal)
    },
    hostDisconnected() {
      leaving?.abort()
      end?.()
      end = null
    },
  })
}

// Those told (`tell(...what)`) as something changes, each till the function
// `subscribe` returned for it is called.
export function subscribers() {
  const listeners = new Set()
  return {
    tell: (...what) => { for (const notify of listeners) notify(...what) },
    subscribe(notify) {
      listeners.add(notify)
      return () => listeners.delete(notify)
    },
  }
}

// `resized` as the element last given to `watch` changes size, while `host` is
// connected. `target` stays unset without a ResizeObserver.
export class Resizes {
  target = null

  constructor(host, resized) {
    this.resized = resized
    host.addController(this)
  }

  watch(target) {
    if (target === this.target || !globalThis.ResizeObserver) return
    this.observer ??= new ResizeObserver(this.resized)
    this.observer.disconnect()
    if (target) this.observer.observe(target)
    this.target = target
  }

  hostConnected() { if (this.target) this.observer.observe(this.target) }

  hostDisconnected() { this.observer?.disconnect() }
}
