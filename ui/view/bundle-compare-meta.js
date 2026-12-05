// What a stasis bundle records of a file beside its bytes, where it changed
// (computeBundleDiff's `meta`): format, execute bit and entry point.
import { html } from 'lit'
import { Bundle } from '@exodus/stasis-core/bundle'

// Stasis runs a file with no recorded format as code.
function formatSaid(from, to) {
  const now = to === undefined ? 'The bundle records no format for it now' : `The bundle loads it as ${to}`
  const was = from === undefined ? 'no format recorded before' : to === undefined ? `${from} before` : `as ${from} before`
  const [data, nowData] = [Bundle.isResourceFormat(from), Bundle.isResourceFormat(to)]
  return `${now}, ${was}${data === nowData ? '' : data ? ', carried as data before, run as code now' : ', run as code before, carried as data now'}`
}

// What it no longer is is struck through (`is-dropped`).
export function fileMetaTags(meta = [], compact = false) {
  return meta.map(({ field, from, to }) => {
    if (field === 'format') return html`<span class="bundle-compare-code-meta">${compact ? 'format' : `${from ?? 'none'} → ${to ?? 'none'}`}</span>`
    const label = field === 'executable' ? (to ? '+x' : '−x') : to ? 'new entry' : 'entry'
    return html`<span class=${`bundle-compare-code-meta${to ? '' : ' is-dropped'}`}>${label}</span>`
  })
}

// The same as flags (file-flags.js), each a warning: only what it is now.
export const fileMetaFlags = (meta = []) => meta.filter(({ field, to }) => field === 'format' || to)
  .map(({ field, from, to }) => ({ name: field === 'format' ? `${from ?? 'none'} → ${to ?? 'none'}` : field === 'executable' ? '+x' : 'new entry', severity: 'high' }))

// The same, said in sentences, for a file whose contents read the same.
export function metaSentences(meta = []) {
  return meta.map(({ field, from, to }) => field === 'format' ? `${formatSaid(from, to)}.`
    : field === 'executable' ? (to ? 'It is now executable.' : 'It is no longer executable.')
    : to ? 'It is now an entry point of the bundle.' : 'It is no longer an entry point of the bundle.').join(' ')
}
