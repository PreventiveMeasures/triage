import { LINKS_KIND, getKind } from '#client/index.js'
import { REPORT_FILE_ICONS, REPORT_LOGOS } from './report-logos.js'
export { REPORT_LOGOS } from './report-logos.js'
import { SOURCE_LABELS } from '@preventive/report'
import { LINKS_ICON_SVG } from './icons.js'

// One sticker per producer, filled by the `.brand-*` classes in sidebar.css.
export const FILE_ICONS = {
  ...REPORT_FILE_ICONS,
  [LINKS_KIND]: LINKS_ICON_SVG,
}

// The analyzer's own dump is `default`, not a named bucket.
const SOURCE_GROUPS = new Set(Object.keys(SOURCE_LABELS))

export const PRODUCER_LABELS = {
  ...SOURCE_LABELS,
  'default': 'DeepView',
}

// The branded producer a finding's own `_source` names, else null: DeepView's
// own findings go unmarked, and a report naming `default` reads as naming nothing.
export function findingBrand(f) {
  const marker = f._source ?? f.source
  return marker !== 'default' && Object.hasOwn(REPORT_LOGOS, marker) ? marker : null
}

// An OPFS filename's bucket, decided by the content's cached kind (several
// producers ship `.md`). The extension only guesses for a file not yet read,
// and never `links`: the lazy count fill re-buckets it.
export function groupOf(name) {
  return reportGroup(name, getKind(name))
}

// Managed catalogs supply their own analyzer metadata. Do not consult the
// local filename cache: another report can have the same name there.
export function reportGroup(name, kind) {
  if (kind === LINKS_KIND) return LINKS_KIND
  if (kind !== undefined) return SOURCE_GROUPS.has(kind) ? kind : 'default'
  const lower = name.toLowerCase()
  if (lower.endsWith('.generic-md')) return 'markdown-generic'
  if (lower.endsWith('.codex')) return 'codex-security'
  if (lower.endsWith('.md')) return 'claude-security'
  return 'default'
}

// An unanalyzed file reads as a report until its kind is cached.
export function isLinksFile(name) {
  return getKind(name) === LINKS_KIND
}

export { displayName } from '../../common/report-display-name.js'
