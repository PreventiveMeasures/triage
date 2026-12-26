// `<npm-delta>`: the lines a version wanting review changes, as the server counts them, against
// `base` (of package `baseName`) or the whole package (`(empty)`). Rows near the viewport ask
// within a frame together, held for the session; a failure is asked again after RETRY_MS.
import { LitElement, html, nothing } from 'lit'
import { fetchNpmDeltas } from './client-managed.js'
import { unwatchNearViewport, watchNearViewport } from './lazy-render.js'
import { sessionKept } from './activity-reads.js'
import { changedLines } from './repository-tiles.js'
import { limiter } from './server-asks.js'
import { isNpmPackageName, isNpmPackageSpec } from '../../common/managed/npm-packages.js'
import { subscribers, whileConnected } from './while-connected.js'

const ASKED_TOGETHER = 50
// The most of its address a request's versions take, lest it be refused as too long.
const ASKED_LENGTH = 6000
const RETRY_MS = 60_000

const held = new Map()
// Asked within this frame, by key; then in requests, two at once.
const asking = new Map()
const inTurn = limiter(2)
let framed = false
// Told a delta's key as it is read.
const { tell: changed, subscribe } = subscribers()
// Forgotten as another session or role reads.
const sessionHeld = sessionKept(held, asking)

const count = value => Number.isSafeInteger(value) && value >= 0 ? value : null
const lines = told => count(told?.additions) === null || count(told?.deletions) === null ? null : { additions: told.additions, deletions: told.deletions }
const ready = (all, told) => ({ status: 'ready', until: Number.POSITIVE_INFINITY, ...all, best: lines(told.best), binary: told.binary === true })
const failed = error => ({ status: 'error', until: Date.now() + RETRY_MS, error })
// A lockfile may lock names and versions the server takes none of: it would
// refuse all those asked with one.
const askable = (name, version, base, baseName) => isNpmPackageName(name) && isNpmPackageSpec(version) && (base === '(empty)' || (isNpmPackageName(baseName) && isNpmPackageSpec(base)))
const UNASKABLE = { status: 'error', until: Number.POSITIVE_INFINITY, error: 'Packages of this name or version aren’t read here.' }

const keyOf = (name, version, base, patchHash, baseName = name) =>
  `${name}\0${version}\0${baseName === name ? '' : `${baseName}@`}${base}${patchHash ? `\0${patchHash}` : ''}`
// A version's delta, as held, else asked: 'loading', then 'ready' with
// `additions`, `deletions`, `best` and `binary`, or 'error' with its `error`.
// `patch` is `{ hash, repoId, commit, path }`.
export function npmDelta(name, version, base, patch = null, baseName = name) {
  const data = sessionHeld()
  const key = keyOf(name, version, base, patch?.hash, baseName)
  const entry = data.get(key)
  if (entry && Date.now() < entry.until) return entry
  if (!askable(name, version, base, baseName)) return UNASKABLE
  const loading = { status: 'loading', until: Number.POSITIVE_INFINITY }
  data.set(key, loading)
  const asked = baseName === name ? [name, version, base, ...patch ? [patch] : []] : [name, version, base, patch, baseName]
  asking.set(key, { asked, loading })
  if (!framed) {
    framed = true
    if (globalThis.requestAnimationFrame) requestAnimationFrame(askTogether)
    else setTimeout(askTogether, 0)
  }
  return loading
}

// Deltas told otherwise: `[name, version, base, delta]` each, or
// `[name, version, base, patchHash, baseName, delta]`; one asked meanwhile is asked no more.
export function seedNpmDeltas(deltas) {
  const data = sessionHeld()
  for (const seeded of deltas) {
    if (!Array.isArray(seeded)) continue
    const [name, version, base] = seeded
    const [patchHash, baseName] = seeded.length === 6 ? [seeded[3], seeded[4]] : [null, name]
    const all = lines(seeded.at(-1))
    const key = keyOf(name, version, base, patchHash, baseName)
    if (!all || data.get(key)?.status === 'ready') continue
    asking.delete(key)
    data.set(key, ready(all, seeded.at(-1)))
    changed(key)
  }
}

function askTogether() {
  framed = false
  const requests = []
  let length = 0, request = []
  for (const [key, ask] of asking) {
    const size = encodeURIComponent(JSON.stringify(ask.asked)).length + 3
    if (request.length === ASKED_TOGETHER || (request.length > 0 && length + size > ASKED_LENGTH)) {
      requests.push(request)
      request = []
      length = 0
    }
    request.push({ key, ...ask })
    length += size
  }
  if (request.length > 0) requests.push(request)
  asking.clear()
  for (const waiting of requests) {
    void inTurn(() => {
      // Those told meanwhile (seedNpmDeltas), or of another session, asked no more.
      const asked = waiting.filter(({ key, loading }) => held.get(key) === loading)
      return asked.length > 0 ? readOf(asked) : null
    })
  }
}
// One aborted is asked again once drawn.
function readOf(asked) {
  const left = new Map(asked.map(({ key, loading }) => [key, loading]))
  const settle = (key, entry) => {
    if (!left.has(key)) return
    if (held.get(key) === left.get(key)) {
      if (entry) held.set(key, entry)
      else held.delete(key)
    }
    left.delete(key)
    changed(key)
  }
  return fetchNpmDeltas(asked.map(ask => ask.asked), told => {
    const all = lines(told)
    settle(keyOf(told.name, told.version, told.otherVersion, told.patchHash, told.otherName ?? told.name), typeof told.message === 'string' ? failed(told.message)
      : all ? ready(all, told) : failed('The server answered with no lines.'))
  }).then(() => {
    for (const key of [...left.keys()]) settle(key, failed('The server answered with none of it.'))
    return null
  }, err => {
    for (const key of [...left.keys()]) settle(key, err?.name === 'AbortError' ? null : failed(err?.message || 'Its lines couldn’t be counted.'))
  })
}

