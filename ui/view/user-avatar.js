import { html } from 'lit'
import { keyed } from 'lit/directives/keyed.js'

// A user's avatar (`id`; `query`, after its path), drawn over their letter, which shows where
// it fails to load. Keyed by the image, so another user's, or a new one of theirs, loads afresh
// rather than staying hidden.
export function avatarImage(id, query = '') {
  const src = `/api/avatar/${encodeURIComponent(id)}${query}`
  return keyed(src, html`<img src=${src} alt=""
    loading="lazy" decoding="async" @error=${event => { event.currentTarget.hidden = true }}>`)
}

// The letter of what a user shows as (`shown`), beneath their `image`.
export const letterAvatar = (className, shown, image) => html`<span class=${className} aria-hidden="true">
  <span>${(shown?.[0] ?? '?').toUpperCase()}</span>${image}</span>`
