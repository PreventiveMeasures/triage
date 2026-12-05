// The Lit-template minifier build.js runs over every source file.
//
// minify-html-literals joins a template's parts around the placeholder
// `@TEMPLATE_EXPRESSION();`, whose semicolon the CSS minifier reads as a
// declaration end: `style="--w: ${n}ch"` became `style="--w:${n}"`, unit lost.
// So HTML minifies with CSS minification off. Static `css` templates go
// through esbuild instead (the bundled clean-css drops @container wrappers);
// interpolated CSS is left alone.
//
// A nested template is an inline fragment, so whitespace at its edge beside
// text or an expression is a word's space (`merged${by ? html` by …`}`):
// it is kept as one space. Beside a tag or a line break it still goes.
import { transformSync } from 'esbuild'
import { defaultShouldMinifyCSS, defaultStrategy, minifyHTMLLiterals } from 'minify-html-literals'

const SPACED_START = /^[\t ]+[^\s<]/u
const SPACED_END = /[^\s>][\t ]+$/u
// An unquoted binding right before a tag's `/>`, `<path d=${d}/>`: Lit reads
// the slash as the tag's, but the minifier reads it into the value it quotes,
// `d="${d}/"`, and so takes the tag for an open one, the next as its child.
// A space ends the value first, as Lit's reading has it.
const SLASH_AFTER_BINDING = /(=@TEMPLATE_EXPRESSION_*\(\);)\/>/gu
function minifyFragment(html, options = {}) {
  const out = defaultStrategy.minifyHTML(html.replace(SLASH_AFTER_BINDING, '$1 />'), { ...options, minifyCSS: false })
  const start = SPACED_START.test(html) && !/^\s/u.test(out) ? ' ' : ''
  const end = SPACED_END.test(html) && !/\s$/u.test(out) ? ' ' : ''
  return `${start}${out}${end}`
}

const litStrategy = {
  ...defaultStrategy,
  minifyHTML: minifyFragment,
  minifyCSS: (css) => transformSync(css, { loader: 'css', minify: true }).code.trim(),
}

// Returns the minified source, or null when the file holds no
// tagged templates to minify (the library's own "nothing to do").
export function minifyLitSource(source, fileName) {
  const result = minifyHTMLLiterals(source, {
    fileName, strategy: litStrategy,
    // SVG fragments have no <svg> wrapper here. Parsing them as HTML turns
    // self-closing shapes into parents and appends '/' to unquoted fills.
    // Leave svg`…` alone; complete SVGs inside html`…` remain safe to minify.
    shouldMinify: (template) => !!template.tag?.toLowerCase().includes('html'),
    shouldMinifyCSS: (template) => template.parts.length === 1 && defaultShouldMinifyCSS(template),
  })
  return result ? result.code : null
}
