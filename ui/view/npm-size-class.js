// How big an npm package is by each Overview measure, below each bound one of the first four
// classes. Bounds step by 8x and agree for a file of ~130 lines and 5 KiB, counting only what
// it holds beyond the files every package has: lodash's 1.3 MiB is large.
import { html } from 'lit'

const KIB = 1024, MIB = 1024 * KIB
export const NPM_SIZE_CLASSES = ['tiny', 'small', 'medium', 'large', 'gigantic']
const BOUNDS = {
  dependencies: [1, 4, 11, 26],
  // Text files.
  files: [3, 24, 192, 1536],
  lines: [400, 3200, 25_600, 204_800],
  // What its files unpack to, binary ones too.
  unpacked: [16 * KIB, 128 * KIB, MIB, 8 * MIB],
}

export function npmSizeClass(measure, value) {
  const at = BOUNDS[measure].findIndex(bound => value < bound)
  return NPM_SIZE_CLASSES[at === -1 ? NPM_SIZE_CLASSES.length - 1 : at]
}

// A measure's value as shown (`text`), in its class's colour.
export function npmSized(measure, value, text) {
  return html`<span class=${`npm-sized is-${npmSizeClass(measure, value)}`}>${text}</span>`
}
