// The characters a text holds that can make it read other than it runs, or
// hide text in it: control and bidirectional characters, and the invisible
// characters a payload or a name no one sees can be spelled in (variation
// selectors, Hangul fillers, tags), and letters out of place in a word of
// another script (mixedScripts). Shared with a code viewer that shows each
// as a labelled box (ui/view/control-chars.js), which leaves what spells an
// emoji, a recommended flag or a line's end as it is (passed), and marks
// each letter out of place.

// What a text holds beyond printing characters and its line breaks: the C0
// controls other than tab, line feed and carriage return, DEL, the C1
// controls, and the bidirectional controls that can make code read other than
// it runs ("Trojan Source"); and the invisible characters that can hide text
// in it (invisibleCharacters), as a payload hidden in
// variation selectors or a variable named by a Hangul filler.
export const CONTROLS = /(?![\t\n\r])\p{Cc}|[\u202A-\u202E\u2066-\u2069]/gu
const NON_ASCII = /\P{ASCII}/u

// What shows as nothing, or as another character, where a viewer draws it as
// text: the controls but tab and line feed (C0, DEL, C1), the format
// characters (Cf: zero-width ones, the bidi controls, tags), lone surrogates
// (Cs; `u` reads a pair as the one character it spells), private use (Co) and
// unassigned (Cn) code points, the line and paragraph separators, spaces other
// than a space, the default-ignorable characters and the Braille blank. A code
// viewer boxes each (ui/view/control-chars.js), and a source map's listing
// writes a line holding one as JSON (common/sourcemap-listing.js).
// eslint-disable-next-line no-control-regex
export const UNSEEN = /[\u0000-\u0008\u000B-\u001F\u007F-\u009F\u00A0\u1680\u2000-\u200A\u2028\u2029\u202F\u205F\u2800\u3000\p{Cf}\p{Cs}\p{Co}\p{Cn}\p{Default_Ignorable_Code_Point}]/u

// A file's text: `kind` 'ascii' or 'utf8', by whether it holds anything past
// ASCII, else 'binary' (which the server tells by its bytes, sending no
// text); `controls` the control and invisible characters a text holds, and
// its letters out of place (mixedScripts), how often by code point, or null
// for none.
export function npmTextEncoding(text) {
  if (typeof text !== 'string') return { kind: 'binary', controls: null }
  const controls = new Map()
  for (const [char] of text.matchAll(CONTROLS)) controls.set(char.codePointAt(0), (controls.get(char.codePointAt(0)) ?? 0) + 1)
  // The invisible characters are all past ASCII, as is a letter of any
  // script but Latin, which a word of mixed scripts holds: looked for in a
  // text that has any, from its first.
  const past = text.search(NON_ASCII)
  if (past !== -1) {
    for (const [code, times] of invisibleCharacters(text, past) ?? []) controls.set(code, times)
    mixedScripts(text, (at, code) => controls.set(code, (controls.get(code) ?? 0) + 1), past)
  }
  return { kind: past === -1 ? 'ascii' : 'utf8', controls: controls.size > 0 ? controls : null }
}

