// Characters a code viewer shows as a labelled box, since as text they show
// as nothing or as something they are not (characters.js UNSEEN): controls
// but tab and newline, format characters (zero-width, bidi, tags), lone
// surrogates, private use and unassigned code points, the line and
// paragraph separators, the other spaces, and default-ignorables. A CR
// ending a line before its LF stays, as do the joiners, tags and variation
// selectors spelling an emoji (characters.js passed). The box replaces the
// character — in highlighted markup the HTML parser drops a NUL and reads
// a lone CR as a newline anyway — and is not selectable, so a copy leaves
// these out. A letter out of place in a word of another script
// (characters.js mixedScripts) stays as it is, marked, its tooltip naming it.
import { html } from 'lit'
import { NON_LATIN, UNSEEN, mixedScripts, passed, scriptName } from '../../risk/files/characters.js'

// Each match a candidate, not yet one to show: see shown.
const CANDIDATES = new RegExp(UNSEEN.source, 'gu')

// Labels and names of the ones a viewer meets, the rest labelled by number.
const NAMED = new Map(`
0000 NUL NULL
0001 SOH START OF HEADING
0002 STX START OF TEXT
0003 ETX END OF TEXT
0004 EOT END OF TRANSMISSION
0005 ENQ ENQUIRY
0006 ACK ACKNOWLEDGE
0007 BEL BELL
0008 BS BACKSPACE
000B VT LINE TABULATION
000C FF FORM FEED
000D CR CARRIAGE RETURN
000E SO SHIFT OUT
000F SI SHIFT IN
0010 DLE DATA LINK ESCAPE
0011 DC1 DEVICE CONTROL ONE
0012 DC2 DEVICE CONTROL TWO
0013 DC3 DEVICE CONTROL THREE
0014 DC4 DEVICE CONTROL FOUR
0015 NAK NEGATIVE ACKNOWLEDGE
0016 SYN SYNCHRONOUS IDLE
0017 ETB END OF TRANSMISSION BLOCK
0018 CAN CANCEL
0019 EM END OF MEDIUM
001A SUB SUBSTITUTE
001B ESC ESCAPE
001C FS FILE SEPARATOR
001D GS GROUP SEPARATOR
001E RS RECORD SEPARATOR
001F US UNIT SEPARATOR
007F DEL DELETE
0080 PAD PADDING CHARACTER
0081 HOP HIGH OCTET PRESET
0082 BPH BREAK PERMITTED HERE
0083 NBH NO BREAK HERE
0084 IND INDEX
0085 NEL NEXT LINE
0086 SSA START OF SELECTED AREA
0087 ESA END OF SELECTED AREA
0088 HTS CHARACTER TABULATION SET
0089 HTJ CHARACTER TABULATION WITH JUSTIFICATION
008A VTS LINE TABULATION SET
008B PLD PARTIAL LINE FORWARD
008C PLU PARTIAL LINE BACKWARD
008D RI REVERSE LINE FEED
008E SS2 SINGLE SHIFT TWO
008F SS3 SINGLE SHIFT THREE
0090 DCS DEVICE CONTROL STRING
0091 PU1 PRIVATE USE ONE
0092 PU2 PRIVATE USE TWO
0093 STS SET TRANSMIT STATE
0094 CCH CANCEL CHARACTER
0095 MW MESSAGE WAITING
0096 SPA START OF GUARDED AREA
0097 EPA END OF GUARDED AREA
0098 SOS START OF STRING
0099 SGC SINGLE GRAPHIC CHARACTER INTRODUCER
009A SCI SINGLE CHARACTER INTRODUCER
009B CSI CONTROL SEQUENCE INTRODUCER
009C ST STRING TERMINATOR
009D OSC OPERATING SYSTEM COMMAND
009E PM PRIVACY MESSAGE
009F APC APPLICATION PROGRAM COMMAND
00A0 NBSP NO-BREAK SPACE
00AD SHY SOFT HYPHEN
034F CGJ COMBINING GRAPHEME JOINER
061C ALM ARABIC LETTER MARK
115F HCF HANGUL CHOSEONG FILLER
1160 HJF HANGUL JUNGSEONG FILLER
1680 OSM OGHAM SPACE MARK
17B4 KIVAQ KHMER VOWEL INHERENT AQ
17B5 KIVAA KHMER VOWEL INHERENT AA
180E MVS MONGOLIAN VOWEL SEPARATOR
2000 NQSP EN QUAD
2001 MQSP EM QUAD
2002 ENSP EN SPACE
2003 EMSP EM SPACE
2004 3/MSP THREE-PER-EM SPACE
2005 4/MSP FOUR-PER-EM SPACE
2006 6/MSP SIX-PER-EM SPACE
2007 FSP FIGURE SPACE
2008 PSP PUNCTUATION SPACE
2009 THSP THIN SPACE
200A HSP HAIR SPACE
200B ZWSP ZERO WIDTH SPACE
200C ZWNJ ZERO WIDTH NON-JOINER
200D ZWJ ZERO WIDTH JOINER
200E LRM LEFT-TO-RIGHT MARK
200F RLM RIGHT-TO-LEFT MARK
2028 LS LINE SEPARATOR
2029 PS PARAGRAPH SEPARATOR
202A LRE LEFT-TO-RIGHT EMBEDDING
202B RLE RIGHT-TO-LEFT EMBEDDING
202C PDF POP DIRECTIONAL FORMATTING
202D LRO LEFT-TO-RIGHT OVERRIDE
202E RLO RIGHT-TO-LEFT OVERRIDE
202F NNBSP NARROW NO-BREAK SPACE
205F MMSP MEDIUM MATHEMATICAL SPACE
2060 WJ WORD JOINER
2061 FA FUNCTION APPLICATION
2062 IT INVISIBLE TIMES
2063 IS INVISIBLE SEPARATOR
2064 IP INVISIBLE PLUS
2066 LRI LEFT-TO-RIGHT ISOLATE
2067 RLI RIGHT-TO-LEFT ISOLATE
2068 FSI FIRST STRONG ISOLATE
2069 PDI POP DIRECTIONAL ISOLATE
2800 BLANK BRAILLE PATTERN BLANK
3000 IDSP IDEOGRAPHIC SPACE
3164 HF HANGUL FILLER
FEFF BOM ZERO WIDTH NO-BREAK SPACE
FFA0 HWHF HALFWIDTH HANGUL FILLER
E0001 LANG LANGUAGE TAG
E0020 SP TAG SPACE
E007F CANCEL CANCEL TAG
`.trim().split('\n').map(line => {
  const [, code, label, name] = /^(\S+) (\S+) (.+)$/u.exec(line)
  return [Number.parseInt(code, 16), { label, name }]
}))

