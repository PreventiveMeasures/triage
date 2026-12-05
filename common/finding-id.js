// Session-local finding ids (purely numeric counter fallbacks) are
// re-assigned on every load, so a link built on one would point at another
// finding after a reload. Every other id is persistent, so this is not a uuid-shape test.
const SESSION_ID_RE = /^\d+$/u

// Control characters mean a mangled or hand-crafted fragment; rejecting them
// keeps a stray `\n` out of an `alert()` and the `[data-gid]` selector. A scan,
// as a control-character regex literal is a lint error (`no-control-regex`).
function hasControlChar(value) {
  for (let i = 0; i < value.length; i++) {
    const code = value.codePointAt(i)
    if (code < 0x20 || code === 0x7f) return true
  }
  return false
}

// The longest legitimate value is a codex finding-URL id; the cap keeps a
// hostile fragment from pushing a megabyte through `decodeURIComponent` and an alert.
export const MAX_FINDING_ID_LENGTH = 512

function isUsablePart(value) {
  return typeof value === 'string'
    && value.length > 0
    && value.length <= MAX_FINDING_ID_LENGTH
    && !hasControlChar(value)
}

// Whether a finding id survives a reload, so a link built on it is worth offering.
export function isLinkableFindingId(id) {
  return isUsablePart(id) && !SESSION_ID_RE.test(id)
}
