import { LitElement, css, html, nothing } from 'lit'
import { live } from 'lit/directives/live.js'
import { CHEVRON_DOWN } from './lit-icons.js'

// The option the arrow `key` moves to from `options[index]`: the one beside it, or in rows as
// wide as the first, the one in line on the row below or above (the last where that row is
// short). Up from the first row is -1, the search field.
function besideOption(options, index, key) {
  const top = options[0].getBoundingClientRect().top
  let columns = 1
  while (columns < options.length && Math.abs(options[columns].getBoundingClientRect().top - top) < 1) columns++
  if (columns === 1 && (key === 'ArrowLeft' || key === 'ArrowRight')) return index
  const next = index + { ArrowLeft: -1, ArrowRight: 1, ArrowUp: -columns, ArrowDown: columns }[key]
  if (next < 0) return key === 'ArrowUp' ? -1 : index
  const lastRow = Math.floor((options.length - 1) / columns)
  return next < options.length ? next : Math.floor(index / columns) < lastRow ? options.length - 1 : index
}

// The options whose `text` holds every word of `query`, in label order
// unless `sorted` is false: one section, no facets.
export function matchingChoices(options, query, { text = option => option.label, sorted = true, pinned = [] } = {}) {
  const words = query.normalize('NFKC').toLocaleLowerCase().trim().split(/\s+/u).filter(Boolean)
  const matching = options.filter(option => words.every(word => text(option).normalize('NFKC').toLocaleLowerCase().includes(word)))
  const visible = sorted ? matching.toSorted((a, b) => a.label.localeCompare(b.label, undefined, { numeric: true, sensitivity: 'base' })) : matching
  return { pinned, sections: [{ label: null, options: visible }], facets: [], showFacets: false, count: visible.length, total: options.length }
}

// Shared presentation and keyboard behavior for repository, user, and bundle pickers.
// Subclasses name what they list (`static nouns`, one and many) and provide choices
// beyond a plain search; consumers own data and selection.
export class SearchableSelector extends LitElement {
  static properties = {
    options: { attribute: false }, value: { attribute: false },
    label: { type: String }, placeholder: { type: String }, disabled: { type: Boolean },
    _query: { state: true }, _facet: { state: true }, _open: { state: true },
  }

