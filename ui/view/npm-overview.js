// What the npm package Overview shows beyond the bundle one, and the chips
// Compare shows for two versions.
import { html, nothing } from 'lit'
import { formatBytes } from '../scan/metrics.js'
import { bundleFileLink, bundleFileSizes, symlinkTarget } from '../../common/bundle-sources.js'
import { bundleLineCounts } from '../../common/bundle-metadata.js'
import { EXTERNAL_LINK_ICON, advisoryRow } from './advisory-parts.js'
import { compareSemver } from '../../common/bundle-compare-versions.js'
import { fetchNpmAdvisories, fetchNpmProvenance, fetchNpmSocket, fetchNpmStats } from './client-managed.js'
import { factFile, npmAge, npmDeprecation, npmPackageData, npmPublishedDay, npmPublishedOn } from './npm-package.js'
import { NPM_LICENSE_FILE } from './npm-entries.js'
import { ISSUE_ICON_SVG, PULL_ICON_SVG } from './icons.js'
import { appMarkup } from './markup.js'
import { emit } from './emit.js'
import { npmDependencyFlagTags } from './npm-dependency-checks.js'
import { render } from './render.js'
import { state } from '#client/index.js'
import { openAdvisoryDetailsDialog, openNpmCompareAdvisoriesDialog } from './lazy-dialogs.js'
import { fileIconFormat, isNotTextFormat, sourceFileIcon } from './source-file-icon.js'
import { overviewColumn } from './bundle-overview-column.js'
import { encodePath } from './bundle-origin-links.js'
import { compact, npmLastMonth, npmMonthSaid, npmTierName } from './npm-downloads-chart.js'
import { READABILITY, npmFileFlagTags, npmFileReadabilityOf, npmLabelMark, npmListedReadabilityTag, npmObfuscationFound, npmReadabilityLabels } from './file-readability.js'
import { npmRisk } from './npm-risk.js'
import { fileRiskOf, npmFilesRisk } from './file-risk.js'
import { npmCredentialsSaid, npmFileRunsCode, npmRunsCodeKinds, npmRunsCodeSaid, npmRunsCodeTags } from './file-runs-code.js'
import { npmExfiltrationNames, npmExfiltrationSaid, npmExfiltrationTag, npmFileExfiltration } from './file-hosts.js'
import { HOST_TAGS, npmHostSeverity, npmHostTags } from '../../risk/files/hosts.js'
import { npmHostFinding } from '../../risk/npm/held.js'
import { CODE_FINDINGS } from '../../risk/files/runs-code.js'
import { npmReviewVerdictLimit, npmTakenDown } from '../../common/dependency-reviews.js'
import { grouped } from './count.js'

// Most severe first.
const SEVERITY_ORDER = ['critical', 'high', 'moderate', 'low', 'unknown']
const severityOf = advisory => SEVERITY_ORDER.includes(advisory.severity) ? advisory.severity : 'unknown'
const ADVISORY_GROUPS = [
  ['affects', version => `Affects ${version}`],
  ['later', () => 'Later versions'],
  ['fixed', version => `Fixed in ${version}`],
]

function npmPackageStats(name) {
  return npmPackageData('stats', name, () => fetchNpmStats(name), data => ({ downloads: data.downloads ?? null, github: data.github ?? null }))
}

// Each advisory's `affected` indexes `versions`; `keptAt` is when GitHub last
// listed the repository's, where they couldn't be checked now.
function npmPackageAdvisories(name) {
  return npmPackageData('advisories', name, () => fetchNpmAdvisories(name),
    data => ({ versions: data.versions ?? [], advisories: data.advisories ?? [], repository: data.repository !== false, keptAt: data.keptAt ?? null }))
}

