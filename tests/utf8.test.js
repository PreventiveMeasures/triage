// `encodeUtf8` and `decodeUtf8` refuse malformed input. The platform's own put U+FFFD in its place, so a corrupt text would be
// stored, hashed or signed as another than the caller meant.

import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { decodeUtf8, encodeUtf8, utf8ByteLength } from '../common/utf8.js'

// Texts and their bytes, asserted again in @preventive/report's own utf8 suite, of the copy of the encoder that it carries
// (src/utf8.js): it imports nothing from outside its directory, but the ids of its findings depend on the two encoding alike. Keep
// the lists in step: a change to one encoder alone then fails its suite.
const SHARED = [
  ['', []],
  ['hello', [0x68, 0x65, 0x6c, 0x6c, 0x6f]],
  ['é😀', [0xc3, 0xa9, 0xf0, 0x9f, 0x98, 0x80]],
  ['\u{FEFF}leading BOM', [0xef, 0xbb, 0xbf, 0x6c, 0x65, 0x61, 0x64, 0x69, 0x6e, 0x67, 0x20, 0x42, 0x4f, 0x4d]],
  ['a\0b', [0x61, 0x00, 0x62]],
  ['中文', [0xe4, 0xb8, 0xad, 0xe6, 0x96, 0x87]],
  ['\u{10FFFF}', [0xf4, 0x8f, 0xbf, 0xbf]],
]

describe('encodeUtf8', () => {
  it('encodes the shared case list byte for byte', () => {
    for (const [text, bytes] of SHARED) assert.deepEqual(encodeUtf8(text), new Uint8Array(bytes), JSON.stringify(text))
  })

  it('rejects the shared reject list', () => {
    for (const bad of [42, null, undefined, new Uint8Array([1]), {}]) {
      assert.throws(() => encodeUtf8(bad), /encodeUtf8 expects a string/u, String(bad))
    }
    assert.throws(() => encodeUtf8('lone \uD800 surrogate'), /lone surrogates/u)
  })

  it('throws on a lone surrogate', () => {
    assert.throws(() => encodeUtf8('\uD83D'), /lone surrogates/u)
  })
})

describe('decodeUtf8', () => {
  it('decodes the shared case list, a leading BOM included', () => {
    for (const [text, bytes] of SHARED) assert.equal(decodeUtf8(new Uint8Array(bytes)), text, JSON.stringify(text))
  })

  it('throws on non-BufferSource inputs', () => {
    // `TextDecoder` decodes undefined as an empty buffer, so a missed property would pass for an empty text.
    for (const [input, type] of [[undefined, 'undefined'], [null, 'null'], ['plain string', 'string'], [42, 'number'], [{}, 'object'], [[0x68, 0x69], 'object']]) {
      assert.throws(() => decodeUtf8(input), { name: 'TypeError', message: `decodeUtf8 expects a BufferSource, got ${type}` })
    }
    assert.throws(() => decodeUtf8(), /decodeUtf8 expects a BufferSource, got undefined/u)
  })

  it('accepts both Uint8Array and bare ArrayBuffer', () => {
    const bytes = new Uint8Array([104, 105])
    assert.equal(decodeUtf8(bytes), 'hi')
    assert.equal(decodeUtf8(bytes.buffer), 'hi')
  })

  it('throws on invalid UTF-8 sequences (fatal mode)', () => {
    for (const [what, bytes] of [['no continuation', [0xc3, 0x28]], ['a bare continuation', [0x80]], ['a truncated sequence', [0xe2, 0x82]]]) {
      assert.throws(() => decodeUtf8(new Uint8Array(bytes)), TypeError, what)
    }
  })

  it('preserves a mid-string U+FEFF as ZWNBSP', () => {
    assert.equal(decodeUtf8(new Uint8Array([0x68, 0xef, 0xbb, 0xbf, 0x69])), 'h\uFEFFi')
  })
})

describe('utf8ByteLength', () => {
  const enc = new TextEncoder()

  it('agrees with TextEncoder on ASCII, Latin-1, wide, astral and malformed text', () => {
    // Latin-1 past \x7F is what a width check alone gets wrong: a byte per character to store, but two to encode.
    const cases = [
      '', 'hello', 'a\0b', '\u0080', '\u00FF', 'aé\u00FFb', 'x'.repeat(1000) + '©',
      '\u0100', '\u00FF\u0100', '—', '€', '中文', '\uFEFFbom',
      '😀', 'é😀', '\u{10FFFF}',
      // Lone and reversed surrogates count as the U+FFFD they encode to.
      '\uD83D', '\uDE00', '\uDE00\uD83D', 'a\uD83Db',
    ]
    for (const str of cases) assert.equal(utf8ByteLength(str), enc.encode(str).byteLength, JSON.stringify(str))
  })

  it('reads a string the same whichever way the engine stores it', () => {
    // A slice of a two-byte string can hold only Latin-1 while stored two bytes per character.
    const latin = `${'é'.repeat(100)}—`.slice(0, 100)
    assert.equal(utf8ByteLength(latin), 200)
    const ascii = `${'a'.repeat(100)}—`.slice(0, 100)
    assert.equal(utf8ByteLength(ascii), 100)
  })

  it('counts high characters wherever they fall, however many there are', () => {
    // Gaps either side of the run of ASCII after which the count hands back to the scan, so both the loop and the jump land on each.
    const gaps = [0, 1, 2, 3, 4, 31, 32, 33, 100].map((n) => `${'a'.repeat(n)}é`.repeat(50))
    for (const str of ['é', 'éabc', 'abcé', `é${'a'.repeat(1000)}ü`, 'é'.repeat(100_000), 'aé'.repeat(50_000), `${'a'.repeat(1000)}\u00A0`, ...gaps, gaps.join('')]) {
      assert.equal(utf8ByteLength(str), enc.encode(str).byteLength, `${str.length} chars from ${JSON.stringify(str.slice(0, 8))}`)
    }
  })

  it('is the length of a string that is all ASCII', () => {
    const src = 'export const a = 1 // plain\n'.repeat(1000)
    assert.equal(utf8ByteLength(src), src.length)
  })

  it('rejects a non-string', () => {
    assert.throws(() => utf8ByteLength(null), /utf8ByteLength expects a string/u)
    assert.throws(() => utf8ByteLength(new Uint8Array(1)), /utf8ByteLength expects a string/u)
  })
})
