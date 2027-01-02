import { html } from 'lit'
import { showToast } from './toast.js'

// The file each entry is under in this build, by its path (build.js); unbuilt, its own.
let files = {}
export function nameLazyFiles(names) { files = names }

// The code of what a load fails with where the server has another build than the page's: only
// a reload gets the entry then.
const APP_UPDATED = 'app-updated'
export const isAppUpdated = err => err?.code === APP_UPDATED

// Whether the server says it has no such file, which a failed import doesn't tell from no answer.
async function isGone(file) {
  try { return (await fetch(new URL(file, import.meta.url), { method: 'HEAD', cache: 'no-store' })).status === 404 } catch { return false }
}

// A failed module stays cached for the page's life, so a retry asks under a URL of its own
// (static servers ignore the query).
async function importEntry(path, failures) {
  const file = files[path] ?? path
  try { return await import(failures ? `${file}?retry=${failures}` : file) } catch (err) {
    if (file === path || !await isGone(file)) throw err
    throw Object.assign(new Error('The app was updated. Reload the page.', { cause: err }), { code: APP_UPDATED })
  }
}

// A bundle loaded on first use; a runtime path leaves the import to the browser, beside the
// bundle. That the app was updated is said in a toast each time it is asked for, unless `quiet`:
// one a repaint asks for, or whose place says it.
export function lazyEntry(path, { quiet = false } = {}) {
  let promise = null
  let failures = 0
  const entry = {
    // The module once loaded, for callers that can't wait for it.
    module: null,
    load() {
      promise ??= importEntry(path, failures).then(module => (entry.module = module), err => {
        if (!isAppUpdated(err)) { promise = null; failures++ }
        throw err
      })
      if (!quiet) promise.catch(err => { if (isAppUpdated(err)) tellAppUpdated() })
      return promise
    },
  }
  return entry
}

// Each name read from it is a function handing `via` that name and its arguments, so
// `export const { … } = proxied(…)` stands in for a module's own functions of those names.
export const proxied = via => new Proxy({}, { get: (_, name) => (...args) => via(name, args) })

const reload = () => location.reload()
export function tellAppUpdated() {
  showToast('The app was updated.', { kind: 'warning', duration: 10_000, action: { label: 'Reload', run: reload } })
}
// The same in the place of what didn't load.
export const appUpdated = html`<div class="bundles-slide-placeholder">The app was updated. <button type="button" @click=${reload}>Reload</button></div>`

// What the slot of `name` says where its entry failed with `err`.
export const loadFailure = (name, err) => isAppUpdated(err) ? appUpdated : `${name} failed to load: ${err instanceof Error ? err.message : String(err)}`
