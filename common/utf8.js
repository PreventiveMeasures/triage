// The WHATWG encoder and default decoder silently replace lone surrogates and
// invalid bytes with U+FFFD, a footgun wherever bytes feed a hash, AEAD,
// signature, JSON parse or storage round-trip; these helpers throw instead.

const encoder = new TextEncoder()
// `fatal` throws on invalid UTF-8 rather than letting U+FFFD survive a JSON
// parse; `ignoreBOM` keeps a leading BOM as data so byte-exact round-trips hold.
const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })

export function encodeUtf8(str) {
  if (typeof str !== 'string') {
    throw new TypeError(`encodeUtf8 expects a string, got ${typeof str}`)
  }
  if (!str.isWellFormed()) {
    throw new TypeError('encodeUtf8: input contains lone surrogates')
  }
  return encoder.encode(str)
}

// ASCII characters in a row after which the count hands back to the native
// scan. Measured on 50 MB of varied text, 2 was never more than 1.5x the best
// of the thresholds tried, 1 to 32.
const ASCII_RUN = 2

// UTF-8 size without encoding where possible: a Latin-1 string (which engines
// store a byte per character) is its length plus its \x80-\xFF characters,
// counted without allocating. Sizes text for display, so a lone surrogate
// counts as the U+FFFD TextEncoder writes for it rather than throwing.
export function utf8ByteLength(str) {
  if (typeof str !== 'string') {
    throw new TypeError(`utf8ByteLength expects a string, got ${typeof str}`)
  }
  // Code units, not code points: a `u` regexp reads a two-byte string by
  // code point, several times slower, and a surrogate is past \xFF either way.
  // eslint-disable-next-line require-unicode-regexp
  if (/[\u0100-\uFFFF]/.test(str)) return encoder.encode(str).byteLength
  const high = /[\u0080-\u00FF]/gu
  let bytes = str.length
  while (high.test(str)) {
    let i = high.lastIndex - 1
    for (let ascii = 0; i < str.length && ascii < ASCII_RUN; i++) {
      if (str.codePointAt(i) > 0x7F) { bytes++; ascii = 0 } else ascii++
    }
    high.lastIndex = i
  }
  return bytes
}

export function decodeUtf8(bytes) {
  // `decoder.decode(undefined)` would silently return `""`.
  if (!ArrayBuffer.isView(bytes) && !(bytes instanceof ArrayBuffer)) {
    throw new TypeError(`decodeUtf8 expects a BufferSource, got ${bytes === null ? 'null' : typeof bytes}`)
  }
  return decoder.decode(bytes)
}
