import { LitElement, html, unsafeCSS } from 'lit'
import { repeat } from 'lit/directives/repeat.js'
import { groupKey } from './group.js'
import './finding-row.js'
import tableCSS from './finding-table.css'

class FindingTable extends LitElement {
  static properties = {
    items: { attribute: false },
    selectedGid: { attribute: false },
  }

  static styles = unsafeCSS(tableCSS)

  constructor() {
    super()
    this.items = []
    this.selectedGid = null
  }

  // Keyed by gid, so a re-sort or filter moves rows instead of handing each
  // a neighbour's group, and an unchanged row skips re-rendering.
  render() {
    return html`${repeat(
      this.items ?? [],
      (g) => groupKey(g),
      (g) => html`<finding-row
        tabindex="0"
        .group=${g}
        ?selected=${groupKey(g) === this.selectedGid}
      ></finding-row>`,
    )}`
  }
}

customElements.define('finding-table', FindingTable)
