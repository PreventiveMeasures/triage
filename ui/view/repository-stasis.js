// A team repository row's Stasis mark, where the default branch holds a stasis.config.json within
// its paths or their parents. Read after the row's commit, as the sparkline is.
import { LitElement, html, nothing } from 'lit'
import { fetchRepositoryStasisConfigs } from './client-managed.js'
import { heldRead, onRowReads } from './repository-row-reads.js'

const STASIS_CONFIGS = { name: 'stasis', fetch: fetchRepositoryStasisConfigs, valueOf: answer => answer.configs ?? null, seed: configs => configs, later: true }
const LISTED = 3

// Undefined till every path is told.
export function stasisConfigs(repoId, paths, told = {}) {
  const read = (paths.length > 0 ? paths : ['']).map(path => heldRead(STASIS_CONFIGS, repoId, path, told))
  return read.includes(undefined) ? undefined : [...new Set(read.flatMap(configs => configs ?? []))].toSorted()
}

export function stasisTip(configs) {
  const more = configs.length - LISTED
  return `Stasis: ${configs.slice(0, LISTED).join(', ')}${more > 0 ? ` and ${more} more` : ''}`
}

class RepositoryStasisElement extends LitElement {
  static properties = { repoId: { attribute: false }, paths: { attribute: false }, told: { attribute: false } }

  createRenderRoot() { return this }

  constructor() {
    super()
    this.paths = []
    this.told = {}
  }

  connectedCallback() {
    super.connectedCallback()
    this._unlisten = onRowReads(() => this.requestUpdate())
  }

  disconnectedCallback() {
    super.disconnectedCallback()
    this._unlisten?.()
  }

  render() {
    if (!Number.isSafeInteger(this.repoId)) return nothing
    const configs = stasisConfigs(this.repoId, this.paths ?? [], this.told ?? {})
    return configs?.length ? html`<span class="workspace-content-stasis" data-tooltip=${stasisTip(configs)}><img src="./stasis.svg" alt="Stasis"></span>` : nothing
  }
}

if (!customElements.get('repository-stasis')) customElements.define('repository-stasis', RepositoryStasisElement)
