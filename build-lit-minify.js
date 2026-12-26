// The Lit-template minifier build.js runs over every source file.
import { transformSync } from 'esbuild'
import { defaultShouldMinifyCSS, defaultStrategy, minifyHTMLLiterals } from 'minify-html-literals'

// A nested template is an inline fragment: whitespace on its line at its edge,
// or just within the tags there, is a word's space (`merged${by ? html` by …`}`).
// The minifier keeps one, but beside a block's tag, only past text: EDGE, taken
// out after.
const SPACED_START = /^(?:<[a-z](?:"[^"]*"|[^">])*>)*[\t ]+\S/u
const SPACED_END = /\S[\t ]+(?:<\/[^>]+>)*$/u
const EDGE = '\uE000'
// `<path d=${d}/>`: Lit reads the slash as the tag's, but the minifier quotes it
// into the value (`d="${d}/"`) and nests the next tag inside. A space ends the value.
const SLASH_AFTER_BINDING = /(=@TEMPLATE_EXPRESSION_*\(\);)\/>/gu
function minifyFragment(html, options = {}) {
  // CSS minification off: it reads the semicolon of the parts' placeholder,
  // `@TEMPLATE_EXPRESSION();`, as a declaration end (`--w: ${n}ch` lost its unit).
  const edged = `${SPACED_START.test(html) ? EDGE : ''}${html}${SPACED_END.test(html) ? EDGE : ''}`
  return defaultStrategy.minifyHTML(edged.replaceAll(SLASH_AFTER_BINDING, '$1 />'), { ...options, minifyCSS: false }).replaceAll(EDGE, '')
}

const litStrategy = {
  ...defaultStrategy,
  minifyHTML: minifyFragment,
  // Static css`…` only (interpolated CSS is left alone); esbuild because the
  // bundled clean-css drops @container wrappers.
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
