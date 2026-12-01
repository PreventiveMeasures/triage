// An advisory's id as repository risk shows it, on its Advisories tab
// (repository-risk.js) and among a reference's findings on its Actions tab
// (repository-risk-actions.js) alike: named by its CVEs where it is a GHSA of
// some (shownIds), a line each, each linking to its record on GitHub
// (cveHref), in its severity's color, its tooltip what tells it apart.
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
const isGhsa = id => typeof id === 'string' && /^GHSA(?:-[\da-z]{4}){3}$/iu.test(id)
const isCve = id => typeof id === 'string' && /^CVE-\d{4}-\d{4,}$/iu.test(id)

// What it is named by: a GHSA of CVEs among its other ids (`aliases`) by
// those, each once, in their order; else by its id.
export function shownIds(advisory) {
  if (!isGhsa(advisory.id)) return [advisory.id]
  const cves = [...new Set((advisory.aliases ?? []).filter(isCve).map(id => id.toUpperCase()))]
  return cves.length > 0 ? cves : [advisory.id]
}

// Its link, where it is a web page's.
export const advisoryHref = advisory => typeof advisory.url === 'string' && /^https:\/\//iu.test(advisory.url) ? advisory.url : null

// The GitHub page of the CVE `cve` it is named by: its own, where it is
// the one GHSA among its ids, as upstream tells them since it keeps those of
// the advisories OSV joins it with apart (`related`); else, of a group of
// them OSV tells as one, as a scan kept from before tells it
// (GHSA-37ch-88jc-xwx2 with GHSA-9wv6-86v2-598j, each of a CVE of its own),
// GitHub's search for the CVE, which only GitHub's records tell apart.
function cveHref(advisory, cve) {
  const ghsas = new Set([advisory.id, ...advisory.aliases ?? []].filter(isGhsa).map(id => id.toUpperCase()))
  return ghsas.size > 1 ? `https://github.com/advisories?query=${encodeURIComponent(cve)}` : advisoryHref(advisory)
}

// The ranges it affects, a line each: its `ranges` and `range`, each of a
// range's `||` apart, as an advisory of many release lines has them.
const rangesOf = advisory => [...new Set([...advisory.ranges ?? [], ...advisory.range ? [advisory.range] : []]
  .flatMap(range => range.split(/\s*\|\|\s*/u)).filter(Boolean))]

// Its tooltip's parts, as `named` (shownIds, the first unless told): a line
// of what it is (`meta`): what it is named by; its chips (`chips`, `{ level, said }`): what it is where it is
// no vulnerability as such, malware's critical, another kind (RustSec's
// `unmaintained`) unrated, then its severity, malware's critical, one its
// source rates none unrated, with its CVSS score; its title; its rows
// `[label, value]`; and its source (`source`, `{ said, icon }`). Its rows:
// the ranges it
// affects (a list), the versions here it affects, its CWEs, its ids but
// `named` (a list), and those of the advisories it is related to (a list):
// others OSV joins it with, GitHub's records telling them apart, of which
// these versions may be none. `advisory`: `{ id, title, url, severity,
// unrated, malware, informational, cvss, aliases, related, range, ranges,
// versions, cwe, source }`, each but `id` optional.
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

// Its tooltip as text, for what reads it so: its line of what it is, its
// title, then its rows, ranges joined as a range's are, other lists by
// commas, and its source.
const advisoryText = ({ meta, chips, title, rows, source }) => [[...meta, ...chips.map(chip => chip.said)].join(' · '), title,
  ...rows.map(([label, value]) => `${label}: ${Array.isArray(value) ? value.join(label === 'Affected' ? ' || ' : ', ') : value}`), source && `Source: ${source.said}`]
  .filter(Boolean).join('\n')

// A tooltip's head, an advisory's and a finding's (repository-risk-finding.js)
// alike: its line of what it is (`meta`), small and pale, its chips each in
// its level's color at the line's end.
export const tipHead = (meta, chips) => html`<div class="advisory-tip-head"><div class="advisory-tip-meta">${meta.map(part => html`<span>${part}</span>`)}</div><span
  class="advisory-tip-chips">${chips.map(({ level, said }) => html`<span class=${`advisory-tip-chip is-${level}`}>${said}</span>`)}</span></div>`

// Its tooltip: its head (tipHead); its title, as text; then its rows, a
// list's a line each, and its source by its icon.
const advisoryTip = ({ meta, chips, title, rows, source }) => html`<div class="advisory-tip">${tipHead(meta, chips)}
  ${title ? html`<div class="advisory-tip-title">${title}</div>` : nothing}
  ${rows.length > 0 || source ? html`<div class="advisory-tip-rows">${rows.map(([label, value]) => Array.isArray(value)
    ? html`<span class="advisory-tip-label">${label}</span><div>${value.map(line => html`<div class="advisory-tip-line">${line}</div>`)}</div>`
    : html`<span class="advisory-tip-label">${label}</span><span>${value}</span>`)}${source ? html`<span class="advisory-tip-label">Source</span><span
      class="advisory-tip-source">${source.icon ? html`<span class="advisory-tip-source-icon" aria-hidden="true">${source.icon}</span>` : nothing}${source.said}</span>` : nothing}</div>` : nothing}</div>`

// Its tooltip as named (shownIds, the first unless told), as text
// (`text`) and as markup (`tip`), for what else of it shows one: its title.
export function advisoryTooltip(advisory, named = shownIds(advisory)[0]) {
  const parts = advisoryParts(advisory, named)
  return { text: advisoryText(parts), tip: advisoryTip(parts) }
}

// Its ids as it is named (shownIds), a line each: each linking to its
// record where that is a web page, a CVE's on GitHub (cveHref), each's
// tooltip its parts as so named (advisoryParts).
export function advisoryId(advisory) {
  const severity = advisory.severity ? `risk-${advisory.severity}` : ''
  const line = named => {
    const href = isCve(named) ? cveHref(advisory, named) : advisoryHref(advisory)
    const parts = advisoryParts(advisory, named)
    return href ? html`<a class=${`risk-advisory ${severity}`.trim()} href=${href} target="_blank" rel="noopener noreferrer" data-tooltip=${advisoryText(parts)}
      .tooltipContent=${advisoryTip(parts)}>${named}${EXTERNAL_LINK_ICON}</a>`
      : html`<span class=${`risk-advisory ${severity}`.trim()} data-tooltip=${advisoryText(parts)} .tooltipContent=${advisoryTip(parts)}>${named}</span>`
  }
  const shown = shownIds(advisory)
  return shown.length === 1 ? line(shown[0]) : html`<span class="risk-advisory-ids">${shown.map(line)}</span>`
}
