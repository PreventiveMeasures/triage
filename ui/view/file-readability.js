// How a file's text reads, as risk tells it (risk/files/readability.js): the
// tags and tooltips the Overview and Compare show.
import { html, nothing } from 'lit'
import { formatBytes } from '../scan/metrics.js'
import { bundleFileLink, bundleFilesAsMap } from '../../common/bundle-sources.js'
import { fileRiskOf } from './file-risk.js'
import { keep } from './kept-entries.js'
import { scriptName, scriptOf } from '../../risk/files/characters.js'
import { NPM_LONG_LINE, OBFUSCATED_COUNTED, OBFUSCATED_NAMES, READABILITY, charactersOf, npmFileReadability, npmLabelMark, npmReadabilityLabels, npmTaggedCategory } from '../../risk/files/readability.js'

export { READABILITY, npmLabelMark, npmReadabilityLabels, npmTaggedCategory } from '../../risk/files/readability.js'

export const npmObfuscationFound = ({ names, loop }) => [names >= OBFUSCATED_NAMES
  && `${names.toLocaleString('en')}${names === OBFUSCATED_COUNTED ? ' or more' : ''} names such as _0x1a2b`, loop && 'while(!![])'].filter(Boolean).join(', and ')

// Risk's reading of the version's own file (null until an npm version's
// arrives); another text, as Compare may pass, is read here.
export function npmFileReadabilityOf(details, path, text) {
  // A symlink reads as nothing.
  if (bundleFileLink(details, path) !== undefined) return null
  if (text === bundleFilesAsMap(details).get(path) && typeof text === 'string') return fileRiskOf(details, path).readability
  return npmFileReadabilityRead(details, path, text)
}

// Read here and kept per version and path: for what the viewer does with a
// file (pretty-printing it), not for tags, which npmFileReadabilityOf shows.
const readByVersion = new WeakMap()
export function npmFileReadabilityRead(details, path, text) {
  const files = keep(readByVersion, details, () => new Map())
  const kept = files.get(path)
  if (kept?.text === text) return kept.read
  const read = npmFileReadability(path, text)
  files.set(path, { text, read })
  return read
}

// `Controls: U+0007 ×3, …`, a mixed-script letter with its script.
function charactersNote(controls, label) {
  const found = charactersOf(controls, label)
  const named = found.slice(0, 6).map(([point, times]) => `U+${point.toString(16).toUpperCase().padStart(4, '0')}${
    label === 'mixed-script' ? ` ${scriptName(scriptOf(point))}` : ''} ×${times.toLocaleString('en')}`)
  return `${READABILITY.get(label).name}: ${named.join(', ')}${found.length > 6 ? `, and ${found.length - 6} more` : ''}`
}

const linesNote = ({ longLines, longest }) => `${longLines.toLocaleString('en')} ${longLines === 1 ? 'line' : 'lines'} over ${NPM_LONG_LINE} characters, the longest ${longest.toLocaleString('en')}`

function readabilityNote(readability) {
  const { average, category, longLines, inlineMap } = readability
  const lines = () => linesNote(readability)
  switch (category) {
    case 'binary': return 'Not UTF-8 text, or holding a NUL: there is no text to read'
    case 'map': return 'A source map'
    case 'inline-map': return `Inline source map, ${formatBytes(inlineMap)}${longLines > 0 ? `; minified: ${lines()}` : ''}`
    case 'minified': return `Minified: ${longLines > 0 ? lines() : `its lines of code ${average.toLocaleString('en')} characters long on average, strings and comments aside, with few spaces`}`
    default: return nothing
  }
}

// How a file reads, its tooltip saying why where it can't be read as it is.
// `brief`, for a file tree, uses the short tag where there is one (Min).
export function npmEncodingTag(readability, brief = false) {
  if (!readability) return nothing
  const category = npmTaggedCategory(readability)
  const { tag, short, mark } = READABILITY.get(category)
  return html`<span class=${`npm-encoding-tag${mark ? ` is-${mark}` : ''}`} data-tooltip=${readabilityNote({ ...readability, category })}>${brief ? short ?? tag : tag}</span>`
}

// ASCII or UTF-8 beside a tag saying something else (Minified, Map); nothing
// where the tag says it already, or for a file that isn't text.
export function npmTextKindTag(readability) {
  const kind = readability?.kind
  if ((kind !== 'ascii' && kind !== 'utf8') || npmTaggedCategory(readability) === kind) return nothing
  return npmEncodingTag({ ...readability, category: kind })
}

// Controls, Invisible, Look-alikes and Long lines, beside the file's tag
// rather than in its place: a minified file can have them too. `marks`
// limits them to those marks, all by default.
export function npmReadabilityFlags(readability, marks = null) {
  const shown = readability ? npmReadabilityLabels(readability).filter(label => ['controls', 'invisible', 'mixed-script', 'long'].includes(label)
    && (marks === null || marks.includes(npmLabelMark(readability, label)))) : []
  if (shown.length === 0) return nothing
  const note = label => label === 'long' ? `${linesNote(readability)}${readability.category === 'long' ? ', among readable ones' : ''}`
    : charactersNote(readability.controls, label)
  return shown.map(label => html`<span class=${`npm-flag-tag is-${npmLabelMark(readability, label)}`} data-tooltip=${note(label)}>${READABILITY.get(label).tag}</span>`)
}

// In a list of files, ASCII (most files) and Map (its name says so) go
// untagged.
export function npmListedReadabilityTag(readability) {
  if (!readability) return nothing
  const category = npmTaggedCategory(readability)
  return category === 'ascii' || category === 'map' ? npmReadabilityFlags(readability) : npmReadabilityTag(readability)
}

const npmReadabilityTag = readability => readability ? html`${npmReadabilityFlags(readability)}${npmEncodingTag(readability)}` : nothing

// Large (a notice: it says little alone) and Obfuscated (a warning).
// `withLarge` false is for a list tagging Large only where a file has no other tag.
export function npmFileFlagTags(details, path, bytes, withLarge = true) {
  const { stamps, readability } = fileRiskOf(details, path)
  const large = withLarge && stamps.some(({ name }) => name === 'Large')
  const obfuscation = readability?.obfuscation
  if (!large && !obfuscation) return nothing
  return html`${large ? html`<span class="npm-flag-tag is-notice" data-tooltip=${`A code file of ${formatBytes(bytes)}, 256 KiB or more`}>Large</span>` : nothing}${
    obfuscation ? html`<span class="npm-flag-tag is-warn" data-tooltip=${`An obfuscator's fingerprint: ${npmObfuscationFound(obfuscation)}`}>Obfuscated</span>` : nothing}`
}
