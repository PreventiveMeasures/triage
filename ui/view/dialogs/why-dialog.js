import { html, nothing, svg, unsafeCSS } from 'lit'
import { styleMap } from '../style-map.js'
import { repeat } from 'lit/directives/repeat.js'
import { autorun } from '@rray/frontend/state-management'
import { AppDialog, openAppDialog } from './app-dialog.js'
import { bundleWhy, layoutWhy, traceWhy } from '../bundle-why.js'
import { pkgLabel } from '../../../common/bundle-pkg-of.js'
import { scopeLabel } from '../../../common/bundle-reasons.js'
import { WHY_CARD_HEIGHT, WHY_CARD_WIDTH, WHY_DIALOG_GUTTER } from '../why-layout.js'
import { pkgColor } from '../graph/utils.js'
import styles from './dialog-why.css'

const packageColor = node => pkgColor(node.own ? '__own__' : node.name)

// What the dialog says of a bundle's chains (bundleWhy), what imports what,
// and of a lockfile's (lockfile-why.js), what depends on what, its roots
// the project and its workspaces.
const TERMS = {
  bundle: {
    parents: 'Imported by', root: 'Bundle entry point or app source.', none: 'No importer is recorded in this scope.',
    location: () => 'App source', badge: node => node.own ? 'App' : 'Entry point', cycle: 'Circular imports', arrow: '↓ imports',
    chains: 'Package dependency chains. Arrows point from importer to dependency.',
    unrecorded: 'Some chains have no recorded app or entry point. These packages are bundled, but their origin is not captured in this scope.',
    empty: what => `Dependency metadata for this ${what} is not available in this bundle scope.`,
  },
  lockfile: {
    parents: 'Depended on by', root: 'The project or one of its workspaces.', none: 'Nothing in this lockfile depends on it.',
    location: node => node.location === '.' ? 'Project' : node.location, badge: node => node.location === '.' ? 'Project' : 'Workspace',
    cycle: 'Circular dependencies', arrow: '↓ depends on', chains: 'Package dependency chains. Arrows point from dependent to dependency.',
    unrecorded: 'Some chains reach no project or workspace of this lockfile.', empty: what => `This lockfile locks no such ${what}.`,
  },
}
const graphViewportWidth = () => Math.floor(Math.min(document.documentElement.clientWidth * .94, 80 * Number.parseFloat(getComputedStyle(document.documentElement).fontSize)))

class WhyDialog extends AppDialog {
  static styles = [...AppDialog.styles, unsafeCSS(styles)]
  static properties = { _active: { state: true }, _current: { state: true }, _hovered: { state: true }, _focused: { state: true }, _error: { state: true },
    layout: { state: true } }
  constructor() { super(); this._active = null; this._hovered = null; this._focused = null }
  _expandedCycles = new Set()

  layoutForViewport() {
    const focused = this.renderRoot?.activeElement
    this._hovered = null
    this._maxWidth = graphViewportWidth()
    this.layout = layoutWhy(this.graph, { maxWidth: this._maxWidth, expandedCycles: this._expandedCycles })
    // Keyed cards survive regrouping, but moving a focused DOM node can blur
    // it. Keep the same package focused and visible after the new placement.
    if (focused?.matches('.package, .cycle-toggle')) {
      this.updateComplete.then(() => {
        if (this._current && focused.isConnected) {
          focused.focus({ preventScroll: true })
          focused.scrollIntoView({ block: 'nearest', inline: 'nearest' })
        }
        return undefined
      })
    }
  }

  toggleCycle(id) {
    if (this._expandedCycles.has(id)) this._expandedCycles.delete(id)
    else this._expandedCycles.add(id)
    this._focused = null
    this.layoutForViewport()
  }

  get _terms() { return this.lockfile ? TERMS.lockfile : TERMS.bundle }

  // Its graph: a bundle's, or one given, or one `load` resolves to, read
  // while the dialog is open (a lockfile's), why not where it can't be.
  connectedCallback() {
    super.connectedCallback()
    this.graph ??= this.load ? null : bundleWhy(this.details, this)
    if (this.graph) this.layoutForViewport()
    else {
      this.load.then(graph => {
        this.graph = graph
        this.layoutForViewport()
        return this.updateComplete.then(() => this._observe())
      }, error => { this._error = error?.message || 'It couldn’t be read.' })
    }
    this._dispose = autorun(() => {
      this._current = this.isCurrent()
      if (!this._current) queueMicrotask(this._onClose)
    })
  }
  firstUpdated() {
    super.firstUpdated()
    this._observe()
  }
  _observe() {
    const scroller = this.renderRoot.querySelector('.graph-scroll')
    if (!scroller || this._resize) return
    // Keep the app and selected packages in view when the viewport is narrow;
    // side branches remain reachable by scrolling, with readable labels.
    this._resize = new ResizeObserver(() => {
      const maxWidth = graphViewportWidth()
      if (maxWidth !== this._maxWidth) { this.layoutForViewport(); return }
      // Expansion also resizes the scroller. Keep focused side-branch toggles
      // in view instead of undoing layoutForViewport's focus restoration.
      if (!this.renderRoot.activeElement?.matches('.package, .cycle-toggle')) scroller.scrollLeft = (this.layout.width - scroller.clientWidth) / 2
    })
    this._resize.observe(scroller)
    this._resize.observe(document.documentElement)
  }
  disconnectedCallback() { this._dispose?.(); this._resize?.disconnect(); super.disconnectedCallback() }

