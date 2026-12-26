import assert from 'node:assert/strict'
import { test } from 'node:test'
import { controlMarkup, controlParts, hasControls, hasShownControls } from '../ui/view/control-chars.js'
import { invisibleCharacters, mixedScripts } from '../risk/files/characters.js'
import { sourceText } from '../ui/view/source-text.js'

// Parts as text, a box as [label|tooltip].
const parts = list => list.map(part => typeof part === 'string' ? part : `[${part.values[1]}|${part.values[0]}]`).join('')

test('controls, format characters, lone surrogates and separators show as labelled boxes', () => {
  assert.equal(parts(controlParts('a\u0000b\u001Bc\u007Fd\u0085e\u009Bf')),
    'a[NUL|U+0000 NULL]b[ESC|U+001B ESCAPE]c[DEL|U+007F DELETE]d[NEL|U+0085 NEXT LINE]e[CSI|U+009B CONTROL SEQUENCE INTRODUCER]f')
  assert.equal(parts(controlParts('if (x\u202E) {\u2066}')), 'if (x[RLO|U+202E RIGHT-TO-LEFT OVERRIDE]) {[LRI|U+2066 LEFT-TO-RIGHT ISOLATE]}')
  assert.equal(parts(controlParts('\uFEFFa\u200Bb\u00ADc')), '[BOM|U+FEFF ZERO WIDTH NO-BREAK SPACE]a[ZWSP|U+200B ZERO WIDTH SPACE]b[SHY|U+00AD SOFT HYPHEN]c')
  assert.equal(parts(controlParts('a\u2028b\u2029c')), 'a[LS|U+2028 LINE SEPARATOR]b[PS|U+2029 PARAGRAPH SEPARATOR]c')
  assert.equal(parts(controlParts('lone \uD800, pair 😀')), 'lone [U+D800|U+D800 lone surrogate], pair 😀')
  assert.equal(parts(controlParts('\u0600')), '[U+0600|U+0600 format character]', 'one without a name goes by its number')
  assert.equal(parts(controlParts('x\u{E0068}\u{E0069}')), 'x[h|U+E0068 TAG h][i|U+E0069 TAG i]', 'tags read as the text they hide')
})

test('the controls run C0 but tab and newline, DEL, and C1 to U+009F; the character after them is text', () => {
  const controls = [...Array.from({ length: 0x20 }, (_, i) => i).filter(code => code !== 0x09 && code !== 0x0A), ...Array.from({ length: 0x21 }, (_, i) => 0x7F + i)]
  const text = String.fromCodePoint(...controls)
  assert.equal(controlParts(text).length, controls.length, 'each one a box')
  assert.equal(parts(controlParts('\u009F\u00A1')), '[APC|U+009F APPLICATION PROGRAM COMMAND]\u00A1', 'past the no-break space, boxed as a space')
})

test('what reads as a space or as nothing, though it is another character, shows as a labelled box', () => {
  assert.equal(parts(controlParts('a\u00A0b\u3000c\u2009d')),
    'a[NBSP|U+00A0 NO-BREAK SPACE]b[IDSP|U+3000 IDEOGRAPHIC SPACE]c[THSP|U+2009 THIN SPACE]d', "Unicode's other spaces")
  assert.equal(parts(controlParts('const x\u3164 = 1')), 'const x[HF|U+3164 HANGUL FILLER] = 1', 'a letter that draws as nothing, making another name')
  assert.equal(parts(controlParts('\u115F\u1160\uFFA0\u2800')),
    '[HCF|U+115F HANGUL CHOSEONG FILLER][HJF|U+1160 HANGUL JUNGSEONG FILLER][HWHF|U+FFA0 HALFWIDTH HANGUL FILLER][BLANK|U+2800 BRAILLE PATTERN BLANK]')
  assert.equal(parts(controlParts('a\u034Fb')), 'a[CGJ|U+034F COMBINING GRAPHEME JOINER]b')
  assert.equal(parts(controlParts('x\uFE0F y\u{E0101}')), 'x[VS16|U+FE0F VARIATION SELECTOR-16] y[VS18|U+E0101 VARIATION SELECTOR-18]', 'a variation selector after a letter')
  assert.equal(parts(controlParts('id1\uFE0F')), 'id1[VS16|U+FE0F VARIATION SELECTOR-16]', 'or a digit, no keycap after it')
  assert.equal(parts(controlParts('x\uFE0F\u20E3')), 'x[VS16|U+FE0F VARIATION SELECTOR-16]\u20E3', 'or a keycap mark after what no keycap is')
  assert.equal(parts(controlParts('1\uFE0E\u20E3')), '1[VS15|U+FE0E VARIATION SELECTOR-15]\u20E3', 'or the text selector in a keycap, which takes the emoji one')
  assert.equal(parts(controlParts('\u{1F02C}\uFE0F \u{1F02C}\u200D\u{1F02D}')),
    '[U+1F02C|U+1F02C unassigned code point][VS16|U+FE0F VARIATION SELECTOR-16] [U+1F02C|U+1F02C unassigned code point][ZWJ|U+200D ZERO WIDTH JOINER][U+1F02D|U+1F02D unassigned code point]',
    'or a joiner, beside a code point reserved for emoji to come')
  assert.equal(parts(controlParts('\u180B')), '[U+180B|U+180B invisible character]', 'one unnamed, as invisible')
  const drawn = '❤\uFE0F ☺\uFE0E 1\uFE0F\u20E3 #\uFE0F\u20E3'
  assert.deepEqual(controlParts(drawn), [drawn], "an emoji's own presentation selectors and keycaps stay text")
  assert.equal(hasControls('a b'), false, 'an ASCII space is none')
})

