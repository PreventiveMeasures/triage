// `<repo-chip>`: the page header's GitHub repo, editable or read-only. The
// host drives `editing` on `repo-edit-start` and clears it on `repo-commit`
// (Enter / blur) or `repo-cancel` (Escape, with the pre-edit `detail.url`).
import { LitElement, html, nothing, unsafeCSS } from 'lit'
import { live } from 'lit/directives/live.js'
import chipCSS from './repo-chip.css'
import { prettyRepoLabel } from './format.js'
import { GITHUB_ICON } from './lit-icons.js'

const PENCIL_ICON = html`<svg viewBox="0 0 16 16" width="11" height="11" fill="currentColor" aria-hidden="true"><path d="M11.013 1.427a1.75 1.75 0 0 1 2.474 0l1.086 1.086a1.75 1.75 0 0 1 0 2.474l-8.61 8.61c-.21.21-.47.364-.756.445l-3.251.93a.75.75 0 0 1-.927-.928l.929-3.25c.082-.286.235-.547.445-.758l8.61-8.61z"/></svg>`

class RepoChip extends LitElement {
  static properties = {
    url:      { type: String },
    editable: { type: Boolean, reflect: true },
    editing:  { type: Boolean, reflect: true },
    _copied:  { state: true },
  }

  static styles = unsafeCSS(chipCSS)

  constructor() {
    super()
    this.url = ''
    this.editable = false
    this.editing = false
    this._copied = false
    // The value the input opened with (`_onFocus`), which Escape restores.
    this._opener = ''
  }

  render() {
    const hasUrl = !!this.url
    const label = hasUrl ? prettyRepoLabel(this.url) : 'Set repo'
    if (this.editable && this.editing) {
      // An inert ghost chip holds the host's size, so the h1 row doesn't
      // reflow as the input opens absolutely positioned over it.
      return html`<span class=${hasUrl ? 'chip' : 'chip empty'} aria-hidden="true" inert>
        ${GITHUB_ICON}
        <span class="label">${label}</span>
        <button type="button" class="edit-btn">${PENCIL_ICON}</button>
      </span>
      <input
        type="text"
        .value=${live(this.url)}
        placeholder="user/repo or https://github.com/user/repo"
        @input=${this._onInput}
        @focus=${this._onFocus}
        @keydown=${this._onKeydown}
        @blur=${this._onBlur}>`
    }
    if (this.editable) {
      // Empty, the whole pill opens the input (`Set repo` IS the
      // affordance); with a URL only the pencil does, the slug copying.
      const cls = hasUrl ? (this._copied ? 'chip copied' : 'chip') : 'chip empty'
      return html`<span class=${cls} @click=${hasUrl ? null : this._onEdit}>
        ${GITHUB_ICON}
        ${hasUrl ? this._slugLabel(label) : html`<span class="label">${label}</span>`}
        <button
          type="button"
          class="edit-btn"
          aria-label="Edit repo URL"
          @click=${this._onEdit}
        >${PENCIL_ICON}</button>
      </span>`
    }
    if (!hasUrl) return nothing
    return html`<span class=${this._copied ? 'chip readonly copied' : 'chip readonly'}>
        ${GITHUB_ICON}
        ${this._slugLabel(label)}
      </span>`
  }

  // The click-to-copy slug; the "Copied" overlay rides on `.chip.copied`.
  _slugLabel(text) {
    return html`<span
      class="label"
      @click=${this._onCopyLabel}
    >${text}</span>`
  }

  // Focused here, as autofocus only fires on the page's first load;
  // `select()` primes "type to replace".
  updated(changed) {
    if (!changed.has('editing') || !this.editing) return
    const input = this.renderRoot.querySelector('input')
    input?.focus()
    input?.select()
  }

  // Stopping the bubble keeps the pencil's click off the chip's handler.
  _onEdit = (e) => {
    e?.stopPropagation()
    this._emit('repo-edit-start')
  }

  // A silent no-op without clipboard access (an insecure context).
  _onCopyLabel = (e) => {
    e?.stopPropagation()
    const text = prettyRepoLabel(this.url)
    if (!text) return
    try {
      navigator.clipboard.writeText(text).then(() => {
        this._copied = true
        setTimeout(() => { this._copied = false }, 1000)
        return null
      }).catch(() => {})
    } catch {}
  }

  _onFocus = (e) => { this._opener = e.target.value }

  _onInput = (e) => {
    this.url = e.target.value
    this._emit('repo-input', { url: this.url })
  }

  _onKeydown = (e) => {
    if (e.key === 'Enter') {
      e.preventDefault()
      this._emit('repo-commit', { url: this.url })
    } else if (e.key === 'Escape') {
      e.preventDefault()
      this.url = this._opener
      this._emit('repo-cancel', { url: this._opener })
    }
  }

  // Not after a keydown already committed or cancelled.
  _onBlur = () => {
    if (this.editing) this._emit('repo-commit', { url: this.url })
  }

  _emit(name, detail) {
    this.dispatchEvent(new CustomEvent(name, { detail, bubbles: true, composed: true }))
  }
}

customElements.define('repo-chip', RepoChip)
