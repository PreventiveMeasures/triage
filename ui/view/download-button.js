// `<download-button>`: the findings toolbar's export button, emitting
// `download-requested` (events.js). Hidden in the graph and kanban views,
// which don't read on paper.
import { nothing } from 'lit'
import { StateElement, html } from '@rray/frontend/state-element'
import { state } from '#client/index.js'
import { DOWNLOAD_ICON } from './export-icons.js'
import { emit } from './emit.js'

class DownloadButton extends StateElement {
  createRenderRoot() { return this }

  render() {
    const visible = state.reports.length > 0 && state.currentView === 'findings'
      && state.viewMode !== 'graph' && state.viewMode !== 'kanban'
    if (!visible) return nothing
    return html`<button
      type="button"
      class="toolbar-export-btn"
      aria-label="Download or print report"
      @click=${this._onClick}
    >${DOWNLOAD_ICON}</button>`
  }

  _onClick = () => { emit(this, 'download-requested') }
}

customElements.define('download-button', DownloadButton)