const hex = code => `U+${code.toString(16).toUpperCase().padStart(4, '0')}`

// A character's label, and the tooltip naming it. A tag stands for the ASCII
// character it is offset from, the text it hides read off the labels; a
// variation selector is numbered as Unicode numbers them.
function describe(code) {
  const named = NAMED.get(code)
  if (named) return { label: named.label, title: `${hex(code)} ${named.name}` }
  if (code > 0xe0020 && code < 0xe007f) {
    const ascii = String.fromCodePoint(code - 0xe0000)
    return { label: ascii, title: `${hex(code)} TAG ${ascii}` }
  }
  const selector = code >= 0xfe00 && code <= 0xfe0f ? code - 0xfe00 + 1 : code >= 0xe0100 && code <= 0xe01ef ? code - 0xe0100 + 17 : 0
  if (selector) return { label: `VS${selector}`, title: `${hex(code)} VARIATION SELECTOR-${selector}` }
  return { label: hex(code), title: `${hex(code)} ${kind(code)}` }
}

// What an unnamed one is. The last two code points of every plane are
// noncharacters, the private use planes' too, and so is a block of 32 in
// Arabic Presentation Forms-A.
const FORMAT = /\p{Cf}/u
const IGNORABLE = /\p{Default_Ignorable_Code_Point}/u
const UNASSIGNED = /\p{Cn}/u
function kind(code) {
  if (code >= 0xd800 && code < 0xe000) return 'lone surrogate'
  if ((code & 0xfffe) === 0xfffe || code >= 0xfdd0 && code <= 0xfdef) return 'noncharacter'
  if (code >= 0xe000 && code <= 0xf8ff || code >= 0xf0000) return 'private use character'
  const char = String.fromCodePoint(code)
  return FORMAT.test(char) ? 'format character' : IGNORABLE.test(char) && !UNASSIGNED.test(char) ? 'invisible character' : 'unassigned code point'
}

// The names of the letters most often out of place: Cyrillic's and Greek's
// basic ones by their offset from the first, capital and small alike (the
// final sigma's place no capital's), and ASCII's; else a letter is named by
// its script. A mark's tooltip: its letter's name and code point, and the
// script of the word it is in.
const CYRILLIC = ('IE WITH GRAVE,IO,DJE,GJE,UKRAINIAN IE,DZE,BYELORUSSIAN-UKRAINIAN I,YI,JE,LJE,NJE,TSHE,KJE,I WITH GRAVE,SHORT U,DZHE,'
  + 'A,BE,VE,GHE,DE,IE,ZHE,ZE,I,SHORT I,KA,EL,EM,EN,O,PE,ER,ES,TE,U,EF,HA,TSE,CHE,SHA,SHCHA,HARD SIGN,YERU,SOFT SIGN,E,YU,YA').split(',')
