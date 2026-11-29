// An advisory's id as repository risk shows it, on its Advisories tab
// (repository-risk.js) and among a reference's findings on its Actions tab
// (repository-risk-actions.js) alike: linking to its record, in its
// severity's color, its tooltip what tells it apart.
import { html, nothing } from 'lit'
import { EXTERNAL_LINK_ICON } from '../view/advisory-parts.js'

const ADVISORY_SOURCES = { osv: 'OSV', repository: 'The repository’s own GitHub advisories', registry: 'npm registry', packagist: 'Packagist', rubysec: 'RubySec',
  dependabot: 'Dependabot' }
const SEVERITY_SAID = { critical: 'Critical', high: 'High', moderate: 'Moderate', low: 'Low' }

// Its link, where it is a web page's.
export const advisoryHref = advisory => typeof advisory.url === 'string' && /^https:\/\//iu.test(advisory.url) ? advisory.url : null

// The ranges it affects, a line each: its `ranges` and `range`, each of a
// range's `||` apart, as an advisory of many release lines has them.
const rangesOf = advisory => [...new Set([...advisory.ranges ?? [], ...advisory.range ? [advisory.range] : []]
  .flatMap(range => range.split(/\s*\|\|\s*/u)).filter(Boolean))]

// Its tooltip's rows `[label, value]`, its title heading them: what it is
// where it is no vulnerability as such, its severity (malware's critical,
// one its source rates none unrated) and CVSS score, its other ids, the
// ranges it affects (a list), the versions here it affects, its CWEs and its
// source. `advisory`: `{ id, title, url, severity, unrated, malware,
// informational, cvss, aliases, range, ranges, versions, cwe, source }`,
// each but `id` optional.
export function advisoryRows(advisory) {
  const ranges = rangesOf(advisory)
  const severity = advisory.malware ? 'Critical' : advisory.unrated ? 'Unrated' : SEVERITY_SAID[advisory.severity] ?? 'Unrated'
  return [advisory.malware ? ['Kind', 'Malware, not a vulnerability'] : advisory.informational ? ['Kind', advisory.informational] : null,
    ['Severity', `${severity}${Number.isFinite(advisory.cvss) ? `, CVSS ${advisory.cvss.toFixed(1)}` : ''}`],
    advisory.aliases?.length ? ['Also', advisory.aliases.join(', ')] : null,
    ranges.length > 0 ? ['Affected', ranges] : null,
    advisory.versions?.length ? ['Versions', advisory.versions.join(', ')] : null,
    advisory.cwe?.length ? ['CWE', advisory.cwe.join(', ')] : null,
    advisory.source ? ['Source', ADVISORY_SOURCES[advisory.source] ?? advisory.source] : null].filter(Boolean)
}

// A row's value as text, a list's joined as a range's are.
const textOf = value => Array.isArray(value) ? value.join(' || ') : value

// Its tooltip: its title heading its rows, a list's a line each.
const advisoryTip = advisory => html`<div class="compare-tip"><div class="compare-tip-head">${advisory.title ?? advisory.id}</div>
  <div class="compare-tip-rows">${advisoryRows(advisory).map(([label, value]) => Array.isArray(value)
    ? html`<span class="compare-tip-label is-top">${label}</span><div>${value.map(line => html`<div class="compare-tip-version">${line}</div>`)}</div>`
    : html`<span class="compare-tip-label">${label}</span><span>${value}</span>`)}</div></div>`

// Its id, linking to its record where that is a web page, its tooltip its
// title and rows (the same as text, for what reads it so).
export function advisoryId(advisory) {
  const href = advisoryHref(advisory)
  const said = [advisory.title, ...advisoryRows(advisory).map(([label, value]) => `${label}: ${textOf(value)}`)].filter(Boolean).join('\n')
  const severity = advisory.severity ? `risk-${advisory.severity}` : ''
  return href ? html`<a class=${`risk-advisory ${severity}`.trim()} href=${href} target="_blank" rel="noopener noreferrer" data-tooltip=${said}
    .tooltipContent=${advisoryTip(advisory)}>${advisory.id}${EXTERNAL_LINK_ICON}</a>`
    : html`<span class=${`risk-advisory ${severity}`.trim()} data-tooltip=${said || nothing} .tooltipContent=${advisoryTip(advisory)}>${advisory.id}</span>`
}
