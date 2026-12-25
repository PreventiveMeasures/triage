import { html } from 'lit'
import { keyed } from 'lit/directives/keyed.js'

// A user's avatar (`id`; `query`, after its path), drawn over their letter, which shows where
// it fails to load. Keyed by the user, so another's loads afresh rather than staying hidden.
export const avatarImage = (id, query = '') => keyed(id, html`<img alt="" loading="lazy" decoding="async"
  src=${`/api/avatar/${encodeURIComponent(id)}${query}`} @error=${event => { event.currentTarget.hidden = true }}>`)

// The letter of what a user shows as (`shown`), beneath their `image`.
export const letterAvatar = (className, shown, image) => html`<span class=${className} aria-hidden="true">
  <span>${(shown?.[0] ?? '?').toUpperCase()}</span>${image}</span>`
