// An advisory's id as repository risk shows it, on its Advisories tab
// (repository-risk.js) and among a reference's findings on its Actions tab
// (repository-risk-actions.js) alike: named by its CVEs where it is a GHSA of
// some (shownIds), linking to its record, in its severity's color, its
// tooltip what tells it apart.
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
export const shownId = advisory => shownIds(advisory).join(', ')

// Its link, where it is a web page's.
export const advisoryHref = advisory => typeof advisory.url === 'string' && /^https:\/\//iu.test(advisory.url) ? advisory.url : null

// The ranges it affects, a line each: its `ranges` and `range`, each of a
// range's `||` apart, as an advisory of many release lines has them.
const rangesOf = advisory => [...new Set([...advisory.ranges ?? [], ...advisory.range ? [advisory.range] : []]
  .flatMap(range => range.split(/\s*\|\|\s*/u)).filter(Boolean))]

// Its tooltip's parts: a line of what it is (`meta`): what it is named by
// (shownIds); its chips (`chips`, `{ level, said }`): what it is where it is
// no vulnerability as such, malware's critical, another kind (RustSec's
// `unmaintained`) unrated, then its severity, malware's critical, one its
// source rates none unrated, with its CVSS score; its title; its rows
// `[label, value]`; and its source (`source`, `{ said, icon }`). Its rows:
// the ranges it
// affects (a list), the versions here it affects, its CWEs, and its ids it
// isn't named by. `advisory`: `{ id, title, url, severity,
// unrated, malware, informational, cvss, aliases, range, ranges, versions,
// cwe, source }`, each but `id` optional.
export function advisoryParts(advisory) {
  const ranges = rangesOf(advisory)
  const shown = shownIds(advisory)
  const named = new Set(shown.map(id => id.toUpperCase()))
  const others = [...new Set([advisory.id, ...advisory.aliases ?? []])].filter(id => typeof id === 'string' && !named.has(id.toUpperCase()))
  const level = advisory.malware ? 'critical' : !advisory.unrated && Object.hasOwn(SEVERITY_SAID, advisory.severity) ? advisory.severity : 'unrated'
  const kind = advisory.malware ? 'Malware' : advisory.informational ? `${advisory.informational[0].toUpperCase()}${advisory.informational.slice(1)}` : null
  return {
    meta: [shown.join(', ')],
    chips: [...kind ? [{ level: advisory.malware ? 'critical' : 'unrated', said: kind }] : [],
      { level, said: `${SEVERITY_SAID[level] ?? 'Unrated'}${Number.isFinite(advisory.cvss) ? `, CVSS ${advisory.cvss.toFixed(1)}` : ''}` }],
    title: advisory.title || null,
    rows: [ranges.length > 0 ? ['Affected', ranges] : null,
      advisory.versions?.length ? ['Versions', advisory.versions.join(', ')] : null,
      advisory.cwe?.length ? ['CWE', advisory.cwe.join(', ')] : null,
      others.length > 0 ? ['Also', others.join(', ')] : null].filter(Boolean),
    source: advisory.source ? { said: ADVISORY_SOURCES[advisory.source] ?? advisory.source, icon: sourceIcon(advisory.source) } : null,
  }
}

// Its tooltip as text, for what reads it so: its line of what it is, its
// title, then its rows, a list's joined as a range's are, and its source.
const advisoryText = ({ meta, chips, title, rows, source }) => [[...meta, ...chips.map(chip => chip.said)].join(' · '), title,
  ...rows.map(([label, value]) => `${label}: ${Array.isArray(value) ? value.join(' || ') : value}`), source && `Source: ${source.said}`]
  .filter(Boolean).join('\n')

// Its tooltip: its line of what it is, small and pale, its chips each in
// its level's color at the line's end; its title, as text; then its rows, a
// list's a line each, and its source by its icon.
const advisoryTip = ({ meta, chips, title, rows, source }) => html`<div class="advisory-tip"><div class="advisory-tip-head"><div class="advisory-tip-meta">${meta.map(part => html`<span>${part}</span>`)}</div><span
  class="advisory-tip-chips">${chips.map(({ level, said }) => html`<span class=${`advisory-tip-chip is-${level}`}>${said}</span>`)}</span></div>
  ${title ? html`<div class="advisory-tip-title">${title}</div>` : nothing}
  ${rows.length > 0 || source ? html`<div class="advisory-tip-rows">${rows.map(([label, value]) => Array.isArray(value)
    ? html`<span class="advisory-tip-label">${label}</span><div>${value.map(line => html`<div class="advisory-tip-range">${line}</div>`)}</div>`
    : html`<span class="advisory-tip-label">${label}</span><span>${value}</span>`)}${source ? html`<span class="advisory-tip-label">Source</span><span
      class="advisory-tip-source">${source.icon ? html`<span class="advisory-tip-source-icon" aria-hidden="true">${source.icon}</span>` : nothing}${source.said}</span>` : nothing}</div>` : nothing}</div>`

// Its id, as it is named (shownIds), linking to its record where that is a
// web page, its tooltip its parts (advisoryParts).
export function advisoryId(advisory) {
  const href = advisoryHref(advisory)
  const parts = advisoryParts(advisory)
  const severity = advisory.severity ? `risk-${advisory.severity}` : ''
  return href ? html`<a class=${`risk-advisory ${severity}`.trim()} href=${href} target="_blank" rel="noopener noreferrer" data-tooltip=${advisoryText(parts)}
    .tooltipContent=${advisoryTip(parts)}>${shownId(advisory)}${EXTERNAL_LINK_ICON}</a>`
    : html`<span class=${`risk-advisory ${severity}`.trim()} data-tooltip=${advisoryText(parts)} .tooltipContent=${advisoryTip(parts)}>${shownId(advisory)}</span>`
}