  renderNode({ id, x, y }, neighbors) {
    const node = this.graph.nodes.get(id)
    const parents = [...this.graph.importedBy.get(id)].map(parent => this.graph.nodes.get(parent))
    const version = `${node.version || 'Source'}${node.ecosystem && node.ecosystem !== 'npm' ? ` · ${node.ecosystem}` : ''}`
    const terms = this._terms
    const description = parents.length > 0 ? `${terms.parents} ${parents.map(parent => `${parent.name}${parent.version ? `@${parent.version}` : ''}`).join(', ')}.`
      : node.root ? terms.root : node.traceBoundary || node.excludedImporters?.size ? 'Dependency tracing stops here.' : terms.none
    return html`<div class=${`package${node.target ? ' selected' : ''}${neighbors && !neighbors.has(id) ? ' package-subdued' : ''}`} tabindex="0" role="group"
      @pointerenter=${() => { this._hovered = id }} @pointerleave=${() => { this._hovered = null }}
      @focus=${() => { this._focused = id }} @blur=${() => { this._focused = null }}
      aria-label=${`${node.ecosystem ? `${node.ecosystem}:` : ''}${node.name}${node.version ? `@${node.version}` : ''}. ${description} Location: ${id}.`}
      style=${styleMap({ left: `${x}px`, top: `${y}px`, '--package-color': packageColor(node) })}>
      <div class="package-main"><span class="name" data-tooltip=${node.name} data-tooltip-truncated>${node.name}</span>
        <span class="version" data-tooltip=${version} data-tooltip-truncated>${version}</span></div>
      <div class="package-meta"><span class="location" data-tooltip=${id} data-tooltip-truncated>${node.own ? terms.location(node) : id}</span>
        ${node.target ? html`<span class="badge selected-badge">Selected</span>` : nothing}
        ${node.root ? html`<span class="badge">${terms.badge(node)}</span>` : nothing}
      </div>
    </div>`
  }

  renderGraph() {
    const { boxes, edges, width, height } = this.layout
    const activePackage = this._hovered ?? this._focused
    const activeGroup = activePackage === null ? this._active : this.layout.componentOf.get(activePackage)
    const highlighted = traceWhy(this.layout, activeGroup)
    const neighbors = activePackage === null ? null : new Set([activePackage, ...this.graph.imports.get(activePackage), ...this.graph.importedBy.get(activePackage)])
    const hasImporter = new Set(edges.map(edge => edge.to))
    const unrecorded = boxes.filter(box => !hasImporter.has(box.id) && !box.members.some(id => {
      const node = this.graph.nodes.get(id)
      // Only cuts from outside this group explain its missing incoming chain.
      return node.root || node.traceBoundary
        || [...(node.excludedImporters ?? [])].some(parent => this.layout.componentOf.get(parent) !== box.id)
    }))
    return html`<div class="graph-scroll" tabindex="0" aria-label=${this._terms.chains}>
      <div class="graph" style=${styleMap({ width: `${width}px`, height: `${height}px`, '--package-width': `${WHY_CARD_WIDTH}px`, '--package-height': `${WHY_CARD_HEIGHT}px` })}>
        <svg class="connections" width=${width} height=${height} aria-hidden="true">
          <defs><marker id="dependency-arrow" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="6" markerHeight="6" orient="auto-start-reverse"><path d="M0,0 L10,5 L0,10z" fill="context-stroke"/></marker></defs>
          ${edges.map(edge => {
            const direct = edge.fromPackage === activePackage || edge.toPackage === activePackage
            const unrelated = highlighted && !highlighted.edges.has(edge)
              || activePackage !== null && (edge.from === activeGroup || edge.to === activeGroup) && !direct
            return svg`<path d=${edge.path} class=${unrelated ? 'dimmed' : direct ? 'traced' : ''}
              style=${styleMap({ '--connection-color': packageColor(this.graph.nodes.get(edge.fromPackage)) })} marker-end="url(#dependency-arrow)"/>`
          })}
        </svg>
        ${boxes.map(box => this.renderGroup(box, highlighted, activePackage, neighbors))}
      </div>
      ${unrecorded.length > 0 ? html`<p class="note">${this._terms.unrecorded}</p>` : nothing}
    </div>`
  }