  static styles = css`
    :host { display: block; min-width: 0; }
    /* Both the trigger and the top-layer menu must exclude the PWA drag area;
       document-level button rules cannot reach this shadow root. */
    :host, .menu { -webkit-app-region: no-drag; app-region: no-drag; }
    * { box-sizing: border-box; }
    button, input { font: inherit; color: var(--text); }
    button { cursor: default; user-select: none; }
    .trigger { display: flex; align-items: center; gap: .6rem; width: 100%; height: 2rem; padding: .28rem .5rem; border: 1px solid var(--border); border-radius: var(--ui-radius, 5px); background: var(--bg); text-align: left; font-size: .76rem; }
    .trigger:hover:not(:disabled) { border-color: var(--muted); }
    .trigger:disabled { opacity: .5; }
    :host([variant=filter]) { display: inline-block; max-width: min(20rem, 100%); }
    :host([variant=filter]) .trigger { height: 30px; min-width: 8.5rem; background: transparent; font-size: .8rem; font-weight: 500; border-radius: var(--ui-radius, 4px); }
    .name { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
    .option-copy { flex: 1; min-width: 0; display: grid; gap: .08rem; }
    .secondary { color: var(--muted); font-size: .64rem; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
    .secondary.is-warning { color: var(--warning); font-weight: 600; }
    .detail.is-noted { padding: 0 .35rem; border-radius: 3px; color: var(--accent); background: rgb(from var(--accent) r g b / .13); font-weight: 600; }
    .avatar { display: grid; place-items: center; flex: 0 0 1.5rem; width: 1.5rem; height: 1.5rem; border-radius: 50%; color: var(--accent); background: rgb(from var(--accent) r g b / .13); font-family: sans-serif; font-size: .62rem; font-weight: 600; }
    .detail, .count { flex: 0 0 auto; color: var(--muted); font-size: .66rem; font-variant-numeric: tabular-nums; white-space: nowrap; }
    svg { flex: 0 0 auto; width: .9rem; height: .9rem; color: var(--muted); }
    .menu { visibility: hidden; position: fixed; inset: auto; margin: 0; padding: 0; overflow: hidden; border: 1px solid var(--border); border-radius: var(--ui-radius, 8px); background: var(--bg); color: var(--text); box-shadow: 0 .6rem 1.6rem rgb(0 0 0 / .4); user-select: none; }
    .menu:popover-open { display: flex; flex-direction: column; }
    .menu[data-positioned] { visibility: visible; }
    .search { display: flex; align-items: center; gap: .5rem; flex: 0 0 auto; padding: .55rem .65rem; border-bottom: 1px solid var(--border); }
    input { flex: 1; min-width: 0; width: 0; padding: .15rem 0; border: 0; background: transparent; font-size: .78rem; outline: none; }
    input::placeholder { color: var(--muted); }
    .search:focus-within { box-shadow: inset 0 -2px var(--accent); }
    .body { display: flex; min-height: 0; flex: 1; }
    .facets { width: 10.5rem; flex: 0 0 auto; padding: .35rem; overflow: auto; overscroll-behavior: none; border-right: 1px solid var(--border); background: rgb(from var(--bg) r g b / .25); }
    .org { display: flex; align-items: center; gap: .4rem; width: 100%; padding: .4rem .45rem; border: 0; border-radius: var(--ui-radius, 4px); background: transparent; text-align: left; font-size: .7rem; }
    .org[aria-pressed=true] { color: var(--accent); background: rgb(from var(--accent) r g b / .1); }
    .results { flex: 1; min-width: 0; overflow: auto; overscroll-behavior: none; padding: .3rem; }
    .group + .group { margin-top: .35rem; padding-top: .35rem; border-top: 1px solid var(--border); }
    .heading { position: sticky; top: -.3rem; z-index: 1; display: flex; align-items: center; gap: .4rem; margin: 0; padding: .4rem .5rem; color: var(--muted); background: var(--bg); font-size: .68rem; font-weight: 600; }
    .heading svg { width: .8rem; height: .8rem; }
    .option { display: flex; align-items: center; gap: .65rem; width: 100%; padding: .35rem .5rem; border: 0; border-radius: var(--ui-radius, 4px); background: transparent; text-align: left; font-size: .76rem; }
    .option svg { width: .8rem; height: .8rem; opacity: 0; color: var(--accent); }
    .option[aria-selected=true] { color: var(--accent); background: rgb(from var(--accent) r g b / .1); }
    .option[aria-selected=true] svg { opacity: 1; }
    .option:disabled { opacity: .45; }
    .option:hover:not(:disabled), .org:hover { background: rgb(from var(--text) r g b / .05); }
    .pinned { padding-bottom: .25rem; margin-bottom: .25rem; border-bottom: 1px solid var(--border); }
    .empty { margin: 0; padding: 1.3rem .7rem; color: var(--muted); font-size: .76rem; }
    button:focus-visible { outline: 2px solid var(--accent); outline-offset: -2px; }
    @media (max-width: 40rem) { .facets { width: 8.5rem; } }
    @media (max-width: 28rem) { .facets { width: 7rem; } .option { gap: .35rem; } }
    /* W95 (styles/w95.css): a Windows 95 combo box — a sunken white field,
       its arrow a raised button at its end — opening a plain list framed
       in black, the option under the pointer or picked in navy. */
    :host-context(body.theme-w95) {
      & .trigger, & .trigger:hover:not(:disabled) {
        height: 23px; padding: 0 1px 0 4px; gap: 4px;
        border: 0; border-radius: 0; background: #fff;
        box-shadow: var(--w95-sunken);
        font-size: 11px; font-weight: 400;
      }
      & .trigger > svg:last-child {
        width: 16px; height: 19px; padding: 3px 2px;
        background: var(--w95-face); box-shadow: var(--w95-raised); color: #000;
      }
      & .menu { border: 1px solid #000; border-radius: 0; box-shadow: none; font-size: 11px; }
      & .search { border-bottom: 0; box-shadow: inset 0 -1px var(--w95-shadow); }
      & .search:focus-within { box-shadow: inset 0 -1px var(--w95-shadow); }
      & :is(.option, .org) { border-radius: 0; font-size: 11px; }
      & :is(.option, .org):is(:hover:not(:disabled), [aria-selected=true], [aria-pressed=true]) {
        background: var(--w95-title); color: #fff;
        & svg, & .secondary, & .detail, & .count { color: #fff; }
      }
      & .avatar { border-radius: 0; }
      & button:focus-visible { outline: 1px dotted #000; outline-offset: -2px; }
    }
    /* W95 (styles/w95.css): nothing overscrolls. */
    :host-context(body.theme-w95) * { overscroll-behavior: none; }
  `

