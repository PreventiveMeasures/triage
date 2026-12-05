// Lazy loader for the bundle terminal, kept out of view.js. Its slot is rebuilt
// as tabs switch, so the `<bundle-terminal>` element, which holds the shell
// session, is cached by bundle integrity and moved into each new slot.
import { bundleFilesAsMap } from '../../common/bundle-sources.js'
import { stripCommonPathPrefix } from './format.js'

let loadPromise = null
let cached = null

export function resetBundleTerminal() { cached = null }

// A terminal focuses itself on its first render only, so the Code tab's pane,
// opening on one already used, asks for it here.
export async function focusTerminal() {
  const el = await cached?.promise.catch(() => null)
  if (el?.isConnected) el.focusInput()
}

function loadTerminal() {
  // A variable, so esbuild leaves it to the browser, which resolves it against the page URL.
  const path = './terminal.js'
  // Not pinned to a rejection: the next attach retries.
  loadPromise ??= import(path).catch((err) => {
    loadPromise = null
    throw err
  })
  return loadPromise
}

// The bundle's files as the Code tab's tree shows them: the shared build-root
// prefix stripped, a binary known by its digest alone left out, a symlink as one.
function buildSourcesFromDetails(details) {
  const raw = new Map([...bundleFilesAsMap(details)].flatMap(([path, file]) => file?.format === 'digest'
    ? typeof file.link === 'string' ? [[path, { type: 'symlink', target: file.link }]] : [] : [[path, file]]))
  if (raw.size === 0) return raw
  const keys = [...raw.keys()]
  const { stripped } = stripCommonPathPrefix(keys)
  return new Map(keys.map((key, i) => [stripped[i], raw.get(key)]))
}

export async function attachTerminal(host, details) {
  const tag = details?.integrity ?? ''
  // The element's promise cached before awaiting, so renders racing the
  // import share one element rather than each starting a session.
  if (!cached || cached.integrity !== tag || ((details?.managedId || cached.managedId) && cached.details !== details)) {
    cached = { integrity: tag, managedId: details?.managedId, details: details?.managedId ? details : null, promise: createMount(details, tag) }
  }
  try {
    const el = await cached.promise
    // A slot a later render replaced is left to the call owning the live one.
    if (host.isConnected && !host.contains(el)) host.replaceChildren(el)
    return el
  } catch (err) {
    cached = null
    const msg = err instanceof Error ? err.message : String(err)
    host.textContent = `Terminal failed to load: ${msg}`
    return null
  }
}

async function createMount(details, tag) {
  const mod = await loadTerminal()
  return mod.createTerminalElement(buildSourcesFromDetails(details), tag)
}