export function npmPackageLinks(entry) {
  const { name, version } = entry.npm
  const link = (href, text) => html`<a class="npm-package-link" href=${href} target="_blank" rel="noopener noreferrer">${text}${EXTERNAL_LINK_ICON}</a>`
  return html`<span class="npm-package-links">
    ${link(`https://www.npmjs.com/package/${name}/v/${encodeURIComponent(version)}`, 'npmjs')}
    ${entry.npm.private ? nothing : link(npmSocketHref(entry), 'socket.dev')}
  </span>`
}

const npmSocketHref = entry => `https://socket.dev/npm/package/${entry.npm.name}/overview/${encodeURIComponent(entry.npm.version)}`

// Null until it arrives, and where Socket has none.
function npmSocketReport(entry) {
  const { name, version } = entry.npm
  if (entry.npm.private) return null
  const data = npmPackageData('socket', `${name}@${version}`, () => fetchNpmSocket(name, version), answer => ({ socket: answer.socket ?? null }))
  return data.status === 'ready' ? data.socket : null
}

// `[key, label, bar, good]`: flagged under `bar`, green from `good`. Quality's
// bar: a sabotaged release (faker 6.6.6) scores 38, most widely used packages
// 70+; maintenance's: an abandoned one 50; license's: a copyleft one 70.
const SOCKET_SCORES = [['supplyChain', 'Supply chain', 85, 85], ['vulnerability', 'Vulnerability', 85, 85], ['quality', 'Quality', 70, 80],
  ['maintenance', 'Maintenance', 70, 80], ['license', 'License', 80, 80]]
// A deprecated version's maintenance score this high says no more than the Deprecated chip.
const DEPRECATED_MAINTENANCE = 50

const socketLevel = (score, good) => score === 100 ? 'is-good is-max' : score >= good ? 'is-good' : score >= 50 ? 'is-fair' : 'is-poor'
const socketGauge = score => html`<svg class="npm-socket-gauge" viewBox="0 0 16 16" aria-hidden="true"><circle cx="8" cy="8" r="6" pathLength="100"></circle>
  <circle class="npm-socket-gauge-fill" cx="8" cy="8" r="6" pathLength="100" stroke-dasharray=${`${score} 100`}></circle></svg>`

// `count` is the score, or how it moved.
const socketChip = (npm, label, score, good, count = score, tooltip = nothing, tip = nothing) => html`<li><a class=${`npm-extension npm-socket-score ${socketLevel(score, good)}`}
  href=${npmSocketHref({ npm })} target="_blank" rel="noopener noreferrer" data-tooltip=${tooltip} .tooltipContent=${tip}>
  ${socketGauge(score)}<span>${label}</span><span class="npm-extension-count">${count}</span></a></li>`

function npmSocketRow(entry) {
  const scores = npmSocketReport(entry)?.scores
  if (!scores) return nothing
  return html`<ul class="npm-extensions npm-socket-scores" aria-label="Socket scores">${SOCKET_SCORES.map(([key, label, , good]) => socketChip(entry.npm, label, Math.round(scores[key] * 100), good))}</ul>`
}

// Socket's severities as advisories name them.
const SOCKET_SEVERITIES = new Map([['critical', 'critical'], ['high', 'high'], ['middle', 'moderate'], ['low', 'low']])
// `installScripts` → `Install scripts`.
const socketAlertName = type => type.replaceAll(/(?<=[a-z])(?=[A-Z])/gu, ' ').toLowerCase().replace(/^./u, first => first.toUpperCase())

// By path; one map per report, so a view redraws when it comes.
const NO_ALERTS = new Map()
const alertsByReport = new WeakMap()
export function npmSocketFileAlerts(npm) {
  const report = npm ? npmSocketReport({ npm }) : null
  if (!report) return NO_ALERTS
  if (!alertsByReport.has(report)) alertsByReport.set(report, Map.groupBy(report.alerts.filter(alert => alert.file), alert => alert.file))
  return alertsByReport.get(report)
}

export const npmSocketFileTags = (alerts = []) => alerts.map(alert => {
  const severity = SOCKET_SEVERITIES.get(alert.severity) ?? 'low'
  return html`<span class=${`npm-socket-file-alert sev-${severity}`}
    data-tooltip=${`Socket: ${socketAlertName(alert.type)}, ${severity}${alert.note ? ` · ${alert.note}` : ''}`}>${socketAlertName(alert.type)}</span>`
})

export function npmReviewLimit(entry, base) {
  return npmReviewVerdictLimit(entry.npm, npmPackageAdvisories(entry.npm.name), npmSocketReport(entry), npmRisk(entry.npm, base ? base.npm?.version ?? '(empty)' : null))
}

// Socket's alerts say nothing more of npm's taken-down placeholder (no files
// but every package's), so they are left out there.
export function npmAlerts(entry, files) {
  const takenDown = npmTakenDown(entry)
  const placeholder = takenDown && files !== null && [...files].every(isNpmPackageFile)
  const alerts = placeholder ? [] : npmSocketReport(entry)?.alerts ?? []
  if (!takenDown && alerts.length === 0) return nothing
  const readme = [...files ?? []].find(path => /^readme(?:\.md)?$/iu.test(path))
  return html`<div class="npm-alerts">
    ${takenDown ? html`<p class="npm-alert" role="note"><strong>Taken down by npm.</strong> npm's security team removed this package's
      versions, as it does for malicious code, and serves this placeholder in their place${readme ? html`: ${factFile(readme, files, 'its readme')}` : ''}.</p>` : nothing}
    ${alerts.length > 0 ? npmSocketAlerts(entry, alerts, files) : nothing}
  </div>`
}

function npmSocketAlerts(entry, alerts, files) {
  return html`<div class="npm-alert npm-socket-alerts" role="note">
    <span class="npm-socket-alerts-head"><strong>Socket raises ${alerts.length === 1 ? 'an alert' : `${alerts.length} alerts`} on this version</strong>
      <a class="npm-package-link" href=${npmSocketHref(entry)} target="_blank" rel="noopener noreferrer">socket.dev${EXTERNAL_LINK_ICON}</a></span>
    <ul>${alerts.map(alert => {
      const severity = SOCKET_SEVERITIES.get(alert.severity) ?? 'info'
      return html`<li>
        <span class=${`bundle-advisory-severity sev-${severity}`}>${severity}</span>
        <span class="npm-socket-alert-type">${socketAlertName(alert.type)}</span>
        ${alert.file ? html`<span class="npm-socket-alert-file">in ${factFile(alert.file, files)}</span>` : nothing}
        ${alert.note ? html`<p class="npm-socket-alert-note">${alert.note}</p>` : nothing}
      </li>`
    })}</ul>
  </div>`
}

export function npmStatsRow(entry, actions, badges = nothing) {
  const stats = npmPackageStats(entry.npm.name)
  const known = knownNote(npmRisk(entry.npm)?.findings.find(({ id }) => id === 'popularity'))
  return html`<div class="npm-figures">
    <npm-downloads-chart role="region" aria-label="Downloads" .downloads=${stats.downloads} .status=${stats.status} .known=${known}></npm-downloads-chart>
    <div class="npm-figures-actions">${npmPackageLinks(entry)}${actions}</div>
    ${badges}
  </div>`
}

const STAR_ICON = html`<svg viewBox="0 0 16 16" width="12" height="12" fill="none" stroke="currentColor" stroke-width="1.3" stroke-linejoin="round" aria-hidden="true"><path d="m8 1.75 1.9 3.9 4.3.6-3.1 3 .75 4.25L8 11.5l-3.85 2 .75-4.25-3.1-3 4.3-.6Z"/></svg>`
const ISSUE_ICON = appMarkup(ISSUE_ICON_SVG)
const PULL_ICON = appMarkup(PULL_ICON_SVG)
const FORK_ICON = html`<svg viewBox="0 0 16 16" width="12" height="12" fill="none" stroke="currentColor" stroke-width="1.3" stroke-linecap="round" aria-hidden="true"><circle cx="4.5" cy="3.25" r="1.5"/><circle cx="11.5" cy="3.25" r="1.5"/><circle cx="8" cy="12.75" r="1.5"/><path d="M4.5 4.75v.75a2 2 0 0 0 2 2h3a2 2 0 0 0 2-2v-.75M8 7.5v3.75"/></svg>`

export function npmGithubFigures(entry) {
  if (!entry.npm.manifest.github?.github) return nothing
  const stats = npmPackageStats(entry.npm.name)
  const github = stats.status === 'ready' ? stats.github : null
  if (!github) return nothing
  const figure = (icon, count, noun, path) => html`<a class="bundle-origin-link npm-github-figure" href=${`https://github.com/${encodePath(github.repo)}/${path}`}
    data-tooltip=${`${grouped(count)} ${noun}`} target="_blank" rel="noopener noreferrer">${icon}<span>${compact.format(count)}</span></a>`
  // GitHub counts open pull requests among open issues: apart where it says
  // how many there are, together where it doesn't.
  const pulls = typeof github.openPulls === 'number' ? github.openPulls : null
  const issues = pulls === null ? github.openIssues : Math.max(github.openIssues - pulls, 0)
  return html`${figure(STAR_ICON, github.stars, github.stars === 1 ? 'star' : 'stars', 'stargazers')}
    ${figure(FORK_ICON, github.forks, github.forks === 1 ? 'fork' : 'forks', 'forks')}
    ${figure(ISSUE_ICON, issues, pulls === null ? 'open issues and pull requests' : issues === 1 ? 'open issue' : 'open issues', 'issues')}
    ${pulls === null ? nothing : figure(PULL_ICON, pulls, pulls === 1 ? 'open pull request' : 'open pull requests', 'pulls')}
    ${github.archived ? html`<span class="npm-github-archived">Archived</span>` : nothing}`
}

const provenanceOf = ({ name, version, private: hidden, manifest }) => hidden || !manifest.provenance ? null
  : npmPackageData('provenance', `${name}@${version}`, () => fetchNpmProvenance(name, version), answer => ({ provenance: answer.provenance ?? null }))

// Then no other fact need name the CI that published it.
export function npmProvenanceNamesBuilder(npm) {
  const data = provenanceOf(npm)
  return data !== null && (data.status === 'loading' || Boolean(data.provenance?.builder))
}

// GitLab's builder ids are `<project>/-/runners/<id>`.
function builderName(builder, runner) {
  if (!builder) return null
  if (/^https:\/\/github\.com\/actions\/runner(?:\/github-hosted)?$/u.test(builder)) return 'GitHub Actions'
  if (builder.startsWith('https://github.com/actions/runner/')) return 'GitHub Actions, self-hosted runner'
  if (builder.startsWith('https://gitlab.com/') || builder.includes('/-/runners/')) return runner === 'self-hosted' ? 'GitLab CI, self-hosted runner' : 'GitLab CI'
  return new URL(builder).host
}
// As its certificate says, else as GitHub's builder id does.
const isHosted = (built, runner) => runner ? runner === 'github-hosted' || runner === 'gitlab-hosted' : built === 'GitHub Actions'

// Flagged where built from another repository than the package names, or
// listed with no statement the server reads: nothing vouches for it then.
export function npmProvenanceFact(entry) {
  if (entry.npm.private) return nothing
  const data = provenanceOf(entry.npm)
  if (!data) return html`<span class="npm-commit-missing">None</span>`
  if (data.status === 'loading') return html`<span class="npm-commit-missing">Checking…</span>`
  if (data.status === 'error') return html`<span class="npm-commit-missing">Couldn't be read</span>`
  if (!data.provenance) {
    return html`<span class="npm-provenance-warning" data-tooltip="npm lists provenance for this version, but no statement naming its tarball could be read">Listed, but none for this tarball</span>`
  }
  const { manifest } = entry.npm
  const { repository, commit, workflow, ref, builder, run, logIndex, runner } = data.provenance
  const link = (href, text, tooltip = nothing) => html`<a class="bundle-origin-link" href=${href} data-tooltip=${tooltip} target="_blank" rel="noopener noreferrer"><span>${text}</span></a>`
  const github = /^https:\/\/github\.com\/([^/]+\/[^/]+)$/u.exec(repository)?.[1] ?? null
  const built = builderName(builder, runner)
  const gitlab = built?.startsWith('GitLab CI')
  const shown = github ?? repository.replace(/^https:\/\//u, '')
  const named = manifest.github?.github ?? (manifest.gitlab ? `gitlab.com/${manifest.gitlab}` : null)
  const elsewhere = named && named.toLowerCase() !== shown.toLowerCase()
  const file = workflow?.split('/').at(-1)
  const how = [workflow ? (github && commit ? link(`${repository}/blob/${commit}/${workflow.split('/').map(encodeURIComponent).join('/')}`, file, workflow === file ? nothing : workflow)
    : html`<span class="mono" data-tooltip=${workflow === file ? nothing : workflow}>${file}</span>`) : nothing,
  run ? link(run, 'Run') : nothing,
  logIndex === null ? nothing : link(`https://search.sigstore.dev/?logIndex=${logIndex}`, 'Transparency log')].filter(item => item !== nothing)
  return html`<span class="npm-provenance">
    <span class="npm-provenance-line">
      ${built ? html`<span class=${isHosted(built, runner) && !elsewhere ? 'npm-provenance-builder is-hosted' : 'npm-provenance-builder'}>${built}</span>` : nothing}
      <span class="npm-provenance-sep">from</span>
      ${commit ? link(github ? `${repository}/commit/${commit}` : gitlab ? `${repository}/-/commit/${commit}` : repository, `${shown}@${commit.slice(0, 7)}`,
        `${repository} at ${commit}${ref ? ` (${ref})` : ''}`) : link(repository, shown)}
      ${elsewhere ? html`<span class="npm-provenance-warning" data-tooltip=${`The package names ${named}`}>Not the repository it names</span>` : nothing}</span>
    ${how.length > 0 ? html`<span class="npm-provenance-line is-how">${how.map((item, i) => i === 0 ? item : html`<span class="npm-provenance-sep" aria-hidden="true">·</span>${item}`)}</span>`
      : nothing}
  </span>`
}

// `fixed`: covers only older versions; `later`: covers later ones (perhaps older too).
export function npmAdvisoryStatus(advisory, versions, version) {
  const affected = advisory.affected.map(i => versions[i]).filter(Boolean)
  if (affected.includes(version)) return 'affects'
  return affected.length > 0 && affected.every(other => compareSemver(other, version) < 0) ? 'fixed' : 'later'
}

function sessionCheck() {
  const session = state.managedSession?.id
  return () => state.managedSession?.id === session
}

function npmAdvisoryRow(advisory, isCurrent) {
  return advisoryRow({ ...advisory, title: advisory.title ?? advisory.id, severity: severityOf(advisory),
    cvss: { score: advisory.cvss }, vulnerable_versions: advisory.range },
  ({ title, severity, details: markdown }) => openAdvisoryDetailsDialog({ heading: title, severity, markdown, isCurrent }))
}

export function npmAdvisoriesColumn(entry) {
  const { name, version } = entry.npm
  const data = npmPackageAdvisories(name)
  const isCurrent = sessionCheck()
  const ready = data.status === 'ready'
  const advisories = ready ? data.advisories : []
  const byStatus = Map.groupBy(advisories, advisory => npmAdvisoryStatus(advisory, data.versions, version))
  const groups = ADVISORY_GROUPS.filter(([status]) => byStatus.has(status)).map(([status, heading]) => ({ status, heading: heading(version), advisories: byStatus.get(status) }))
  const active = byStatus.get('affects')?.length ?? 0
  const unchecked = ready && data.keptAt
    ? html`<p class="npm-advisories-note">GitHub's repository advisories are as of ${npmSpan(Date.now() - Date.parse(data.keptAt))} ago: they couldn't be checked now.</p>`
    : ready && !data.repository ? html`<p class="npm-advisories-note">GitHub's repository advisories couldn't be checked; npm's are shown.</p>` : nothing
  const body = data.status === 'loading' ? html`<p class="bundles-overview-col-empty">Checking advisories…</p>`
    : data.status === 'error' ? html`<p class="bundles-overview-col-empty">Couldn't check advisories.</p>`
    : groups.length === 0 ? html`${unchecked}<p class="bundles-overview-col-empty">No advisories for any version.</p>`
    : html`${unchecked}${groups.map(group => html`<section class=${`npm-advisory-group is-${group.status}`}>
      <h4 class="npm-advisory-group-head">${group.heading} <span class="bundles-overview-col-count">${group.advisories.length}</span></h4>
      <ul class="bundle-advisories-rows">${group.advisories.map(advisory => npmAdvisoryRow(advisory, isCurrent))}</ul>
    </section>`)}`
  return overviewColumn({ title: 'Advisories', count: ready ? advisories.length : '…', body, className: 'npm-advisories-col',
    extra: ready ? html` <span class=${`npm-advisories-active${active > 0 ? ' is-active' : ''}`}>${active} active</span>` : nothing })
}

// Those that can be hard to review by reading, and those that can't.
const UNREADABLE = [...READABILITY].filter(([, { mark }]) => mark !== null).map(([category]) => category)
const READABLE = [...READABILITY].filter(([, { mark }]) => mark === null).map(([category]) => category)

// Each label's count and highest mark, and how many files can be hard to
// review by reading (`unreadable`).
const MARKS = [null, 'notice', 'warn']
function readabilityCounts(readabilities) {
  const counts = new Map(), marks = new Map()
  let unreadable = 0
  for (const readability of readabilities) {
    const labels = npmReadabilityLabels(readability)
    for (const label of labels) {
      counts.set(label, (counts.get(label) ?? 0) + 1)
      const mark = npmLabelMark(readability, label)
      if (MARKS.indexOf(mark) > MARKS.indexOf(marks.get(label) ?? null)) marks.set(label, mark)
    }
    if (labels.some(label => READABILITY.get(label).mark)) unreadable++
  }
  return { counts, marks, unreadable }
}

// Read again once the version's risk arrives. `content` leaves the package's
// own files out, as every package has them.
const readabilities = new WeakMap()
export function npmFilesRead(details) {
  const of = details.npm ? npmFilesRisk(details) : details
  let known = readabilities.get(details)
  if (known?.of !== of) {
    const { sources, sourcesContent } = details.json
    const byPath = new Map(sources.map((path, i) => [path, npmFileReadabilityOf(details, path, sourcesContent[i])]).filter(([, read]) => read))
    const binaries = new Set(sources.filter((_, i) => typeof sourcesContent[i] !== 'string'))
    const { counts, marks, unreadable } = readabilityCounts(byPath.values())
    const lines = bundleLineCounts(details), sizes = bundleFileSizes(details)
    const content = { files: 0, lines: 0, unpacked: 0 }
    for (const path of sources.filter(source => !isNpmPackageFile(source))) {
      if (!binaries.has(path)) content.files++
      content.lines += lines.get(path) ?? 0
      content.unpacked += sizes.get(path) ?? 0
    }
    const links = new Map([...binaries].map(path => [path, bundleFileLink(details, path)]).filter(([, link]) => link !== undefined).toSorted(([a], [b]) => a.localeCompare(b)))
    known = {
      of, paths: new Set(sources), byPath, counts, marks, unreadable, sizes, extensions: new Map(sources.map(path => [path, npmFileExtension(path)])),
      binaries: new Set([...binaries].filter(path => !links.has(path)).toSorted((a, b) => a.localeCompare(b))), links,
      types: npmFileTypes(sources, sizes, lines), content,
    }
    readabilities.set(details, known)
  }
  return known
}

// The chip last pressed narrowing the Files list, `{ id, label, keeps }`.
let filesShown = { key: null, chip: null }
const shownKey = entry => `${entry.npm.name}@${entry.npm.version}`
const shownChip = entry => filesShown.key === shownKey(entry) ? filesShown.chip : null

// Null for every file.
export function npmFilesFilter(entry) {
  const chip = shownChip(entry)
  return chip && { label: chip.label, keeps: chip.keeps, clear: () => { filesShown = { key: null, chip: null }; render() } }
}

function filterChip(entry, chip, content, count, { classes = '', tooltip = nothing } = {}) {
  const pressed = shownChip(entry)?.id === chip.id
  return html`<li><button type="button" class=${`npm-extension npm-category${classes}`} aria-pressed=${String(pressed)} data-tooltip=${tooltip}
    @click=${() => { filesShown = { key: shownKey(entry), chip: pressed ? null : chip }; render() }}>${content}<span class="npm-extension-count">${grouped(count)}</span></button></li>`
}

function categoryChip(entry, details, category) {
  const { name } = READABILITY.get(category)
  const { byPath, counts, marks } = npmFilesRead(details)
  const mark = marks.get(category)
  return filterChip(entry, { id: `category:${category}`, label: name, keeps: path => byPath.has(path) && npmReadabilityLabels(byPath.get(path)).includes(category) },
    html`<span>${name}</span>`, counts.get(category), { classes: mark ? ` is-${mark}` : '' })
}

function readabilityWarning({ counts, marks, unreadable }, total, files, chip) {
  const present = UNREADABLE.filter(category => counts.has(category))
  if (present.length === 0) return nothing
  const warn = present.some(category => marks.get(category) === 'warn')
  return html`<div class=${`npm-readability-warning${warn ? ' is-warn' : ''}`} role="note">
    <span class="npm-readability-warning-text"><strong>${grouped(unreadable)} of ${grouped(total)} ${files}</strong>
      can be hard to review by reading them:</span>
    <ul class="npm-extensions">${present.map(chip)}</ul>
  </div>`
}

export function npmReadabilityWarning(entry, details) {
  return readabilityWarning(npmFilesRead(details), details.json.sources.length, 'files', category => categoryChip(entry, details, category))
}

// With `opens` (the Files list) the first two tags open its code there; with
// `base` (the file as compared with, null for one it adds) a service new to
// it is tagged a level higher.
export function npmFileTags(details, path, opens = false, base = undefined) {
  const { byPath, sizes } = npmFilesRead(details)
  const at = opens ? path : undefined
  return html`${npmRunsCodeTags(npmFileRunsCode(details, path), undefined, at)}${npmExfiltrationTag(npmFileExfiltration(details, path), hostsWas(base), at)}${npmFileFlagTags(details, path, sizes.get(path))}${npmListedReadabilityTag(byPath.get(path))}`
}

// Null for a file it adds, undefined where nothing is compared or its risk hasn't arrived.
const hostsWas = base => base === undefined || (base?.details.npm && !npmFilesRisk(base.details)) ? undefined
  : base && npmFileExfiltration(base.details, base.path)

// Socket's `alerts`, then risk's stamps; `base` as npmFileTags has it.
export function npmFileFlags(details, path, alerts = [], base = undefined) {
  const { stamps, exfiltration } = fileRiskOf(details, path), was = hostsWas(base)
  const hosts = was === undefined ? null : new Map(npmHostTags(exfiltration).map(([tag, services]) => [tag, npmHostSeverity(tag, services, was)]))
  return [...alerts.map(alert => ({ name: socketAlertName(alert.type), severity: SOCKET_SEVERITIES.get(alert.severity) ?? 'low' })),
    ...stamps.map(stamp => hosts?.has(stamp.name) ? { ...stamp, severity: hosts.get(stamp.name) } : stamp)]
}

// The pair's `new-hosts` finding by path, `[{ host, line, was }]` each; null
// until it arrives. Kept per risk read, so Compare gets the same map.
const newHostsRead = new WeakMap()
function npmNewHosts(base, other) {
  const risk = base && other?.npm ? npmRisk(other.npm, base.npm?.version ?? '(empty)') : null
  if (!risk) return null
  if (!newHostsRead.has(risk)) {
    const byPath = new Map()
    for (const { host, places } of findingsOf(risk).get('new-hosts')?.hosts ?? []) {
      for (const { path, line } of places) byPath.set(path, [...byPath.get(path) ?? [], { host, line, was: base.npm?.version ?? null }])
    }
    newHostsRead.set(risk, byPath)
  }
  return newHostsRead.get(risk)
}

function npmNewHostTag(hosts) {
  if (!hosts?.length) return nothing
  const label = hosts.length === 1 ? 'New host' : 'New hosts'
  const { was } = hosts[0]
  const note = `${was ? `None of ${was}'s files` : 'No file of the version compared with'} named ${hosts.length === 1 ? 'it' : 'them'}`
  return html`<span class="npm-new-host" data-tooltip=${`${label}: ${hosts.map(({ host, line }) => `${host}, line ${line}`).join('; ')} · ${note}`}
    .tooltipContent=${tipBox(label, html`<div class="compare-tip-rows is-files">${hosts.map(({ host, line }) => html`<span class="compare-tip-path">${host}</span><span class="compare-tip-said">line ${line}</span>`)}</div>`,
    note)}>${label}</span>`
}

// Compare's files (bundle-compare.js `source.files`) as the Overview's.
export const npmCompareFiles = {
  // A file either side holds as not text is no license, whatever its name.
  icon: (path, sides) => sourceFileIcon(path, sides.map(([details, at]) => fileIconFormat(details, at)).find(isNotTextFormat)),
  alerts: details => npmSocketFileAlerts(details?.npm),
  alertTags: npmSocketFileTags,
  newHosts: npmNewHosts,
  newHostTag: npmNewHostTag,
  tag: (details, path, base) => npmFileTags(details, path, false, base),
  flags: (details, path, base) => npmFileFlags(details, path, [], base),
  warning(details, paths) {
    const { byPath } = npmFilesRead(details)
    const read = readabilityCounts(paths.filter(path => byPath.has(path)).map(path => byPath.get(path)))
    const { counts, marks } = read
    return readabilityWarning(read, paths.length, paths.length === 1 ? 'file added or changed' : 'files added or changed', category => {
      const { name } = READABILITY.get(category), mark = marks.get(category)
      return html`<li><span class=${`npm-extension is-${mark}`}><span>${name}</span><span class="npm-extension-count">${grouped(counts.get(category))}</span></span></li>`
    })
  },
}

const FINDING_LABELS = new Map([['malware', 'Malware'], ['deprecated', 'Deprecated'], ['publisher', 'Publisher'], ['provenance-lost', 'Provenance lost'],
  ['trusted-publisher-lost', 'Trusted publisher lost'],
  ['held-install-scripts', 'Install scripts'], ['held-unlisted-scripts', 'Unlisted scripts'], ['held-non-registry-deps', 'Non-registry deps'], ['held-unused-deps', 'Unused deps'],
  ['new-deps', 'New deps'], ['held-runs-code', 'Runs code'],
  ['held-credentials', 'Credentials'], ['held-whole-env', 'Whole env'], ['held-publish', 'Publishes'], ['held-shell', 'Shell'], ['held-persistence', 'Persistence'],
  ['held-exfiltration', 'Exfiltration'], ['held-remote', 'Remote'], ['held-ip-lookup', 'IP lookup'], ['held-obfuscated', 'Obfuscated'], ['held-invisible', 'Invisible characters'],
  ['held-symlinks', 'Symlinks'], ['large-code', 'Large new code'],
  ['now-unreadable', 'Now unreadable'], ['binary-code', 'Binary code'], ['new-hosts', 'New hosts'], ['popularity', 'Few downloads']])
const SCORE_TINTS = { critical: 'is-critical', high: 'is-warn', moderate: 'is-moderate', low: 'is-low' }
const outFor = days => days >= 730 ? `${Math.floor(days / 365)} years` : days >= 60 ? `${Math.floor(days / 30)} months` : `${days} days`

function scoreBadge(risk) {
  const score = risk?.score
  if (!score) return nothing
  const { score: value, level, raised, lowered } = score
  const said = raised.map(({ id, severity }) => [FINDING_LABELS.get(id) ?? id, severity])
  const note = lowered && said.length > 0 ? `Lowered by ${Math.round(lowered.by * 100)}%: out ${outFor(lowered.days)}${lowered.tier === null ? '' : `, its package npm's ${npmTierName(lowered.tier)} by downloads`}` : null
  const tooltip = [`Risk ${value} of 100`, ...said.length === 0 ? ['Nothing found that calls for a look'] : said.map(([label, severity]) => `${label}, ${severity}`), ...note ? [note] : []].join('\n')
  const tip = tipBox(`Risk ${value} of 100`, said.length === 0 ? html`<span class="compare-tip-none">Nothing found that calls for a look</span>`
    : html`<div class="compare-tip-rows">${said.map(([label, severity]) => html`<span class="npm-risk-finding">${label}</span><span class=${`compare-tip-said npm-risk-severity sev-${severity}`}>${severity}</span>`)}</div>`, note)
  return tipChip(`npm-risk-score ${SCORE_TINTS[level]}`, tooltip, tip, html`${socketGauge(value)}<span>Risk</span><span class="npm-extension-count">${value}</span>`)
}

// Alike in the Overview and Compare: `sides` its versions (the one compared
// with first), `found` its findings by id.
const riskChips = (sides, found) => [malwareBadge(found.get('malware')), deprecatedBadge(found.get('deprecated')), publisherBadge(sides, found.get('publisher')),
  provenanceBadge(sides, found.get('provenance-lost')), trustedPublisherBadge(sides, found.get('trusted-publisher-lost')), installScriptsBadge(sides, found.get('held-install-scripts')), unlistedScriptsBadge(sides, found.get('held-unlisted-scripts')),
  ...dependencyBadges(sides, found),
  ...fileBadges(sides, found), hostsBadge(found.get('new-hosts')), recentBadge(found.get('too-new'))]
const findingsOf = risk => new Map((risk?.findings ?? []).map(finding => [finding.id, finding]))

export function npmCompareBadges(base, other) {
  if (!base || !other?.npm) return nothing
  // A review may start from no package. Its display-only baseline has no
  // advisories or Socket report; never request an invented version upstream.
  const sides = [base.npm ?? { name: other.npm.name, version: 'Empty package', private: true }, other.npm]
  const affecting = advisoriesAffecting(sides)
  const risk = npmRisk(other.npm, base.npm?.version ?? '(empty)')
  const found = findingsOf(risk)
  const chips = [scoreBadge(risk), ...riskChips(sides, found), advisoriesBadge(sides, affecting), ...socketBadges(sides, affecting, found.get('malware')),
    popularityBadge(other.npm.name, found.get('popularity'))].filter(chip => chip !== nothing)
  return chips.length === 0 ? nothing : html`<ul class="npm-extensions npm-compare-badges" aria-label="Versions at a glance">${chips}</ul>`
}

// Compare's chips against the version risk picks (the one most likely free
// of an attack); its tier is its downloads card's.
export function npmOverviewBadges(entry) {
  const { npm } = entry
  const affecting = advisoriesAffecting([npm])
  const risk = npmRisk(npm)
  const found = findingsOf(risk)
  const sides = risk?.oldVersion ? [{ name: npm.name, version: risk.oldVersion }, npm] : [npm]
  const chips = [scoreBadge(risk), ...riskChips(sides, found), advisoriesBadge([npm], affecting), ...socketBadges([npm], affecting, found.get('malware'))].filter(chip => chip !== nothing)
  return chips.length === 0 ? nothing : html`<ul class="npm-extensions npm-overview-badges" aria-label="Version at a glance">${chips}</ul>`
}

function unreadableBadge(finding) {
  const rows = finding?.files ?? []
  const said = row => [`${grouped(row.was)} → ${grouped(row.now)} characters`,
    ...row.rebuilt ? ['its source map rebuilt with it'] : [], ...finding.major ? ['in a major release'] : []]
  const tint = finding?.severity === 'critical' || !finding ? 'npm-compare-file' : `${SEVERITY_CHIPS[finding.severity]} npm-held-file`
  return listBadge(`${tint} npm-compare-unreadable`, 'Now unreadable', rows, said)
}

const SEVERITY_CHIPS = { critical: 'is-critical', high: 'is-warn', moderate: 'is-moderate' }
const hostBadges = found => [...HOST_TAGS.keys()].map(tag => {
  const finding = found.get(`held-${npmHostFinding(tag)}`), rows = finding?.files ?? []
  const was = row => row.added ? new Map([...row.found].filter(([service]) => !row.added.has(service))) : undefined
  return listBadge(`${SEVERITY_CHIPS[finding?.severity]} npm-held-file npm-files-${npmHostFinding(tag)}`, tag, rows, row => npmExfiltrationSaid(row.found, was(row)),
    npmExfiltrationNames(rows.map(row => row.found)))
})

// Per side: none where they couldn't be had, null until they arrive.
function advisoriesAffecting(sides) {
  const data = npmPackageAdvisories(sides.at(-1).name)
  if (data.status === 'loading') return null
  return sides.map(({ version }) => {
    const at = data.status === 'ready' ? data.versions.indexOf(version) : -1
    return at === -1 ? [] : data.advisories.filter(advisory => advisory.affected.includes(at))
  })
}

// `2 → 0`, or one number where both sides have it; `–` for a side that has none.
const fromTo = (was, now) => was === now ? `${now ?? '–'}` : `${was ?? '–'} → ${now ?? '–'}`

const worstOf = advisories => SEVERITY_ORDER.find(severity => advisories.some(advisory => severityOf(advisory) === severity))

function malwareBadge(finding) {
  if (!finding) return nothing
  const said = [...finding.takenDown ? ['Taken down by npm'] : [], ...(finding.advisories ?? []).map(({ id, title }) => title ? `${id}: ${title}` : id)]
  return html`<li><span class="npm-extension npm-malware" data-tooltip=${said.join('\n')}>Malware</span></li>`
}

function deprecatedBadge(finding) {
  if (!finding) return nothing
  return html`<li><span class="npm-extension npm-compare-deprecated" data-tooltip=${npmDeprecation(finding.message)}>Deprecated</span></li>`
}

// Where different accounts published each version (a package changing hands,
// or taken over): red where a known account gave way to one that isn't.
const PUBLISHER_TINTS = { critical: 'is-from-known', high: 'is-to-unknown' }
const ACCOUNT_TINTS = { known: 'is-known', maintainer: 'is-maintainer' }
const ACCOUNT_NOTES = { known: 'one that publishes one of npm\'s most downloaded packages', maintainer: 'one of the package\'s maintainers',
  new: 'an unknown publisher, new to the package', unknown: 'an unknown publisher' }
function publisherBadge([from, to], finding) {
  if (!finding) return nothing
  const { was, now, wasKnown, nowKnown, severity, major } = finding
  const wasStanding = finding.wasStanding ?? (wasKnown ? 'known' : 'unknown')
  const nowStanding = finding.nowStanding ?? (nowKnown ? 'known' : 'unknown')
  const account = (name, standing) => html`<span class=${`npm-compare-account ${ACCOUNT_TINTS[standing] ?? 'is-unknown'}`}>~${name}</span>`
  const tint = PUBLISHER_TINTS[severity] ?? 'is-to-known'
  const note = html`A different npm account published the open version,<br>${ACCOUNT_NOTES[nowStanding]},<br>after ${ACCOUNT_NOTES[wasStanding]}${major ? html`<br>in a major release` : nothing}`
  return html`<li><a class=${`npm-extension npm-compare-publisher ${tint}`} href=${`https://www.npmjs.com/~${encodeURIComponent(now)}`} target="_blank" rel="noopener noreferrer"
    data-tooltip=${`Published by ~${was} (${from.version}), then ~${now} (${to.version})`}
    .tooltipContent=${compareTip('Published by', [from, to], [account(was, wasStanding), account(now, nowStanding)], note)}>
    <span>Publisher</span><span class="npm-extension-count">${account(was, wasStanding)} → ${account(now, nowStanding)}</span></a></li>`
}

// As a version published by hand with a stolen token wouldn't have.
function provenanceBadge([from, to], finding) {
  if (!finding) return nothing
  return tipChip('npm-compare-provenance', `npm lists provenance for ${from.version}, none for ${to.version}`,
    compareTip('npm provenance', [from, to], ['Listed by npm', html`<span class="compare-tip-none">None</span>`],
      'The open version was published without the provenance the one compared with has'), 'Provenance lost')
}

// As one published with a stolen token would show, though both or neither
// version has provenance.
function trustedPublisherBadge([from, to], finding) {
  if (!finding) return nothing
  const { was, now } = finding
  return html`<li><span class="npm-extension npm-compare-provenance"
    data-tooltip=${`Published by ${was} (${from.version}), then by ~${now} (${to.version})`}
    .tooltipContent=${compareTip('Published by', [from, to], [was, html`<span class="npm-compare-account is-unknown">~${now}</span>`],
      'A CI npm trusts published the version compared with, an account the open one, as a stolen token would')}>Trusted publisher lost</span></li>`
}

// The install scripts npm runs: the package's own, then those of the packages
// it bundles, each under its directory, then the commands new to its gyp
// files, which node-gyp runs as it builds; red where risk grades what a
// change brought so (risk/npm/release.js npmInstallScriptsChange).
function installScriptsBadge(sides, finding) {
  if (!finding) return nothing
  const { scripts, bundled = [], gyp = [], flagged = [], was, severity, major } = finding
  const before = new Map(was ?? [])
  const shown = was ? sides : sides.slice(-1)
  const lists = was ? [was, scripts] : [scripts]
  const inside = [...bundled.map(({ path, script, command, added }) => [`${path} ${script}`, command, Boolean(added)]), ...gyp.map(({ path, command }) => [path, command, true])]
  const said = (list, marked, rest = []) => list.length + rest.length === 0 ? html`<span class="compare-tip-none">None</span>`
    : tipLines([...list.map(([script, command]) => [script, command, marked.includes(script)]), ...rest])
  const brought = bundled.filter(row => row.added).length
  const summary = [...scripts.map(([script]) => flagged.includes(script) ? `${script} ${before.has(script) ? 'changed' : 'added'}` : script),
    ...bundled.length > 0 ? [`${grouped(bundled.length)} bundled${brought > 0 ? `, ${grouped(brought)} new` : ''}`] : [],
    ...gyp.length > 0 ? [`${grouped(gyp.length)} new in its build`] : []].join(', ')
  const told = (list, rest) => [...list.map(([script, command]) => `${script}: ${command}`), ...rest.map(([name, command]) => `${name}: ${command}`)].join('; ') || 'none'
  const notes = [bundled.length > 0 ? 'npm runs the install scripts of the packages a version bundles too' : null,
    gyp.length > 0 ? 'node-gyp runs a gyp file\'s commands as it builds' : null, major ? 'In a major release' : null].filter(Boolean)
  return tipChip(`${severity === 'critical' ? 'is-critical' : 'is-warn'} npm-compare-install`,
    shown.map(({ version }, i) => `${version}: ${told(lists[i], i === lists.length - 1 ? inside : [])}`).join(' · '),
    compareTip('Install scripts', shown, lists.map((list, i) => i === lists.length - 1 ? said(list, flagged, inside) : said(list, [])),
      notes.length > 0 ? notes.join('; ') : null),
    html`<span>${scripts.length + bundled.length === 1 ? 'Install script' : 'Install scripts'}</span><span class="npm-extension-count">${summary}</span>`)
}

// The install scripts its own package.json holds that npm's registry lists
// otherwise or not at all: installers run the tarball's.
function unlistedScriptsBadge(sides, finding) {
  if (!finding) return nothing
  const { scripts = [], listed = [] } = finding
  const { version } = sides.at(-1), registry = new Map(listed)
  const line = ([script, command]) => `${script}: ${command} (npm lists ${registry.get(script) ?? 'none'})`
  return tipChip('is-critical npm-compare-unlisted', `In ${version}'s package.json, not as npm lists: ${scripts.map(line).join('; ')}`,
    tipBox('Install scripts npm doesn\'t list', html`<div class="compare-tip-rows">
      <span class="compare-tip-version">package.json</span><span class="compare-tip-said">${tipLines(scripts.map(([script, command]) => [script, command, true]))}</span>
      <span class="compare-tip-version">npm lists</span><span class="compare-tip-said">${listed.length === 0 ? html`<span class="compare-tip-none">None</span>` : tipLines(listed.map(([script, command]) => [script, command, false]))}</span>
    </div>`, `npm's registry says otherwise of ${version} than the package.json it installs, whose scripts are the ones that run`), html`
    <span>${scripts.length === 1 ? 'Unlisted script' : 'Unlisted scripts'}</span><span class="npm-extension-count">${scripts.map(([script]) => script).join(', ')}</span>`)
}

// Code told by what it reaches for rather than what it runs.
const NAMED_CODE = [...CODE_FINDINGS.keys()].filter(id => id !== 'runs-code')

// Files a chip's styled tooltip lists before counting the rest.
const TIP_FILES = 8

function fileBadges(sides, found) {
  const rows = id => found.get(id)?.files ?? []
  const tinted = (id, kind) => `${SEVERITY_CHIPS[found.get(id)?.severity]} npm-held-file ${kind}`
  return [
    listBadge(tinted('held-runs-code', 'npm-files-runs'), 'Runs code', rows('held-runs-code'), row => npmRunsCodeSaid(row.found, row.added),
      npmRunsCodeKinds(rows('held-runs-code').map(row => row.found)), null, false),
    ...NAMED_CODE.map(id => listBadge(tinted(`held-${id}`, `npm-files-${id}`), FINDING_LABELS.get(`held-${id}`), rows(`held-${id}`), row => npmCredentialsSaid(row.found, row.added))),
    ...hostBadges(found),
    listBadge('npm-compare-file npm-compare-large', 'Large new code', rows('large-code'), row => formatBytes(row.bytes)),
    unreadableBadge(found.get('now-unreadable')),
    listBadge(tinted('held-obfuscated', 'npm-files-obfuscated'), 'Obfuscated', rows('held-obfuscated'),
      row => `${npmObfuscationFound(row.found)}${row.added ? `, new since ${sides[0].version}` : ''}`),
    listBadge(tinted('held-invisible', 'npm-files-invisible'), 'Invisible characters', rows('held-invisible'),
      row => `${row.found.toLocaleString('en')}${row.added ? `, new since ${sides[0].version}` : ''}`),
    listBadge('npm-compare-file npm-compare-binary', 'Binary code', rows('binary-code'), row => `${formatBytes(row.bytes)}, not UTF-8 or holding a NUL`),
    listBadge(tinted('held-symlinks', 'npm-files-symlinks'), 'Symlinks', rows('held-symlinks'), row => `→ ${row.link}${row.outside ? ', out of the package' : ''}`),
  ]
}

// One host in one place alone opens it there in Compare's Code.
function hostsBadge(finding) {
  const hosts = finding?.hosts ?? []
  const rows = hosts.map(({ host, places }) => {
    const shown = places.slice(0, TIP_FILES).map(({ path, line }) => `${path}, line ${line}`)
    return { path: host, at: places.length > shown.length ? [...shown, `and ${grouped(places.length - shown.length)} more files`] : shown }
  })
  const [only] = hosts
  const place = hosts.length === 1 && only.places.length === 1 ? { path: only.path, line: only.line, query: only.host } : null
  return listBadge('is-warn npm-compare-hosts', rows.length === 1 ? 'New host' : 'New hosts', rows, row => row.at, rows.length === 1 ? rows[0].path : null,
    place && (event => emit(event.currentTarget, 'compare-open-line', place)))
}

// A chip counting `rows` (or saying `value`), each row in its tooltip with what
// `said` of it (a line or a list); a button where it can `open` what it says.
function listBadge(classes, label, rows, said, value = null, open = null, labelled = true) {
  if (rows.length === 0) return nothing
  const shown = rows.slice(0, TIP_FILES)
  const more = rows.length > shown.length ? `and ${grouped(rows.length - shown.length)} more` : null
  const lines = row => [said(row)].flat()
  const tooltip = `${label}: ${[...shown.map(row => `${row.path} (${lines(row).join('; ')})`), ...more ? [more] : []].join(', ')}`
  const content = tipBox(label, tipFiles(shown.map(row => [row.path, lines(row).length > 1
    ? html`<span class="compare-tip-lines">${lines(row).map(line => html`<span>${line}</span>`)}</span>` : said(row)])), more)
  const inner = html`${labelled ? html`<span>${label}</span>` : html`<span class="sr-only">${label}</span>`}${value !== null || rows.length > 1
    ? html`<span class="npm-extension-count">${value ?? grouped(rows.length)}</span>` : nothing}`
  return tipChip(open ? `is-open ${classes}` : classes, tooltip, content, inner, open)
}

const tipChip = (classes, tooltip, tip, content, click = null) => click
  ? html`<li><button type="button" class=${`npm-extension ${classes}`}
    data-tooltip=${tooltip}
    .tooltipContent=${tip} @click=${click}>${content}</button></li>`
  : html`<li><span class=${`npm-extension ${classes}`}
    data-tooltip=${tooltip}
    .tooltipContent=${tip}>${content}</span></li>`

// What risk tells of an unimported or new dependency's package; null where it
// tells none. A sibling is one in the package's scope or one it took from already.
const unusedSaid = (sides, { created, gap, level, tier, installs, missing, was, severity, sibling }) => [
  severity === 'notice' ? 'no risk counted' : null,
  was === undefined ? null : `was ${was}`,
  created ? `new package, ${gap >= 0 ? `${npmSpan(gap)} old` : 'published later'}` : missing ? 'no package npm has' : level ? `npm's ${npmTierName(tier ?? Infinity)}` : null,
  sibling ? 'a sibling by its scope' : null,
  installs?.scripts ? `installs ${installs.version}${installs.latest && installs.latest !== installs.version ? ` (its latest ${installs.latest})` : ''}`
    + `${installs.new ? `, published since ${sides[0].version}` : ''}, running its install scripts` : null,
].filter(Boolean).join('; ') || null

function dependencyBadges(sides, found) {
  const { version } = sides.at(-1)
  const fetched = found.get('held-non-registry-deps')?.dependencies ?? [], unused = found.get('held-unused-deps')
  const unimported = unused?.dependencies ?? []
  const anew = rows => rows.some(row => row.added) ? `; new since ${sides[0].version}: ${rows.filter(row => row.added).map(({ name }) => name).join(', ')}` : ''
  const chips = []
  if (fetched.length > 0) {
    const was = fetched.filter(row => row.added).map(row => `${row.name} was ${row.was ?? 'none'}`)
    chips.push(tipChip('is-warn npm-compare-registry', `From elsewhere than npm's registry: ${fetched.map(row => `${row.name} ${row.now}`).join(', ')}${anew(fetched)}`,
      compareTip('From elsewhere than npm\'s registry', [sides.at(-1)], [tipLines(fetched.map(row => [row.name, row.now, row.added]))],
        was.length > 0 ? `New since ${sides[0].version}: ${was.join(', ')}` : null), html`
      <span>Non-registry deps</span><span class="npm-extension-count">${grouped(fetched.length)}</span>`))
  }
  if (unimported.length > 0) {
    const [it, its] = unimported.length === 1 ? ['it', 'its'] : ['them', 'their']
    const named = row => row.kind ? `${row.name} (${row.kind})` : row.name
    chips.push(tipChip(`${unused.severity === 'notice' ? 'is-notice' : SEVERITY_CHIPS[unused.severity] ?? 'is-warn'} npm-compare-unimported`,
      `Imported by nothing of ${version}: ${unimported.map(row => `${row.name} ${row.range}${unusedSaid(sides, row) ? ` (${unusedSaid(sides, row)})` : ''}`).join(', ')}${anew(unimported)}`,
      compareTip(`Nothing imports ${it}`, [sides.at(-1)], [tipLines(unimported.map(row => [[named(row), unusedSaid(sides, row)].filter(Boolean).join(', '), row.range, row.added]))],
        `No code file of ${version} names ${it} as an import would, nor does an install script; npm installs ${it} all the same, running ${its} install scripts`), html`
      <span>Unused deps</span><span class="npm-extension-count">${grouped(unimported.length)}</span>`))
  }
  const brought = found.get('new-deps'), fresh = brought?.dependencies ?? []
  if (fresh.length > 0) {
    const named = row => row.kind ? `${row.name} (${row.kind})` : row.name
    chips.push(tipChip(`${SEVERITY_CHIPS[brought.severity] ?? 'is-warn'} npm-compare-new-deps`,
      `New since ${sides[0].version}: ${fresh.map(row => `${row.name} ${row.range}${unusedSaid(sides, row) ? ` (${unusedSaid(sides, row)})` : ''}`).join(', ')}`,
      compareTip(`New since ${sides[0].version}`, [sides.at(-1)], [tipLines(fresh.map(row => [[named(row), unusedSaid(sides, row)].filter(Boolean).join(', '), row.range, true]))],
        `npm installs ${fresh.length === 1 ? 'it' : 'them'} with ${version}, whether or not its code imports ${fresh.length === 1 ? 'it' : 'them'}`), html`
      <span>${fresh.length === 1 ? 'New dep' : 'New deps'}</span><span class="npm-extension-count">${grouped(fresh.length)}</span>`))
  }
  return chips
}

function recentBadge(finding) {
  if (!finding) return nothing
  return html`<li><span class="npm-extension is-warn npm-compare-published" data-tooltip=${npmPublishedOn(finding.published)}>${npmAge(finding.published)}</span></li>`
}

// Tinted by the worst still affecting the open version; of two, a click lists them.
function advisoriesBadge(sides, affecting) {
  if (!affecting) return nothing
  const now = affecting.at(-1), was = sides.length > 1 ? affecting[0] : now
  if (was.length === 0 && now.length === 0) return nothing
  const tint = now.length === 0 ? 'is-cleared' : `sev-${worstOf(now)}`
  const brought = now.filter(advisory => !was.includes(advisory)).length, fixed = was.filter(advisory => !now.includes(advisory)).length
  const tooltip = compareTip('Advisories affecting', sides, affecting.map(list => list.length === 0 ? html`<span class="compare-tip-none">none</span>`
    : html`<span class="compare-tip-count">${list.length}</span><span class="compare-tip-severities">${SEVERITY_ORDER
      .map(severity => [severity, list.filter(advisory => severityOf(advisory) === severity).length]).filter(([, count]) => count > 0)
      .map(([severity, count]) => html`<span class=${`compare-tip-severity sev-${severity}`}>${count} ${severity}</span>`)}</span>`),
  sides.length > 1 ? `${brought} new · ${fixed} fixed` : null)
  const text = `Advisories affecting ${sides.map(({ version }, i) => `${version}: ${affecting[i].length}`).join(', ')}`
  const content = html`<span>Advisories</span><span class="npm-extension-count">${fromTo(was.length, now.length)}</span>`
  return sides.length > 1 ? html`<li><button type="button" class=${`npm-extension npm-compare-advisories ${tint}`} aria-haspopup="dialog"
    data-tooltip=${text} .tooltipContent=${tooltip} @click=${() => openCompareAdvisories(sides, affecting)}>${content}</button></li>`
    : tipChip(`npm-compare-advisories ${tint}`, text, tooltip, content)
}

// `[name, value, flagged]` lines, bold where flagged, muted where none.
const tipLines = lines => html`<span class="compare-tip-lines">${lines.map(([name, value, flagged]) => value == null
  ? html`<span class="compare-tip-none">${name}: none</span>` : html`<span class=${flagged ? 'is-flagged' : nothing}>${name}: <code>${value}</code></span>`)}</span>`

const tipBox = (head, body, note = null) => html`<div class="compare-tip">
  <div class="compare-tip-head">${head}</div>
  ${body}${note ? html`<div class="compare-tip-note">${note}</div>` : nothing}
</div>`
const tipFiles = rows => html`<div class="compare-tip-rows is-files">${rows.map(([path, said]) => html`<span class="compare-tip-path">${path}</span><span class="compare-tip-said">${said}</span>`)}</div>`
// A row per side's version, what is `said` of it beside.
const compareTip = (head, sides, said, note = null) => tipBox(head, html`<div class="compare-tip-rows">${sides.map(({ version }, i) => html`<span class="compare-tip-version">${version}</span><span class="compare-tip-said">${said[i]}</span>`)}</div>`, note)

function openCompareAdvisories([from, to], [was, now]) {
  const isCurrent = sessionCheck()
  const groups = [
    ['new', `New in ${to.version}`, now.filter(advisory => !was.includes(advisory))],
    ['kept', `Still affecting ${to.version}`, now.filter(advisory => was.includes(advisory))],
    ['fixed', `Fixed in ${to.version}`, was.filter(advisory => !now.includes(advisory))],
  ].filter(([, , list]) => list.length > 0).map(([status, heading, list]) => ({ status, heading, rows: list.map(advisory => npmAdvisoryRow(advisory, isCurrent)) }))
  void openNpmCompareAdvisoriesDialog({ heading: `Advisories · ${from.name} ${from.version} → ${to.version}`, groups, isCurrent })
}

// Socket scores under 85 for a high advisory, and 25, its floor, for a
// critical one or many high (lodash 4.17.11, axios 1.7.3).
function vulnerabilityBeyond(score, ours, bar) {
  if (score === null || score >= bar) return false
  const worst = worstOf(ours)
  return worst === undefined || SEVERITY_ORDER.indexOf(score <= 25 ? 'critical' : 'high') < SEVERITY_ORDER.indexOf(worst)
}

// Vulnerability only where worse than the advisories found; none for a
// private package, nor where `malware` says more.
function socketBadges(sides, affecting, malware = null) {
  const to = sides.at(-1)
  const reports = sides.map(npm => npmSocketReport({ npm })?.scores ?? null)
  if (!reports.at(-1) || malware) return []
  return SOCKET_SCORES.flatMap(([key, label, bar, good]) => {
    const scores = reports.map(side => side ? Math.round(side[key] * 100) : null)
    const after = scores.at(-1), before = sides.length > 1 ? scores[0] : after
    if (after === null || after >= bar) return []
    if (key === 'vulnerability' && !(affecting && vulnerabilityBeyond(after, affecting.at(-1), bar))) return []
    if (key === 'maintenance' && to.manifest?.deprecated && after >= DEPRECATED_MAINTENANCE) return []
    return [socketChip(to, label, after, good, fromTo(before, after), `Socket's ${label.toLowerCase()} score: ${sides.map(({ version }, i) => `${scores[i] ?? 'none'} for ${version}`).join(', ')}`,
      compareTip(`Socket's ${label.toLowerCase()} score`, sides, scores.map(score => score === null ? html`<span class="compare-tip-none">none</span>`
        : html`<span class=${`compare-tip-score ${socketLevel(score, good)}`}>${socketGauge(score)}${score}</span>`),
      key === 'vulnerability' ? `Shown under ${bar}, where worse than the advisories found` : `Shown under ${bar}`))]
  })
}

// npm counts downloads from the day after first publish (axios 1.14.1 named
// plain-crypto-js, published the morning before): as unpopular as can be.
const UNCOUNTED = 'No downloads counted by npm, which counts a package\'s from the day after it was first published'
const POPULARITY_LEVELS = { critical: 'is-unpopular', high: 'is-low', moderate: 'is-mid' }

// Why a version's popularity is yellow at most; null where it isn't.
function knownNote({ known, scope, account } = {}) {
  if (!known) return null
  return account ? `Published with provenance in ${scope}, the scope of ~${account}, an account that publishes one of npm's most downloaded packages`
    : scope ? `Published with provenance in ${scope}, the scope of one of npm's most downloaded packages, which only its owner publishes in`
    : 'Published by an account that publishes one of npm\'s most downloaded packages'
}

function tierTag(finding, last = null, chip = false) {
  const { tier, level, severity } = finding
  const total = last && grouped(last.total)
  const kind = chip ? `npm-extension npm-popularity npm-downloads-tier ${POPULARITY_LEVELS[severity] ?? 'is-low'}` : `npm-downloads-tier ${level}`
  const note = [finding.uncounted ? UNCOUNTED : null, chip ? knownNote(finding) : null].filter(Boolean).join(' · ') || null
  const tooltip = [last && `${total} downloads/month, ${last.month}`, note].filter(Boolean).join(' · ')
  return html`<span class=${kind} data-tooltip=${tooltip || nothing}
    .tooltipContent=${last || note ? html`${last ? html`<div><strong>${total}</strong> downloads/month</div><div class="compare-tip-note">${last.month}</div>` : nothing}${
      note ? html`<div class="compare-tip-note">${note}</div>` : nothing}` : null}>${npmTierName(tier ?? Infinity)}</span>`
}

function popularityBadge(name, finding) {
  const stats = npmPackageStats(name)
  if (!finding) return nothing
  return html`<li>${tierTag(finding, stats.status === 'ready' && stats.downloads ? npmLastMonth(stats.downloads) : null, true)}</li>`
}

const UNCOUNTED_TAG = html`<span class="npm-downloads-tier is-unpopular" data-tooltip=${UNCOUNTED}>unpopular</span>`

const spanIn = unit => new Intl.NumberFormat('en', { style: 'unit', unit, unitDisplay: 'long' })
const SPANS = { minute: spanIn('minute'), hour: spanIn('hour'), day: spanIn('day'), month: spanIn('month'), year: spanIn('year') }
function npmSpan(ms) {
  const minutes = Math.max(0, Math.floor(ms / 60_000))
  const days = Math.floor(minutes / (24 * 60))
  return minutes < 60 ? SPANS.minute.format(minutes) : minutes < 24 * 60 ? SPANS.hour.format(Math.floor(minutes / 60))
    : days < 60 ? SPANS.day.format(days) : days < 730 ? SPANS.month.format(Math.floor(days / 30.44)) : SPANS.year.format(Math.floor(days / 365.25))
}

// A package that didn't exist when the version compared with was published,
// as a name taken once a release named it would be.
function newPackageTag({ compared }, { created, gap }) {
  if (!created) return nothing
  const [base, open] = compared, span = npmSpan(Math.abs(gap))
  const lines = [`First published on ${npmPublishedDay(created)}`, `${span} ${gap >= 0 ? 'before' : 'after'} ${open.version} was`]
  const note = `npm had no package by its name when ${gap >= 0 ? base.version : 'either version'} was published`
  return html`<span class="npm-dependency-flag is-new" data-tooltip=${[...lines, note].join(' · ')}
    .tooltipContent=${tipBox('New package', lines.map(line => html`<div>${line}</div>`), note)}
    >${gap >= 0 ? `${span} old` : 'published later'}</span>`
}

// No tier for a dependency changed or removed, nor one not from the registry,
// its name's package's downloads not its own.
export function npmDependencyTags(row, kind) {
  const flags = npmDependencyFlagTags(row.flags)
  if (kind !== 'added' || !row.level) return [flags, nothing]
  const month = row.month ? npmMonthSaid({ total: row.month.total, from: new Date(row.month.from) }) : null
  return [flags, row.uncounted ? UNCOUNTED_TAG : tierTag(row, month), row.compared ? newPackageTag(row, row) : nothing]
}

function npmReadableRow(entry, details) {
  const { counts } = npmFilesRead(details)
  const present = READABLE.filter(category => counts.has(category))
  if (present.length === 0) return nothing
  return html`<ul class="npm-extensions" aria-label="Readable files">${present.map(category => categoryChip(entry, details, category))}</ul>`
}

// `.d.ts` (`.d.mts`, `.d.cts`) whole; '' for none past the first character (`.npmignore`).
export function npmFileExtension(path) {
  const name = path.slice(path.lastIndexOf('/') + 1)
  const declaration = /\.d\.[cm]?ts$/iu.exec(name)
  if (declaration && declaration.index > 0) return declaration[0].toLowerCase()
  const dot = name.lastIndexOf('.')
  return dot > 0 ? name.slice(dot).toLowerCase() : ''
}

// Most files first, then by name; `lines` null where none of its files is text.
export function npmFileExtensions(paths, sizes, lines = new Map()) {
  const byExtension = new Map()
  for (const path of paths) {
    const extension = npmFileExtension(path)
    const row = byExtension.get(extension) ?? { extension, files: 0, bytes: 0, lines: null }
    row.files++
    row.bytes += sizes.get(path) ?? 0
    if (lines.has(path)) row.lines = (row.lines ?? 0) + lines.get(path)
    byExtension.set(extension, row)
  }
  return [...byExtension.values()].toSorted((a, b) => b.files - a.files || a.extension.localeCompare(b.extension))
}

// Every package has these at its root.
const PACKAGE_FILE = /^(?:package\.json|readme(?:\.md)?)$/iu
const isNpmPackageFile = path => PACKAGE_FILE.test(path) || NPM_LICENSE_FILE.test(path)

// Its own files as `package`, then extensions other files have.
export function npmFileTypes(paths, sizes, lines = new Map()) {
  const own = paths.filter(isNpmPackageFile)
  const others = new Set(paths.filter(path => !isNpmPackageFile(path)).map(npmFileExtension))
  const { files, bytes, lines: ownLines } = npmFileExtensions(own, sizes, lines).reduce((sum, row) => ({
    files: sum.files + row.files, bytes: sum.bytes + row.bytes, lines: row.lines === null ? sum.lines : (sum.lines ?? 0) + row.lines,
  }), { files: 0, bytes: 0, lines: null })
  return {
    package: own.length > 0 ? { files, bytes, lines: ownLines } : null,
    extensions: npmFileExtensions(paths, sizes, lines).filter(row => others.has(row.extension)),
  }
}

const typeNote = ({ bytes, lines }) => lines === null ? formatBytes(bytes) : `${formatBytes(bytes)} · ${grouped(lines)} LoC`

function npmFileTypesRow(entry, details) {
  const { types, extensions } = npmFilesRead(details)
  if (!types.package && types.extensions.length === 0) return nothing
  return html`<ul class="npm-extensions" aria-label="File types">
    ${types.package ? filterChip(entry, { id: 'package', label: 'Package', keeps: isNpmPackageFile }, html`<span>Package</span>`, types.package.files,
      { tooltip: `package.json, readme and license: ${typeNote(types.package)}` }) : nothing}
    ${types.extensions.map(type => filterChip(entry, { id: `extension:${type.extension}`, label: type.extension || 'No extension', keeps: path => extensions.get(path) === type.extension },
      html`<span class="npm-extension-name">${type.extension || 'no extension'}</span>`, type.files, { tooltip: typeNote(type) }))}
  </ul>`
}

export function npmContents(entry, languages, details) {
  const rows = [['languages', 'Languages', languages], ['readable', 'Readable', npmReadableRow(entry, details)], ['types', 'File types', npmFileTypesRow(entry, details)],
    ['socket', 'Socket', npmSocketRow(entry)]]
    .filter(([, , body]) => body !== nothing)
  if (rows.length === 0) return nothing
  return html`<dl class="npm-contents" aria-label="Contents">${rows.map(([key, label, body]) => html`<div class=${`npm-contents-${key}`}><dt>${label}</dt><dd>${body}</dd></div>`)}</dl>`
}

// `rows`: each file's path, icon, label and what is told beside it, null for nothing.
const resourceColumn = (title, rows) => rows.length === 0 ? nothing
  : overviewColumn({ title, count: rows.length, list: true, body: html`<ul class="bundles-sources-list">${rows.map(([path, kind, label, said]) => html`<li>
      <div class="bundles-source-row is-resource">
        ${sourceFileIcon(path, kind)}<span class="bundles-source-path" data-tooltip-truncated data-tooltip=${label}>${label}</span>
        ${said === null ? nothing : html`<span class="bundles-source-size">${said}</span>`}
      </div>
    </li>`)}</ul>` })

// `links`: sorted, path to target.
export const npmSymlinkColumn = links => resourceColumn('Symlinks', [...links].map(([path, link]) =>
  [path, 'symlink', `${path} → ${link}`, symlinkTarget(path, link) === null ? 'out of the package' : null]))

// `paths`: sorted; not UTF-8, or holding a NUL.
export const npmBinaryColumn = (paths, sizes) => resourceColumn('Binary files', [...paths].map(path =>
  [path, 'binary', path, sizes.has(path) ? formatBytes(sizes.get(path)) : null]))
