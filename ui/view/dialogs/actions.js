// A dialog's footer and its buttons (dialog-base.css `.nwd-actions`).
import { html, nothing } from 'lit'

// `kind`: '' | 'primary' | 'danger' | 'quiet'. `role` lands in `data-role`, for
// focus and tests to find the button by.
export const button = (label, click, { kind = nothing, role = nothing, disabled = false } = {}) => html`<button
  type="button"
  class=${kind}
  data-role=${role}
  ?disabled=${disabled}
  @click=${click}
>${label}</button>`

// `end` closes the row, `start` leads it.
export const actions = (end, start = nothing) => html`<footer class="nwd-actions">
  ${start}<span class="nwd-spacer"></span>${end}
</footer>`
