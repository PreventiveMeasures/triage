import { unsafeCSS } from 'lit'
import { StateElement, html } from '@rray/frontend/state-element'
import { installShadowTooltipListener } from './tooltip.js'
import { NearViewport } from './lazy-render.js'
import { groupKey } from './group.js'
import { ROW_HOST_CLASSES, findingCardClasses, findingCardInnerTemplate } from './render-finding.js'
import { revealCitedLines } from './reveal-cited.js'
import severityCSS from '../styles/severity.css'
import proseCSS from '../styles/prose.css'
import cardCSS from './finding-card.css'
import quoteCSS from '../styles/md-quote.css'
import marksCSS from './finding-marks.css'
import tabsCSS from './finding-tabs.css'
import fileIconsCSS from '../styles/file-icon.css'
import reportButtonCSS from '../styles/report-button.css'
import actionsCSS from './finding-actions.css'
import codeTokensCSS from '../styles/code-tokens.css'
import managedCommentCSS from './managed-comment.css'

const MANAGED_HOST_CLASSES = ['finding', ...ROW_HOST_CLASSES, 'multi-case']

class FindingCard extends NearViewport(StateElement) {
  static properties = {
    group: { attribute: false },
    inGroup: { type: Boolean, attribute: 'in-group', reflect: true },
    context: { type: String, reflect: true },
    // Body rendered only near the viewport; eager on single-card surfaces.
    lazy: { type: Boolean },
  }

  static styles = [unsafeCSS(severityCSS), unsafeCSS(fileIconsCSS), unsafeCSS(reportButtonCSS), unsafeCSS(marksCSS), unsafeCSS(proseCSS), unsafeCSS(cardCSS), unsafeCSS(quoteCSS), unsafeCSS(actionsCSS), unsafeCSS(tabsCSS), unsafeCSS(codeTokensCSS), unsafeCSS(managedCommentCSS)]

  constructor() {
    super()
    this.group = null
    this.inGroup = false
    this.context = null
    this.lazy = false
  }

  render() {
    if (!this.group) return html``
    // Stamped in render(), so StateElement tracks the state these read.
    this.dataset.gid = groupKey(this.group)
    if (this.lazy && !this._near) {
      // An empty shell reading no state, so changes elsewhere cost it nothing.
      this.classList.add('finding')
      return html`<div class="card card-pending" aria-busy="true"></div>`
    }
    const next = new Set(findingCardClasses(this.group))
    for (const c of MANAGED_HOST_CLASSES) this.classList.toggle(c, next.has(c))
    // Chrome on the inner `.card`: theme.css's global `* { padding: 0 }`
    // would win over the host's across the shadow boundary.
    return html`<div class="card">${findingCardInnerTemplate(this.group, { context: this.context })}</div>`
  }

  // Scroll source previews to their cited lines on every pass, as content
  // arrives in stages; but only while each sits where it was put
  // (`revealedTo`), else the reader scrolled it.
  updated() {
    // The list's headers may show only once the body is in the DOM.
    this.classList.toggle('content-ready', !!this.group && (!this.lazy || this._near))
    for (const preview of this.renderRoot.querySelectorAll('.code-preview')) {
      const ours = preview.dataset.revealedTo
      if (ours !== undefined && Math.round(preview.scrollTop) !== Number(ours)) continue
      const cited = preview.querySelectorAll('.code-preview-lineno.cited')
      if (cited.length === 0) continue
      revealCitedLines(preview, cited)
      preview.dataset.revealedTo = String(Math.round(preview.scrollTop))
    }
  }

  connectedCallback() {
    super.connectedCallback()
    // The document-level tooltip listener can't see into this root.
    installShadowTooltipListener(this.renderRoot)
    if (this.lazy) {
      // The `.flat-group` wrapper has the box while skipped. Every connect: a
      // keyed `repeat` moves a card by reinserting it, perhaps far from view.
      this._watchNear(this.closest('.flat-group') ?? this)
      return
    }
    // So StateElement registers a fresh autorun where Lit, `group`
    // unchanged, wouldn't update.
    if (this.hasUpdated) this.requestUpdate()
  }
}

customElements.define('finding-card', FindingCard)
