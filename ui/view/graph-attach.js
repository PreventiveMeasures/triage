// Lazy loader keeping `<graph-layout>`, its CSS and the canvas logic out of
// the main bundle.
import { html, render as litRender } from 'lit'
import { lazyEntry, loadFailure } from './lazy-entry.js'

const entry = lazyEntry('./graph.js', { quiet: true })

export const loadGraph = entry.load
// For refreshing the open graph's panels in place, so the canvas and its hover
// survive a click; null until the graph first opens.
export const loadedGraphMod = () => entry.module

// The mounted host, or null where the module failed to load (said in the slot).
export async function attachGraphLayout(slot, prep, options) {
  try {
    const mod = await loadGraph()
    const graph = mod.buildGraphFromPrep(prep)
    litRender(html`<graph-layout .graph=${graph} .options=${options}></graph-layout>`, slot)
    const host = slot.querySelector('graph-layout')
    // The refreshes and the canvas read its shadow tree, rendered a microtask later.
    await host.updateComplete
    const refreshSidebar = () => mod.refreshSidebar(host)
    const refreshTopPkgs = () => mod.refreshTopPkgs(host)
    refreshSidebar()
    refreshTopPkgs()
    mod.attachGraph2Interaction(slot, graph, refreshSidebar, refreshTopPkgs)
    return host
  } catch (err) {
    litRender(loadFailure('Graph', err), slot)
    return null
  }
}
