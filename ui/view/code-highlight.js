// Syntax colouring for a finding description's code blocks. Prism highlights async
// while templates are sync, so answers come from a cache. On settle, both the state
// tick (observer-tracked `<finding-card>`) and render() (light-DOM surfaces) are needed.
import { state } from '#client/index.js'
import { langForTag, highlight as prismHighlight } from './prism-highlight.js'
import { render } from './render.js'

// `${lang}\0${code}` → highlighted HTML or null. Never evicted: the keys are the open
// reports' snippets, asked for again on every render.
const cache = new Map()
const pending = new Set()

// One notify per settle batch: a hundred snippets must not mean a hundred re-renders.
let notifyScheduled = false

function notifySettled() {
  if (notifyScheduled) return
  notifyScheduled = true
  // The fresh microtask also keeps render() off the await-resolution stack, where
  // it could commit before the template saw the new entry.
  queueMicrotask(() => {
    notifyScheduled = false
    state.codeBlockTick++
    render()
  })
}

// Null for plain text: an unlisted language, an empty block, or before the highlight
// settles. Prism escapes the source, so the string can go in with `appMarkup`.
export function highlightedCode(code, tag) {
  const lang = langForTag(tag)
  if (!lang || !code) return null
  const key = `${lang}\0${code}`
  if (cache.has(key)) return cache.get(key)
  if (pending.has(key)) return null
  pending.add(key)
  void (async () => {
    // Caching a failure's null keeps the block from re-arming this on every render.
    const html = await prismHighlight(code, lang)
    cache.set(key, html ?? null)
    pending.delete(key)
    notifySettled()
  })()
  return null
}