test('private use characters, noncharacters and unassigned code points show by number', () => {
  assert.equal(parts(controlParts('\uE0B0\u{F0000}')), '[U+E0B0|U+E0B0 private use character][U+F0000|U+F0000 private use character]')
  assert.equal(parts(controlParts('\uFFFE\uFDD0\u{10FFFF}')), '[U+FFFE|U+FFFE noncharacter][U+FDD0|U+FDD0 noncharacter][U+10FFFF|U+10FFFF noncharacter]')
  assert.equal(parts(controlParts('\u0378')), '[U+0378|U+0378 unassigned code point]')
})

test('tabs, newlines, CRLF line ends and the joiners and tags of an emoji stay text', () => {
  assert.deepEqual(controlParts('a\tb\nc\r\nd'), ['a\tb\nc\r\nd'])
  assert.equal(hasControls('a\tb\nc'), false)
  const emoji = '👩\u{1F3FD}\u200D💻 ❤\uFE0F\u200D🔥 🏴\u{E0067}\u{E0062}\u{E0073}\u{E0063}\u{E0074}\u{E007F}'
  assert.deepEqual(controlParts(emoji), [emoji])
  assert.equal(parts(controlParts('a\u200Db')), 'a[ZWJ|U+200D ZERO WIDTH JOINER]b', 'a joiner between letters shows')
  assert.equal(parts(controlParts('🏴\u{E0067}\u{E0062}')), '🏴[g|U+E0067 TAG g][b|U+E0062 TAG b]', 'tags no cancel tag ends name no flag')
})

test('tags after a black flag show, as the text they hide, but those of a subdivision flag Unicode recommends', () => {
  assert.equal(parts(controlParts('🏴\u{E0053}\u{E0045}\u{E007F}')), '🏴[S|U+E0053 TAG S][E|U+E0045 TAG E][CANCEL|U+E007F CANCEL TAG]')
  const flags = ['gbeng', 'gbsct', 'gbwls'].map(code => `🏴${[...code].map(c => String.fromCodePoint(0xE0000 + c.codePointAt(0))).join('')}\u{E007F}`)
  assert.deepEqual(flags.map(flag => controlParts(flag).length), [1, 1, 1], 'England, Scotland, Wales')
})

