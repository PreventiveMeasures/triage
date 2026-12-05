// Static-file plane for the UI bundle `build.js build` writes to `out/`.
// Files are read once at boot into a map keyed by basename; the request URL
// is only ever a map key, never joined with a filesystem path, so there is no
// path-traversal surface (`..`, encoded slashes etc. just miss and 404).
//
// Text entries get pre-computed brotli + gzip, chosen per Accept-Encoding
// (with `Vary`). One ETag (SHA-256 of the identity bytes) serves every
// encoding, since `Vary` keeps cache buckets per encoding. HTML
// `<link rel="(module)preload">` tags are lifted into a `Link` header (so
// sub-resource fetches start a round-trip earlier) and stripped from the
// served body, which is what the ETag and compression cover.

import type { IncomingMessage as HttpRequest, ServerResponse } from 'node:http'
import { Buffer } from 'node:buffer'
import { readFileSync, readdirSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { brotliCompressSync, gzipSync, constants as zlibConstants } from 'node:zlib'
import { extname, join } from 'node:path'
import { scanServerHtml } from '../server-common/scan-config.ts'

// Extensions the bundle emits; anything else is served as
// `application/octet-stream`.
const CONTENT_TYPE: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.webmanifest': 'application/manifest+json',
}
// Text types only: already-compressed binaries (PNG, WOFF2) gain nothing.
const COMPRESSIBLE = new Set(['.html', '.css', '.js', '.svg', '.webmanifest'])

// `nosniff` stops a browser sniffing the octet-stream fallback or an SVG
// into something script-executable. COOP severs `window.opener` from
// cross-origin popups; COEP `require-corp` is safe only because the bundle is
// fully same-origin (switch to `credentialless` if that changes). No CSP
// here: HTML pages carry their own `<meta>` policy (see StaticEntry.csp).
const SECURITY_HEADERS = {
  'x-content-type-options': 'nosniff',
  'referrer-policy': 'no-referrer',
  'cross-origin-resource-policy': 'same-origin',
  'cross-origin-opener-policy': 'same-origin',
  'cross-origin-embedder-policy': 'require-corp',
} as const

type StaticEntry = {
  type: string
  etag: string
  identity: Buffer
  gzip: Buffer | null
  br: Buffer | null
  link: string | null
  csp: string | null
}

export type StaticHandler = (req: HttpRequest, res: ServerResponse) => boolean

// The handler returns false when the request isn't a static-file GET/HEAD,
// so the caller falls through to its next route.
type StaticOptions = { transformIndex?: (html: string) => string, indexOnly?: boolean }

export function loadStatic(staticDir: string, deepviewScanServer: string | null = null, options: StaticOptions = {}): StaticHandler {
  const files = readStaticFiles(staticDir, deepviewScanServer, options)
  return function handleStatic(req: HttpRequest, res: ServerResponse): boolean {
    if (req.method !== 'GET' && req.method !== 'HEAD') return false
    if (typeof req.url !== 'string') return false
    const path = req.url.split('?', 1)[0]!
    // Absolute-form URIs (`http://…`) don't start with `/` and miss.
    const name = path === '/' ? 'index.html' : path.startsWith('/') ? path.slice(1) : null
    const entry = name == null ? undefined : files.get(name)
    if (!entry) return false
    const ifNoneMatch = req.headers['if-none-match']
    const { body, encoding } = pickEncoding(req.headers['accept-encoding'], entry)
    // A 304 repeats the variant headers of the equivalent 200 (RFC 9111
    // §4.3.4) so a strict shared cache freshens the right variant.
    const variantHeaders: Record<string, string> = { 'etag': entry.etag, 'cache-control': 'no-cache', 'vary': 'accept-encoding' }
    if (encoding != null) variantHeaders['content-encoding'] = encoding
    if (entry.link != null) variantHeaders['link'] = entry.link
    if (entry.csp != null) variantHeaders['content-security-policy'] = entry.csp
    if (typeof ifNoneMatch === 'string' && matchesETag(ifNoneMatch, entry.etag)) {
      res.writeHead(304, { ...SECURITY_HEADERS, ...variantHeaders })
      res.end()
      return true
    }
    res.writeHead(200, {
      ...SECURITY_HEADERS,
      'content-type': entry.type,
      'content-length': body.byteLength,
      ...variantHeaders,
    })
    // Node doesn't drop a HEAD body for us.
    if (req.method === 'HEAD') res.end()
    else res.end(body)
    return true
  }
}

