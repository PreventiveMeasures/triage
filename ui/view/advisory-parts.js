// An advisory's row, as bundle and npm package advisories list them.
import { html, nothing } from 'lit'
import { appMarkup } from './markup.js'
import { GITHUB_ICON_SVG } from './icons.js'
import { sourceNpmIcon } from './source-file-icon.js'
// OSV symbol from https://github.com/google/osv.dev/blob/master/docs/images/osv_logo_light-full.svg
import osvIcon from './osv-icon.svg'

const ADVISORY_SOURCES = new Map([
  ['registry', { label: 'Source: npm registry', icon: sourceNpmIcon }],
  ['repository', { label: 'Source: GitHub repository', icon: appMarkup(GITHUB_ICON_SVG) }],
  ['osv', { label: 'Source: OSV', icon: osvIcon }],
])

export const advisorySourceIcon = source => ADVISORY_SOURCES.get(source)?.icon ?? null

const severityLabel = s => s === 'unknown' ? 'Unrated' : s.charAt(0).toUpperCase() + s.slice(1)

// The npm registry gives the GHSA id only in an advisory URL (`…/advisories/GHSA-…`).
function ghsaIdFrom(url) {
  if (typeof url !== 'string') return null
  return /\/(GHSA-[a-z0-9-]+)(?:[/?#]|$)/iu.exec(url)?.[1] ?? null
}

export const EXTERNAL_LINK_ICON = html`<svg class="external-link-icon" viewBox="0 0 16 16" width="11" height="11" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 13L13 3"/><path d="M5 3h8v8"/></svg>`

// A `CWE-1234` linking to MITRE's definition; anything else as text.
const cweUrl = c => {
  const m = /^CWE-(\d+)$/u.exec(c)
  return m ? `https://cwe.mitre.org/data/definitions/${m[1]}.html` : null
}
function cweTemplate(c) {
  const url = cweUrl(c)
  if (!url) return html`<span>${c}</span>`
  return html`<a class="bundle-advisory-cwe" href=${url} target="_blank" rel="noopener noreferrer">${c}</a>`
}

function advisoryRail(severity, cvss) {
  return html`<div class="bundle-advisory-rail">
    <span class=${`bundle-advisory-severity sev-${severity}`}>${severityLabel(severity)}</span>
    ${typeof cvss === 'number' ? html`<span class="bundle-advisory-cvss-score">CVSS <span class="mono">${cvss.toFixed(1)}</span></span>` : nothing}
  </div>`
}

function advisoryReference(a) {
  const url = typeof a.url === 'string' && /^https?:\/\//iu.test(a.url) ? a.url : null
  const advisoryId = a.ghsa ?? ghsaIdFrom(url) ?? (typeof a.id === 'string' ? a.id : null)
  const source = ADVISORY_SOURCES.get(a.source)
  if (!source && !(advisoryId && url)) return nothing
  return html`<span class="bundle-advisory-reference">
    ${source ? html`<span class="bundle-advisory-source" role="img" aria-label=${source.label}>${source.icon}</span>` : nothing}
    ${advisoryId && url ? html`<a class="bundle-advisory-ghsa" href=${url} target="_blank" rel="noopener noreferrer">${advisoryId}${EXTERNAL_LINK_ICON}</a>` : nothing}
  </span>`
}

function advisoryCwes(cwe) {
  const cwes = Array.isArray(cwe) ? cwe.filter((c) => typeof c === 'string') : []
  return cwes.length > 0 ? html`<span class="bundle-advisory-cwes">${cwes.map((c, i) => html`${i === 0 ? '' : ', '}${cweTemplate(c)}`)}</span>` : nothing
}

// Severity and CVSS in a rail of their own, so titles line up. `onDetails` opens
// the advisory's text, where it has one.
export function advisoryRow(a, onDetails = null) {
  const cvssVector = typeof a.cvss?.vectorString === 'string' ? a.cvss.vectorString : ''
  const vulnerable = typeof a.vulnerable_versions === 'string' ? a.vulnerable_versions : null
  const matched = Array.isArray(a.versions) ? a.versions.filter(version => typeof version === 'string') : []
  return html`<li class="bundle-advisory-row">
    ${advisoryRail(a.severity, a.cvss?.score)}
    <div class="bundle-advisory-body">
      <div class="bundle-advisory-header">
        ${onDetails && typeof a.details === 'string' && a.details.trim()
          ? html`<button type="button" class="bundle-advisory-title" aria-haspopup="dialog" @click=${() => onDetails(a)}>${a.title}</button>`
          : html`<span class="bundle-advisory-title">${a.title}</span>`}
        ${advisoryReference(a)}
      </div>
      <div class="bundle-advisory-subrow">
        <div class="bundle-advisory-meta">
          ${a.informational ? html`<span>${a.informational}</span>` : nothing}
          ${vulnerable ? html`<span>Affected <span class="mono">${vulnerable}</span></span>` : nothing}
          ${matched.length > 0 ? html`<span>Matches <span class="mono">${matched.join(', ')}</span></span>` : nothing}
          ${advisoryCwes(a.cwe)}
        </div>
        ${cvssVector ? html`<div class="bundle-advisory-cvss-vector mono">${cvssVector}</div>` : nothing}
      </div>
    </div>
  </li>`
}

// The ids an advisory has pages under: GitHub's database for a GHSA, the CVE
// program's record for a CVE, and OSV for the databases it serves under their
// own ids. Null for an id of anywhere else.
const GHSA_ID = /^GHSA(?:-[\da-z]{4}){3}$/iu
const CVE_ID = /^CVE-\d{4}-\d{4,}$/iu
const OSV_ID = /^(?:GO|GSD|MAL|OSV|PYSEC|RUSTSEC)-[\w.-]+$/u
// A GHSA and a CVE in the case their databases write them.
const canonicalId = id => GHSA_ID.test(id) ? `GHSA${id.slice(4).toLowerCase()}` : CVE_ID.test(id) ? id.toUpperCase() : id
export function advisoryIdUrl(id) {
  if (GHSA_ID.test(id)) return `https://github.com/advisories/${canonicalId(id)}`
  if (CVE_ID.test(id)) return `https://www.cve.org/CVERecord?id=${canonicalId(id)}`
  return OSV_ID.test(id) ? `https://osv.dev/vulnerability/${id}` : null
}

const httpUrl = url => typeof url === 'string' && /^https?:\/\//iu.test(url) ? url : null

// Every id an advisory is known by, each once in any case: its GHSA, the id it
// is filed under, its CVE, then its other ids, in that order.
export function findingAdvisoryIds(a) {
  const seen = new Set()
  return [a.ghsa, a.id, a.cve, ...Array.isArray(a.aliases) ? a.aliases : []]
    .filter(id => typeof id === 'string' && id.trim() !== '')
    .map(id => canonicalId(id.trim()))
    .filter(id => !seen.has(id.toUpperCase()) && seen.add(id.toUpperCase()))
}

// A link out of the card, the external-link mark after it; text where there is
// no page to go to.
function outLink(text, url, cls) {
  return url
    ? html`<a class=${cls} href=${url} target="_blank" rel="noopener noreferrer">${text}${EXTERNAL_LINK_ICON}</a>`
    : html`<span class=${cls}>${text}</span>`
}

// GitHub writes `moderate` where OSV's databases may write `medium`; an
// advisory rated nothing is `unrated`, and a hostile version is critical.
const SEVERITY_SAID = { critical: 'Critical', high: 'High', moderate: 'Moderate', low: 'Low' }
const advisoryLevel = (s, malware) => malware ? 'critical' : s === 'medium' ? 'moderate' : Object.hasOwn(SEVERITY_SAID, s) ? s : 'unrated'

// A finding's own advisory as its card's Advisory section: the advisory a
// dependency audit's finding was raised from, as it carries it (`{ ecosystem,
// name, id, ghsa?, url?, aliases?, cve?, title?, severity?, cvss?, cwe?, range?,
// versions?, firstPatchedVersion? }`). Its title, with its own severity and
// CVSS in a pill beside it — the advisory's, which the finding's (re-graded
// for this tree, on the card's left) need not be. Under it every id it is
// known by, linked where it has a page; then its facts, a label to a line: the
// package, the versions it affects (one range to a line; a `range` of `''` is
// every version), the ones this tree installs that it hits, the first that
// fixes it, and its CWEs.
export function findingAdvisorySection(f) {
  const a = f?.advisory
  if (!a || typeof a !== 'object' || Array.isArray(a)) return nothing
  const ids = findingAdvisoryIds(a)
  const title = typeof a.title === 'string' && a.title.trim() !== '' ? a.title : ids[0]
  if (!title) return nothing
  const malware = f.malware === true
  const level = advisoryLevel(a.severity, malware)
  const cvss = typeof a.cvss === 'number' ? a.cvss : a.cvss?.score
  const chip = [malware ? 'Malware' : SEVERITY_SAID[level] ?? 'Unrated', Number.isFinite(cvss) ? `CVSS ${cvss.toFixed(1)}` : null].filter(Boolean).join(' · ')
  const ranges = typeof a.range === 'string' ? [...new Set(a.range.split(/\s*\|\|\s*/u).map(range => range.trim()))] : []
  const versions = Array.isArray(a.versions) ? a.versions.filter(version => typeof version === 'string') : []
  const fixed = typeof a.firstPatchedVersion === 'string' && a.firstPatchedVersion !== '' ? a.firstPatchedVersion : null
  const name = typeof a.name === 'string' && a.name !== '' ? a.name : null
  const ecosystem = typeof a.ecosystem === 'string' && a.ecosystem !== '' ? a.ecosystem : null
  const cwes = Array.isArray(a.cwe) ? a.cwe.filter(c => typeof c === 'string') : []
  const fact = (label, value, cls = null) => html`<dt>${label}</dt><dd class=${cls ?? nothing}>${value}</dd>`
  return html`<div class="section advisory">
    <div class="section-label">Advisory</div>
    <div class="advisory-head">
      <span class="advisory-title">${title}</span>
      <span class=${`advisory-chip is-${level}`}>${chip}</span>
    </div>
    ${ids.length > 0 ? html`<div class="advisory-ids">${ids.map((id, i) =>
      outLink(id, i === 0 ? httpUrl(a.url) ?? advisoryIdUrl(id) : advisoryIdUrl(id), 'advisory-id'))}</div>` : nothing}
    <dl class="advisory-facts">
      ${name ? fact('Package', html`<span class="mono">${name}</span>${ecosystem ? html`<span class="advisory-ecosystem">${ecosystem}</span>` : nothing}`) : nothing}
      ${ranges.includes('') ? fact('Affected', 'every version')
        : ranges.length > 0 ? fact('Affected', ranges.map(range => html`<div>${range}</div>`), 'mono') : nothing}
      ${versions.length > 0 ? fact('Installed', versions.join(', '), 'mono advisory-installed') : nothing}
      ${fixed ? fact('Fixed in', fixed, 'mono advisory-fixed') : nothing}
      ${cwes.length > 0 ? fact('CWE', cwes.map(c => outLink(c, cweUrl(c), 'advisory-cwe'))) : nothing}
    </dl>
  </div>`
}