// A pictograph is an assigned one (Emoji): Extended_Pictographic also takes
// in code points reserved for emoji to come, unassigned, each boxed itself,
// and a joiner or selector beside one would go unseen.
const EMOJI_BEFORE = /(?=\p{Emoji})\p{Extended_Pictographic}(?:\u{FE0F}|[\u{1F3FB}-\u{1F3FF}])?$/u
const EMOJI_AFTER = /^(?=\p{Emoji})\p{Extended_Pictographic}/u
const PICTOGRAPH_BEFORE = /(?=\p{Emoji})\p{Extended_Pictographic}$/u
const KEYCAP_BASE = /^[\d#*]$/u
const isTag = code => code >= 0xe0020 && code <= 0xe007f
// The subdivision flags Unicode recommends (RGI), their tags spelling the
// subdivision after a black flag: England's, Scotland's and Wales's. Others
// show as a black flag and their tags as nothing, as a payload in them would.
const FLAGS = new Set(['gbeng', 'gbsct', 'gbwls'])
const tagged = (text, from, to) => to - from === 10 ? String.fromCodePoint(...Array.from({ length: 5 }, (_, i) => text.codePointAt(from + 2 * i) - 0xe0000)) : ''

// Where to go on from where `code` at `at` in `text` stays text, else -1 for
// one to show. A CR before a newline is part of the line end, as is one that
// ends `text` where `lineEnd` says a newline follows it. A joiner between two
// emoji joins them into one, a recommended subdivision flag's tags, up to the
// cancel tag, name its region (FLAGS), and the text or emoji presentation
// selector after a pictograph, or the emoji one between a keycap's digit, #
// or * and its mark, draws it; after a letter or a digit alone it is another
// name.
export function passed(text, at, code, lineEnd) {
  if (code === 0x0d && (text[at + 1] === '\n' || lineEnd && at + 1 === text.length)) return at + 1
  if (code === 0x200d && EMOJI_BEFORE.test(text.slice(Math.max(0, at - 4), at)) && EMOJI_AFTER.test(text.slice(at + 1, at + 3))) return at + 1
  if ((code === 0xfe0e || code === 0xfe0f) && PICTOGRAPH_BEFORE.test(text.slice(Math.max(0, at - 2), at))) return at + 1
  if (code === 0xfe0f && KEYCAP_BASE.test(text[at - 1] ?? '') && text[at + 1] === '\u20E3') return at + 1
  if (isTag(code) && !isTag(text.codePointAt(at - 2))) {
    let end = at
    while (isTag(text.codePointAt(end))) end += 2
    if (text.codePointAt(at - 2) === 0x1f3f4 && text.codePointAt(end - 2) === 0xe007f && FLAGS.has(tagged(text, at, end - 2))) return end
  }
  return -1
}

// Those text is hidden in, as a file's Invisible chars label counts them
// (readability.js), where they show: variation selectors (a payload, a
// byte a selector), Hangul fillers (a name no one sees) and tags (ASCII no one
// sees). Not the format characters, a BOM or a zero-width space, which text
// has its uses for, nor the other marks that show as nothing (the combining
// grapheme joiner, the Khmer inherent vowels and the Mongolian free variation
// selectors), which tables of the characters a name may hold, as JavaScript
// parsers have, hold too; nor what of these hides nothing (benign).
export const INVISIBLE = /[\u115F\u1160\u3164\uFFA0\u{E0001}\u{E0020}-\u{E007F}]|[\uFE00-\uFE0F]|[\u{E0100}-\u{E01EF}]/u
// The code units they are in, to look for them by, faster than by code point:
// the high surrogate starting those past the Basic Multilingual Plane (tags,
// the selectors' supplement) too, told apart from its others once found. No
// `u`, which would read a pair as the one code point it spells.
// eslint-disable-next-line require-unicode-regexp
const INVISIBLE_UNITS = /[\uFE00-\uFE0F\u115F\u1160\u3164\uFFA0\uDB40]/g
// A table's code points, from its ranges in hex (`30 2018-2019`).
const codePoints = ranges => new Set(ranges.split(' ').flatMap(range => {
  const [from, to = from] = range.split('-').map(digits => Number.parseInt(digits, 16))
  return Array.from({ length: to - from + 1 }, (_, i) => from + i)
}))
// The variation sequences Unicode registers, which hide nothing, though Code
// shows their selectors after a letter or a digit, another name there: VS1 to
// VS14's on other than an ideograph (StandardizedVariants.txt, Unicode
// 18.0.0), each selector's bases, as an HTML entity table's math symbols, and
// the emoji with a text and an emoji presentation, VS15 and VS16 after each
// (emoji-variation-sequences.txt), as a heading's anchor keeps one (`#`).
const STANDARDIZED = new Map([
  [0xfe00, '30 1000 1002 1004 1010-1011 1015 1019-101a 101c-101d 1022 1031 1075'
    + ' 1078 107a 1080 2018-2019 201c-201d 210b 2110 2112 211b 212c 2130-2131'
    + ' 2133 2205 2229-222a 223d 2242-2243 2248 2268-2269 2272-2273 228a-228b'
    + ' 2293-2295 2297 229c 22cd 22da-22dd 29b7 2a3c-2a3d 2a6c 2a9d-2a9e'
    + ' 2aac-2aad 2acb-2acc 3001-3002 31c0 31c6 31c9 31cf-31d2 31d4-31d5 31d7'
    + ' 31db-31dd 31e5 a856 a85c a85e-a860 a868 aa60-aa66 aa6b-aa6c aa6f aa7a'
    + ' ff01 ff0c ff0e ff10 ff1a-ff1b ff1f 10ac5-10ac6 10ad6-10ad7 10ae1 13091'
    + ' 1310f 1311c 13121 13127 13139 131a0 131b1 131b8-131b9 131cb 131e0'
    + ' 131f9-131fa 1327b 1327f 13285 1328c 132aa 132cb 132dc 132e7 13307'
    + ' 1331b 13322 1333c 13377-13378 13399-1339a 133d3 133e4-133e5 133e7'
    + ' 133ee 133f2 133f5-133f6 13416 13419-1341a 13423 13443-13446'
    + ' 13be8-13bea 13f72 1d49c 1d49e-1d49f 1d4a2 1d4a5-1d4a6 1d4a9-1d4ac'
    + ' 1d4ae-1d4b5 1db10'],
  [0xfe01, '2018-2019 201c-201d 210b 2110 2112 211b 212c 2130-2131 2133 3001-3002'
    + ' 31c6 31cf 31dd ff01 ff0c ff0e ff1a-ff1b ff1f 13093 13132 13139 13187'
    + ' 131b1 131ee 131f8-131fa 13257 1327f 1328b 132a4 13308 13312-13314'
    + ' 1331b 13321-13322 13331 133e8 13419 13f1f 14274 1d49c 1d49e-1d49f'
    + ' 1d4a2 1d4a5-1d4a6 1d4a9-1d4ac 1d4ae-1d4b5'],
  [0xfe02, '2018-2019 201c-201d 13117 13139 13183 131a0 131ba 131ee 13216 1327b'
    + ' 132a4 132e7 132e9 132f8 132fd 13302-13303 13310-13314 1331c 13321'
    + ' 13331 1334a 13361 13373 1337d 13385 133af-133b0 133bf 133db 133dd'
    + ' 13419 1342c 1342e 14274 1d4cf'],
  [0xfe03, '13012 130b8 130ba 1310f 1312f 13139 13184 1319c-1319d 1319f 131b1'
    + ' 131db 13205 13296 13338 13419'],
  [0xfe04, '13139 1340d'],
  [0xfe05, '13139 14274'],
  [0xfe06, '1312f 13139 13184 131db 131ee 13205 132a4 132e9 1332b 13338'
    + ' 13370-13371 13419 14274'],
].map(([selector, bases]) => [selector, codePoints(bases)]))
const EMOJI = codePoints('23 2a 30-39 a9 ae 203c 2049 2122 2139 2194-2199 21a9-21aa 231a-231b 2328'
  + ' 23cf 23e9-23f3 23f8-23fa 24c2 25aa-25ab 25b6 25c0 25fb-25fe 2600-2604 260e'
  + ' 2611 2614-2615 2618 261d 2620 2622-2623 2626 262a 262e-262f 2638-263a 2640'
  + ' 2642 2648-2653 265f-2660 2663 2665-2666 2668 267b 267e-267f 2692-2697 2699'
  + ' 269b-269c 26a0-26a1 26a7 26aa-26ab 26b0-26b1 26bd-26be 26c4-26c5 26c8'
  + ' 26ce-26cf 26d1 26d3-26d4 26e9-26ea 26f0-26f5 26f7-26fa 26fd 2702 2705'
  + ' 2708-270d 270f 2712 2714 2716 271d 2721 2728 2733-2734 2744 2747 274c 274e'
  + ' 2753-2755 2757 2763-2764 2795-2797 27a1 27b0 27bf 2934-2935 2b05-2b07'
  + ' 2b1b-2b1c 2b50 2b55 3030 303d 3297 3299 1f004 1f170-1f171 1f17e-1f17f'
  + ' 1f202 1f21a 1f22f 1f237 1f30d-1f30f 1f315 1f31c 1f321 1f324-1f32c 1f336'
  + ' 1f378 1f37d 1f393 1f396-1f397 1f399-1f39b 1f39e-1f39f 1f3a7 1f3ac-1f3ae'
  + ' 1f3c2 1f3c4 1f3c6 1f3ca-1f3ce 1f3d4-1f3e0 1f3ed 1f3f3 1f3f5 1f3f7 1f408'
  + ' 1f415 1f41f 1f426 1f43f 1f441-1f442 1f446-1f449 1f44d-1f44e 1f453 1f46a'
  + ' 1f47d 1f4a3 1f4b0 1f4b3 1f4bb 1f4bf 1f4cb 1f4da 1f4df 1f4e4-1f4e6'
  + ' 1f4ea-1f4ed 1f4f7 1f4f9-1f4fb 1f4fd 1f508 1f50d 1f512-1f513 1f549-1f54a'
  + ' 1f550-1f567 1f56f-1f570 1f573-1f579 1f587 1f58a-1f58d 1f590 1f5a5 1f5a8'
  + ' 1f5b1-1f5b2 1f5bc 1f5c2-1f5c4 1f5d1-1f5d3 1f5dc-1f5de 1f5e1 1f5e3 1f5e8'
  + ' 1f5ef 1f5f3 1f5fa 1f610 1f687 1f68d 1f691 1f694 1f698 1f6ad 1f6b2'
  + ' 1f6b9-1f6ba 1f6bc 1f6cb 1f6cd-1f6cf 1f6e0-1f6e5 1f6e9 1f6f0 1f6f3')
// The blocks of variation selectors, as those tables write them out as ranges.
const BLOCKS = [[0xfe00, 0xfe0f], [0xe0100, 0xe01ef]]
// The compatibility jamo but their filler.
const JAMO = [[0x3131, 0x3163], [0x3165, 0x318e]]

// The code point before `at` in `text`, a pair of surrogates read as one.
function codePointBefore(text, at) {
  if (at === 0) return undefined
  const pair = at >= 2 ? text.codePointAt(at - 2) : 0
  return pair > 0xffff ? pair : text.codePointAt(at - 1)
}
const within = (code, ...ranges) => code !== undefined && ranges.some(([from, to]) => code >= from && code <= to)

// Whether the one shown as `code` at `at` hides nothing: a Hangul filler
// composing Hangul (the initial consonant's before a vowel, a syllable with
// none, or the vowel's after an initial consonant, one with none), or a
// compatibility or halfwidth jamo's among those jamo, as a codepage's table
// lists them, though not one after a syllable, a name that reads as it; a
// variation sequence Unicode registers; a block of selectors written out as a
// range in a table (`VS1-VS16`); or an emoji's presentation selector doubled,
// as copying text leaves it.
function benign(text, at, code) {
  const end = at + (code > 0xffff ? 2 : 1)
  const after = text.codePointAt(end), before = codePointBefore(text, at)
  switch (code) {
    case 0x115f: return within(after, [0x1161, 0x11a7], [0xd7b0, 0xd7c6])
    case 0x1160: return within(before, [0x1100, 0x115e], [0xa960, 0xa97c])
    case 0x3164: return within(before, ...JAMO) || within(after, ...JAMO)
    case 0xffa0: return within(before, [0xffa1, 0xffdc]) || within(after, [0xffa1, 0xffdc])
    default: return (code === 0xfe0e || code === 0xfe0f ? EMOJI.has(before) : STANDARDIZED.get(code)?.has(before))
      || BLOCKS.some(([from, to]) => code === from && text[end] === '-' && text.codePointAt(end + 1) === to
        || code === to && text[at - 1] === '-' && codePointBefore(text, at - 1) === from)
      || (code === 0xfe0e || code === 0xfe0f) && before === code && PICTOGRAPH_BEFORE.test(text.slice(Math.max(0, at - 3), at - 1))
  }
}

// How many of each a text holds, by code point, or null for none: each one
// a code viewer shows (passed), visited alone, not each character it shows. `from`:
// where to look from, as the first character past ASCII, since all of them are.
export function invisibleCharacters(text, from = 0) {
  let found = null
  INVISIBLE_UNITS.lastIndex = from
  for (let match = INVISIBLE_UNITS.exec(text); match; match = INVISIBLE_UNITS.exec(text)) {
    const at = match.index, code = text.codePointAt(at)
    if (!INVISIBLE.test(String.fromCodePoint(code))) continue
    const next = passed(text, at, code, false)
    if (next !== -1) INVISIBLE_UNITS.lastIndex = next
    else if (!benign(text, at, code)) {
      found ??= new Map()
      found.set(code, (found.get(code) ?? 0) + 1)
    }
  }
  return found
}

// Letters out of place in a word of more than one script, as a look-alike
// spells a name or a host other than the one it reads as (`food` or
// `google.com` with a Cyrillic `o`, U+043E): a word a run of letters, marks,
// digits, `_` and `$`, those of Common and Inherited script of none, as are
// the default-ignorables (Invisible's fillers). As UTS #39's Highly
// Restrictive level has it, a word of one script is fine, as is one of Latin,
// Han and kana, of Latin, Han and Bopomofo, or of Latin, Han and Hangul. Not
// a word wholly of a script that reads as another (`ape` spelled in
// Cyrillic), as most of some scripts' words would be.
const WORD = String.raw`\p{L}\p{M}\p{Nd}_$`
const NONE = String.raw`\p{sc=Zyyy}\p{sc=Zinh}\p{Default_Ignorable_Code_Point}`
// A word's character of a script but Latin, which one of mixed scripts
// holds: past Latin-1, as all are, told first, which passes the rest faster.
const FOREIGN = new RegExp(String.raw`(?=[^\0-\xFF])[[${WORD}]--[\p{sc=Latn}${NONE}]]`, 'gv')
export const NON_LATIN = new RegExp(FOREIGN.source, 'v')
const NO_SCRIPT = new RegExp(`[${NONE}]`, 'uy')
const WORD_CHAR = new RegExp(`[${WORD}]`, 'uy')

// The scripts by their codes (Unicode 17.0.0), the most met first: those this
// engine knows, as one with older tables knows no letter of a newer script.
const SCRIPTS = ('Latn Cyrl Grek Hani Hira Kana Hang Bopo Arab Hebr Armn Geor Thai Deva Adlm Aghb Ahom Armi Avst Bali Bamu'
  + ' Bass Batk Beng Berf Bhks Brah Brai Bugi Buhd Cakm Cans Cari Cham Cher Chrs Copt Cpmn Cprt Diak Dogr Dsrt'
  + ' Dupl Egyp Elba Elym Ethi Gara Glag Gong Gonm Goth Gran Gujr Gukh Guru Hano Hatr Hluw Hmng Hmnp Hung Ital'
  + ' Java Kali Kawi Khar Khmr Khoj Kits Knda Krai Kthi Lana Laoo Lepc Limb Lina Linb Lisu Lyci Lydi Mahj Maka'
  + ' Mand Mani Marc Medf Mend Merc Mero Mlym Modi Mong Mroo Mtei Mult Mymr Nagm Nand Narb Nbat Newa Nkoo Nshu'
  + ' Ogam Olck Onao Orkh Orya Osge Osma Ougr Palm Pauc Perm Phag Phli Phlp Phnx Plrd Prti Rjng Rohg Runr Samr'
  + ' Sarb Saur Sgnw Shaw Shrd Sidd Sidt Sind Sinh Sogd Sogo Sora Soyo Sund Sunu Sylo Syrc Tagb Takr Tale Talu'
  + ' Taml Tang Tavt Tayo Telu Tfng Tglg Thaa Tibt Tirh Tnsa Todr Tols Toto Tutg Ugar Vaii Vith Wara Wcho Xpeo'
  + ' Xsux Yezi Yiii Zanb').split(' ').flatMap(code => {
  try {
    return [{ code, char: new RegExp(String.raw`\p{sc=${code}}`, 'uy') }]
  } catch {
    return []
  }
})
const UNKNOWN = { code: 'Zzzz', char: /\p{sc=Zzzz}/uy }
const isOf = ({ char }, text, at) => {
  char.lastIndex = at
  return char.test(text)
}
// The script of the character at `at`, the last found tried first.
let last = UNKNOWN
function scriptAt(text, at) {
  if (!isOf(last, text, at)) last = SCRIPTS.find(script => isOf(script, text, at)) ?? UNKNOWN
  return last.code
}

// A script's name by its code, and the script a code point is of.
const SCRIPT_NAMES = new Intl.DisplayNames('en', { type: 'script' })
export const scriptName = code => SCRIPT_NAMES.of(code)
export const scriptOf = code => scriptAt(String.fromCodePoint(code), 0)

// A run read a stretch at a time, as a regular expression's loop over a
// megabyte past Latin-1 runs out of stack: where one from `at` stops.
const STRETCH = 4096
function runEnd(run, text, at) {
  for (let from = at; ; from = run.lastIndex) {
    run.lastIndex = from
    run.test(text)
    if (run.lastIndex - from < STRETCH) return run.lastIndex
  }
}
// A pattern's loop over a run of `unit`s (a source, or what makes one where
// it holds such a loop) read so in one match, as one of alternatives runs
// out within Latin-1 too: whole stretches (a lookahead's, matched again by
// its name), then up to one more a unit at a time, at least one after any
// stretch, so each end is read one way, and what backtracks into it tries
// them in turn as the loop would. Its units each read one way, or another
// only to end the run (a string's `\` before CRLF), as a stretch short of
// its length tries every way. Each of its names its own.
let stretches = 0
export function stretched(unit) {
  const name = `stretch${stretches++}`, source = typeof unit === 'function' ? unit : () => unit
  return String.raw`(?:(?:(?=(?<${name}>(?:${source()}){${STRETCH}}))\k<${name}>)+(?:${source()}){1,${STRETCH}}|(?:${source()}){0,${STRETCH}})`
}
// A word; one of `scripts` or of no script; and a passage of such words and
// what lies between them.
const WORD_RUN = new RegExp(`[${WORD}]{0,${STRETCH}}`, 'uy')
const scriptsOf = scripts => `[${scripts.map(code => String.raw`\p{sc=${code}}`).join('')}${NONE}]`
const wordOf = scripts => new RegExp(String.raw`[[${WORD}]&&${scriptsOf(scripts)}]{0,${STRETCH}}`, 'vy')
const passageOf = scripts => new RegExp(String.raw`[^[${WORD}]--${scriptsOf(scripts)}]{0,${STRETCH}}`, 'vy')
// The words of the scripts UTS #39 allows together; and a script's word and
// passage, made once asked for, its passage of those it is allowed with.
const TOGETHER = [['Latn', 'Hani', 'Hira', 'Kana'], ['Latn', 'Hani', 'Bopo'], ['Latn', 'Hani', 'Hang']]
const ALLOWED = TOGETHER.map(wordOf)
const RUNS = new Map()
function runsOf(script) {
  if (!RUNS.has(script)) RUNS.set(script, { word: wordOf([script]), passage: passageOf(TOGETHER.find(scripts => scripts.includes(script)) ?? [script]) })
  return RUNS.get(script)
}
const covers = (word, text, start, end) => runEnd(word, text, start) === end

// Where the word holding `at` starts, from `floor` on.
function wordStart(text, at, floor) {
  let start = at
  while (start > floor) {
    const back = start - (codePointBefore(text, start) > 0xffff ? 2 : 1)
    WORD_CHAR.lastIndex = back
    if (!WORD_CHAR.test(text)) break
    start = back
  }
  return start
}

// Each letter of a word of mixed scripts but its main script's, the most of
// its letters' (Latin on a tie, else the first), to `found`: counted, then
// visited, none kept, as a word can be a megabyte long.
function misplaced(text, start, end, found) {
  const letters = visit => {
    for (let at = start; at < end; at += text.codePointAt(at) > 0xffff ? 2 : 1) {
      NO_SCRIPT.lastIndex = at
      if (!NO_SCRIPT.test(text)) visit(at, scriptAt(text, at))
    }
  }
  const counts = new Map()
  letters((at, script) => counts.set(script, (counts.get(script) ?? 0) + 1))
  let home = 'Latn'
  for (const [script, times] of counts) if (times > (counts.get(home) ?? 0)) home = script
  letters((at, script) => {
    if (script !== home) found(at, text.codePointAt(at), script, home)
  })
}

// Each letter out of place in a text, in order, as `found(at, code point, its
// script, its word's)`, by their scripts' codes; `from`: where to look from,
// as the first character past ASCII. From a word holding a letter of a script
// but Latin, the passage of that script's words is read as one run; the word
// it stops at, holding a letter of another, is read whole, and on from it.
export function mixedScripts(text, found, from = 0) {
  FOREIGN.lastIndex = from
  for (let floor = 0; FOREIGN.test(text); FOREIGN.lastIndex = floor) {
    const at = FOREIGN.lastIndex - (codePointBefore(text, FOREIGN.lastIndex) > 0xffff ? 2 : 1)
    const stop = runEnd(runsOf(scriptAt(text, at)).passage, text, wordStart(text, at, floor))
    if (stop === text.length) return
    const start = wordStart(text, stop, floor)
    const end = runEnd(WORD_RUN, text, start)
    if (!covers(runsOf(scriptAt(text, stop)).word, text, start, end) && !ALLOWED.some(word => covers(word, text, start, end))) misplaced(text, start, end, found)
    floor = end
  }
}