test('the invisible characters text is hidden in are counted where they show, but those that hide nothing', () => {
  assert.deepEqual(invisibleCharacters('|\u{E0151}\u{E0151}\u{E0156} \u3164 x\u{E0068}'), new Map([[0xE0151, 2], [0xE0156, 1], [0x3164, 1], [0xE0068, 1]]),
    'a payload in selectors, a filler naming a variable, a tag')
  assert.deepEqual(invisibleCharacters('a\u{E0141}b\u{E0142} ☀\uFE00 中\u{E01EF} 🏻\uFE0F'),
    new Map([[0xE0141, 1], [0xE0142, 1], [0xFE00, 1], [0xE01EF, 1], [0xFE0F, 1]]), 'after a letter, or after what Unicode registers no such variant of')
  assert.deepEqual(invisibleCharacters('가\u3164 = \u3164\u3164'), new Map([[0x3164, 3]]), 'a filler after a syllable, or beside another')
  assert.deepEqual(invisibleCharacters('🛠\uFE0F\uFE0F\uFE0F a\u{E0141}-\u{E0142}b'), new Map([[0xFE0F, 1], [0xE0141, 1], [0xE0142, 1]]),
    'a selector past an emoji\'s doubled one, selectors around a hyphen that are no block')
  assert.deepEqual(invisibleCharacters('x\uFE00-\uFE05 🛠\uFE0E\uFE0F'), new Map([[0xFE00, 1], [0xFE05, 1], [0xFE0F, 1]]),
    'a range that is no whole block, an emoji\'s selector followed by the other')
  assert.deepEqual(invisibleCharacters('🏴\u{E0053}\u{E007F}'), new Map([[0xE0053, 1], [0xE007F, 1]]), 'a flag Unicode doesn\'t recommend')
  assert.equal(invisibleCharacters('❤\uFE0F ☺\uFE0E 📄\uFE0F 1\uFE0F\u20E3 🛠\uFE0F\uFE0F 🏴\u{E0067}\u{E0062}\u{E0073}\u{E0063}\u{E0074}\u{E007F}'), null,
    'an emoji\'s own selectors, doubled as copying leaves them, a keycap, a flag')
  assert.equal(invisibleCharacters('caps: "\u2229\uFE00", [Install](#\uFE0F-install)'), null, 'variants Unicode registers: an HTML entity\'s, a heading anchor\'s')
  assert.equal(invisibleCharacters('ㅣ\u3164ㅥ \u115F\u1161 \u1100\u1160 \uFFA1\uFFA0'), null, 'fillers composing Hangul, or among jamo')
  // acorn\'s table of the characters a name may hold past its first.
  assert.equal(invisibleCharacters('\uFB1E\uFE00-\uFE0F\uFE20-\uFE2F\u17B4-\u17D3\u180B-\u180D a\u034Fb'), null,
    'a block of selectors in such a table, the other marks that show as nothing')
  assert.equal(invisibleCharacters('\uFEFFa\u200Bb\u00ADc\u00A0d\u001B'), null, 'format characters, spaces, controls')
  assert.deepEqual(invisibleCharacters('\u3164 = \u3164', 4), new Map([[0x3164, 1]]), 'looked for from where it is told to, as the first character past ASCII')
  const run = `x${'\uFE0F'.repeat(1000)}`
  assert.equal(controlParts(run).length, 1001, 'a long run, each a box')
  assert.deepEqual(invisibleCharacters(run), new Map([[0xFE0F, 1000]]))
})

test('letters out of place in a word of another script are found, but not words of one script or of those UTS #39 allows together', () => {
  const found = (text, from) => {
    const letters = []
    mixedScripts(text, (at, code, script, home) => letters.push([at, code.toString(16), script, home]), from)
    return letters
  }
  assert.deepEqual(found('const f\u043E\u043Ed = r\u0435quire'), [[7, '43e', 'Cyrl', 'Latn'], [8, '43e', 'Cyrl', 'Latn'], [14, '435', 'Cyrl', 'Latn']], 'Cyrillic in Latin')
  assert.deepEqual(found('p\u03BFrt'), [[1, '3bf', 'Grek', 'Latn']], 'Greek in Latin')
  assert.deepEqual(found('fetch(\'https://g\u043E\u043Egle.com/x\')', 16), [[16, '43e', 'Cyrl', 'Latn'], [17, '43e', 'Cyrl', 'Latn']], 'a host in a string, from the first past ASCII')
  assert.deepEqual(found('\u043F\u0440\u0438b\u0435\u0442'), [[3, '62', 'Latn', 'Cyrl']], 'the script of most of a word\'s letters its own')
  assert.deepEqual(found(`${'a'.repeat(10000)}\u043E`), [[10000, '43e', 'Cyrl', 'Latn']], 'a word longer than a stretch')
  for (const text of ['привет мир', 'Reactコンポーネントを使う', '使用npm安装 npm으로 ㄅㄆ中文',
    'my_var$1 = x2 + _$', 'cafe\u0301 nai\u0308ve', 'x\u3164 = \u{1D41A}', '\u0430\u0440\u0435', '']) {
    assert.deepEqual(found(text), [], text)
  }
})

test('a letter out of place shows as it is, marked, its tooltip naming it and its word\'s script', () => {
  assert.equal(parts(controlParts('const f\u043E\u043Ed, \u041Ek\u001B')),
    'const f[\u043E|CYRILLIC SMALL LETTER O, U+043E, in a Latin word][\u043E|CYRILLIC SMALL LETTER O, U+043E, in a Latin word]d, '
    + '[\u041E|CYRILLIC CAPITAL LETTER O, U+041E, in a Latin word]k[ESC|U+001B ESCAPE]')
  assert.equal(parts(controlParts('p\u03C1o \u043F\u0440\u0438b\u0435\u0442 \u13AApple')),
    'p[\u03C1|GREEK SMALL LETTER RHO, U+03C1, in a Latin word]o \u043F\u0440\u0438[b|LATIN SMALL LETTER B, U+0062, in a Cyrillic word]\u0435\u0442 '
    + '[\u13AA|Cherokee character, U+13AA, in a Latin word]pple')
  assert.equal(controlMarkup('<span class="token keyword">let</span> f<mark class="diff-word">\u043E</mark>od'),
    '<span class="token keyword">let</span> f<mark class="diff-word"><span class="code-look-alike" data-tooltip="CYRILLIC SMALL LETTER O, U+043E, in a Latin word">\u043E</span></mark>od',
    'a word read across tags')
  assert.equal(hasShownControls('f\u043E\u043Ed'), false, 'nothing a copy carries that the viewer doesn\'t show')
  assert.deepEqual(controlParts('привет мир'), ['привет мир'], 'words of one script none')
})

