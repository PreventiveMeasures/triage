// One table row; the host IS the row. Its content is built only near the
// viewport: thousands of rows built up front made a mode switch take seconds.
import { unsafeCSS } from 'lit'
import { StateElement, html } from '@rray/frontend/state-element'
import { installShadowTooltipListener } from './tooltip.js'
import { NearViewport } from './lazy-render.js'
import { groupKey } from './group.js'
import { ROW_HOST_CLASSES, tableRowClasses, tableRowInnerTemplate } from './render-finding.js'
import severityCSS from '../styles/severity.css'
import rowCSS from './finding-row.css'
import marksCSS from './finding-marks.css'
import tabsCSS from './finding-tabs.css'
import fileIconsCSS from '../styles/file-icon.css'
import reportButtonCSS from '../styles/report-button.css'
import actionsCSS from './finding-actions.css'

// Every class this component may set, so a toggle removes stale ones.
const MANAGED_HOST_CLASSES = [...ROW_HOST_CLASSES, 'selected']

class FindingRow extends NearViewport(StateElement) {
  static properties = {
    group: { attribute: false },
    selected: { type: Boolean },
  }

  static styles = [unsafeCSS(severityCSS), unsafeCSS(fileIconsCSS), unsafeCSS(reportButtonCSS), unsafeCSS(marksCSS), unsafeCSS(rowCSS), unsafeCSS(actionsCSS), unsafeCSS(tabsCSS)]

  lazy = true

  constructor() {
    super()
    this.group = null
    this.selected = false
  }

  render() {
    if (!this.group) return html``
    // Host stamping inside render(), so StateElement tracks its state reads
    // (a triage view switch must update the `.triage-*` class).
    this.dataset.gid = groupKey(this.group)
    if (!this._near) {
      // The shell keeps the selection outline (a deep link can select an
      // unbuilt row), not the group's classes: reading its triage would
      // subscribe every unbuilt row.
      this.classList.toggle('selected', this.selected)
      return html`<div class="row row-pending" aria-busy="true"></div>`
    }
    const next = new Set(tableRowClasses(this.group))
    if (this.selected) next.add('selected')
    for (const c of MANAGED_HOST_CLASSES) this.classList.toggle(c, next.has(c))
    // The chrome is on the inner `.row`: theme.css's global `* { padding: 0 }`
    // would win over the host's across the shadow boundary.
    return html`<div class="row">${tableRowInnerTemplate(this.group)}</div>`
  }

  connectedCallback() {
    super.connectedCallback()
    // The document-level tooltip listener can't see into this root.
    installShadowTooltipListener(this.renderRoot)
    this.addEventListener('click', this._onClick)
    // Every connect: a re-sort or view-mode switch re-inserts rows, perhaps
    // far from view.
    this._watchNear(this)
  }

  disconnectedCallback() {
    this.removeEventListener('click', this._onClick)
    super.disconnectedCallback()
  }

  _onClick = (e) => {
    if (e.composedPath().some((el) => el?.matches?.('a, button, label'))) return
    if (!this.dataset.gid) return
    this.dispatchEvent(new CustomEvent('row-select', { detail: { gid: this.dataset.gid }, bubbles: true, composed: true }))
  }
}

customElements.define('finding-row', FindingRow)
