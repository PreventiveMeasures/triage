import { LitElement, html, nothing } from 'lit'
import { managedAppState } from './state.js'
import { adminIcon, adminNavigation } from './navigation.js'
import { pickFiles } from './file-uploads.js'
import { emit } from '../view/emit.js'
import { installPageTooltips } from '../view/tooltip.js'

// A page's reactive state, starting as `initial`, or as what it returns.
export const initially = initial => ({ state: true, initial })

// The host passes its session across the lazy-bundle boundary rather than each
// page probing for it. A page names what it loads as `static collection = [key,
// label, fetch]`, each result shown by `_show`; one that loads otherwise overrides `_load`.
export class ManagedPage extends LitElement {
  static properties = { session: { attribute: false, initial: null }, allowShare: { attribute: false, initial: false },
    _loading: initially(false), _data: initially(null), _error: initially(null) }

  // Each property, a subclass's too, starts as its `initial`, where it names one.
  constructor() {
    super()
    this.appState = managedAppState
    this._loadRequest = null
    for (const [name, { initial }] of this.constructor.elementProperties) {
      if (initial !== undefined) this[name] = typeof initial === 'function' ? initial() : initial
    }
  }

  get _role() { return this.session?.role ?? null }
  get _csrf() { return this.session?.csrfToken ?? null }
  get _me() { return this.session?.id ?? null }

  connectedCallback() {
    super.connectedCallback()
    void this._load()
  }

  firstUpdated() { installPageTooltips(this.renderRoot) }

  disconnectedCallback() {
    this._loadRequest?.abort()
    super.disconnectedCallback()
  }

  async _load({ preserveError = false } = {}) {
    const { collection } = this.constructor
    if (!collection) return
    if (!preserveError) this._error = null
    const [key, label, load] = collection
    await this._loadCollection(key, label, load, data => this._show(data))
  }

  _show(data) { this._data = data }

  // Keep the last successful result while refreshing. Late responses from an
  // older load or an unmounted page must never replace newer content.
  async _loadCollection(key, label, load, apply) {
    this._loading = true
    // Background errors use the host toast; only a first-load failure needs
    // an inline empty/error state. Keep existing content and layout intact.
    await this._read('_loadRequest', key, label, load, { apply, settled: () => { this._loading = false },
      failed: err => { if (this.appState.read(key) === undefined) this._error = String(err?.message ?? err) } })
  }

  // `load`'s answers as `key` into `apply`, under the request held as `slot`
  // until the next aborts and replaces it: then `answered`, or `failed` with
  // its error, unless aborted; and `settled`, unless replaced.
  async _read(slot, key, label, load, { apply, answered, failed, settled }) {
    this[slot]?.abort()
    const request = this[slot] = new AbortController()
    try {
      await this.appState.load(key, label, load, { signal: request.signal, apply })
      if (!request.signal.aborted) answered?.()
    } catch (err) {
      if (!request.signal.aborted && err?.name !== 'AbortError') failed(err)
    } finally {
      if (this[slot] === request) settled()
    }
  }

  // `work` with `slot` set to `busy` meanwhile; nothing where it is set already.
  async _whileBusy(slot, busy, work) {
    const idle = this[slot]
    if (idle) return
    this[slot] = busy
    try { await work() } finally { this[slot] = idle }
  }

  _nav() { return adminNavigation(this.constructor.view, this._role, this.allowShare) }

  _emit(type, detail) { emit(this, type, detail) }

  // A list `render`ed once `loaded`; placeholder rows until then, none after a failed first load.
  _list(loaded, label, render) {
    return html`<div class="manage-list" aria-busy=${this._loading}>${loaded == null ? (this._error ? nothing : loadingRows(label)) : render()}</div>`
  }
}

const DRAG_EVENTS = ['dragenter', 'dragover', 'dragleave', 'drop']

// Files dropped anywhere on a page are uploaded (`host._upload`) while it
// `accepts` them; `active` while a drag carrying them is over it. Drags
// carrying none (text, a link) are ignored.
export class FileDrop {
  constructor(host, accepts = () => true) {
    this.host = host
    this.accepts = accepts
    this.active = false
    host.addController(this)
  }

  hostConnected() {
    this.depth = 0
    for (const type of DRAG_EVENTS) this.host.addEventListener(type, this)
  }

  hostDisconnected() {
    for (const type of DRAG_EVENTS) this.host.removeEventListener(type, this)
  }

  // Enters and leaves are counted (`depth`), so moving over child nodes doesn't flicker the overlay.
  handleEvent(event) {
    const { type, dataTransfer } = event
    if (!Array.from(dataTransfer?.types ?? []).includes('Files')) return
    if (type !== 'dragleave') event.preventDefault() // of a dragover, marks the page a drop target
    if (type === 'dragover') return
    if (type === 'drop') event.stopPropagation() // the page owns the drop: the app's global handler must not see it too
    this.depth = type === 'dragenter' ? this.depth + 1 : type === 'drop' ? 0 : Math.max(0, this.depth - 1)
    if (type === 'dragleave' && this.depth > 0) return
    this.active = this.accepts() && type === 'dragenter'
    this.host.requestUpdate()
    if (type === 'drop' && this.accepts()) void this.host._upload([...dataTransfer.files])
  }

  overlay(text) { return this.active ? html`<div class="dropzone">${text}</div>` : nothing }

  // A drop card's contents: what it takes, and a button browsing for files.
  card(title, copy, disabled, busy = 'Uploading…') {
    return html`<span class="drop-icon" aria-hidden="true">${adminIcon('upload')}</span><span class="drop-copy"><strong>${title}</strong><span>${copy}</span></span><button type="button" class="drop-browse" ?disabled=${disabled} @click=${() => pickFiles(files => void this.host._upload(files))}>${this.host._busy ? busy : 'Browse files'}</button>`
  }
}

export function loadingRows(label) {
  return html`<div class="loading-rows" role="status"><span class="sr-only">${label}</span>
    <div class="rows" aria-hidden="true">${[0, 1, 2, 3].map(() => html`<div class="loading-row"><span></span><span></span></div>`)}</div>
  </div>`
}

export const errorMessage = text => text ? html`<p class="msg error" role="alert">${text}</p>` : nothing
export const emptyState = (title, text) => html`<div class="empty"><strong>${title}</strong><p>${text}</p></div>`
