// The npm routes' answers, which come compressed.
import { brotliDecompressSync } from 'node:zlib'
import { ask } from './_managed-server.js'

// An answer as `ask` has it, its JSON, or its lines of JSON, decompressed.
export async function askDecoded(handler, url, options) {
  const { status, headers, bytes } = await ask(handler, url, options)
  const text = () => (headers['content-encoding'] === 'br' ? brotliDecompressSync(bytes) : bytes).toString()
  return { status, headers, bytes, json: () => JSON.parse(text()), lines: () => text().split('\n').filter(Boolean).map(line => JSON.parse(line)) }
}
