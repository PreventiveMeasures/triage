// The build's Lit-template minifier (build-lit-minify.js), held to
// what it must not do.
//
// The library's placeholder ends in a semicolon, so with CSS
// minification on, a `style` attribute loses everything after its
// first expression — the unit the value needed, and any declaration
// that followed. Nothing in the app's own tests can see that: `serve`
// doesn't minify, so the templates under test are the ones that
// work. Only the built bundle carries the damage, which is how a
// collapsed export-preview gutter and a terminal note that stopped
// fading both reached a release.
//
// These pin the property, not the setting: a style attribute's
// expression keeps what follows it, whitespace is still collapsed
// (so the fix isn't "stop minifying"), and `css` templates are still
// minified (so it isn't "turn CSS minification off" either).
import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

const { minifyLitSource } = await import('../build-lit-minify.js')

const minify = (src) => minifyLitSource(src, 'probe.js') ?? src

describe('build: minifying Lit templates', () => {
  it('keeps the unit after an expression in a style attribute', () => {
    // ui/view/dialogs/export-view-dialog.js: the export preview's
    // gutter width. Without the unit `calc(2 + 1.4rem)` is invalid,
    // the grid loses its columns, and every line takes two rows.
    const out = minify('html`<div class="evd-lines" style="--evd-lineno-width: ${String(n).length}ch">x</div>`')
    assert.match(out, /\$\{String\(n\)\.length\}ch/u)
  })

  it('keeps a time unit too', () => {
    // ui/terminal.js: the silenced-gap note's fade. A bare number is
    // not a <time>, so the animation it feeds never runs.
    const out = minify('html`<div class="note" style="--dwell-out: ${d}ms">${t}</div>`')
    assert.match(out, /\$\{d\}ms/u)
  })

  it('keeps the declarations after the one holding an expression', () => {
    const out = minify('html`<div style="--w: ${n}ch; color: red">x</div>`')
    assert.match(out, /\$\{n\}ch/u)
    assert.match(out, /color: ?red/u)
  })

  it('still collapses the HTML around the templates', () => {
    const out = minify('html`<div   class="a">\n  <span> hi </span>\n</div>`')
    assert.equal(out, 'html`<div class="a"><span>hi</span></div>`')
  })

  it('keeps a nested template\'s edge spaces beside text or an expression, which are a word\'s', () => {
    // ui/view/dialogs/repository-item-dialog.js: a merged pull request
    // read "mergedby Nikita", its branch "feature→ main".
    assert.equal(minify('html`<span>merged${by ? html` by <strong>${by}</strong>` : nothing} ${at}</span>`'),
      'html`<span>merged${by ? html` by <strong>${by}</strong>` : nothing} ${at}</span>`')
    assert.equal(minify('html`<code>${head}</code>${base ? html` → <code>${base}</code>` : nothing}`'),
      'html`<code>${head}</code>${base ? html` → <code>${base}</code>` : nothing}`')
    assert.equal(minify('html`${n} items  `'), 'html`${n} items `', 'one space, at either edge')
    assert.equal(minify('html`  ${n}`'), 'html` ${n}`')
  })

  it('keeps a nested template\'s edge space beside an inline tag too, or just within one', () => {
    // ui/view/repository-pulse.js: today's tip read "Thu, Oct 15today";
    // ui/view/landing-managed.js: a total read "3/ 4".
    assert.equal(minify('html`<span>${day}${today ? html` <span>today</span>` : nothing}</span>`'),
      'html`<span>${day}${today ? html` <span>today</span>` : nothing}</span>`')
    assert.equal(minify('html`<b>${done}</b>${total ? html`<span> / ${total}</span>` : nothing}`'),
      'html`<b>${done}</b>${total ? html`<span> / ${total}</span>` : nothing}`')
    assert.equal(minify('html`<span class="a > b"><em>  ${from} →  </em></span>`'), 'html`<span class="a > b"><em> ${from} → </em></span>`')
    assert.equal(minify('html` <button  @click=${go}>${name}</button>  `'), 'html` <button @click="${go}">${name}</button> `')
    assert.equal(minify('html`<span>\n      ${a}\n    </span>`'), 'html`<span>${a}</span>`', 'none for a line\'s break')
  })

  it('still drops a template\'s edge whitespace beside a block\'s tag, or a line\'s break and indent', () => {
    assert.equal(minify('html`\n    <li>${x}</li>\n  `'), 'html`<li>${x}</li>`')
    assert.equal(minify('html` <li>${x}</li> `'), 'html`<li>${x}</li>`')
    assert.equal(minify('html`<li> ${x} </li>`'), 'html`<li>${x}</li>`')
    assert.equal(minify('html`\n      ${a}\n      ${b}\n    `'), 'html`${a} ${b}`')
  })

  it('preserves SVG sibling shapes, labels, and dynamic fills in production', () => {
    const source = 'svg`<rect width="14" height="14" fill=${color}/><text fill=${ink}>${label}</text>`'
    assert.equal(minify(source), source)
    const siblings = 'svg`<path d="M0 0h8v8Z"/><circle cx="4" cy="4" r="2"/>`'
    assert.equal(minify(siblings), siblings)
  })

  it('keeps the slash of a self-closing tag out of an unquoted binding before it', () => {
    // ui/view/workspace-content.js: a workspace's report and bundle rows.
    // Quoted with the slash in it, `d="${d}/"`, the path data was invalid,
    // so the icon never drew and each row logged an error.
    assert.equal(minify('html`<svg viewBox="0 0 1 1"><path d=${d}/></svg>`'), 'html`<svg viewBox="0 0 1 1"><path d="${d}"/></svg>`')
    // Read as an open tag, a shape took the next as its child.
    assert.equal(minify('html`<svg><circle r=${r}/><path d="M0 0"/></svg>`'), 'html`<svg><circle r="${r}"/><path d="M0 0"/></svg>`')
    // A slash in a quoted value is the value's.
    assert.equal(minify('html`<a href="${base}/">x</a>`'), 'html`<a href="${base}/">x</a>`')
  })

  it('still minifies a `css` tagged template', () => {
    // These are whole component sheets (ui/managed/pages.js), and the
    // library minifies them down a different path — one the style
    // attribute fix must not take with it.
    const out = minify('css`.a {  color : red ;  }`')
    assert.equal(out, 'css`.a{color:red}`')
  })

  it('keeps responsive rules inside their container instead of applying them globally', () => {
    const out = minify('css`.bundle-stats { display: grid; grid-template-columns: repeat(4, max-content); } @container scan-page (max-width: 34rem) { .bundle-stats { grid-template-columns: repeat(2, minmax(0, 1fr)); } .metric { gap: .5rem; } }`')
    assert.equal(out, 'css`.bundle-stats{display:grid;grid-template-columns:repeat(4,max-content)}@container scan-page (max-width: 34rem){.bundle-stats{grid-template-columns:repeat(2,minmax(0,1fr))}.metric{gap:.5rem}}`')
  })

  it('preserves interpolated CSS values and units without inserting placeholder syntax', () => {
    const source = 'css`.a { width: ${size}rem; color: ${color}; } @container pane (width < 30rem) { .a { width: 100%; } }`'
    assert.equal(minify(source), source)
  })

  it('passes a file with no templates through untouched', () => {
    assert.equal(minifyLitSource('export const a = 1\n', 'probe.js'), null)
  })
})
