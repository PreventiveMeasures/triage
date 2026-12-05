// Brotli decoder for browsers without `DecompressionStream('br')`, run in a module worker (a
// multi-MB decode freezes the tab) or else on the main thread. No DOM or fetch, and build.js
// inlines the decoder: the worker's `default-src 'none'` (server-e2e/static.ts) blocks imports in Firefox.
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
