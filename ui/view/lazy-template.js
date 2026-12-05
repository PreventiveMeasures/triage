import { html } from 'lit'
import { lazyEntry } from './lazy-entry.js'
import { render } from './render.js'

// The caller's template once the bundle is here; until then a placeholder,
// re-rendering when it lands, or the error with a Retry.
export function lazyTemplate(path) {
  const entry = lazyEntry(path)
  let loading = false
  let error = null
  async function load() {
    loading = true
    try { await entry.load() } catch (err) { error = String(err?.message ?? err) }
    loading = false
    render()
  }
  const shown = template => {
    if (entry.module) return template()
    if (error) {
      return html`<div class="bundles-slide-placeholder is-error">Couldn’t load: ${error} <button type="button" @click=${() => { error = null; render() }}>Retry</button></div>`
    }
    if (!loading) void load()
    return html`<div class="bundles-slide-placeholder">Loading…</div>`
  }
  shown.loaded = () => entry.module !== null
  return shown
}