export { reviewBase } from '../../common/managed/npm-packages.js'

const fewerToReview = ({ best, additions, deletions }) => !!best && (best.additions !== additions || best.deletions !== deletions)

// What a delta is of, its defaults filled in; `againstOf` is null for the whole package.
const deltaOf = ({ name, version, base, baseName, patch }) => ({ name, version, base: base ?? '(empty)', baseName: baseName ?? name, patch: patch ?? null })
const deltaKey = of => keyOf(of.name, of.version, of.base, of.patch?.hash, of.baseName)
const deltaRead = of => npmDelta(of.name, of.version, of.base, of.patch, of.baseName)
const againstOf = of => (of.base === '(empty)' ? null : `${of.baseName === of.name ? '' : `${of.baseName}@`}${of.base}`)

function deltaSection(entry, against) {
  if (entry.status === 'error') return html`<div class="compare-tip-head">Lines not counted</div><div>${entry.error}</div>`
  const fewer = entry.status === 'ready' && fewerToReview(entry)
  return html`<div class="compare-tip-head">Lines changed</div>
    <div class="compare-tip-rows"><span class="compare-tip-label">Against</span><span>${against ?? 'none, the whole package'}</span>
      ${fewer ? html`<span class="compare-tip-label">To review</span><span>${changedLines(entry.best)}</span>` : nothing}
      ${entry.status === 'ready' ? html`<span class="compare-tip-label">Published</span><span>${changedLines(entry)}</span>` : nothing}</div>
    ${entry.status === 'ready' ? nothing : html`<div class="compare-tip-note">Counting…</div>`}
    ${entry.binary ? html`<div class="compare-tip-note">Binary files changed too, which no line counts</div>` : nothing}`
}

// Drawn again as the delta it is `of` (null for none yet) is read, while connected.
class DeltaElement extends LitElement {
  constructor() {
    super()
    whileConnected(this, () => {
      this._watch()
      return () => { this._unwatch() }
    })
  }

  createRenderRoot() { return this }

  _watch() { this._unsubscribe = subscribe(key => { if (this.of && key === deltaKey(deltaOf(this.of))) this.requestUpdate() }) }

  _unwatch() { this._unsubscribe() }
}

// `<npm-delta-tip>`: a delta's lines in a row's own tooltip, drawn on the spot
// so the tooltip measures them, and re-placing the tooltip as they are read.
class NpmDeltaTipElement extends DeltaElement {
  static properties = { of: { attribute: false } }

  connectedCallback() {
    super.connectedCallback()
    if (this.isUpdatePending) this.performUpdate()
  }

  render() {
    if (!this.of?.name || !this.of.version) return nothing
    const of = deltaOf(this.of)
    return deltaSection(deltaRead(of), againstOf(of))
  }

  updated() { this.dispatchEvent(new Event('tooltip-content-change', { bubbles: true })) }
}

if (!customElements.get('npm-delta-tip')) customElements.define('npm-delta-tip', NpmDeltaTipElement)

// For a row's own tooltip, its <npm-delta> then `tipless`.
export const npmDeltaTip = of => html`<npm-delta-tip .of=${of}></npm-delta-tip>`

class NpmDeltaElement extends DeltaElement {
  static properties = { name: { attribute: false }, version: { attribute: false }, base: { attribute: false }, baseName: { attribute: false }, patch: { attribute: false },
    tipless: { attribute: false } }

  _near = false

  // Its own properties name it, once near the viewport.
  get of() { return this._near ? this : null }

  _watch() {
    super._watch()
    if (this._near) return
    watchNearViewport(this, near => {
      if (!near || this._near) return
      this._near = true
      unwatchNearViewport(this)
      this.requestUpdate()
    })
  }

  _unwatch() {
    super._unwatch()
    unwatchNearViewport(this)
  }

  render() {
    if (!this._near || !this.name || !this.version) return nothing
    const of = deltaOf(this)
    const entry = deltaRead(of)
    const against = againstOf(of)
    if (entry.status === 'loading') return html`<span class="npm-delta is-loading" aria-label="Counting its lines">…</span>`
    const tip = this.tipless ? null : html`<div class="compare-tip">${deltaSection(entry, against)}</div>`
    if (entry.status === 'error') return html`<span class="npm-delta is-error" data-tooltip=${tip ? entry.error : nothing} .tooltipContent=${tip}>?</span>`
    const fewer = fewerToReview(entry)
    return html`<span class="npm-delta" data-tooltip=${tip ? `Lines it adds and removes, ${against ? `against ${against}` : 'the whole package'}` : nothing} .tooltipContent=${tip}>${
      changedLines(entry.best ?? entry)}${entry.binary ? html`<span class="npm-delta-binary">, binary</span>` : nothing}${fewer ? html` <span class="npm-delta-published">(${changedLines(entry)})</span>` : nothing}</span>`
  }
}

if (!customElements.get('npm-delta')) customElements.define('npm-delta', NpmDeltaElement)
