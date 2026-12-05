// Brotli decoder (~200KB) for browsers without `DecompressionStream('br')`,
// its own esbuild entry, run in a module worker (decoding a multi-MB bundle
// freezes the tab for seconds) or, where none can run, on the main thread.
//
// No DOM or fetch here: the worker's response carries `default-src 'none'`
// (server-e2e/static.ts), which Firefox applies to its static imports too, so
// build.js bundles this file alone, decoder inline, and fails on any import.
import decompress from 'brotli/decompress'

export function brotliDecompress(bytes) {
  return decompress(bytes)
}

// In a worker only: `{ id, bytes }` in; `{ id, bytes }` (its buffer
// transferred) or `{ id, error }` out.
if (globalThis.WorkerGlobalScope !== undefined && globalThis instanceof globalThis.WorkerGlobalScope) {
  globalThis.addEventListener('message', (event) => {
    const { id, bytes } = event.data ?? {}
    try {
      const decoded = brotliDecompress(bytes)
      // A worker's second argument is the transfer list, not a targetOrigin.
      // eslint-disable-next-line unicorn/require-post-message-target-origin
      globalThis.postMessage({ id, bytes: decoded }, [decoded.buffer])
    } catch (err) {
      // eslint-disable-next-line unicorn/require-post-message-target-origin
      globalThis.postMessage({ id, error: err?.message ?? String(err) })
    }
  })
}