  renderGroup(box, highlighted, activePackage, neighbors) {
    const selected = box.members.some(id => this.graph.nodes.get(id).target)
    const adjacent = neighbors && box.members.some(id => neighbors.has(id))
    return html`<div class=${`package-group${box.stacked ? ' stacked' : ''}${box.members.length > 1 ? ' cycle' : ''}${box.members.length > 8 ? ' large-cycle' : ''}${box.collapsed ? ' collapsed' : ''}${box.collapsed && selected ? ' selected-cycle' : ''}${highlighted && !highlighted.groups.has(box.id) ? ' dimmed' : ''}`}
      style=${styleMap({ left: `${box.x}px`, top: `${box.y}px`, width: `${box.width}px`, height: `${box.height}px` })}
      @pointerenter=${() => { this._active = box.id }} @pointerleave=${() => { this._active = null }}>
      ${box.collapsible ? html`<button type="button" class="cycle-label cycle-toggle" aria-expanded=${!box.collapsed} aria-controls=${`cycle-content-${box.id}`}
        @click=${() => this.toggleCycle(box.id)}>
        <span class="cycle-chevron" aria-hidden="true">${box.collapsed ? '▸' : '▾'}</span>
        <span class="cycle-summary"><span>${this._terms.cycle}</span><span class="cycle-count">${box.members.length} packages</span></span>
        ${box.collapsed && selected ? html`<span class="badge selected-badge">Selected</span>` : nothing}
      </button>` : box.members.length > 1 ? html`<div class="cycle-label">${this._terms.cycle}${box.members.length > 8 ? ` · ${box.members.length} packages` : ''}</div>` : nothing}
      <div id=${`cycle-content-${box.id}`} ?hidden=${box.collapsed}>
      ${box.internalEdges.length > 0 ? html`<svg class="connections cycle-connections" width=${box.width} height=${box.height} aria-hidden="true">
        ${box.internalEdges.map(edge => svg`<path d=${edge.path}
          class=${adjacent ? edge.from === activePackage || edge.to === activePackage ? 'traced' : 'subdued' : ''}
          style=${styleMap({ '--connection-color': packageColor(this.graph.nodes.get(edge.from)) })} marker-end="url(#dependency-arrow)"/>`)}
      </svg>` : nothing}
      ${repeat(box.packages, node => node.id, node => this.renderNode(node, adjacent ? neighbors : null))}
      </div>
    </div>`
  }

  render() {
    if (!this._current) return nothing
    const name = this.packageGroup === undefined ? this.packageKey : pkgLabel(this.packageGroup), terms = this._terms
    // One <dialog> whatever it holds: the one firstUpdated opened stays, its
    // body the chains, or a lockfile's while they are read, or why they
    // couldn't be.
    const width = this.graph ? Math.max(480, this.layout.width + WHY_DIALOG_GUTTER) : 480
    return html`<dialog aria-labelledby="why-title" aria-busy=${this.graph || this._error ? nothing : 'true'} style=${styleMap({ '--graph-dialog-width': `${width}px` })}
      @close=${this._onClose} @click=${this._onBackdrop}>
      <header><h3 id="why-title">${name}${this.version === undefined ? nothing : html`<span class="heading-version">${this.version}</span>`}</h3>
        <button type="button" aria-label="Close dependency chains" @click=${this._onClose}>×</button>
      </header>
      ${this.graph ? this.renderChains(terms) : html`${this.lockfile ? html`<div class="graph-caption"><span>${this.lockfile}</span></div>` : nothing}
        <p class="empty">${this._error ? `The lockfile couldn’t be read: ${this._error}` : 'Reading the lockfile…'}</p>`}
    </dialog>`
  }

  renderChains(terms) {
    const { nodes, targets } = this.graph
    return html`<div class="graph-caption">
        <span>${nodes.size} ${nodes.size === 1 ? 'package' : 'packages'}${targets.length > 1 ? ` · ${targets.length} installations${this.version === undefined ? '' : ' of this version'}` : ''}${this.scope ? ` · Scope: ${scopeLabel(this.scope)}` : ''}${this.lockfile ? ` · ${this.lockfile}` : ''}</span>
        <span>${terms.arrow}</span>
      </div>
      ${targets.length > 0 ? this.renderGraph() : html`<p class="empty">${terms.empty(this.version === undefined ? 'package' : 'version')}</p>`}`
  }
}
customElements.define('why-dialog', WhyDialog)

export function openWhyDialog(props) {
  return openAppDialog('why-dialog', props)
}
