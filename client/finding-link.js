// Finding deep links: `#finding=<id>&v=<hints>`. The id rides in the clear
// (useless without the report), but the report filename and workspace id
// are the sender's metadata, so they travel as 3-byte digest hints. A hint
// only narrows the search: the receiver falls back to scanning local storage.

import { encodeUtf8 } from '../common/utf8.js'
import { managedRoutePath, parseManagedRoute } from '../common/managed/routes.js'
import { MAX_FINDING_ID_LENGTH, isLinkableFindingId } from '../common/finding-id.js'
export { isLinkableFindingId } from '../common/finding-id.js'

// ── location hints ───────────────────────────────────────────────────

// 3 bytes → exactly 4 base64url characters, no padding. A collision only
// costs a wrong first guess.
const HINT_BYTES = 3
const HINT_CHARS = 4
const HINT_RE = /^[\w-]{4}$/u

// `v=` is the report hint then the workspace hint (8 chars), or `w` plus the
// workspace hint alone. `AAAA` marks an unknown half.
const COMBINED_RE = /^[\w-]{8}$/u
const NO_HINT = 'AAAA'

// Domain-separated, so a workspace id equal to a report filename can't
// cross-resolve.
const HINT_DOMAINS = {
  report: 'deepview/finding-link/report/v1\n',
  workspace: 'deepview/finding-link/workspace/v1\n',
}

// `${kind}\0${value}` → token. The link builder must be synchronous (Safari
// drops the clipboard grant after an await), so ingest and workspace
// switches prime this; a cold entry just leaves the hint out.
const hintCache = new Map()

function hintKey(kind, value) { return `${kind}\0${value}` }

export function isLinkHint(value) {
  return typeof value === 'string' && HINT_RE.test(value)
}

// The hint for a report filename or workspace id; null (never a throw) when
// it can't be computed, as a missing hint only degrades the link.
export async function computeLinkHint(kind, value) {
  const domain = HINT_DOMAINS[kind]
  if (!domain || typeof value !== 'string' || !value) return null
  const key = hintKey(kind, value)
  const cached = hintCache.get(key)
  if (cached !== undefined) return cached
  let token
  try {
    const digest = await crypto.subtle.digest('SHA-256', encodeUtf8(domain + value))
    token = new Uint8Array(digest).slice(0, HINT_BYTES)
      .toBase64({ alphabet: 'base64url', omitPadding: true })
  } catch {
    // Not cached: a one-off failure shouldn't poison the entry.
    return null
  }
  hintCache.set(key, token)
  return token
}

// The memoised token, or null if not computed yet.
export function knownLinkHint(kind, value) {
  if (typeof value !== 'string' || !value) return null
  return hintCache.get(hintKey(kind, value)) ?? null
}

// The `v=` value, or null when neither hint is known. Throws on a non-token,
// so a caller passing a raw filename finds out at once.
function packLinkHints(report, workspace) {
  const halves = []
  for (const [what, hint] of [['report', report], ['workspace', workspace]]) {
    if (hint === null || hint === undefined || hint === '') { halves.push(NO_HINT); continue }
    if (!isLinkHint(hint)) {
      throw new TypeError(`encodeFindingRef: ${what} must be a link hint token, not a name`)
    }
    halves.push(hint)
  }
  if (halves.every((h) => h === NO_HINT)) return null
  if (halves[0] === NO_HINT) return `w${halves[1]}`
  return halves.join('')
}

function unpackLinkHints(value) {
  const [report, workspace] = [value.slice(0, HINT_CHARS), value.slice(HINT_CHARS)]
    .map((h) => (h === NO_HINT ? null : h))
  return { report, workspace }
}

// ── fragment codec ───────────────────────────────────────────────────

// The fragment body (no '#'). `report` / `workspace` are hint tokens, not
// names. The id is percent-encoded: some ids carry `&` and `=`.
export function encodeFindingRef({ id, report, workspace } = {}) {
  if (!isLinkableFindingId(id)) {
    throw new TypeError('encodeFindingRef: a persistent finding id is required')
  }
  const parts = [`finding=${encodeURIComponent(id)}`]
  const packed = packLinkHints(report, workspace)
  if (packed) parts.push(`v=${packed}`)
  return parts.join('&')
}

// `location.search` is dropped: the target takes no query params, and the
// sender's would leak.
export function buildFindingUrl(ref, pathname) {
  const encoded = encodeFindingRef(ref)
  if (typeof location === 'undefined') return `${pathname ?? ''}#${encoded}`
  return `${location.origin}${pathname ?? location.pathname}#${encoded}`
}

// `{ id, report, workspace }` from a hash (default `location.hash`), or null
// without a usable `finding=`. A malformed `v=` only drops the hints.
export function extractFindingRef(hash) {
  const raw = typeof hash === 'string' ? hash : (typeof location === 'undefined' ? '' : location.hash)
  if (!raw) return null
  const stripped = raw.replace(/^#/u, '')
  if (!stripped) return null
  const found = { id: null, report: null, workspace: null }
  for (const part of stripped.split('&')) {
    const eq = part.indexOf('=')
    if (eq < 0) continue
    const key = part.slice(0, eq)
    const rawValue = part.slice(eq + 1)
    if (!rawValue) continue
    // Validated verbatim: base64url has nothing to decode.
    if (key === 'v') {
      if (rawValue.length === 5 && rawValue[0] === 'w' && isLinkHint(rawValue.slice(1))) {
        const workspace = rawValue.slice(1)
        Object.assign(found, { report: null, workspace: workspace === NO_HINT ? null : workspace })
        continue
      }
      if (!COMBINED_RE.test(rawValue)) continue
      Object.assign(found, unpackLinkHints(rawValue))
      continue
    }
    if (key !== 'finding') continue
    // Percent-encoding expands at most 3:1, so a huge fragment never reaches
    // decodeURIComponent.
    if (rawValue.length > MAX_FINDING_ID_LENGTH * 3) continue
    let value
    // Throws on a mangled escape (`%zz`), common in pasted links.
    try { value = decodeURIComponent(rawValue) } catch { continue }
    if (isLinkableFindingId(value)) found.id = value
  }
  return found.id ? found : null
}

// A finding link pasted into text, as `{ id, fragment, path }`, or null if
// it isn't ours: same scheme and host, no credentials, and already
// canonical, since `new URL` rewrites look-alikes (punycode, `..`) into ours.
export function parseFindingUrl(candidate, { managed = false } = {}) {
  if (typeof location === 'undefined') return null
  let u
  try { u = new URL(candidate) } catch { return null }
  if (u.href !== candidate) return null
  if (u.protocol !== location.protocol) return null
  if (u.host !== location.host) return null
  if (u.username || u.password) return null
  const route = parseManagedRoute(u)
  if (route?.finding) {
    return { id: route.finding.id, fragment: encodeFindingRef(route.finding), path: managedRoutePath(route) }
  }
  // Only E2E entry pages carry finding hashes. Unknown managed page URLs
  // must not turn into a search for another accessible copy of the finding.
  if (managed && route?.view !== 'home' && !/\/(?:index|view)\.html$/u.test(u.pathname)) return null
  const ref = extractFindingRef(u.hash)
  if (!ref) return null
  const fragment = encodeFindingRef(ref)
  return { id: ref.id, fragment, path: `/#${fragment}` }
}
