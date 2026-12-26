import { html } from 'lit'
import { isAppUpdated, lazyEntry } from './lazy-entry.js'
import { render } from './render.js'

// The caller's template once the bundle is here; until then a placeholder,
// re-rendering when it lands, or the error with a Retry, or where the app was updated a Reload.
export function lazyTemplate(path) {
  const entry = lazyEntry(path, { quiet: true })
  let loading = false
  let error = null
  // Ahead of the first draw too; one failed waits for its Retry.
  async function start() {
    if (loading || error || entry.module) return
    loading = true
    try { await entry.load() } catch (err) { error = err }
    loading = false
    render()
  }
  const shown = template => {
    if (entry.module) return template()
    if (isAppUpdated(error)) {
      return html`<div class="bundles-slide-placeholder">The app was updated. <button type="button" @click=${() => location.reload()}>Reload</button></div>`
    }
    if (error) {
      return html`<div class="bundles-slide-placeholder is-error">Couldn’t load: ${String(error.message ?? error)} <button type="button" @click=${() => { error = null; render() }}>Retry</button></div>`
    }
    void start()
    return html`<div class="bundles-slide-placeholder">Loading…</div>`
  }
  shown.loaded = () => entry.module !== null
  shown.load = entry.load
  shown.start = start
  return shown
}
