// Multi-line comment editor for a finding, fronting .mark-comment, with the
// finding annotated shown above it.
import { html, nothing, unsafeCSS } from 'lit'
import { actions, button } from './actions.js'
import { openAppDialog } from './app-dialog.js'
import severityCSS from './dialog-severity.css'
import findingCSS from './dialog-finding.css'
import commentCSS from './dialog-comment.css'
import { FieldDialog, findingContext } from './shared.js'

class CommentDialog extends FieldDialog {
  static styles = [...FieldDialog.styles, unsafeCSS(severityCSS), unsafeCSS(findingCSS), unsafeCSS(commentCSS)]

  // Caret at the end, so a returning writer keeps typing.
  focusInitial() {
    const ta = this.renderRoot.querySelector('textarea')
    if (!ta) return
    ta.focus()
    try { ta.setSelectionRange(ta.value.length, ta.value.length) } catch {}
  }

  // An unchanged value resolves null, as a cancel does.
  _onSave = () => {
    const trimmed = this._value.trim()
    this._finish(trimmed === this.initial.trim() ? null : trimmed)
  }

  // Ctrl/Cmd+Enter saves, as most multi-line comment fields do.
  _onKeydown = (e) => {
    if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
      e.preventDefault()
      this._onSave()
    }
  }

  render() {
    const hasInitial = this.initial.length > 0
    return html`<dialog @close=${this._onClose}>
      <header>
        <h3>${hasInitial ? 'Edit comment' : 'Add comment'}</h3>
        ${findingContext(this.finding ?? {})}
      </header>
      <textarea
        class="dlg-field"
        rows="6"
        placeholder="Write your notes here. Markdown is not rendered. Ctrl/⌘+Enter to save, Esc to cancel."
        .value=${this._value}
        @input=${this._onInput}
        @keydown=${this._onKeydown}
      ></textarea>
      ${actions(html`${button('Cancel', this._onCancel)}${button('Save', this._onSave, { kind: 'primary' })}`,
        hasInitial ? button('Clear', () => this._finish(''), { kind: 'danger' }) : nothing)}
    </dialog>`
  }
}

customElements.define('comment-dialog', CommentDialog)

// Resolves the trimmed new text ('' on Clear), or null on cancel or an
// unchanged save. `finding` gives the context, `initial` the current comment.
export function openCommentDialog({ initial = '', finding = null } = {}) {
  return openAppDialog('comment-dialog', { initial: initial ?? '', finding })
}
