// An advisory's id and tooltip as repository risk shows them, on its
// Advisories and Actions tabs alike.
import { html, nothing } from 'lit'
import { EXTERNAL_LINK_ICON, advisorySourceIcon } from '../view/advisory-parts.js'
import { DEPENDABOT_ICON_SVG } from '../view/icons.js'
import { appMarkup } from '../view/markup.js'

const ADVISORY_SOURCES = { osv: 'OSV', repository: 'The repository’s own GitHub advisories', registry: 'npm registry', packagist: 'Packagist', rubysec: 'RubySec',
  dependabot: 'Dependabot' }
// A source's icon: npm's, GitHub's and OSV's as an advisory's row shows them
// (advisory-parts.js), Dependabot's its own; none for another.
const sourceIcon = source => source === 'dependabot' ? appMarkup(DEPENDABOT_ICON_SVG) : advisorySourceIcon(source)
const SEVERITY_SAID = { critical: 'Critical', high: 'High', moderate: 'Moderate', low: 'Low' }
export const isGhsa = id => typeof id === 'string' && /^GHSA(?:-[\da-z]{4}){3}$/iu.test(id)
const isCve = id => typeof id === 'string' && /^CVE-\d{4}-\d{4,}$/iu.test(id)

// What it is named by: a GHSA of CVEs among its other ids (`aliases`) by
// those, each once, in their order; else by its id.
export function shownIds(advisory) {
  if (!isGhsa(advisory.id)) return [advisory.id]
  const cves = [...new Set((advisory.aliases ?? []).filter(isCve).map(id => id.toUpperCase()))]
  return cves.length > 0 ? cves : [advisory.id]
}

const advisoryHref = advisory => typeof advisory.url === 'string' && /^https:\/\//iu.test(advisory.url) ? advisory.url : null

// A CVE's page: the advisory's own where it has one GHSA; a group OSV joined
// (as a scan kept from before tells it) gets GitHub's search for the CVE, as
// only GitHub's records tell them apart.
function cveHref(advisory, cve) {
  const ghsas = new Set([advisory.id, ...advisory.aliases ?? []].filter(isGhsa).map(id => id.toUpperCase()))
  return ghsas.size > 1 ? `https://github.com/advisories?query=${encodeURIComponent(cve)}` : advisoryHref(advisory)
}

// The ranges it affects, a line each: its `ranges` and `range`, each of a
// range's `||` apart, as an advisory of many release lines has them.
const rangesOf = advisory => [...new Set([...advisory.ranges ?? [], ...advisory.range ? [advisory.range] : []]
  .flatMap(range => range.split(/\s*\|\|\s*/u)).filter(Boolean))]

// Its tooltip's parts as `named`: `meta`, `chips` (`{ level, said }`: its kind
// where no vulnerability as such, e.g. RustSec's `unmaintained`, then its
// severity), `title`, `rows` (`[label, value]`) and `source` (`{ said, icon }`).
export function advisoryParts(advisory, named = shownIds(advisory)[0]) {
  const ranges = rangesOf(advisory)
  const others = [...new Set([advisory.id, ...advisory.aliases ?? []].filter(id => typeof id === 'string').map(id => isCve(id) ? id.toUpperCase() : id))]
    .filter(id => id.toUpperCase() !== named.toUpperCase())
  const related = [...new Set((advisory.related ?? []).filter(id => typeof id === 'string'))].filter(id => !others.includes(id) && id.toUpperCase() !== named.toUpperCase())
  const level = advisory.malware ? 'critical' : !advisory.unrated && Object.hasOwn(SEVERITY_SAID, advisory.severity) ? advisory.severity : 'unrated'
  const kind = advisory.malware ? 'Malware' : advisory.informational ? `${advisory.informational[0].toUpperCase()}${advisory.informational.slice(1)}` : null
  return {
    meta: [named],
    chips: [...kind ? [{ level: advisory.malware ? 'critical' : 'unrated', said: kind }] : [],
      { level, said: `${SEVERITY_SAID[level] ?? 'Unrated'}${Number.isFinite(advisory.cvss) ? `, CVSS ${advisory.cvss.toFixed(1)}` : ''}` }],
    title: advisory.title || null,
    rows: [ranges.length > 0 ? ['Affected', ranges] : null,
      advisory.versions?.length ? ['Versions', advisory.versions.join(', ')] : null,
      advisory.cwe?.length ? ['CWE', advisory.cwe.join(', ')] : null,
      others.length > 0 ? ['Also', others] : null,
      related.length > 0 ? ['Related', related] : null].filter(Boolean),
    source: advisory.source ? { said: ADVISORY_SOURCES[advisory.source] ?? advisory.source, icon: sourceIcon(advisory.source) } : null,
  }
}

const advisoryText = ({ meta, chips, title, rows, source }) => [[...meta, ...chips.map(chip => chip.said)].join(' · '), title,
  ...rows.map(([label, value]) => `${label}: ${Array.isArray(value) ? value.join(label === 'Affected' ? ' || ' : ', ') : value}`), source && `Source: ${source.said}`]
  .filter(Boolean).join('\n')

// A tooltip's head, an advisory's and a finding's alike: `meta` small and
// pale, its chips in their level's color at the line's end.
export const tipHead = (meta, chips) => html`<div class="advisory-tip-head"><div class="advisory-tip-meta">${meta.map(part => html`<span>${part}</span>`)}</div><span
  class="advisory-tip-chips">${chips.map(({ level, said }) => html`<span class=${`advisory-tip-chip is-${level}`}>${said}</span>`)}</span></div>`

const advisoryTip = ({ meta, chips, title, rows, source }) => html`<div class="advisory-tip">${tipHead(meta, chips)}
  ${title ? html`<div class="advisory-tip-title">${title}</div>` : nothing}
  ${rows.length > 0 || source ? html`<div class="advisory-tip-rows">${rows.map(([label, value]) => Array.isArray(value)
    ? html`<span class="advisory-tip-label">${label}</span><div>${value.map(line => html`<div class="advisory-tip-line">${line}</div>`)}</div>`
    : html`<span class="advisory-tip-label">${label}</span><span>${value}</span>`)}${source ? html`<span class="advisory-tip-label">Source</span><span
      class="advisory-tip-source">${source.icon ? html`<span class="advisory-tip-source-icon" aria-hidden="true">${source.icon}</span>` : nothing}${source.said}</span>` : nothing}</div>` : nothing}</div>`

// Its tooltip as text and as markup.
export function advisoryTooltip(advisory, named = shownIds(advisory)[0]) {
  const parts = advisoryParts(advisory, named)
  return { text: advisoryText(parts), tip: advisoryTip(parts) }
}

// Its ids as it is named (shownIds), a line each, each linking to its record
// where it has a web page.
export function advisoryId(advisory) {
  const className = `risk-advisory ${advisory.severity ? `risk-${advisory.severity}` : ''}`.trim()
  const line = named => {
    const href = isCve(named) ? cveHref(advisory, named) : advisoryHref(advisory)
    const { text, tip } = advisoryTooltip(advisory, named)
    return href ? html`<a class=${className} href=${href} target="_blank" rel="noopener noreferrer" data-tooltip=${text}
      .tooltipContent=${tip}>${named}${EXTERNAL_LINK_ICON}</a>`
      : html`<span class=${className} data-tooltip=${text} .tooltipContent=${tip}>${named}</span>`
  }
  const shown = shownIds(advisory)
  return shown.length === 1 ? line(shown[0]) : html`<span class="risk-advisory-ids">${shown.map(line)}</span>`
}
