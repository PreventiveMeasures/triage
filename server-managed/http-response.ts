import type { IncomingMessage, ServerResponse } from 'node:http'
import { Buffer } from 'node:buffer'
import { pipeline } from 'node:stream/promises'
import { setImmediate } from 'node:timers/promises'
import { promisify } from 'node:util'
import { brotliCompress, createBrotliCompress, constants as zlibConstants } from 'node:zlib'
import { acceptsEncoding } from '../server-common/accept-encoding.ts'
import type { OpenedBlob } from './blob-store.ts'
import { UPLOAD_CHUNK_BYTES } from './uploads.ts'

// Keep the header ASCII while filename* carries the original UTF-8 name.
export function attachmentDisposition(filename: string): string {
  const fallback = filename.replaceAll(/[^\u0020-\u007E]|["\\%]/gu, '_')
  const encoded = encodeURIComponent(filename.toWellFormed()).replaceAll(/['()*]/gu, ch => `%${ch.codePointAt(0)!.toString(16).toUpperCase()}`)
  return `attachment; filename="${fallback}"; filename*=UTF-8''${encoded}`
}

// Writing body chunks enables the function's streamed-response path. Data is
// already materialized by the authorization/filtering layer before we get here.
export function writeResponse(res: ServerResponse, body: string | Buffer): void {
  const bytes = typeof body === 'string' ? Buffer.from(body) : body
  writeResponseParts(res, [bytes], bytes.length)
}

// Avoids copying the parts into one buffer.
export function writeResponseParts(res: ServerResponse, parts: Buffer[], length: number): void {
  if (length <= UPLOAD_CHUNK_BYTES) { res.end(parts.length === 1 ? parts[0] : Buffer.concat(parts, length)); return }
  for (const part of parts) {
    for (let offset = 0; offset < part.length; offset += 64 * 1024) res.write(part.subarray(offset, offset + 64 * 1024))
  }
  res.end()
}

export function sendJson(res: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}): void {
  res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store', ...headers })
  writeResponse(res, JSON.stringify(body))
}

// The browser's HTTP stack decompresses Brotli, so no JS dependency is needed for it.
export const BROTLI_JSON = { 'content-type': 'application/json', 'content-encoding': 'br' }

// A blob's bytes as they are stored. A failure midway cuts the response short.
export async function sendBlob(req: IncomingMessage, res: ServerResponse, { size, stream }: OpenedBlob, headers: Record<string, string>) {
  res.writeHead(200, { ...(size == null ? {} : { 'content-length': String(size) }), 'cache-control': 'private, no-store', 'x-content-type-options': 'nosniff', ...headers })
  if (req.method === 'HEAD') { stream.destroy(); res.end(); return }
  try { await pipeline(stream, res) } catch { res.destroy() }
}

export const sendEncoded = (req: IncomingMessage, res: ServerResponse, blob: OpenedBlob, headers: Record<string, string> = {}) =>
  sendBlob(req, res, blob, { ...BROTLI_JSON, ...headers })

// As sendJson, a body worth it sent Brotli-encoded where the client takes it:
// a year of the Pulse is hundreds of kilobytes of mostly digits.
const PACKED_BYTES = 8 * 1024
const packed = promisify(brotliCompress)
export async function sendPackedJson(res: ServerResponse, status: number, body: unknown): Promise<void> {
  const bytes = Buffer.from(JSON.stringify(body))
  const accepted = acceptsEncoding(String(res.req?.headers['accept-encoding'] ?? ''), 'br')
  const encoded = accepted && bytes.length >= PACKED_BYTES
    ? await packed(bytes, { params: { [zlibConstants.BROTLI_PARAM_QUALITY]: 4, [zlibConstants.BROTLI_PARAM_SIZE_HINT]: bytes.length } }) : null
  res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store', ...encoded ? { 'content-encoding': 'br' } : {} })
  writeResponse(res, encoded ?? bytes)
}

// Lines ready at once are sent together, up to this much text.
const TEXT_TOGETHER = 64 * 1024
const lineText = (line: unknown) => `${JSON.stringify(line)}\n`

// The text of each run of `lines` ready at once, that before one that fails told before it does.
async function* together(lines: AsyncIterable<unknown>): AsyncGenerator<string> {
  const from = lines[Symbol.asyncIterator]()
  const ask = () => from.next().then(result => ({ result }), (error: unknown) => ({ error }))
  let next: ReturnType<typeof ask> | undefined, text = ''
  try {
    for (;;) {
      next ??= ask()
      const ready = text === '' ? await next : text.length < TEXT_TOGETHER ? await Promise.race([next, setImmediate(null)]) : null
      if (ready && 'result' in ready && !ready.result.done) { text += lineText(ready.result.value); next = undefined; continue }
      if (text !== '') yield text
      text = ''
      if (ready && 'error' in ready) throw ready.error
      if (ready) return
    }
  } finally {
    // Not waited for: one asked of may be long to come, once its reader is gone.
    Promise.resolve(from.return?.()).catch(() => {})
  }
}

// A reader gone or no longer `allowed`, or a failing line, cuts the response
// short: only a response that ends has every line.
export async function sendLines(res: ServerResponse, lines: AsyncIterable<unknown>, allowed: () => Promise<boolean>) {
  const out = openLines(res)
  try {
    for await (const text of together(lines)) {
      if (res.destroyed || !await allowed()) { out.cut(); return }
      await out.send(text)
    }
  } catch (err) {
    console.warn('managed: a streamed response failed:', err)
    out.cut()
    return
  }
  await out.end()
}

// Brotli-encoded ndjson, each line written, or text of lines sent, flushed as it is. Both
// are false once the reader is gone; `cut` ends the response short.
export function openLines(res: ServerResponse) {
  res.writeHead(200, { 'content-type': 'application/x-ndjson', 'content-encoding': 'br', 'cache-control': 'private, no-store', 'x-content-type-options': 'nosniff' })
  const encoder = createBrotliCompress({ params: { [zlibConstants.BROTLI_PARAM_QUALITY]: 4 } })
  const sent = pipeline(encoder, res).catch(() => {})
  const closed = new Promise(resolve => { res.once('close', resolve) })
  const send = async (text: string): Promise<boolean> => {
    if (res.destroyed) return false
    encoder.write(text)
    await Promise.race([new Promise<void>(resolve => { encoder.flush(() => { resolve() }) }), closed])
    return !res.destroyed
  }
  return {
    send,
    write: (line: unknown) => send(lineText(line)),
    async end() {
      encoder.end()
      await sent
    },
    cut() { res.destroy() },
  }
}
