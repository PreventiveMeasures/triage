// `<download-button>`: the findings toolbar's export button, emitting
// `download-requested` (events.js). Hidden in the graph and kanban views,
// which don't read on paper.
import { nothing } from 'lit'
import { html } from '@rray/frontend/state-element'
import { state } from '#client/index.js'
import { DOWNLOAD_ICON } from './export-icons.js'
import { ToolbarControl } from './toolbar-control.js'

class DownloadButton extends ToolbarControl {
  render() {
    const visible = state.reports.length > 0 && state.currentView === 'findings'
      && state.viewMode !== 'graph' && state.viewMode !== 'kanban'
    if (!visible) return nothing
    return html`<button
      type="button"
      class="toolbar-export-btn"
      aria-label="Download or print report"
      @click=${() => this.emit('download-requested')}
    >${DOWNLOAD_ICON}</button>`
  }
}

customElements.define('download-button', DownloadButton)