function readStaticFiles(staticDir: string, deepviewScanServer: string | null, options: StaticOptions): ReadonlyMap<string, StaticEntry> {
  const files = new Map<string, StaticEntry>()
  let entries
  try { entries = readdirSync(staticDir, { withFileTypes: true }) } catch (err) {
    // Pre-build: the API/WS planes still work, just no UI.
    if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') {
      console.warn(`static: ${staticDir} missing — UI not served (run \`node --run build\`)`)
      return files
    }
    throw err
  }
  for (const entry of entries) {
    // Exclude subdirectories, symlinks and non-file entries.
    if (!entry.isFile() || (options.indexOnly && entry.name !== 'index.html')) continue
    files.set(entry.name, buildEntry(staticDir, entry.name, deepviewScanServer, options.transformIndex))
  }
  return files
}

function buildEntry(staticDir: string, name: string, deepviewScanServer: string | null, transformIndex: (html: string) => string = html => html): StaticEntry {
  const ext = extname(name)
  const source = readFileSync(join(staticDir, name))
  const raw = name === 'index.html' ? Buffer.from(transformIndex(scanServerHtml(source.toString('utf8'), deepviewScanServer))) : source
  const type = CONTENT_TYPE[ext] ?? 'application/octet-stream'
  let identity = raw
  let link: string | null = null
  if (ext === '.html') {
    const extracted = extractPreloadLinks(raw.toString('utf8'))
    link = extracted.link
    if (link != null) identity = Buffer.from(extracted.html, 'utf8')
  }
  const etag = `"${createHash('sha256').update(identity).digest('hex').slice(0, 32)}"`
  const isCompressible = COMPRESSIBLE.has(ext)
  // Quality 9 bounds boot-time work, including on serverless cold starts.
  const br = isCompressible ? brotliCompressSync(identity, {
    params: {
      [zlibConstants.BROTLI_PARAM_QUALITY]: 9,
      [zlibConstants.BROTLI_PARAM_MODE]: zlibConstants.BROTLI_MODE_TEXT,
    },
  }) : null
  const gzip = isCompressible ? gzipSync(identity, { level: 9 }) : null
  // HTML carries its own `<meta>` CSP (a header would AND against it). Other
  // assets get `default-src 'none'`, which only matters if one is navigated
  // to directly (CSP is inert for sub-resource fetches).
  const csp = ext === '.html' ? null : "default-src 'none'"
  return { type, etag, identity, gzip, br, link, csp }
}

// Lifts `rel="preload"` / `rel="modulepreload"` `<link>` tags into an RFC 8288
// Link header value and strips them (with trailing whitespace) from the
// body. Tags inside comments, `<script>` or `<noscript>` stay put: lifting
// those would start fetches the author didn't want. Heuristic, not an HTML
// parser; the build emits clean tags.
function extractPreloadLinks(html: string): { html: string, link: string | null } {
  const links: string[] = []
  const skip = findSkipRanges(html)
  const tagRe = /<link\b[^>]*>\s*/giu
  const stripped = html.replaceAll(tagRe, (match, offset: number) => {
    if (inAnyRange(offset, skip)) return match
    const attrs = parseLinkAttrs(match)
    const rel = (attrs['rel'] ?? '').toLowerCase()
    if (rel !== 'preload' && rel !== 'modulepreload') return match
    const href = attrs['href']
    if (!href) return match
    // A value that could split or confuse the header keeps the tag in the
    // body instead of lifting it.
    if ([href, attrs['as'], attrs['type'], attrs['crossorigin']].some((v) => isUnsafeAttr(v ?? ''))) return match
    let value = `<${normalizeHref(href)}>; rel="${rel}"`
    if (rel === 'preload' && attrs['as']) value += `; as="${attrs['as']}"`
    if (attrs['type']) value += `; type="${attrs['type']}"`
    // Boolean `crossorigin` (present, no value) emits without `=`.
    if ('crossorigin' in attrs) value += attrs['crossorigin'] ? `; crossorigin="${attrs['crossorigin']}"` : '; crossorigin'
    links.push(value)
    return ''
  })
  return { html: stripped, link: links.length === 0 ? null : links.join(', ') }
}

