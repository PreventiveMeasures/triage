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
function cweTemplate(c) {
  const m = /^CWE-(\d+)$/u.exec(c)
  if (!m) return html`<span>${c}</span>`
  const url = `https://cwe.mitre.org/data/definitions/${m[1]}.html`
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