const GREEK = 'ALPHA,BETA,GAMMA,DELTA,EPSILON,ZETA,ETA,THETA,IOTA,KAPPA,LAMDA,MU,NU,XI,OMICRON,PI,RHO,FINAL SIGMA,SIGMA,TAU,UPSILON,PHI,CHI,PSI,OMEGA'.split(',')
const letter = (script, capital, name) => `${script} ${capital ? 'CAPITAL' : 'SMALL'} LETTER ${name}`
function letterName(code, script) {
  if (code >= 0x400 && code < 0x460) return letter('CYRILLIC', code < 0x430, CYRILLIC[code < 0x430 ? code - 0x400 : code < 0x450 ? code - 0x420 : code - 0x450])
  const greek = code - (code < 0x3b1 ? 0x391 : 0x3b1)
  if (greek >= 0 && greek < GREEK.length) return letter('GREEK', code < 0x3b1, GREEK[greek])
  const char = String.fromCodePoint(code)
  return /^[A-Z]$/iu.test(char) && code < 0x80 ? letter('LATIN', code < 0x61, char.toUpperCase()) : `${scriptName(script)} character`
}
function lookAlike(code, script, home) {
  const word = scriptName(home)
  return `${letterName(code, script)}, ${hex(code)}, in ${/^[AEIOU]/u.test(word) ? 'an' : 'a'} ${word} word`
}

// The characters in `text` to show, in order, as [at, code point] (passed);
// the first alone where `first`.
function shown(text, lineEnd, first = false) {
  const found = []
  CANDIDATES.lastIndex = 0
  for (let match = CANDIDATES.exec(text); match; match = CANDIDATES.exec(text)) {
    const code = match[0].codePointAt(0)
    const next = passed(text, match.index, code, lineEnd)
    if (next !== -1) {
      CANDIDATES.lastIndex = next
      continue
    }
    found.push([match.index, code])
    if (first) break
  }
  return found
}

// Those to show, and the letters to mark (mixedScripts), in order, as [at,
// code point, a mark's tooltip, none for a box].
function marked(text, lineEnd) {
  const found = shown(text, lineEnd)
  if (!NON_LATIN.test(text)) return found
  mixedScripts(text, (at, code, script, home) => found.push([at, code, lookAlike(code, script, home)]))
  return found.toSorted(([a], [b]) => a - b)
}

// Whether `text` may have any to show or mark: a quick test, before finding
// which.
export function hasControls(text) {
  return UNSEEN.test(text) || NON_LATIN.test(text)
}

// Whether `text` has any to show: a character a copy of it would carry
// though the viewer draws it as a box. `lineEnd`: see shown.
export function hasShownControls(text, lineEnd = false) {
  return hasControls(text) && shown(text, lineEnd, true).length > 0
}

const box = code => {
  const { label, title } = describe(code)
  return html`<span class="code-control" data-tooltip=${title}>${label}</span>`
}
const mark = (code, title) => html`<span class="code-look-alike" data-tooltip=${title}>${String.fromCodePoint(code)}</span>`

// Plain text as the parts a template renders: its runs of text, and a box
// for each character to show between them, a mark for each letter out of
// place. `lineEnd`: see shown.
export function controlParts(text, lineEnd = false) {
  if (!hasControls(text)) return [text]
  const parts = []
  let from = 0
  for (const [at, code, tooltip] of marked(text, lineEnd)) {
    if (at > from) parts.push(text.slice(from, at))
    parts.push(tooltip ? mark(code, tooltip) : box(code))
    from = at + (code > 0xffff ? 2 : 1)
  }
  if (from < text.length) parts.push(text.slice(from))
  return parts
}

const escape = text => text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;')

// Highlighted markup with the same boxes and marks. The markup is Prism's,
// or built on it (prism-source-links.js, bundle-compare-code-model.js
// markHighlighted), so every `<` starts a tag. Only the text between tags is
// searched: a CR before a newline after a tag still ends its line, and
// attributes are never boxed.
export function controlMarkup(markup, lineEnd = false) {
  if (!hasControls(markup)) return markup
  // The text, and where each run of it between tags starts, in it and in
  // the markup.
  let text = ''
  const runs = []
  for (let at = 0; at < markup.length;) {
    const lt = markup.indexOf('<', at)
    const end = lt === -1 ? markup.length : lt
    if (end > at) {
      runs.push({ text: text.length, markup: at })
      text += markup.slice(at, end)
    }
    if (lt === -1) break
    const gt = markup.indexOf('>', lt)
    at = gt === -1 ? markup.length : gt + 1
  }
  let out = ''
  let copied = 0
  let run = 0
  for (const [at, code, tooltip] of marked(text, lineEnd)) {
    while (runs[run + 1]?.text <= at) run++
    const from = runs[run].markup + at - runs[run].text
    const { label, title } = tooltip ? { label: String.fromCodePoint(code), title: tooltip } : describe(code)
    out += `${markup.slice(copied, from)}<span class="code-${tooltip ? 'look-alike' : 'control'}" data-tooltip="${escape(title)}">${escape(label)}</span>`
    copied = from + (code > 0xffff ? 2 : 1)
  }
  return out + markup.slice(copied)
}