test('a lone CR shows; one ending the text ends a line only where a newline follows it', () => {
  assert.equal(parts(controlParts('a\rb\r\nc\r')), 'a[CR|U+000D CARRIAGE RETURN]b\r\nc[CR|U+000D CARRIAGE RETURN]')
  assert.deepEqual(controlParts('c\r', true), ['c\r'])
})

test('a text has one to show exactly where it holds a box, past those that stay text', () => {
  const emoji = '👩\u{1F3FD}\u200D💻 ❤\uFE0F\u200D🔥 🏴\u{E0067}\u{E0062}\u{E0073}\u{E0063}\u{E0074}\u{E007F}'
  for (const text of ['', 'a\tb\nc\r\nd', emoji, 'c\r\n']) assert.equal(hasShownControls(text), false, JSON.stringify(text))
  for (const text of ['a\u202Eb', 'a\u00A0b', 'x\u{E0068}', 'lone \uD800', `${emoji}\u200B`, 'c\r', 'a\rb']) {
    assert.equal(hasShownControls(text), true, JSON.stringify(text))
  }
  assert.equal(hasShownControls('c\r', true), false, 'a CR ending a line before its newline')
  assert.equal(parts(controlParts('x\uFE0F\u200By')), 'x[VS16|U+FE0F VARIATION SELECTOR-16][ZWSP|U+200B ZERO WIDTH SPACE]y', 'every box found all the same after asking')
})

test('in highlighted markup the boxes go in the text, never in a tag, and a CR before a tag and a newline ends its line', () => {
  const markup = '<span class="token string" data-link="a\u0001b">"a\u0001b"</span>\r<span class="token punctuation">\n</span>x\u001B'
  assert.equal(controlMarkup(markup),
    '<span class="token string" data-link="a\u0001b">"a<span class="code-control" data-tooltip="U+0001 START OF HEADING">SOH</span>b"</span>\r<span class="token punctuation">\n</span>x<span class="code-control" data-tooltip="U+001B ESCAPE">ESC</span>')
  assert.equal(controlMarkup('<b>a\r</b>', true), '<b>a\r</b>')
  assert.equal(controlMarkup('&lt;\u{E003C}'), '&lt;<span class="code-control" data-tooltip="U+E003C TAG &lt;">&lt;</span>', 'labels are escaped')
  const plain = '<span class="token keyword">const</span> a = 1\r\n'
  assert.equal(controlMarkup(plain), plain, 'markup with none is returned as it is')
})

test('a no-break space shows as its box in highlighted source too, linked or not, nested in a token or in a language within another', async () => {
  const { highlight } = await import('../ui/prism.js')
  const box = '<span class="code-control" data-tooltip="U+00A0 NO-BREAK SPACE">NBSP</span>'
  for (const [code, lang] of [['if (x\u00A0== `a\u00A0b${c}`) {}', 'javascript'], ['a\u00A0b\n\n```js\nlet a = "\u00A0"\n```\n', 'markdown'], ['<p title="a\u00A0b">\u00A0&amp;</p>', 'markup']]) {
    for (const resolve of [null, () => null]) {
      const markup = highlight(code, lang, resolve)
      assert.equal(markup.split('\u00A0').length, 3, `${lang}: ${markup}`)
      assert.equal(controlMarkup(markup).split(box).length, 3)
    }
  }
})

test('source text keeps to text nodes Chromium paints, with the boxes between them', () => {
  assert.equal(sourceText('const a = 1\n'), 'const a = 1\n')
  const long = 'x'.repeat(2 ** 20 + 1)
  const nodes = sourceText(`${long}\u001B`)
  assert.equal(nodes.length, 3)
  assert.ok(nodes.slice(0, 2).every(node => typeof node === 'string' && node.length <= 2 ** 20))
  assert.equal(parts(nodes.slice(2)), '[ESC|U+001B ESCAPE]')
})
