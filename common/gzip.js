// `deflate` is intentionally not covered here: `triage.js` uses it for its own
// at-rest blob, which must stay distinct from gzip-magic sniffing.

import { decodeUtf8, encodeUtf8 } from './utf8.js'

export async function gzipBytes(bytes) {
  const stream = new Blob([bytes]).stream().pipeThrough(new CompressionStream('gzip'))
  return new Uint8Array(await new Response(stream).arrayBuffer())
}

// `maxBytes` caps the decompressed size: gzip expands up to ~1032:1, so a
// small hostile payload could OOM the process before any validation runs.
export async function gunzipBytes(bytes, { maxBytes } = {}) {
  const stream = new Blob([bytes]).stream().pipeThrough(new DecompressionStream('gzip'))
  if (maxBytes == null) return new Uint8Array(await new Response(stream).arrayBuffer())
  const reader = stream.getReader()
  const chunks = []
  let total = 0
  for (;;) {
    const { value, done } = await reader.read()
    if (done) break
    total += value.length
    if (total > maxBytes) {
      // Cancel so the DecompressionStream stops inflating the rest.
      try { await reader.cancel() } catch {}
      throw new RangeError(`gunzipBytes: decompressed size exceeds ${maxBytes}-byte cap`)
    }
    chunks.push(value)
  }
  const out = new Uint8Array(total)
  let offset = 0
  for (const chunk of chunks) {
    out.set(chunk, offset)
    offset += chunk.length
  }
  return out
}

export async function gzipText(text) {
  return await gzipBytes(encodeUtf8(text))
}

export async function gunzipToText(bytes) {
  return decodeUtf8(await gunzipBytes(bytes))
}
