import { LitElement, css, html, nothing } from 'lit'
import { live } from 'lit/directives/live.js'
import { limiter } from '../view/server-asks.js'
import { emit } from '../view/emit.js'
import { whileConnected } from '../view/while-connected.js'
import { SCAN_PAGE_STYLES } from './page-styles.js'

// Each listing is a GitHub tree read; keep the burst small.
const LISTED_TOGETHER = 4

const byPath = (a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0

// A chosen lockfile missing from the listing (moved, deleted, or cut off by
// GitHub) stays chosen until cleared, so a schedule never loses one silently.
export class ScheduleLockfiles extends LitElement {
  static properties = {
    repositories: { attribute: false }, load: { attribute: false }, value: { attribute: false }, loadingRepositories: { type: Boolean, attribute: 'loading-repositories' },
    _found: { state: true }, _query: { state: true },
  }

  static styles = [SCAN_PAGE_STYLES, css`
    .tools { display: flex; align-items: center; gap: .6rem; padding: .6rem .9rem; border-bottom: 1px solid var(--border); }
    .tools input { flex: 1; min-width: 0; height: 2rem; padding: .28rem .5rem; border: 1px solid var(--border); border-radius: var(--ui-radius, 5px); color: var(--text); background: var(--bg); font-size: .76rem; }
    .tools span { color: var(--muted); font-size: .7rem; white-space: nowrap; }
    .groups { max-height: 26rem; overflow: auto; overscroll-behavior: none; }
    .group + .group { border-top: 1px solid var(--border); }
    .group-head, .lockfile { display: grid; grid-template-columns: auto minmax(0, 1fr) auto; align-items: center; gap: .45rem; padding: .42rem .9rem; }
    .group-head { background: rgb(from var(--surface-active) r g b / .45); }
    .group-head strong { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-size: .74rem; font-weight: 600; }
    .group-head span, .tag { color: var(--muted); font-size: .64rem; font-variant-numeric: tabular-nums; white-space: nowrap; }
    .lockfile { padding-left: 1.9rem; border-top: 1px solid rgb(from var(--border) r g b / .6); }
    .lockfile:hover { background: var(--surface-active); }
    .lockfile input, .group-head input { width: .85rem; height: .85rem; margin: 0; accent-color: var(--accent); }
    .path { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: .72rem; }
    .tag.warn { color: var(--critical, #e5534b); }
    .note { margin: 0; padding: .45rem .9rem; border-top: 1px solid rgb(from var(--border) r g b / .6); color: var(--muted); font-size: .68rem; }
    .note button { margin-left: .4rem; padding: 0; border: 0; color: var(--accent); background: none; font-size: inherit; }
    .status-line { margin: 0; padding: .6rem .9rem; border-top: 1px solid var(--border); color: var(--muted); font-size: .7rem; }
    .status-line:empty { display: none; }
    .group-head label, .lockfile { cursor: default; user-select: none; -webkit-user-select: none; }
  `]

  constructor() {
    super()
    this.repositories = []
    this.load = null
    this.value = []
    this.loadingRepositories = false
    // repoId → { status: 'loading' | 'ready' | 'error', lockfiles, cut, error }
    this._found = new Map()
    this._query = ''
    this._controller = null
    whileConnected(this, () => {
      if (this.hasUpdated) this._listMissing()
      return () => {
        this._controller?.abort()
        this._controller = null
        // Aborted listings are retried on reconnect.
        this._found = new Map([...this._found].filter(([, found]) => found.status !== 'loading'))
      }
    })
  }

  updated(changed) {
    if (changed.has('load')) {
      this._controller?.abort()
      this._controller = null
      this._found = new Map()
    }
    if (changed.has('load') || changed.has('repositories')) this._listMissing()
  }

  _listMissing() {
    if (!this.load) return
    const waiting = this.repositories.filter(repo => !this._found.has(repo.id))
    if (waiting.length === 0) return
    this._controller ??= new AbortController()
    const { signal } = this._controller
    this._found = new Map([...this._found, ...waiting.map(repo => [repo.id, { status: 'loading', lockfiles: [], cut: false, error: null }])])
    const inTurn = limiter(LISTED_TOGETHER)
    for (const repo of waiting) void inTurn(() => signal.aborted ? null : this._list(repo.id, signal))
  }

  async _list(repoId, signal) {
    this._set(repoId, { status: 'loading', lockfiles: [], cut: false, error: null })
    try {
      const listed = await this.load(repoId, signal)
      if (signal.aborted) return
      this._set(repoId, { status: 'ready', lockfiles: (listed?.lockfiles ?? []).toSorted(byPath), cut: !!listed?.cut, error: null })
    } catch (err) {
      if (!signal.aborted) this._set(repoId, { status: 'error', lockfiles: [], cut: false, error: String(err?.message ?? err) })
    }
  }

  _set(repoId, found) { this._found = new Map(this._found).set(repoId, found) }

  _retry(repoId) {
    this._controller ??= new AbortController()
    void this._list(repoId, this._controller.signal)
  }

  _change(value) {
    this.value = value
    emit(this, 'targets-change', { value })
  }

  _toggle(repo, paths, on) {
    const chosen = new Set(paths)
    const rest = this.value.filter(target => target.repoId !== repo.id || !chosen.has(target.path))
    this._change(on ? [...rest, ...paths.map(path => ({ repoId: repo.id, path, fullName: repo.label }))] : rest)
  }

  render() {
    const repositories = new Map(this.repositories.map(repo => [repo.id, repo]))
    // A disconnected repository's chosen lockfiles still need a group to be cleared from.
    for (const target of this.value) if (!repositories.has(target.repoId)) repositories.set(target.repoId, { id: target.repoId, label: target.fullName ?? `Repository ${target.repoId}` })
    const query = this._query.trim().toLowerCase()
    const found = [...this._found.values()]
    const loading = found.filter(entry => entry.status === 'loading').length
    const listed = found.filter(entry => entry.status === 'ready')
    const failed = [...repositories.values()].filter(repo => this._found.get(repo.id)?.status === 'error')
    const without = listed.filter(entry => entry.lockfiles.length === 0).length
    const groups = [...repositories.values()].map(repo => this._group(repo, query)).filter(group => group != null)
    const total = listed.reduce((sum, entry) => sum + entry.lockfiles.length, 0)
    const status = [
      this.loadingRepositories ? 'Loading repositories…' : loading > 0 ? `Searching ${loading} of ${repositories.size} repositories…` : '',
      without > 0 ? `${without} ${without === 1 ? 'repository has' : 'repositories have'} no stasis.lock.json at the default branch head.` : '',
    ].filter(Boolean).join(' ')
    return html`<section class="panel lockfiles" aria-busy=${loading > 0}>
      <div class="panel-head"><h2>Lockfiles</h2><p>${this.value.length} selected${total > 0 ? ` of ${total} found` : ''}</p></div>
      <div class="tools"><input type="search" aria-label="Filter lockfiles" placeholder="Filter by repository or directory" .value=${live(this._query)} @input=${e => { this._query = e.target.value }}><span>Built at each default branch head</span></div>
      <div class="groups">${groups.length > 0 ? groups : loading === 0 && !this.loadingRepositories ? html`<p class="empty">${query ? 'No stasis.lock.json matches this filter.' : this.repositories.length === 0 ? 'No connected repositories you can read.' : 'No stasis.lock.json found. Commit one, as stasis bundle writes it, to schedule its builds.'}</p>` : nothing}</div>
      ${failed.map(repo => html`<p class="note" role="alert">Couldn’t list ${repo.label}: ${this._found.get(repo.id).error}<button type="button" @click=${() => this._retry(repo.id)}>Retry</button></p>`)}
      <p class="status-line" role="status">${status}</p>
    </section>`
  }

  _group(repo, query) {
    const found = this._found.get(repo.id)
    const listed = found?.lockfiles ?? []
    const listedPaths = new Set(listed.map(lockfile => lockfile.path))
    const chosen = new Set(this.value.filter(target => target.repoId === repo.id).map(target => target.path))
    const rows = [...listed, ...[...chosen].filter(path => !listedPaths.has(path)).map(path => ({ path, missing: true }))].toSorted(byPath)
    const matching = query && !repo.label.toLowerCase().includes(query) ? rows.filter(row => row.path.toLowerCase().includes(query)) : rows
    if (matching.length === 0) return null
    const paths = matching.map(row => row.path)
    const selected = paths.filter(path => chosen.has(path)).length
    // Unticking a missing file drops its row, and the next row reuses its box: hence `live()`.
    return html`<div class="group" role="group" aria-label=${repo.label}>
      <label class="group-head"><input type="checkbox" aria-label=${`All of ${repo.label}`} .checked=${live(selected === paths.length)} .indeterminate=${selected > 0 && selected < paths.length} @change=${e => this._toggle(repo, paths, e.target.checked)}><strong data-tooltip-truncated data-tooltip=${repo.label}>${repo.label}</strong><span>${selected} of ${paths.length}${found?.status === 'loading' ? ' · searching…' : ''}</span></label>
      ${matching.map(row => html`<label class="lockfile"><input type="checkbox" .checked=${live(chosen.has(row.path))} @change=${e => this._toggle(repo, [row.path], e.target.checked)}><span class="path" data-tooltip-truncated data-tooltip=${row.path}>${row.path}</span>${row.missing
        ? html`<span class=${`tag ${found?.status === 'ready' && !found.cut ? 'warn' : ''}`}>${found?.status === 'ready' && !found.cut ? 'Not at the default branch head' : 'Chosen'}</span>`
        : html`<span class=${`tag ${row.configured ? '' : 'warn'}`} data-tooltip=${row.configured ? 'Built from the entries its stasis.config.json lists' : 'No stasis.config.json beside it lists entries to build: each run skips it'}>${row.configured ? 'stasis.config.json' : 'No stasis.config.json'}</span>`}</label>`)}
      ${found?.cut ? html`<p class="note">GitHub listed only part of this repository. Some stasis.lock.json files may be missing.</p>` : nothing}
    </div>`
  }
}
if (!customElements.get('scan-schedule-lockfiles')) customElements.define('scan-schedule-lockfiles', ScheduleLockfiles)