  constructor() {
    super()
    this.options = []
    this.value = null
    this.label = this.placeholder = `Choose ${this.constructor.nouns[0]}`
    this.disabled = false
    this._query = ''
    this._facet = null
    this._open = false
    this._menuHeight = null
  }

  connectedCallback() {
    super.connectedCallback()
    // This component also ships in the lazy managed bundle. Ask the host
    // to wire its shared tooltip instance instead of bundling another one.
    this.dispatchEvent(new CustomEvent('tooltip-root-connected', { bubbles: true, composed: true }))
    this._listening = new AbortController()
    const options = { capture: true, signal: this._listening.signal }
    const place = () => this._position()
    window.addEventListener('resize', place, options)
    window.addEventListener('scroll', place, options)
    // Scroll events inside managed list panes do not cross shadow boundaries.
    for (let root = this.getRootNode(); root.host; root = root.host.getRootNode()) root.addEventListener('scroll', place, options)
  }

  disconnectedCallback() {
    super.disconnectedCallback()
    this._listening?.abort()
  }

  render() {
    const selected = this.options.find(option => option.value === this.value)
    const choices = this.choices()
    const visible = [...choices.pinned, ...choices.sections.flatMap(section => section.options)]
    const enabled = visible.filter(option => !option.disabled)
    const tabValue = enabled.find(option => option.value === this.value)?.value ?? enabled[0]?.value
    return html`<button type="button" class="trigger" popovertarget="selector-menu" aria-label=${this.label} aria-haspopup="dialog" aria-expanded=${this._open} ?disabled=${this.disabled}>
      ${selected ? this.optionIcon(selected) : nothing}<span class="name" data-tooltip-truncated data-tooltip=${selected?.label ?? nothing}>${selected?.label ?? this.placeholder}</span>${selected?.detail ? html`<span class=${selected.detailNote ? 'detail is-noted' : 'detail'} ?data-tooltip-truncated=${!selected.detailNote} data-tooltip=${selected.detailNote ?? selected.detail}>${selected.detail}</span>` : nothing}
      ${CHEVRON_DOWN}
    </button><div class="menu" id="selector-menu" popover="auto" role="dialog" aria-label=${this.label} @beforetoggle=${this._beforeToggle} @toggle=${this._toggle} @keydown=${this._keyDown}>
      <div class="search"><svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" aria-hidden="true"><circle cx="7" cy="7" r="4.5"/><path d="m10.5 10.5 3.5 3.5"/></svg>
        <input type="search" placeholder=${`${this.searchLabel}…`} aria-label=${this.searchLabel} aria-controls="selector-options" .value=${live(this._query)} @input=${event => { this._query = event.target.value }}>
        <span class="count" role="status">${choices.count}${choices.count === choices.total ? '' : ` / ${choices.total}`}</span>
      </div><div class="body">
        ${choices.showFacets ? html`<div class="facets" role="group" aria-label=${this.facetLabel}>
          <button type="button" class="org" aria-pressed=${choices.activeFacet == null} @click=${() => this._filterFacet(null)}><span class="name">${this.allFacetsLabel}</span><span class="count">${choices.total}</span></button>
          ${choices.facets.map(org => html`<button type="button" class="org" aria-pressed=${choices.activeFacet === org.value} @click=${() => this._filterFacet(org.value)}><span class="name" data-tooltip-truncated data-tooltip=${org.name}>${org.name}</span><span class="count">${org.count}</span></button>`)}
        </div>` : nothing}
        <div class="results" id="selector-options" role="listbox" aria-label=${this.optionsLabel}>
          ${choices.pinned.length > 0 ? html`<div class="pinned">${choices.pinned.map(option => this._option(option, false, tabValue))}</div>` : nothing}
          ${choices.sections.map((section, index) => html`<div class="group" role="group" aria-labelledby=${section.label ? `selector-group-${index}` : nothing}>
            ${section.label ? html`<h3 class="heading" id=${`selector-group-${index}`}>${section.organization ? html`<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.2" aria-hidden="true"><path d="M3 14V3h6v11M9 7h4v7M1 14h14M5 6h2M5 9h2M5 12h2"/></svg>` : nothing}${section.label}</h3>` : nothing}
            ${section.options.map(option => this._option(option, section.organization, tabValue))}
          </div>`)}
          ${choices.count ? nothing : html`<p class="empty">${this.options.length > 0 ? this.noMatchesLabel : this.emptyLabel}</p>`}
        </div>
      </div>
    </div>`
  }

  get changeEvent() { return `${this.constructor.nouns[0]}-change` }
  get many() { return this.constructor.nouns[1] }
  get searchLabel() { return `Search ${this.many}` }
  get optionsLabel() { return `${this.many[0].toUpperCase()}${this.many.slice(1)}` }
  get noMatchesLabel() { return `No matching ${this.many}` }
  get emptyLabel() { return `No ${this.many} available` }
  choices() { return matchingChoices(this.options, this._query) }
  // The menu's least width, wider where it lists facets beside the options.
  get menuWidth() { return 360 }
  optionIcon(option) { return option.initials ? html`<span class="avatar" aria-hidden="true">${option.initials}</span>` : nothing }
  optionTooltip(option) { return option.label }

  // An option's `secondary` line under its name is flagged where it has a
  // `secondaryWarning`, which its tooltip says.
  _option(option, grouped, tabValue) {
    const label = option.displayLabel ?? (grouped ? option.name : option.label)
    const tooltip = this.optionTooltip(option)
    return html`<button type="button" class="option" role="option" ?data-reset=${option.reset} ?disabled=${option.disabled} aria-label=${option.label} aria-selected=${option.value === this.value} tabindex=${option.value === tabValue ? 0 : -1} @click=${() => this._pick(option.value)}>
      <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" aria-hidden="true"><path d="m3 8 3 3 7-7"/></svg>${this.optionIcon(option)}<span class="option-copy"><span class="name" ?data-tooltip-truncated=${label === tooltip} data-tooltip=${tooltip}>${label}</span>${option.secondary ? html`<span class=${option.secondaryWarning ? 'secondary is-warning' : 'secondary'} ?data-tooltip-truncated=${!option.secondaryWarning} data-tooltip=${option.secondaryWarning ?? option.secondary}>${option.secondary}</span>` : nothing}</span>${option.detail ? html`<span class=${option.detailNote ? 'detail is-noted' : 'detail'} data-tooltip=${option.detailNote ?? nothing}>${option.detail}</span>` : nothing}
    </button>`
  }

  updated(changed) {
    if (this.disabled && this._open) this._close(false)
    if (changed.has('options')) this._menuHeight = null
    this._position()
    if (changed.has('_query') || changed.has('_facet')) this.renderRoot.querySelector('.results').scrollTop = 0
  }

  _beforeToggle(event) {
    this._open = event.newState === 'open'
    delete event.target.dataset.positioned
    if (this._open) { this._query = ''; this._facet = null; this._menuHeight = null }
  }

  async _toggle(event) {
    if (event.newState !== 'open') return
    await this.updateComplete
    if (!this._open || !this.isConnected) return
    this._position()
    this.renderRoot.querySelector('input').focus({ preventScroll: true })
  }

  _position() {
    const menu = this.renderRoot.querySelector('.menu')
    if (!menu?.matches(':popover-open')) return
    const rect = this.renderRoot.querySelector('.trigger').getBoundingClientRect()
    const margin = 8
    const wide = menu.querySelector('.facets') != null
    const width = Math.min(Math.max(rect.width, wide ? 560 : this.menuWidth), window.innerWidth - margin * 2)
    const below = window.innerHeight - rect.bottom - margin - 4
    const above = rect.top - margin - 4
    menu.style.width = `${width}px`
    // Keep the search field and results stable while filtering. A short list
    // still sizes to its contents; long lists scroll inside the top layer.
    this._menuHeight ??= Math.min(480, menu.querySelector('.search').offsetHeight + Math.max(
      menu.querySelector('.results').scrollHeight,
      menu.querySelector('.facets')?.scrollHeight ?? 0,
    ) + 2)
    const desired = this._menuHeight
    const upward = below < desired && above > below
    menu.style.maxHeight = `${Math.max(0, Math.min(desired, upward ? above : below))}px`
    menu.style.left = `${Math.max(margin, Math.min(rect.left, window.innerWidth - width - margin))}px`
    menu.style.top = `${Math.max(margin, upward ? rect.top - menu.offsetHeight - 4 : rect.bottom + 4)}px`
    menu.dataset.positioned = ''
  }

  _filterFacet(name) {
    this._facet = name
    this.renderRoot.querySelector('input').focus({ preventScroll: true })
  }

  _keyDown(event) {
    event.stopPropagation() // Popup keys must not navigate the underlying Findings view.
    if (event.key === 'Escape') { event.preventDefault(); this._close(); return }
    const input = this.renderRoot.querySelector('input')
    const active = this.renderRoot.activeElement
    const options = [...this.renderRoot.querySelectorAll('.option:not(:disabled)')]
    const index = options.indexOf(active)
    if (active !== input && index < 0) return
    if (event.key === 'Enter' && active === input) {
      event.preventDefault()
      // Prefer a search result to the pinned reset option.
      const first = this.renderRoot.querySelector('.option:not([data-reset]):not(:disabled)') ?? options[0]
      first?.click()
      return
    }
    let next
    if (active === input) {
      if (event.key === 'ArrowDown') next = 0
      else if (event.key === 'ArrowUp') next = -1
      else return
    } else if (event.key.startsWith('Arrow')) next = besideOption(options, index, event.key)
    else if (event.key === 'Home') next = 0
    else if (event.key === 'End') next = options.length - 1
    else if (event.key.length === 1 && event.key !== ' ' && !event.ctrlKey && !event.metaKey && !event.altKey) {
      event.preventDefault(); this._query += event.key; input.focus(); return
    } else return
    event.preventDefault()
    for (const [i, option] of options.entries()) option.tabIndex = i === next ? 0 : -1
    if (next < 0) input.focus()
    else options[next]?.focus()
  }

  _pick(value) {
    if (this.disabled || !this.options.some(option => option.value === value && !option.disabled)) return
    this._close()
    this.dispatchEvent(new CustomEvent(this.changeEvent, { detail: { value }, bubbles: true, composed: true }))
  }

  _close(focus = true) {
    this.renderRoot.querySelector('.menu').hidePopover()
    this._open = false
    if (focus) this.renderRoot.querySelector('.trigger').focus({ preventScroll: true })
  }
}
