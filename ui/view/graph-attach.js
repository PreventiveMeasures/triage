// Lazy loader keeping `<graph-layout>`, its CSS and the canvas logic out of
// the main bundle.
import { html, render as litRender } from 'lit'

let loadPromise = null
// For synchronous refreshes; null until the graph first opens.
let loaded = null

export function loadedGraphMod() { return loaded }

export function loadGraph() {
  if (loadPromise) return loadPromise
  loadPromise = (async () => {
    // A variable, so esbuild leaves the import to the browser, which
    // resolves it against the page URL.
    const path = './graph.js'
    try {
      loaded = await import(path)
      return loaded
    } catch (err) {
      // Not pinned to a rejection: the next attach retries.
      loadPromise = null
      throw err
    }
  })()
  return loadPromise
}

// The mounted host, or null where the module failed to load (said in the slot).
export async function attachGraphLayout(slot, prep, options, refreshSidebar, refreshTopPkgs) {
  try {
    const mod = await loadGraph()
    const graph = mod.buildGraphFromPrep(prep)
    litRender(html`<graph-layout .graph=${graph} .options=${options}></graph-layout>`, slot)
    const host = slot.querySelector('graph-layout')
    // The refreshes and the canvas read its shadow tree, rendered a microtask later.
    await host.updateComplete
    refreshSidebar()
    refreshTopPkgs()
    mod.attachGraph2Interaction(slot, graph, refreshSidebar, refreshTopPkgs)
    return host
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    slot.textContent = `Graph failed to load: ${msg}`
    return null
  }
}
