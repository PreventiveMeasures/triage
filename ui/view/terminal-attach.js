// Lazy loader for the bundle terminal, kept out of view.js. Its slot is rebuilt
// as tabs switch, so the `<bundle-terminal>` element, which holds the shell
// session, is cached by bundle integrity and moved into each new slot.
import { render as litRender } from 'lit'
import { bundleFilesAsMap } from '../../common/bundle-sources.js'
import { stripCommonPathPrefix } from './format.js'
import { lazyEntry, loadFailure } from './lazy-entry.js'

const terminal = lazyEntry('./terminal.js', { quiet: true })
let cached = null
// What the slot says where it didn't load: one element too, so a repaint leaves its button be.
let failure = null

export function resetBundleTerminal() { cached = null }

// A terminal focuses itself on its first render only, so the Code tab's pane,
// opening on one already used, asks for it here.
export async function focusTerminal() {
  const el = await cached?.promise.catch(() => null)
  if (el?.isConnected) el.focusInput()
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
    failure ??= document.createElement('div')
    litRender(loadFailure('Terminal', err), failure)
    if (!host.contains(failure)) host.replaceChildren(failure)
    return null
  }
}

async function createMount(details, tag) {
  const mod = await terminal.load()
  return mod.createTerminalElement(buildSourcesFromDetails(details), tag)
}
