// A Lit controller for a copy button: `state` is 'done' or 'failed' for `ms`
// after a copy, else ''.
export class Copied {
  state = ''

  constructor(host, ms) {
    this.host = host
    this.ms = ms
    host.addController(this)
  }

  hostDisconnected() { clearTimeout(this.timer) }

  // Resolves to whether it was copied: an insecure context has no clipboard,
  // and its permission may be denied.
  async copy(text) {
    let state = 'done'
    try {
      await navigator.clipboard.writeText(text)
    } catch {
      state = 'failed'
    }
    this.show(state)
    clearTimeout(this.timer)
    this.timer = setTimeout(() => { this.show('') }, this.ms)
    return state === 'done'
  }

  show(state) {
    this.state = state
    this.host.requestUpdate()
  }
}