// CR/LF inject headers; `,` `;` `"` confuse the Link parser; `<` `>` end the URI.
function isUnsafeAttr(s: string): boolean {
  return /[\r\n",;<>]/u.test(s)
}

// Comment, `<script>` and `<noscript>` spans, whose `<link>`s aren't lifted.
function findSkipRanges(html: string): Array<[number, number]> {
  const ranges: Array<[number, number]> = []
  const patterns = [
    /<!--[\s\S]*?-->/gu,
    /<script\b[^>]*>[\s\S]*?<\/script\s*>/giu,
    /<noscript\b[^>]*>[\s\S]*?<\/noscript\s*>/giu,
  ]
  for (const re of patterns) {
    for (const m of html.matchAll(re)) ranges.push([m.index!, m.index! + m[0].length])
  }
  return ranges
}

function inAnyRange(offset: number, ranges: ReadonlyArray<readonly [number, number]>): boolean {
  return ranges.some(([start, end]) => offset >= start && offset < end)
}

// Attributes of one `<link …>` tag: quoted, bare and boolean values; names
// lowercased.
function parseLinkAttrs(tag: string): Record<string, string> {
  const attrs: Record<string, string> = {}
  const inner = tag.replace(/^<link\b/iu, '').replace(/\/?>\s*$/u, '')
  const re = /([a-z_][\w-]*)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|(\S+)))?/giu
  for (const m of inner.matchAll(re)) {
    attrs[m[1]!.toLowerCase()] = m[2] ?? m[3] ?? m[4] ?? ''
  }
  return attrs
}

// Root-relative, so the header reads the same whichever page it rides on.
function normalizeHref(href: string): string {
  const stripped = href.startsWith('./') ? href.slice(2) : href
  return stripped.startsWith('/') ? stripped : `/${stripped}`
}

// Brotli over gzip over identity. Node can surface repeated Accept-Encoding
// headers as `string[]`, so join before parsing.
function pickEncoding(accept: string | string[] | undefined, entry: StaticEntry): { body: Buffer, encoding: string | null } {
  const header = Array.isArray(accept) ? accept.join(',') : accept
  if (typeof header === 'string') {
    if (entry.br && acceptsEncoding(header, 'br')) return { body: entry.br, encoding: 'br' }
    if (entry.gzip && acceptsEncoding(header, 'gzip')) return { body: entry.gzip, encoding: 'gzip' }
  }
  return { body: entry.identity, encoding: null }
}

// True if `encoding` (or `*`) is listed with a positive q-value. No q-value
// ordering: a wrong pick only costs a few percent of bytes.
function acceptsEncoding(header: string, encoding: string): boolean {
  for (const part of header.split(',')) {
    const tokens = part.trim().split(';').map((s) => s.trim())
    const name = tokens[0]!.toLowerCase()
    if (name !== encoding && name !== '*') continue
    let q = 1
    for (const t of tokens.slice(1)) {
      const m = /^q=(\d*\.?\d+)$/iu.exec(t)
      if (m) q = Number(m[1])
    }
    if (q > 0) return true
  }
  return false
}

// Weak (`W/`) validators match too: proxies may downgrade them, and a
// static asset has no semantically-equivalent variants.
function matchesETag(header: string, etag: string): boolean {
  return header.split(',').some((part) => {
    const trimmed = part.trim()
    return trimmed === '*' || trimmed === etag || trimmed === `W/${etag}`
  })
}
