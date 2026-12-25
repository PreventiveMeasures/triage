import { html, nothing, unsafeCSS } from 'lit'
import { openAppDialog } from './app-dialog.js'
import { ScopedDialog } from './scoped-dialog.js'
import { severityBadge } from './shared.js'
import { flowText } from '../format.js'
import { renderHighlighted } from '../render-finding.js'
import proseCSS from '../../styles/prose.css'
import quoteCSS from '../../styles/md-quote.css'
import codeTokensCSS from '../../styles/code-tokens.css'
import severityCSS from './dialog-severity.css'
import styles from './dialog-advisory-details.css'

class AdvisoryDetailsDialog extends ScopedDialog {
  static styles = [...ScopedDialog.styles, unsafeCSS(proseCSS), unsafeCSS(quoteCSS), unsafeCSS(codeTokensCSS), unsafeCSS(severityCSS), unsafeCSS(styles)]
  static properties = { heading: { attribute: false }, severity: { attribute: false }, _body: { state: true } }

  // Reuses finding code highlighting.
  track() { this._body = this._current ? renderHighlighted(flowText(this.markdown)) : nothing }

  render() {
    return html`<dialog aria-labelledby="advisory-title" @close=${this._onClose}>
      <header>
        <h3 id="advisory-title">${severityBadge(this.severity === 'unknown' ? 'unrated' : this.severity)}<span>${this.heading}</span></h3>
        <button type="button" aria-label="Close advisory details" @click=${this._onClose}>×</button>
      </header>
      <div class="advisory-description" tabindex="0">${this._body}</div>
    </dialog>`
  }
}
customElements.define('advisory-details-dialog', AdvisoryDetailsDialog)

export function openAdvisoryDetailsDialog(props) {
  return openAppDialog('advisory-details-dialog', props)
}
