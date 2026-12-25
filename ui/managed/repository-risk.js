// Manage → Risk, and a team's or repository's Risk tab (`team`, `repo`): the
// npm lockfiles, packages, advisories (Dependabot's alerts blended in), Stasis
// builds and GitHub Actions of connected repositories (repository-risk.ts).
import { html, nothing, unsafeCSS } from 'lit'
import { repeat } from 'lit/directives/repeat.js'
import { styleMap } from '../view/style-map.js'
import { appMarkup } from '../view/markup.js'
import { findingTitle, isHttpUrl } from '@preventive/report'
import { store } from '@rray/frontend/state-management'
import { npmRiskLevel } from '../../risk/npm/score.js'
import { managedRoutePath } from '../../common/managed/routes.js'
import { riskViewFields } from '../../common/managed/risk-routes.js'
import { riskLineReader } from '../../common/managed/risk-lines.js'
import { ManagedPage } from './page.js'
import { openAdminPage } from './navigation.js'
import { request, responseLines } from './bundle-data.js'
import { fetchTeams } from './admin-api.js'
import { BUNDLE_ICON_SVG, DEPENDABOT_ICON_SVG, GITHUB_ICON_SVG, LOCKFILE_ICON_SVG, NPM_ICON_SVG, REPORT_ICON_SVG } from '../view/icons.js'
import { ACTION_KINDS, ActionsState, findingsCell, githubHref, pinnedTo, referenceHref, severityRank } from './repository-risk-actions.js'
import { advisoryId, advisoryTooltip, isGhsa, shownIds, tipHead } from './repository-risk-advisory.js'
import { code as codeValue, findingTip, styled } from './repository-risk-finding.js'
import { packageFindingTip } from './repository-risk-package-finding.js'
import { VERDICTS, dosOnlyOf, fetchRiskReports, openFindingAt, proofsByPlace, proofsOf, readFindingTriage, reportProofs } from './repository-risk-reports.js'
import { REPORT_FILE_ICONS } from '../view/report-logos.js'
import { EXTERNAL_LINK_ICON } from '../view/advisory-parts.js'
import { githubUser, githubUserName, knowGithubUsers } from '../view/github-users.js'
import { openWhyDialog } from '../view/lazy-dialogs.js'
import '../view/repository-selector.js'
import { SWITCH_STYLES } from '../scan/switch-styles.js'
import commonStyles from './styles/common.css'
import linksStyles from './styles/links.css'
import riskStyles from './styles/repository-risk.css'

// What risk finds of a version (risk/npm/held.js, combined.js, compare.js).
const FINDING_LABELS = {
  malware: 'Malware',
  deprecated: 'Deprecated',
  publisher: 'Publisher changed',
  'provenance-lost': 'Provenance lost',
  'too-new': 'Too new',
  popularity: 'Unpopular',
  'held-install-scripts': 'Install scripts',
  'held-unlisted-scripts': 'Unlisted scripts',
  'held-runs-code': 'Runs code',
  'held-credentials': 'Credentials',
  'held-exfiltration': 'Exfiltration host',
  'held-remote': 'Remote host',
  'held-ip-lookup': 'IP lookup',
  'held-obfuscated': 'Obfuscated',
  'held-symlinks': 'Symlinks',
  'held-non-registry-deps': 'Non-registry dependencies',
  'held-unused-deps': 'Unused deps',
  'new-deps': 'New deps',
  'large-code': 'Large new code',
  'now-unreadable': 'Now unreadable',
  'binary-code': 'Binary code',
  'new-hosts': 'New hosts',
}

const ERRORS = {
  'no-repository': 'No GitHub access',
  'github-not-found': 'Not found on GitHub',
  'github-unauthorized': 'GitHub sign-in expired',
  'github-rate-limited': 'GitHub rate limit reached',
  'github-unreachable': 'GitHub unreachable',
  'github-moved': 'Moved on GitHub',
  'github-malformed': 'GitHub answered unexpectedly',
  'unsupported-format': 'Format not read',
  'lockfile-unreadable': 'Unreadable',
  'package-not-found': 'Not on npm',
  'version-not-found': 'Version not on npm',
  'integrity-mismatch': 'Differs from npm’s',
  'npm-busy': 'Server busy',
  'package-too-large': 'Too large to assess',
  'upstream-busy': 'npm busy',
  'upstream-unavailable': 'npm unavailable',
  'upstream-too-large': 'npm answered too much',
  'upstream-invalid': 'npm answered unexpectedly',
  'dependabot-disabled': 'Dependabot alerts off',
  'dependabot-forbidden': 'No access to Dependabot alerts',
  'dependabot-app-permission': 'App lacks Dependabot alerts permission',
  'dependabot-not-installed': 'App not installed',
  'dependabot-unverified': 'Sign-in not verified, sign in again',
  'github-app-not-configured': 'GitHub App not configured',
  'workflow-unreadable': 'Unreadable',
  'workflow-too-large': 'Too large to read',
  'invalid-uses': 'Not a reference GitHub reads',
  'stasis-failed': 'Stasis build failed',
  'no-config': 'No longer at this commit',
  'github-token-required': 'GitHub sign-in required',
}
const errorText = code => ERRORS[code] ?? code
// Why a lockfile's npm audit failed (bundle-advisories.ts AuditFailure).
const AUDIT_FAILED = 'npm’s advisories couldn’t be had'
const AUDIT_ERRORS = { 'upstream-timeout': 'Timed out', 'upstream-busy': 'Refused as busy', 'upstream-unavailable': 'Failed' }
const failure = ({ error, detail }) => html`<span class="risk-error" data-tooltip=${detail ?? nothing}>${errorText(error)}</span>`
const START_ERRORS = { 401: 'Sign in again to scan repositories.', 403: 'Only admins can scan repositories.',
  404: 'That team or repository is no longer connected. Choose again.' }
// A team's Risk tab's, and a repository's, which have no scope to choose again.
const TEAM_START_ERRORS = { ...START_ERRORS, 403: 'Only the team’s managers and admins can scan its risk.', 404: 'This team is no longer listed.' }
const REPO_START_ERRORS = { ...START_ERRORS, 403: 'Only admins can scan a repository’s risk.', 404: 'This repository is no longer connected.' }
// A team's Risk tab names its team in every read of what its scan found.
const teamOf = page => page?.team ? { team: page.team } : {}

const SCOPES = [['all', 'All repositories'], ['team', 'Team'], ['repo', 'Repository']]
// Teams are buttons up to this many, else a list.
const TEAM_BUTTONS = 5

const SOURCE_LABELS = { registry: 'npm', mirror: 'Mirror', git: 'Git', tarball: 'Tarball', file: 'File' }
const assessable = source => source === 'registry' || source === 'mirror'

// The malware advisories name in a package. They speak of npm's artifact, so
// not of a copy found to differ from it; a mirror's copy of a version npm
// deleted (as it deletes malware) is npm's unless found otherwise.
export const malwareOf = row => differs(row) ? null : row.malware ?? null
// A mirror's copy whose integrity isn't npm's: a private package of a public
// one's name, or one tampered with. Critical, not unassessed.
export const differs = row => row.risk?.error === 'integrity-mismatch'
const severityOf = row => malwareOf(row) || differs(row) ? 'critical' : row.risk?.severity ?? null
// Out of 100 (risk/npm/score.js), malware's 100; null where not told.
export const scoreOf = row => malwareOf(row) ? 100 : row.risk && !row.risk.error ? row.risk.score ?? null : null
export const findingsOf = row => {
  const found = row.risk?.findings ?? []
  return malwareOf(row) ? [{ id: 'malware', severity: 'critical' }, ...found.filter(({ id }) => id !== 'malware')] : found
}
// The Malware finding's lines: the advisories naming it, and npm's takedown.
export const malwareSaid = row => [...malwareOf(row) ?? [],
  ...row.risk?.findings?.some(({ id, takenDown }) => id === 'malware' && takenDown) ? ['Taken down by npm'] : []]
const hasMalware = row => findingsOf(row).some(({ id }) => id === 'malware')
// Shown whatever needs it, as either runs wherever it is installed.
const regardless = row => differs(row) || hasMalware(row)
// A version as Stasis tells those it reaches (stasisReach).
const versionKey = ({ name, version }) => `${name}@${version}`
// An advisory of another ecosystem than npm's (Cargo's, Composer's, Soldeer's,
// GitHub's): of what a Stasis build reaches of it (a config's `advised`), its
// place the config's. Its key, and a version's as Stasis's kinds hold it
// (`cargo:serde@1.0.200`, no npm name's), its ecosystem's too; a GitHub
// repository's name in any case, as upstream is asked of it.
const isOther = row => typeof row.ecosystem === 'string' && row.ecosystem !== 'npm'
const advisoryKey = row => isOther(row) ? `${row.ecosystem}\0${row.id}\0${row.name}` : `${row.id}\0${row.name}`
const advisedKey = ({ ecosystem, name, version }) => `${ecosystem}:${ecosystem === 'github' ? name.toLowerCase() : name}@${version}`
// Where each is had, and its page there.
const REGISTRIES = {
  cargo: ['crates.io', (name, version) => `https://crates.io/crates/${encodeURIComponent(name)}${version ? `/${encodeURIComponent(version)}` : ''}`],
  composer: ['Packagist', name => `https://packagist.org/packages/${name.split('/').map(encodeURIComponent).join('/')}`],
  soldeer: ['Soldeer', name => `https://soldeer.xyz/project/${encodeURIComponent(name)}`],
  github: ['GitHub', name => `https://github.com/${name.split('/').map(encodeURIComponent).join('/')}`],
}
// The lockfiles a Stasis build installs `name@version` from (`at`, a Stasis kind's of _stasisReach):
// those of them `locking` it where any are, else all, as where their advisories failed or a last build is shown.
const builtFrom = (locking, version, at) => {
  const built = [...at].flatMap(([usedIn, versions]) => versions.has(version) ? [usedIn] : []), locks = new Set(locking)
  const locked = built.filter(usedIn => locks.has(usedIn))
  return locked.length > 0 ? locked : built
}
// Stasis's tab, split by its consumers' stages (stageOf) where a config reaches versions of
// more than one, Tool's, Build's and Test's those reached at no run time: Runtime's all a run
// reaches, one no consumer is told of too; the others all theirs reach. By each config's lockfiles.
const STASIS_KINDS = { 'stasis': 'Stasis', 'stasis-runtime': 'Runtime', 'stasis-tool': 'Tool', 'stasis-build': 'Build', 'stasis-test': 'Test' }
// Each Stasis kind's versions, as `the versions …` tells them.
const STASIS_INSTALLS = { 'stasis': 'Stasis builds install', 'stasis-runtime': 'Stasis builds install beyond their build steps, tools and tests',
  'stasis-tool': 'Stasis builds’ tools install', 'stasis-build': 'Stasis builds’ build steps install', 'stasis-test': 'Stasis builds’ tests install' }
const isStasisKind = kind => Object.hasOwn(STASIS_KINDS, kind)
// Kinds as Risk's addresses name them (risk-routes.js), where not as here.
const KIND_SLUGS = { 'production': 'prod', 'development': 'dev', 'stasis-runtime': 'runtime', 'stasis-tool': 'tool', 'stasis-build': 'build', 'stasis-test': 'test' }
const kindOfSlug = slug => Object.keys(KIND_SLUGS).find(kind => KIND_SLUGS[kind] === slug) ?? slug
// A path's directory, '' the repository's root.
const dirOf = path => path.slice(0, Math.max(path.lastIndexOf('/'), 0))
// A directory as the importers of a lockfile in `at` name it (lockfile-read.js),
// `.` its own; null where it isn't at or under it.
const importerDir = (dir, at) => dir === at ? '.' : at === '' ? dir : dir.startsWith(`${at}/`) ? dir.slice(at.length + 1) : null
// A consumer's stage: tools' (`tool`, `*:tool`), builds' (`build`, `bundle:metro:build`, as
// `stasis audit --reason=build` takes them), tests' (`test`, `*:test`), else run time's.
const stageOf = consumer => ['tool', 'build', 'test'].find(stage => consumer === stage || consumer.endsWith(`:${stage}`)) ?? 'runtime'
// Of `kind` (KINDS): Stasis's where its builds install its version, whichever
// lockfile it is told of; development where only devDependencies need it.
const ofKind = (row, kind, reach) => kind === 'all' || regardless(row)
  || (isStasisKind(kind) ? reach.kinds[kind].versions.has(versionKey(row)) : Boolean(row.dev) === (kind === 'development'))
// The lockfiles a package of `kind` is shown used in: production's those
// needing it beyond devDependencies, Stasis's those its builds install it
// from (builtFrom); all where it is shown whatever its kind, or all are.
const shownUsedIn = (row, kind, reach) => regardless(row) ? row.usedIn : kind === 'production' ? row.neededIn
  : isStasisKind(kind) ? builtFrom(row.usedIn, versionKey(row), reach.kinds[kind].at) : row.usedIn
const severityLabel = severity => `${severity[0].toUpperCase()}${severity.slice(1)}`

// Each package filter's label and rows: Flagged's, shown first, those
// with findings and those that couldn't be assessed (Failed's) alike.
const failedRisk = row => Boolean(row.risk?.error) && !differs(row)
const FILTERS = {
  all: ['All', () => true],
  flagged: ['Flagged', row => Boolean(severityOf(row)) || failedRisk(row)],
  failed: ['Failed', failedRisk],
  elsewhere: ['Not from npm', row => !assessable(row.source)],
}

const RISK_SAID = 'Out of 100: what its findings call for, lowered by how long the version has been out among how many download its package. Malware is 100.'
const DEV_SAID = 'Only devDependencies need it, in every lockfile that locks it: an install without them leaves it out. Assessed after the rest, unless a Stasis build installs it.'
const ADVISORY_DEV_SAID = 'Only devDependencies need these versions, in every lockfile that locks them: an install without them leaves them out.'
// The DoS switch, and who stamps an advisory of denial of service alone (dosOnlyOf).
const DOS_BY = { report: 'Its only impact is denial of service, as a report on it says', advisory: 'Its only impact is denial of service, as the advisory says' }
const DIFFERS_SAID = 'Its lockfile’s integrity, from a mirror, doesn’t match npm’s for this name and version: a private package under a public name, or one tampered with.'
// Packages, and advisories by the versions they affect: all; production
// where some lockfile needs them beyond devDependencies (or doesn't say, as
// Yarn 1's); development where only devDependencies do. Malware's either way.
// Prod's and Dev's marked as lockfiles', Stasis's by its own mark.
const icon = svg => html`<span class="risk-icon" aria-hidden="true">${appMarkup(svg)}</span>`
const LOCKFILE_MARK = icon(LOCKFILE_ICON_SVG)
const STASIS_MARK = html`<span class="risk-icon" aria-hidden="true"><img src="./stasis.svg" alt=""></span>`
const KINDS = { all: 'All', production: html`${LOCKFILE_MARK}Prod`, development: html`${LOCKFILE_MARK}Dev` }
// Advisories of those, and of the actions and reusable workflows the
// workflows use; all's of both.
const ADVISORY_KINDS = { ...KINDS, actions: 'Actions' }
// The Actions tab's rows: all, or Flagged's, shown first, those with
// findings and references that couldn't be resolved.
const ACTION_FILTERS = { all: ['All', () => true], flagged: ['Flagged', row => row.findings.length > 0 || Boolean(row.line?.error)] }
const noneFlagged = state => state === 'running' ? 'None flagged yet.' : 'None flagged.'
// `kinds` with Stasis's (`stasis`, _stasisKinds) before Prod's.
const withStasis = (kinds, stasis) => Object.fromEntries(Object.entries(kinds).flatMap(entry => entry[0] === 'production'
  ? [...stasis.map(kind => [kind, html`${STASIS_MARK}${STASIS_KINDS[kind]}`]), entry] : [entry]))
// How often a Stasis build still to be made is asked for again, as a
// dependency review's page asks (stasis-dependencies.ts), and how many of a
// repository's at once.
const STASIS_POLL_MS = 30_000
const STASIS_ASKED = 50
// A stasis.config.json as a scan tells it (repository-risk-read.ts StasisConfigRow):
// while `pending`, `dependencies` are those of the last build on its branch (`lastBuilt`).
// `advised`: what it reaches of other ecosystems, its advisories told apart
// (`advisories`, or why they couldn't be had), as a lockfile's are.
const stasisConfigOf = config => ({ path: config.path, dependencies: config.dependencies ?? null, advised: config.advised ?? null, pending: config.pending === true,
  lastBuilt: config.lastBuilt ?? null, error: config.error ?? null, detail: config.detail ?? null, lockfiles: config.lockfiles ?? null,
  advisories: null, advisoriesError: null, advisoriesDetail: null })
const devTag = said => html`<span class="risk-dev" data-tooltip=${said}>dev</span>`
// The versions its build reaches, npm's and other ecosystems'.
const reachedCount = config => config.dependencies.length + (config.advised?.length ?? 0)
function stasisStatus(config) {
  if (config.error) return failure(config)
  if (!config.pending) return `${formatCount.format(reachedCount(config))} packages`
  const building = html`<span class="risk-pending">Building…</span>`
  if (!config.dependencies) return building
  return html`${building} · <span data-tooltip=${`As built at ${config.lastBuilt}, the last made on its branch, till this commit’s is`}>${
    plural(reachedCount(config), 'package')} as at ${config.lastBuilt.slice(0, 7)}</span>`
}

// `--version` widens the name by its version's characters, as the width its
// name wraps past counts the name alone.
function packageCell({ name, source, dev }, version, path, devSaid) {
  const named = html`${name}${version ? html`<span class="risk-version">@${version}</span>` : nothing}`
  const wide = styleMap(version ? { '--version': `${version.length + 1}ch` } : {})
  return html`<span class="risk-package">${icon(assessable(source) ? NPM_ICON_SVG : BUNDLE_ICON_SVG)}${path
    ? html`<a class="risk-name risk-package-name" style=${wide} href=${path}>${named}</a>` : html`<span class="risk-package-name" style=${wide}>${named}</span>`}${dev
    ? devTag(devSaid) : nothing}</span>`
}

// Another ecosystem's package, linked where it is had, its version's page
// where it is one, tagged with where that is (REGISTRIES).
function otherPackageCell({ ecosystem, name }, versions) {
  const [registry, page] = REGISTRIES[ecosystem] ?? [ecosystem, null]
  return html`<span class="risk-package">${icon(ecosystem === 'github' ? GITHUB_ICON_SVG : BUNDLE_ICON_SVG)}${page
    ? html`<a class="risk-name risk-package-name" href=${page(name, versions.length === 1 ? versions[0] : undefined)} target="_blank" rel="noopener noreferrer">${name}</a>`
    : html`<span class="risk-package-name">${name}</span>`}<span class="risk-ecosystem">${registry}</span></span>`
}

// A risk line of findings, or of a copy differing from npm's; not a failure.
const found = risk => !risk.error || risk.error === 'integrity-mismatch'

// A row's risk from its line, `stale` (when assessed) for one kept since; a
// stale one whose reassessment fails is kept, saying why (`refreshFailed`).
export function riskOf(line, was) {
  const stale = line.stale ?? null
  if (!found(line) && !stale && was?.stale && found(was)) return { ...was, refreshFailed: line.detail ? `${errorText(line.error)}: ${line.detail}` : errorText(line.error) }
  return line.error ? { error: line.error, detail: line.detail ?? null, stale } : { severity: line.severity, score: line.score ?? null, findings: line.findings, published: line.published, stale }
}

// Roughly: `5 minutes ago`, `3 hours ago`, `2 days ago`.
const relative = new Intl.RelativeTimeFormat('en', { numeric: 'auto' })
export function ago(at, now = Date.now()) {
  const minutes = Math.round((at - now) / 60_000)
  if (Math.abs(minutes) < 60) return relative.format(minutes, 'minute')
  const hours = Math.round(minutes / 60)
  return Math.abs(hours) < 48 ? relative.format(hours, 'hour') : relative.format(Math.round(hours / 24), 'day')
}

// Where the server answers in parts (`continue`): at most 100 of 270s each,
// and a scan stops after 3 that tell nothing more (_told).
const MAX_PARTS = 100
const MAX_IDLE_PARTS = 3
// Rows drawn at most, the riskiest first; lines come faster than such a
// table redraws, so it draws at most every DRAW_MS, or DRAW_SPARE times what
// the last took, its first packages sooner.
const MAX_ROWS = 5000
const DRAW_MS = 250
const DRAW_SPARE = 4
const FIRST_DRAW_MS = 50

const formatCount = new Intl.NumberFormat()

// Package rows' counts; `wasStale`, those told stale this scan.
const tally = rows => ({ total: rows.length, told: rows.filter(row => row.risk).length, flagged: rows.filter(severityOf).length,
  stale: rows.filter(row => row.risk?.stale).length, wasStale: rows.filter(row => row.wasStale).length })

const DISMISSED_REASONS = {
  fix_started: 'A fix has already been started',
  inaccurate: 'This alert is inaccurate or incorrect',
  no_bandwidth: 'No bandwidth to fix this',
  not_used: 'Vulnerable code is not actually used',
  tolerable_risk: 'Risk is tolerable to this project',
}

// A Dependabot alert's number; then, a line of its own, its dismissal: how,
// by whom, as the app names their GitHub account (github-users.js, its user
// or agent, else `@login`), and when; and what they said, quoted.
const alertName = ({ number }) => `Dependabot alert #${number}`
const dismissedHow = dismissed => dismissed.auto ? 'Auto-dismissed by a rule' : `Dismissed${DISMISSED_REASONS[dismissed.reason] ? `: ${DISMISSED_REASONS[dismissed.reason]}` : ''}`
const dismisser = login => githubUserName(login) === login ? `@${login}` : githubUserName(login)
export function alertSaid(alert) {
  const { dismissed } = alert
  if (!dismissed) return alertName(alert)
  const who = [dismissed.by ? `by ${dismisser(dismissed.by)}` : '', dismissed.at?.slice(0, 10) ?? ''].filter(Boolean).join(', ')
  return [alertName(alert), `${dismissedHow(dismissed)}${who ? ` (${who})` : ''}`, ...dismissed.comment ? [`“${dismissed.comment}”`] : []].join('\n')
}
// Alike, for a tooltip: who dismissed it by their avatar and name where the
// app knows them (githubUser).
const alertTip = alert => {
  const { dismissed } = alert
  if (!dismissed) return alertName(alert)
  return html`<span class="risk-alert"><span>${alertName(alert)}</span><span class="risk-alert-dismissed"><span>${dismissedHow(dismissed)}</span>${dismissed.by
    ? html`<span class="risk-alert-by">${githubUser(dismissed.by, `@${dismissed.by}`)}</span>` : nothing}${dismissed.at ? html`<span>${dismissed.at.slice(0, 10)}</span>` : nothing}</span>${
    dismissed.comment ? html`<span class="risk-alert-comment">“${dismissed.comment}”</span>` : nothing}</span>`
}

// The page shown and a token of its being shown, observable so a dialog it opened
// closes once it isn't. Dialogs compare the token: the store hands back the page
// wrapped where a reaction reads it, so the page wouldn't equal itself.
const showing = store({ page: null, shown: null })

// What depends on `name` at `versions` (any where none) in a lockfile, read again
// at the commit the scan read, pnpm's env packages included as the scan reads them;
// of it, the part `only` draws (chainsOnly).
function openChains(used, { repoId, commit, path, format }, name, versions, only = null) {
  const { page, shown } = showing
  const load = request(`/api/admin/repositories/risk/lockfile?${new URLSearchParams({ repoId, commit, path, ...teamOf(page) })}`, { 'github-not-found': 'GitHub has it no longer.' },
    response => response.json()).then(async ({ text, manifest, yarnrc }) => {
    const [{ readLockfile }, { lockfileWhy }] = await Promise.all([import('../view/lockfile-read.js'), import('../view/lockfile-why.js')])
    return lockfileWhy(await readLockfile(format, text, { manifest, yarnrc, env: true, dev: true }), { name, versions, only })
  })
  void openWhyDialog({ lockfile: used, packageKey: name, version: versions.length === 1 ? versions[0] : undefined, only, load, isCurrent: () => showing.shown === shown })
}

// Of a lockfile `used`, the part of what depends on `name` at `versions` there
// that `kind` draws (lockfile-why.js `only`), with the label the dialog tells it
// by and why it draws all where that part reaches no copy (`whole`): Prod's what
// an install without devDependencies takes; a Stasis kind's the versions its
// builds install from it, from their stasis.config.json files' directories, or
// any it installs where it installs none of `versions` from it (a row shown whatever its kind);
// none of All's and Dev's.
function chainsOnly(kind, reach, used, name, versions) {
  const all = 'so all of its chains there are drawn.'
  if (kind === 'production') return { production: true, label: 'Prod', whole: `Only devDependencies need it in this lockfile, ${all}` }
  if (!isStasisKind(kind)) return null
  const { versions: installs, at, from } = reach.kinds[kind], here = at.get(used)
  const built = Boolean(here) && versions.some(version => here.has(versionKey({ name, version })))
  return { installed: built ? here : installs, from: built ? [...from.get(used) ?? []] : [], label: kind === 'stasis' ? 'Stasis' : `Stasis ${STASIS_KINDS[kind].toLowerCase()}`,
    whole: `No chain of the versions ${STASIS_INSTALLS[kind]} reaches it in this lockfile, ${all}` }
}

// What couldn't be had, as a tooltip's text and markup: grouped by why (an app
// lacking Dependabot's permission says so of every repository alike), each
// group's first FAILED_SHOWN places, as the tooltip can't scroll.
const FAILED_SHOWN = 30
const failedGroups = failures => [...Map.groupBy(failures, ({ why, detail }) => `${why}\0${detail ?? ''}`).values()]
const failedAt = ({ repo, path }) => `${repo}${path ? `/${path}` : ''}`
const failedText = (head, failures) => [head, ...failedGroups(failures).map(group => `${group[0].why}${group[0].detail ? ` (${group[0].detail})` : ''}: ${
  group.slice(0, FAILED_SHOWN).map(failedAt).join(', ')}${group.length > FAILED_SHOWN ? ` and ${formatCount.format(group.length - FAILED_SHOWN)} more` : ''}`)].join('\n')
const failedTip = (head, failures) => html`<div class="risk-failed-tip">${tipHead([head], [])}${failedGroups(failures).map(group => html`<div class="risk-failed">
  <div class="risk-failed-why">${group[0].why}${group[0].detail ? html`<span class="risk-failed-detail"> ${group[0].detail}</span>` : nothing}</div>
  <ul class="risk-failed-list">${group.slice(0, FAILED_SHOWN).map(place => html`<li class="risk-place">${placeLine(failedAt(place))}</li>`)}${group.length > FAILED_SHOWN
    ? html`<li class="risk-failed-more">and ${formatCount.format(group.length - FAILED_SHOWN)} more</li>` : nothing}</ul></div>`)}</div>`

// Where every repository scanned is of one owner (`owner`, ownerOf), a place
// `owner/repo/path` as `/repo/path`; any other as it is.
export const shownUsed = (used, owner) => owner && used.toLowerCase().startsWith(`${owner}/`) ? used.slice(owner.length) : used

// The owner every repository shares, lowercase as GitHub matches owners; null
// where they are of more than one, or none are listed.
export function ownerOf(repos) {
  const owners = new Set([...repos].map(repo => repo.fullName.split('/')[0].toLowerCase()))
  return owners.size === 1 ? [...owners][0] : null
}

// A place as a cell shows it (`shown`), its tooltip the `full` place by its `mark`, then what is `said` of it
// (`{ text, tip }` each); the tooltip shows always where `shown` leaves something out or something is said,
// else only while it is truncated.
function placeIn(shown, full, mark = GITHUB_ICON_SVG, said = []) {
  const text = [full, ...said.map(each => each.text)].join('\n')
  const tip = html`<div class="risk-place-tip"><div class="risk-place">${placeLine(full, mark)}</div>${said.map(each => each.tip)}</div>`
  return shown === full && said.length === 0 ? html`<span class="risk-clip risk-used-in" data-tooltip-truncated data-tooltip=${text} .tooltipContent=${tip}>${shown}</span>`
    : html`<span class="risk-clip risk-used-in" data-tooltip=${text} .tooltipContent=${tip}>${shown}</span>`
}
const placeLine = (full, mark = GITHUB_ICON_SVG) => {
  const [, repo = full, path = ''] = /^([^/]+\/[^/]+)\/(.+)$/su.exec(full) ?? []
  return html`<span class="risk-place-icon" aria-hidden="true">${appMarkup(mark)}</span><span>${repo}${path ? html`/<code>${path}</code>` : nothing}</span>`
}
const saidLine = (said, saidMark) => saidMark ? html`<div class="risk-place"><span class="risk-place-icon" aria-hidden="true">${appMarkup(saidMark)}</span><span>${said}</span></div>`
  : html`<div class="risk-place-said">${said}</div>`

// A report's verdict on an advisory at a place, as a dismissed alert is said.
const saidText = value => typeof value === 'string' && value.trim() !== '' ? value.trim() : null
function verdictSaid({ proven, row, report }) {
  const [title, severity, description, why] = [row.title, row.severity, row.description, row.verdict].map(saidText)
  return {
    text: [`${VERDICTS[proven]}, as ${report.filename} tells`, title, severity && `Severity: ${severity}`, description, why].filter(Boolean).join('\n'),
    tip: html`<div class="risk-place risk-verdict"><span class="risk-place-icon" aria-hidden="true">${appMarkup(REPORT_ICON_SVG)}</span><span class="risk-alert">
      <span class="risk-alert-dismissed"><strong>${VERDICTS[proven]}</strong><span>${report.filename}</span>${severity ? html`<span>Severity: ${severity}</span>` : nothing}</span>
      ${title ? html`<strong>${title}</strong>` : nothing}${description ? html`<span>${description}</span>` : nothing}${why ? html`<span class="risk-alert-comment">${why}</span>` : nothing}</span></div>`,
  }
}

// Chips for the findings proving an advisory reached at a place, by their report's mark as the sidebar
// shows it; each opens in place (ui/view/events.js `[data-finding-preview]`).
const producerMark = ({ analyzer }) => REPORT_FILE_ICONS[Object.hasOwn(REPORT_FILE_ICONS, analyzer) ? analyzer : 'default']
const fileAt = ({ file, line }) => typeof file === 'string' && file !== '' ? `${file}${line != null && line !== '' ? `:${line}` : ''}` : null
const findingRefs = findings => html`<span class="risk-proofs">${findings.map(({ report, finding }) => {
  const at = fileAt(finding), mark = producerMark(report), title = findingTitle(finding) || finding.id
  const { text, tip } = findingTip({ label: finding.id, severity: finding.severity, about: title, rows: [
    ['Report', styled(html`<span class="advisory-tip-source"><span class="advisory-tip-source-icon" aria-hidden="true">${appMarkup(mark)}</span>${report.filename}</span>`, report.filename)],
    ...at ? [['File', codeValue(at)]] : []] })
  return html`<button type="button" class="risk-proof" data-finding-preview aria-haspopup="dialog" aria-label=${`Finding: ${title}, in ${report.filename}`}
    data-tooltip=${text} .tooltipContent=${tip} .findingPreview=${{ report, id: finding.id }}>${icon(mark)}</button>`
})}</span>`

// Why a place is crossed out: its alert dismissed, unless an open finding proves it reached there;
// a report's verdict ruling the advisory out there.
const crossedWhy = (alert, proof) => [alert?.dismissed && !openFindingAt(proof) && 'dismissed', proof?.verdict && VERDICTS[proof.verdict.proven].toLowerCase()].filter(Boolean)
// An npm advisory row each of whose places is crossed out (an action's never is).
const crossedOut = (row, proofs) => row.usedIn.size > 0 && [...row.usedIn].every(used => crossedWhy(row.alerts?.get(used), proofs?.(used)).length > 0)

// A lockfile's link on GitHub, or its Dependabot alert's; an npm, pnpm or Yarn one opens what depends on
// `chains(used)` (`[name, versions, only]`, only's chainsOnly), its link beside it. `via`: used through another (the Actions tab's).
// `proof` (proofsOf): its findings follow it; its verdict crosses it out as a dismissal does.
function lockfileLink(used, links, alerts, chains, owner, proof) {
  const shown = shownUsed(used, owner)
  const alert = alerts?.get(used), alerted = alert && isHttpUrl(alert.url) ? alert : null
  const link = links.get(used)
  if (link?.via) return html`<span class="risk-used">via ${icon(GITHUB_ICON_SVG)}${placeIn(shownUsed(link.via, owner), link.via)}</span>`
  const ruled = proof?.verdict
  const chainable = Boolean(chains) && ['npm', 'pnpm', 'yarn'].includes(link?.format)
  const said = [alerted && { text: alertSaid(alerted), tip: saidLine(alertTip(alerted), chainable ? DEPENDABOT_ICON_SVG : null) }, ruled && verdictSaid(ruled)].filter(Boolean)
  const place = placeIn(shown, used, alerted && !chainable ? DEPENDABOT_ICON_SVG : GITHUB_ICON_SVG, said)
  const why = crossedWhy(alerted, proof)
  const crossed = why.length > 0 ? ' is-dismissed' : ''
  const dismissed = why.length > 0 ? html`<span class="sr-only"> (${why.join(', ')})</span>` : nothing
  // Its findings' chips on one line with it, centered alike.
  const withRefs = placed => proof?.findings.length ? html`<span class="risk-used-line">${placed}${findingRefs(proof.findings)}</span>` : placed
  if (alerted && !chainable) {
    return withRefs(html`<a class=${`risk-name risk-used${crossed}`} href=${alerted.url} target="_blank" rel="noopener noreferrer">${icon(DEPENDABOT_ICON_SVG)}${place}${dismissed}${EXTERNAL_LINK_ICON}</a>`)
  }
  const href = link?.href
  if (chainable) {
    const [name, versions, only = null] = chains(used)
    return withRefs(html`<span class="risk-used${crossed}"><button type="button" class="risk-name risk-used-why" aria-haspopup="dialog" aria-label=${`What depends on ${name} in ${used}`}
      @click=${() => openChains(used, link, name, versions, only)}>${icon(alerted ? DEPENDABOT_ICON_SVG : GITHUB_ICON_SVG)}${place}${dismissed}</button><a class="risk-used-external" href=${alerted?.url ?? href} target="_blank"
      rel="noopener noreferrer" aria-label=${alerted ? `${alertName(alerted)} on GitHub` : `${used} on GitHub`}>${EXTERNAL_LINK_ICON}</a></span>`)
  }
  if (href) return withRefs(html`<a class=${`risk-name risk-used${crossed}`} href=${href} target="_blank" rel="noopener noreferrer">${icon(GITHUB_ICON_SVG)}${place}${dismissed}${EXTERNAL_LINK_ICON}</a>`)
  return withRefs(crossed ? html`<span class="risk-used${crossed}">${place}${dismissed}</span>` : place)
}

// A collapsed cell's lines are drawn only while open (`folds`, by the row's
// `key`): a popular package's are a lockfile per repository, in a table
// thousands of rows long, drawn again as lines come.
function usedInCell(lockfiles, links, alerts, noun, chains, owner, folds, key, proofs = null) {
  const used = [...lockfiles]
  const told = new Map(proofs ? used.map(each => [each, proofs(each)]) : [])
  const line = each => lockfileLink(each, links, alerts, chains, owner, told.get(each))
  if (used.length === 1) return line(used[0])
  const lines = () => used.map(each => html`<li>${line(each)}</li>`)
  // Two a line each; more collapsed, how many said.
  if (used.length === 2) return html`<ul class="risk-used-lines">${lines()}</ul>`
  const proven = [...told.values()].filter(Boolean)
  const said = [[used.filter(each => alerts?.get(each)?.dismissed && !openFindingAt(told.get(each))).length, 'dismissed'], [proven.filter(proof => proof.verdict).length, 'ruled out'],
    [proven.filter(proof => proof.findings.length > 0).length, 'with findings']].filter(([n]) => n > 0).map(([n, what]) => `, ${formatCount.format(n)} ${what}`).join('')
  const open = folds.opened.has(key)
  return html`<details class="risk-used-all" data-fold=${key} ?open=${open} @toggle=${folds.toggle}><summary>${formatCount.format(used.length)} ${noun}${said}</summary>${
    open ? html`<ul class="risk-used-lines">${lines()}</ul>` : nothing}</details>`
}

// A scan's lines (repository-risk-lines.ts RepositoryRiskLine) as they come,
// asked for packed (risk-lines.js).
const streamRisk = (params, signal, onLine, errors = START_ERRORS) => request(`/api/admin/repositories/risk?${params}`, errors, async response => {
  const read = riskLineReader()
  for await (const line of responseLines(response)) onLine(read(line))
}, signal)

// npm's by name and version (a mirror's with its integrity), as risk lines
// name them; any other by where it is from.
const riskKey = ({ name, version, integrity }) => `${name}@${version}\0${integrity ?? ''}`
const packageKey = pkg => assessable(pkg.source) ? riskKey(pkg) : `${pkg.source}\0${pkg.name}@${pkg.version ?? ''}\0${pkg.from ?? ''}`
// Where a repository's lockfiles are used, as `usedIn` names them.
const usedInOf = repo => [...repo.lockfiles?.keys() ?? []].map(path => `${repo.fullName}/${path}`)
// Whether its configs told advisories, which forgetting them changes.
const configsAdvised = repo => [...repo.stasis?.configs.values() ?? []].some(config => config.advisories)
// Whether a repository, or a lockfile, was read this scan, or failed: not
// shown as what the server kept (its line's `kept`).
const readAnew = repo => Boolean(repo.lockfiles || repo.error) && repo.kept === null
const lockfileRead = lockfile => (lockfile.packages !== null || Boolean(lockfile.error)) && lockfile.kept === undefined
// An advisory row's versions, and those each lockfile told of (`versionsIn`,
// for those of one kind alone to name only their lockfiles, _advisoryKinds).
function addVersions(row, usedIn, versions) {
  const told = row.versionsIn.get(usedIn) ?? row.versionsIn.set(usedIn, new Set()).get(usedIn)
  for (const version of versions) { told.add(version); row.versions.add(version) }
}

// Malware, then a differing copy (above any score: enough critical findings
// score 100 too), then by risk, then pending, failed, none, not assessed.
function rank(row) {
  if (hasMalware(row)) return -102
  if (differs(row)) return -101
  const score = scoreOf(row)
  if (score > 0) return -score
  if (!assessable(row.source)) return 4
  if (score === 0) return 3
  return row.risk ? 2 : 1
}

const tabList = (name, tabs, current, choose) => html`<div class="risk-tabs segmented" role="tablist" aria-label=${name}>${tabs.map(([tab, label]) => html`<button type="button" role="tab"
  aria-selected=${current === tab} @click=${() => choose(tab)}>${label}</button>`)}</div>`
// The files read's tabs, in their order: Stasis's where a scan told of
// stasis.config.json files, and Workflows' where of workflows.
const FILE_TABS = { stasis: 'Stasis', lockfiles: 'Lockfiles', workflows: 'Workflows' }
// A tab's label, how many in a balloon after it where any.
const counted = (label, n) => html`${label}${n > 0 ? html`<span class="n">${formatCount.format(n)}</span>` : nothing}`
// `n` of `one`, else of `many`.
const plural = (n, one, many = `${one}s`) => `${formatCount.format(n)} ${n === 1 ? one : many}`
const CHEVRON = html`<svg class="risk-files-chevron" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m4 6 4 4 4-4"/></svg>`

class ManagedAdminRepositoryRisk extends ManagedPage {
  static view = 'manage-repo-risk'
  static properties = { selection: { attribute: false }, team: { attribute: false }, repo: { attribute: false }, riskView: { attribute: false }, installTooltips: { attribute: false },
    _state: { state: true }, _filter: { state: true }, _kind: { state: true },
    _query: { state: true }, _tab: { state: true }, _actionKind: { state: true }, _actionFilter: { state: true }, _files: { state: true },
    _scope: { state: true }, _target: { state: true }, _choices: { state: true }, _unlisted: { state: true },
    _filesOpen: { state: true }, _filesShown: { state: true }, _showCrossed: { state: true }, _showDos: { state: true } }
  static styles = [unsafeCSS(commonStyles), unsafeCSS(linksStyles), SWITCH_STYLES, unsafeCSS(riskStyles)]

  constructor() {
    super()
    // _state: idle, running, stopped or done. _kind is shared by the Packages and
    // Advisories tabs (_shownKind). On a team's or repository's Risk tab its host
    // wires the tooltips (`installTooltips`), which this bundle can't. `riskView`: the tab and kind its address names.
    Object.assign(this, { selection: null, team: null, repo: null, riskView: null, installTooltips: null, _state: 'idle', _filter: 'flagged', _kind: null, _actionKind: 'all', _actionFilter: 'flagged', _query: '',
      _tab: 'advisories', _files: 'lockfiles', _filesOpen: false, _filesShown: 'all', _scope: 'all', _target: '', _choices: null, _unlisted: null, _showCrossed: false, _showDos: true })
    // A team or repository the route names, waiting for _choices to find it.
    this._awaiting = false
    this._scan = null
    // Stasis's builds still to be made, asked for again (_askStasis).
    this._asking = null
    this._drawTimer = null
    // The parts a scan has been asked in so far (MAX_PARTS).
    this._parts = 0
    // What is worked out of what lines told, by what was asked (_derived):
    // of packages' risks too (`_memo`), or of none (`_steady`), which risk
    // lines, most of a scan's, leave as it was.
    this._memo = new Map()
    this._steady = new Map()
    // The Used in cells opened, by their rows' keys, each drawn again as it
    // is opened or closed (usedInCell), by one handler for all.
    const opened = new Set()
    this._folds = { opened, toggle: event => {
      const { open, dataset: { fold } } = event.currentTarget
      if (open === opened.has(fold)) return
      if (open) opened.add(fold)
      else opened.delete(fold)
      this.requestUpdate()
    } }
    this._reset()
  }

  // `make()`'s value by `key`, worked out once till a line tells more
  // (_changed); one of no package's risk (`steady`) kept while risks alone are.
  _derived(key, make, steady = false) {
    const memo = steady ? this._steady : this._memo
    if (memo.has(key)) return memo.get(key)
    const value = make()
    memo.set(key, value)
    return value
  }

  // What lines told changed: of risks alone (`risk`), of advisories too, which
  // leave what Stasis reaches as it was, or of anything.
  _changed(of = null) {
    this._memo.clear()
    if (of === 'risk') return
    const reach = of === 'advisories' ? this._steady.get('reach') : undefined
    this._steady.clear()
    if (reach) this._steady.set('reach', reach)
  }

  // The scopes to choose among, but on a team's or a repository's Risk tab,
  // which has none to choose. Not until its first update: a `team` or
  // `repo` set before the page upgraded is its own again only then.
  _load() {
    if (this.hasUpdated) return this._loadChoices()
  }

  _loadChoices() {
    if (this.team || this.repo) return
    return this._loadCollection('teams', 'teams', fetchTeams, data => { this._choices = data; this._changed() })
  }

  willUpdate(changed) {
    if (!this.hasUpdated) void this._loadChoices()
    if (changed.has('riskView')) this._showView(this.riskView ?? {})
    if (this.team) {
      if (changed.has('team')) this._followTab('team', this.team)
    } else if (this.repo) {
      if (changed.has('repo')) this._followTab('repo', String(this.repo))
    } else if (changed.has('selection') || changed.has('_choices') && this._awaiting) this._follow()
  }

  update(changed) {
    const from = performance.now()
    super.update(changed)
    if (this._packagesTold.size > 0) this._drew = performance.now() - from
  }

  // A team's or a repository's Risk tab scans as it shows, and again once
  // shown for another, not where its scan was stopped.
  updated(changed) {
    if (changed.has('installTooltips')) this.installTooltips?.(this.renderRoot)
    if ((this.team || this.repo) && this._state === 'idle' && this.isConnected) queueMicrotask(() => { if (this._state === 'idle' && this.isConnected) void this.start() })
  }

  // A team's or repository's Risk tab's target: another stops the scan, as leaving it does.
  _followTab(scope, target) {
    if (this._state === 'running' && this._target !== target) this.stop()
    this._choose(scope, target)
  }

  // The scope the route names, a team to choose where it names none: a team
  // by its slug, a repository by its id, each once _choices list it. Another
  // than the one scanning stops the scan, as leaving the page does.
  _follow() {
    const { riskScope: scope = 'team', riskTarget: target = null } = this.selection ?? {}
    const listed = target == null ? null : scope === 'team' ? this._choices && this._shownTeams().filter(team => team.slug === target).map(team => team.id)
      : this._choices?.repos?.filter(repo => repo.repoId === target).map(repo => String(repo.repoId))
    const id = listed?.length === 1 ? listed[0] : ''
    this._awaiting = target != null && !this._choices
    this._unlisted = target != null && this._choices && !id ? scope : null
    if (this._state === 'running' && (scope !== this._scope || id !== this._target)) this.stop()
    this._choose(scope, id)
  }

  // The results an address names (risk-routes.js riskViewFields), as Risk opens where it names none.
  _showView({ riskTab = 'advisories', riskKind = null, riskFilter = 'flagged', riskDos = true, riskDismissed = false, riskSearch = '' }) {
    Object.assign(this, { _tab: riskTab, _filter: riskFilter, _showDos: riskDos, _showCrossed: riskDismissed, _query: riskSearch })
    if (riskTab === 'actions') this._actionKind = riskKind ?? 'all'
    else this._kind = riskKind && kindOfSlug(riskKind)
  }

  // Those shown, as an address names them.
  _viewFields() {
    const kind = this._tab === 'actions' ? this._actionKind : this._kind
    return riskViewFields({ riskTab: this._tab, riskKind: KIND_SLUGS[kind] ?? kind, riskFilter: this._filter, riskDos: this._showDos,
      riskDismissed: this._showCrossed, riskSearch: this._query })
  }

  // Those picked, at the page's address (sidebar.js); a search typed in place of the last (`replace`).
  _pickView(change, replace = false) {
    Object.assign(this, change)
    this.dispatchEvent(new CustomEvent('managed-risk-view', { detail: { ...this._viewFields(), ...replace ? { replace } : {} }, bubbles: true, composed: true }))
  }

  // The teams a scope is chosen among: hidden ones not, nor their links.
  _shownTeams() { return (this._choices?.teams ?? []).filter(team => !team.hidden) }

  // A scope chosen on the page, shown at once and its page navigated to.
  _pick(scope, target = '') {
    if (this._state === 'running') return
    this._choose(scope, target)
    Object.assign(this, { _awaiting: false, _unlisted: null })
    const riskTarget = target && (scope === 'repo' ? Number(target) : this._choices?.teams?.find(team => team.id === target)?.slug)
    openAdminPage('manage-repo-risk', { riskScope: scope, ...(riskTarget ? { riskTarget } : {}), ...this._viewFields() })
  }

  // What later scans read, dropping what was found of another; not while
  // scanning. The same one chosen again keeps its findings.
  _choose(scope, target = '') {
    if (this._state === 'running' || (scope === this._scope && target === this._target)) return
    this._scope = scope
    this._target = target
    this._reset()
    this._error = null
    this._state = 'idle'
  }

  _reset() {
    // By id: { id, fullName, commit, error, detail, dependabot: { alerts } or
    // { error, detail } or null, lockfiles: by path { path, format, packages,
    // error, detail } }.
    this._repos = new Map()
    // Those GitHub has archived, which a scan reads no further: their names by
    // id, kept out of _repos as later parts list them again.
    this._archived = new Map()
    // By packageKey: { name, version, source, from, integrity, usedIn,
    // neededIn (those of usedIn needing it beyond devDependencies), dev (none
    // does), risk, wasStale (told stale this scan), malware (advisory ids) }.
    // Read as _packages, its malware marked.
    this._packagesTold = new Map()
    // Each risk told, `{ risk, wasStale }` by riskKey, whatever lists its
    // package: a row forgotten as its repository moved on, or listed only
    // after its risk was told, has it again, as a scan tells each once.
    this._risks = new Map()
    // By id and package: an advisory, its versions and where (Sets), and
    // Dependabot's alerts of it by where (_alert). Read as _advisories,
    // rebuilt first where lines told otherwise since (_readvise).
    this._advisoriesTold = new Map()
    this._unsettled = false
    // How long the last draw of any took, in milliseconds (_draw).
    this._drew = null
    // The package rows of npm's registry or a mirror, by `name@version`
    // (versionKey), a set each, as advisories name versions.
    this._versions = new Map()
    this._actions = new ActionsState()
    this._forgetReports()
    // The asking again for Stasis's builds still to be made, given up.
    this._stopAsking()
    this._changed()
  }

  // Reads the listed repositories' reports, again as the list changes: `{ key, controller, proofs, error }`.
  _readReports() {
    const ids = [...this._repos.keys()].toSorted((a, b) => a - b), key = ids.join(',')
    if (ids.length === 0 || this._reports?.key === key) return
    this._forgetReports()
    const controller = new AbortController(), reading = { key, controller, proofs: null, error: null }
    this._reports = reading
    void fetchRiskReports(new Set(ids), controller.signal).then(list => readFindingTriage(reportProofs(list), controller.signal))
      .then(proofs => (reading.proofs = proofs), err => { reading.error = err?.message ?? String(err) })
      .finally(() => {
        if (this._reports !== reading) return
        // And the rows they cross out (_crossedRows), or list where Dependabot dismissed them (_alert).
        this._readvise()
        this._changed()
        this._draw(true)
      })
  }

  _forgetReports() {
    this._reports?.controller.abort()
    this._reports = null
  }

  // By advisory id and place (proofsByPlace), of the lockfiles and Stasis configs as told; null till read.
  _proofs() {
    return this._derived('proofs', () => this._reports?.proofs ? proofsByPlace(this._reports.proofs, this._repos.values()) : null, true)
  }

  _reportsNote() {
    const reports = this._reports
    if (!reports || reports.proofs) return nothing
    return html`<p class="risk-reports" role="status">${icon(REPORT_ICON_SVG)}${reports.error
      ? html`<span class="risk-dependabot-failed" data-tooltip=${reports.error}>Reports couldn’t be read</span>` : html`<span class="risk-pending">Reading reports…</span>`}</p>`
  }

  connectedCallback() {
    super.connectedCallback()
    Object.assign(showing, { page: this, shown: this._shown = Symbol('shown') })
    if (this.hasUpdated) this._readReports()
  }

  disconnectedCallback() {
    this.stop()
    this._stopAsking()
    if (!this._reports?.proofs) this._forgetReports()
    if (showing.shown === this._shown) Object.assign(showing, { page: null, shown: null })
    super.disconnectedCallback()
  }

  async start() {
    if (this._state === 'running' || (this._scope !== 'all' && !this._target)) return
    // The scan's id lets later parts skip what earlier ones told whole
    // (repository-risk.ts ScanProgress).
    const params = new URLSearchParams({ ...this._scope === 'all' ? {} : { [this._scope]: this._target }, packed: '1', scan: crypto.randomUUID() })
    this._reset()
    this._error = null
    this._state = 'running'
    const scan = new AbortController()
    this._scan = scan
    this._parts = 0
    try {
      // A time-limited (serverless) server answers in parts (`continue`),
      // each asked from where the last stopped.
      for (let ended = 'continue', idle = 0; ended === 'continue';) {
        if (++this._parts > MAX_PARTS) throw new Error(`Stopped after ${formatCount.format(MAX_PARTS)} parts. Scan again to go on from where it stopped.`)
        ended = null
        const told = this._told()
        // What the server kept of the last scan, by the first part alone.
        if (this._parts === 1) params.set('kept', '1')
        else params.delete('kept')
        await streamRisk(params, scan.signal, line => {
          if (line.type === 'done' || line.type === 'continue') ended = line.type
          this._apply(line)
          if (line.type === 'repos') this._readReports()
          this._draw()
        }, this.team ? TEAM_START_ERRORS : this.repo ? REPO_START_ERRORS : START_ERRORS)
        if (ended === null) throw new Error('The scan ended before it finished. Try again.')
        idle = this._told() > told ? 0 : idle + 1
        if (ended === 'continue' && idle >= MAX_IDLE_PARTS) throw new Error(`Stopped: the last ${formatCount.format(MAX_IDLE_PARTS)} parts found nothing more. Scan again to try once more.`)
      }
      this._state = 'done'
    } catch (err) {
      if (scan.signal.aborted || err?.name === 'AbortError') return
      this._error = err?.message ?? String(err)
      this._state = 'stopped'
    } finally {
      // Stopped otherwise than by stop(), as by a session change.
      if (this._scan === scan) {
        this._scan = null
        if (this._state === 'running') this._state = 'stopped'
      }
      this._draw(true)
    }
  }

  // The server stops with its reader; what was found stays.
  stop() {
    if (!this._scan) return
    this._scan.abort()
    this._scan = null
    this._state = 'stopped'
    this._draw(true)
  }

  _draw(now = false) {
    if (now) {
      clearTimeout(this._drawTimer)
      this._drawTimer = null
      this.requestUpdate()
      return
    }
    this._drawTimer ??= setTimeout(() => { this._drawTimer = null; this.requestUpdate() }, this._drew === null ? FIRST_DRAW_MS : Math.max(DRAW_MS, this._drew * DRAW_SPARE))
  }

  // How much is told: repositories, lockfiles, advisories and alerts read or
  // failed, those archived, and risks told fresh; of what was kept, only what
  // is told anew (each as its line marked it, `kept` none: readAnew).
  _told() {
    let told = this._archived.size
    for (const repo of this._repos.values()) {
      if (readAnew(repo)) told++
      if (repo.dependabot) told++
      if (repo.stasis && repo.stasis.kept === undefined) told++
      for (const lockfile of repo.lockfiles?.values() ?? []) {
        told += Number(lockfileRead(lockfile)) + Number(Boolean(lockfile.advisories || lockfile.advisoriesError) && lockfile.advisoriesKept === undefined)
      }
    }
    for (const row of this._packagesTold.values()) if (row.risk && !row.risk.stale) told++
    return told + this._actions.told()
  }

  // A scan's next part tells its repositories and lockfiles again: what was
  // told is kept until told otherwise.
  _apply(line) {
    if (line.type === 'done' || line.type === 'continue') return
    const again = this._again(line)
    this._changed(again ? 'risk' : line.type === 'dependabot' ? 'advisories' : line.type)
    if (again) return
    if (line.type === 'repos') {
      // Those no longer listed (disconnected, no longer the team's) or
      // renamed are forgotten.
      // Those told archived stay left out, while still listed so.
      const listed = new Map(line.repos.map(({ id, fullName }) => [id, fullName]))
      for (const [id, fullName] of this._archived) if (listed.get(id) !== fullName) this._archived.delete(id)
      const gone = [...this._repos.values()].filter(repo => listed.get(repo.id) !== repo.fullName)
      for (const repo of gone) { this._repos.delete(repo.id); this._actions.forget(repo.id) }
      this._forget(gone.flatMap(usedInOf), gone.some(repo => repo.dependabot?.alerts))
      for (const { id, fullName } of line.repos) {
        if (!this._repos.has(id) && !this._archived.has(id)) {
          this._repos.set(id, { id, fullName, commit: null, lockfiles: null, error: null, detail: null, dependabot: null, stasis: null, kept: null })
        }
      }
    } else if (line.type === 'repo') {
      const repo = this._repos.get(line.id)
      if (!repo) return
      // One GitHub has archived is left out, as though no longer listed,
      // whatever an earlier part told of it before it was archived.
      if (line.archived) {
        this._archived.set(repo.id, repo.fullName)
        this._repos.delete(repo.id)
        this._actions.forget(repo.id)
        this._forget(usedInOf(repo), Boolean(repo.dependabot?.alerts) || configsAdvised(repo))
        return
      }
      // One failing after an earlier part read it (its access withdrawn), or
      // after what was kept of it was shown, forgets what its lockfiles and
      // alerts told.
      if (line.error) {
        const told = usedInOf(repo)
        const alerted = Boolean(repo.dependabot?.alerts) || configsAdvised(repo)
        Object.assign(repo, { lockfiles: null, error: line.error, detail: line.detail ?? null, dependabot: null, stasis: null, kept: null })
        this._actions.forget(repo.id)
        this._forget(told, alerted)
        return
      }
      // Its lockfiles kept, unless its default branch moved on between parts;
      // those no longer listed (a team's directories changed) forgotten, as
      // its configs' advisories are where it moved on.
      const moved = repo.commit !== null && repo.commit !== line.commit
      const advised = moved && configsAdvised(repo)
      const listed = new Set(moved ? [] : line.lockfiles.map(({ path }) => path))
      const gone = [...repo.lockfiles?.keys() ?? []].filter(path => !listed.has(path)).map(path => `${repo.fullName}/${path}`)
      // Told anew, or as kept (`kept`, when it was read).
      Object.assign(repo, { commit: line.commit, error: null, detail: null, kept: line.kept ?? null })
      if (moved) repo.stasis = null
      repo.lockfiles = new Map(line.lockfiles.map(lockfile => [lockfile.path, (!moved && repo.lockfiles?.get(lockfile.path)) || { ...lockfile, packages: null, error: null }]))
      this._forget(gone, advised)
    } else if (line.type === 'lockfile') {
      const repo = this._repos.get(line.repo)
      const lockfile = repo?.lockfiles?.get(line.path)
      if (!lockfile) return
      lockfile.kept = line.kept
      if (line.error) { Object.assign(lockfile, { error: line.error, detail: line.detail ?? null }); return }
      Object.assign(lockfile, { packages: line.packages.length, listed: line.packages, error: null, detail: null })
      const usedIn = `${repo.fullName}/${line.path}`
      for (const pkg of line.packages) {
        const key = packageKey(pkg)
        let row = this._packagesTold.get(key)
        if (!row) {
          // Its risk as told, where it was (no other source's key is a risk's).
          this._packagesTold.set(key, row = { ...pkg, usedIn: new Set(), neededIn: new Set(), risk: null, ...this._risks.get(key) })
          const version = versionKey(row)
          if (assessable(row.source)) (this._versions.get(version) ?? this._versions.set(version, new Set()).get(version)).add(row)
        }
        row.usedIn.add(usedIn)
        if (pkg.dev !== true) row.neededIn.add(usedIn)
        row.dev = row.neededIn.size === 0
      }
    } else if (line.type === 'risk') {
      const key = riskKey(line), was = this._risks.get(key)
      // Told stale stays marked for the scan (_metrics), assessed again or not.
      const risk = riskOf(line, was?.risk), told = { risk, wasStale: Boolean(was?.wasStale || risk.stale) }
      this._risks.set(key, told)
      const row = this._packagesTold.get(key)
      if (row) Object.assign(row, told)
    } else if (line.type === 'advisories') {
      this._applyAdvisories(line)
    } else if (line.type === 'dependabot') {
      // Who dismissed its alerts, as the app knows their GitHub accounts.
      if (line.users) knowGithubUsers({ users: line.users })
      this._applyDependabot(line)
    } else if (line.type === 'stasis') {
      const repo = this._repos.get(line.repo)
      if (!repo) return
      const advised = configsAdvised(repo)
      repo.stasis = { ...line.error ? { error: line.error, detail: line.detail ?? null, configs: new Map() }
        : { error: null, detail: null, configs: new Map(line.configs.map(config => [config.path, stasisConfigOf(config)])), listed: line.configs }, kept: line.kept }
      // Its configs' advisories, told after it, replace those told before.
      if (advised) this._readvise()
      this._askStasis()
    } else if (line.type === 'action' || ((line.type === 'workflows' || line.type === 'workflow') && this._repos.has(line.repo))) {
      this._actions.apply(line)
    }
  }

  // Whether a line tells anew the very lists kept of its place, as risk-lines.js reads
  // one told `again`: nothing else changes but that they are as kept no more.
  _again({ type, repo: id, path, kept, packages, advisories, configs }) {
    const repo = this._repos.get(id)
    const lockfile = repo?.lockfiles?.get(path) ?? repo?.stasis?.configs.get(path)
    if (type === 'lockfile' && packages && lockfile?.listed === packages && !lockfile.error) lockfile.kept = kept
    else if (type === 'advisories' && advisories && lockfile?.advisories === advisories && !lockfile.advisoriesError) lockfile.advisoriesKept = kept
    else if (type === 'stasis' && configs && repo?.stasis?.listed === configs) repo.stasis.kept = kept
    else return false
    return true
  }

  // What lockfiles no longer listed told (`usedIn`): packages no other one
  // tells, and the advisories, rebuilt then too where a repository's
  // Dependabot alerts are forgotten (`alerted`).
  _forget(usedIn, alerted = false) {
    if (usedIn.length === 0) {
      if (alerted) this._readvise()
      return
    }
    for (const [key, row] of this._packagesTold) {
      for (const used of usedIn) { row.usedIn.delete(used); row.neededIn.delete(used) }
      if (row.usedIn.size === 0) {
        this._packagesTold.delete(key)
        const rows = this._versions.get(versionKey(row))
        rows?.delete(row)
        if (rows?.size === 0) this._versions.delete(versionKey(row))
      }
      row.dev = row.neededIn.size === 0
    }
    this._readvise()
  }

  // The advisories to be rebuilt once next read, however many lines tell otherwise before.
  _readvise() { this._unsettled = true }
  get _advisories() { this._settle(); return this._advisoriesTold }
  get _packages() { this._settle(); return this._packagesTold }

  // The advisories rebuilt from each lockfile's last, with the alerts blended in.
  _settle() {
    if (!this._unsettled) return
    this._unsettled = false
    this._advisoriesTold = new Map()
    for (const row of this._packagesTold.values()) row.malware = undefined
    for (const repo of this._repos.values()) {
      for (const [path, lockfile] of repo.lockfiles ?? []) if (lockfile.advisories) this._advise(`${repo.fullName}/${path}`, lockfile.advisories)
      for (const [path, config] of repo.stasis?.configs ?? []) if (config.advisories) this._advise(`${repo.fullName}/${path}`, config.advisories)
    }
    this._alert()
  }

  _alerted() {
    return [...this._repos.values()].some(repo => repo.dependabot?.alerts?.length > 0)
  }

  // Told differently (a scan over an hour audits again, RISK_KEPT_MS), a
  // lockfile's advisories replace its last. With alerts blended in, all are
  // rebuilt, as an alert listed alone may be of an advisory these tell.
  _applyAdvisories(line) {
    const repo = this._repos.get(line.repo)
    // A config's, of what its build reaches of other ecosystems.
    const lockfile = repo?.lockfiles?.get(line.path) ?? repo?.stasis?.configs.get(line.path)
    if (!lockfile) return
    lockfile.advisoriesKept = line.kept
    if (line.error) { Object.assign(lockfile, { advisoriesError: line.error, advisoriesDetail: typeof line.detail === 'string' ? line.detail : null }); return }
    const before = lockfile.advisories
    Object.assign(lockfile, { advisories: line.advisories, advisoriesError: null, advisoriesDetail: null })
    if (this._unsettled) return
    if (!before && !this._alerted()) this._advise(`${repo.fullName}/${line.path}`, line.advisories)
    else if (JSON.stringify(before) !== JSON.stringify(line.advisories)) this._readvise()
  }

  // A repository's alerts replace its last; where a later part couldn't have
  // them, the last are kept beside why.
  _applyDependabot(line) {
    const repo = this._repos.get(line.repo)
    if (!repo) return
    const before = repo.dependabot
    repo.dependabot = line.error ? { ...before?.alerts && { alerts: before.alerts }, error: line.error, detail: line.detail ?? null } : { alerts: line.alerts }
    if (JSON.stringify(before?.alerts ?? null) !== JSON.stringify(repo.dependabot.alerts ?? null)) this._readvise()
  }

  // Dependabot's alerts blended into npm's advisories: an alert joins the
  // advisory of its GHSA (an id or alias) and package; an open one of none is
  // listed on its own, a dismissed one only where an open finding proves it reached.
  _alert() {
    let index
    const reached = (alert, usedIn) => Boolean(this._reports?.proofs) && openFindingAt(proofsOf(index ??= proofsByPlace(this._reports.proofs, this._repos.values()),
      { id: alert.ghsa, ghsa: alert.ghsa, aliases: alert.aliases, name: alert.name }, false)?.(usedIn))
    const byGhsa = new Map()
    const keyOf = (ghsa, name) => `${ghsa.toUpperCase()}\0${name}`
    for (const row of this._advisoriesTold.values()) {
      if (isOther(row)) continue
      for (const id of [row.id, row.ghsa, ...row.aliases ?? []]) if (isGhsa(id) && !byGhsa.has(keyOf(id, row.name))) byGhsa.set(keyOf(id, row.name), row)
    }
    // The open ones first, as only they list an advisory of their own.
    const alerts = [...this._repos.values()].flatMap(repo => (repo.dependabot?.alerts ?? []).map(alert => ({ repo, alert })))
    for (const { repo, alert } of [...alerts.filter(each => !each.alert.dismissed), ...alerts.filter(each => each.alert.dismissed)]) {
      const usedIn = `${repo.fullName}/${alert.manifest}`
      let row = byGhsa.get(keyOf(alert.ghsa, alert.name))
      if (!row && alert.dismissed && !reached(alert, usedIn)) continue
      if (!row) {
        row = { id: alert.ghsa, ghsa: alert.ghsa, name: alert.name, title: alert.title, severity: alert.severity, url: `https://github.com/advisories/${alert.ghsa}`,
          aliases: alert.aliases, cwe: alert.cwe, malware: false, dependabot: true, ranges: new Set(), versions: new Set(), usedIn: new Set(), versionsIn: new Map() }
        this._advisoriesTold.set(`${alert.ghsa}\0${alert.name}`, row)
        byGhsa.set(keyOf(alert.ghsa, alert.name), row)
      }
      if (row.dependabot && alert.range) row.ranges.add(alert.range)
      row.alerts ??= new Map()
      row.alerts.set(usedIn, alert)
      row.usedIn.add(usedIn)
      if (alert.versions.length > 0) addVersions(row, usedIn, alert.versions)
      row.malware ||= alert.malware
      this._markMalware(row)
    }
  }

  // A lockfile's advisories, each once by id and package: npm answers one per
  // range it covers, merged here (as npm-insights.ts does).
  _advise(usedIn, advisories) {
    for (const { range, versions, ...advisory } of advisories) {
      const key = advisoryKey(advisory)
      let row = this._advisoriesTold.get(key)
      if (!row) this._advisoriesTold.set(key, row = { ...advisory, ranges: new Set(), versions: new Set(), usedIn: new Set(), versionsIn: new Map() })
      if (range) row.ranges.add(range)
      row.malware ||= advisory.malware
      // Upstream's stamp, as any audit gives it: of denial of service alone only where none says otherwise.
      if (typeof advisory.dosOnly === 'boolean' && row.dosOnly !== false) row.dosOnly = advisory.dosOnly
      row.usedIn.add(usedIn)
      addVersions(row, usedIn, versions)
      this._markMalware(row)
    }
  }

  // Malware marked on the packages of the versions it names, by what the
  // advisory is named by, each a line (shownIds: its CVEs, where a GHSA has
  // some).
  _markMalware(row) {
    if (!row.malware || isOther(row)) return
    const ids = shownIds(row)
    for (const version of row.versions) {
      for (const pkg of this._versions.get(versionKey({ name: row.name, version })) ?? []) for (const id of ids) (pkg.malware ??= new Set()).add(id)
    }
  }

  _counts() { return this._derived('counts', () => this._countsOf()) }
  _countsOf() {
    const repos = [...this._repos.values()]
    const lockfiles = repos.flatMap(repo => [...repo.lockfiles?.values() ?? []])
    const assessed = [...this._packages.values()].filter(row => assessable(row.source))
    return {
      // Read this scan: those shown as kept not yet.
      repos: repos.length, reposRead: repos.filter(readAnew).length, archived: this._archived.size,
      lockfiles: lockfiles.length, lockfilesRead: lockfiles.filter(lockfileRead).length,
      needed: tally(assessed.filter(row => !row.dev)), dev: tally(assessed.filter(row => row.dev)),
      advisories: this._adviseCounts(),
    }
  }

  // How many advisories: in all, of malware, production's, dev-only, and of
  // other ecosystems than npm's, which are neither.
  _adviseCounts() {
    const all = [...this._advisories.values()], kinds = this._advisoryKinds()
    const needed = new Set(kinds.production.filter(row => !row.malware).map(advisoryKey))
    const malware = all.filter(row => row.malware).length, other = all.filter(row => !row.malware && isOther(row)).length
    return { total: this._advisories.size, malware, needed: needed.size, dev: this._advisories.size - malware - needed.size - other, other }
  }

  // Whether a scan told of stasis.config.json files; the package and
  // advisory kinds shown, Stasis's given up where it didn't.
  _hasStasis() { return this._derived('has-stasis', () => [...this._repos.values()].some(repo => repo.stasis && (repo.stasis.error || repo.stasis.configs.size > 0)), true) }
  // The kind picked on either tab, where the tab has it (`kinds`), else its
  // own (`fallback`): All of packages, which have no Actions, and Prod of
  // advisories.
  _shownKind(kinds, fallback) {
    const kind = this._kind, stasis = this._stasisKinds()
    if (Object.hasOwn(kinds, kind) || stasis.includes(kind)) return kind
    // Stasis's, split or joined since it was picked: the first of it now.
    return isStasisKind(kind) && stasis.length > 0 ? stasis[0] : fallback
  }
  // Stasis's kinds shown: none where no scan told of it (_hasStasis).
  _stasisKinds() { return this._hasStasis() ? this._stasisReach().split ?? ['stasis'] : [] }
  _packageKindShown() { return this._shownKind(KINDS, 'all') }
  _kindShown() { return this._shownKind(ADVISORY_KINDS, 'production') }

  // Each stasis.config.json told, with its repository.
  _stasisConfigs() { return [...this._repos.values()].flatMap(repo => [...repo.stasis?.configs.values() ?? []].map(config => ({ repo, config }))) }

  // The versions Stasis builds install, and by lockfile: those a
  // stasis.config.json names, else the nearest at or above it, as a
  // workspace's is the root's.
  _stasisReach() { return this._derived('reach', () => this._reachOfStasis(), true) }
  _reachOfStasis() {
    // Of each Stasis kind, the versions of it, which alone say a row is, and by
    // lockfile (`at`), which only tell where, with the directories of the configs
    // installing them from it as its importers name them (`from`, importerDir);
    // `told`, the kinds some config reaches a version of, Tool's and Build's where at no run time.
    const kinds = Object.fromEntries(Object.keys(STASIS_KINDS).map(kind => [kind, { versions: new Set(), at: new Map(), from: new Map() }])), told = new Set()
    const add = (map, key, value) => (map.get(key) ?? map.set(key, new Set()).get(key)).add(value)
    for (const { repo, config } of this._stasisConfigs()) {
      const dir = dirOf(config.path)
      const above = [...repo.lockfiles?.keys() ?? []].filter(path => dirOf(path) === '' || dir === dirOf(path) || dir.startsWith(`${dirOf(path)}/`))
      const nearest = Math.max(...above.map(path => dirOf(path).length))
      const lockfiles = (config.lockfiles ?? above.filter(each => dirOf(each).length === nearest)).map(path => [`${repo.fullName}/${path}`, importerDir(dir, dirOf(path))])
      // Of other ecosystems, told of the config itself.
      const place = [[`${repo.fullName}/${config.path}`, null]]
      for (const [reached, key, at] of [...(config.dependencies ?? []).map(each => [each, versionKey(each), lockfiles]), ...(config.advised ?? []).map(each => [each, advisedKey(each), place])]) {
        const consumers = Object.keys(reached.reason ?? {})
        const stages = [...new Set(consumers.length > 0 ? consumers.map(stageOf) : ['runtime'])].map(stage => `stasis-${stage}`)
        for (const kind of stages.includes('stasis-runtime') ? ['stasis-runtime'] : stages) told.add(kind)
        for (const kind of ['stasis', ...stages]) {
          const { versions, at: locked, from } = kinds[kind]
          versions.add(key)
          for (const [usedIn, importer] of at) {
            add(locked, usedIn, key)
            if (importer !== null) add(from, usedIn, importer)
          }
        }
      }
    }
    const split = Object.keys(STASIS_KINDS).filter(kind => told.has(kind))
    return { kinds, split: split.length > 1 ? split : null }
  }

  // How many configs: in all, built, still to be built (`meanwhile` those
  // of them shown as last built), failed; and whether a repository's
  // couldn't be listed.
  _stasisCounts() {
    return this._derived('stasis-counts', () => {
      const configs = this._stasisConfigs().map(({ config }) => config), pending = configs.filter(config => config.pending)
      return { total: configs.length, built: configs.filter(config => config.dependencies && !config.pending).length, pending: pending.length,
        meanwhile: pending.filter(config => config.dependencies).length,
        failed: configs.filter(config => config.error).length + [...this._repos.values()].filter(repo => repo.stasis?.error).length }
    }, true)
  }

  // What Stasis's kind leaves out as yet: the builds still to be made, with a
  // bar of those made, and those failed, why in its tooltip.
  _stasisNote() {
    const { total, pending, meanwhile, failed } = this._stasisCounts()
    if (pending === 0 && failed === 0) return nothing
    const made = total - pending
    const why = [...this._repos.values()].flatMap(repo => repo.stasis?.error ? [{ repo: repo.fullName, why: errorText(repo.stasis.error), detail: repo.stasis.detail }]
      : [...repo.stasis?.configs.values() ?? []].filter(config => config.error).map(config => ({ repo: repo.fullName, path: config.path, why: errorText(config.error), detail: config.detail })))
    return html`<p class="risk-stasis" role="status">${STASIS_MARK}
      ${pending > 0 ? html`<span>Stasis is still building ${plural(pending, 'project')}${meanwhile > 0 ? '; the last builds made of them are shown meanwhile' : ''}.</span>
        <span class="risk-builds" role="progressbar" aria-label="Stasis builds made" aria-valuemin="0" aria-valuemax=${total} aria-valuenow=${made}><span
          style=${styleMap({ width: `${total ? made / total * 100 : 0}%` })}></span></span><span class="risk-builds-n">${formatCount.format(made)}/${formatCount.format(total)}</span>` : nothing}
      ${failed > 0 ? html`<span class="risk-dependabot-failed" data-tooltip=${failedText('Stasis builds failed', why)} .tooltipContent=${failedTip('Stasis builds failed', why)}>${
        plural(failed, 'build')} failed</span>` : nothing}
    </p>`
  }

  // Those still to be built asked for again in STASIS_POLL_MS, where none is
  // asked for yet and the page shows them.
  _askStasis() {
    if (this._asking || !this.isConnected) return
    if (!this._stasisConfigs().some(({ config }) => config.pending)) return
    this._asking = { timer: setTimeout(() => { void this._pollStasis() }, STASIS_POLL_MS), controller: new AbortController() }
  }

  _stopAsking() {
    if (!this._asking) return
    clearTimeout(this._asking.timer)
    this._asking.controller.abort()
    this._asking = null
  }

  // Applied only where the repository is still at the commit asked about; a
  // failure to ask leaves them to the next time.
  async _pollStasis() {
    const asking = this._asking
    if (!asking) return
    const { signal } = asking.controller
    const asked = [...this._repos.values()].flatMap(repo => {
      const paths = [...repo.stasis?.configs.values() ?? []].filter(config => config.pending).map(config => config.path)
      return Array.from({ length: Math.ceil(paths.length / STASIS_ASKED) }, (_, at) => ({ repo, commit: repo.commit, paths: paths.slice(at * STASIS_ASKED, (at + 1) * STASIS_ASKED) }))
    })
    await Promise.all(asked.map(async ({ repo, commit, paths }) => {
      const query = new URLSearchParams([['repoId', String(repo.id)], ['commit', commit], ...paths.map(path => ['path', path]), ...Object.entries(teamOf(this))])
      try {
        const { configs, advisories = [] } = await request(`/api/admin/repositories/risk/stasis?${query}`, {}, response => response.json(), signal)
        if (signal.aborted || repo.commit !== commit || !repo.stasis || this._repos.get(repo.id) !== repo) return
        // Its build told anew, the lockfiles it names as the scan read them,
        // and the advisories of what it reaches of other ecosystems.
        let advised = advisories.length > 0
        for (const config of configs) {
          const was = repo.stasis.configs.get(config.path)
          if (!was) continue
          advised ||= Boolean(was.advisories)
          repo.stasis.configs.set(config.path, { ...stasisConfigOf(config), lockfiles: was.lockfiles })
        }
        for (const line of advisories) {
          const config = repo.stasis.configs.get(line.path)
          if (!config) continue
          Object.assign(config, line.error ? { advisoriesError: line.error, advisoriesDetail: typeof line.detail === 'string' ? line.detail : null } : { advisories: line.advisories })
        }
        if (advised) this._readvise()
        this._changed()
      } catch {}
    }))
    if (this._asking !== asking) return
    this._asking = null
    this._draw(true)
    this._askStasis()
  }

  // The package rows of each kind (withStasis(KINDS)).
  _packageKinds() {
    return this._derived('package-kinds', () => {
      const all = [...this._packages.values()], reach = this._stasisReach()
      return Object.fromEntries(Object.keys(withStasis(KINDS, this._stasisKinds())).map(kind => [kind, all.filter(row => ofKind(row, kind, reach))]))
    })
  }

  // The package rows shown, the riskiest first (rank), more findings ahead.
  _rows() {
    const query = this._query.trim().toLowerCase()
    const kind = this._packageKindShown()
    return this._derived(`rows\0${kind}\0${this._filter}\0${query}`, () => {
      const [, shown] = FILTERS[this._filter]
      // Each row's rank and findings worked out once, not each time it is compared.
      return this._packageKinds()[kind].filter(row => shown(row) && (!query || row.name.toLowerCase().includes(query)))
        .map(row => ({ row, rank: rank(row), findings: findingsOf(row).length }))
        .toSorted((a, b) => a.rank - b.rank || b.findings - a.findings || a.row.name.localeCompare(b.row.name) || (a.row.version ?? '').localeCompare(b.row.version ?? ''))
        .map(({ row }) => row)
    })
  }

  // Each kind's advisories with that kind's versions and lockfiles, decided per
  // lockfile: a version only devDependencies need in one lockfile and more need
  // in another is of both. Malware's are of every kind, with all their versions.
  _advisoryKinds() { return this._derived('kinds', () => this._kindsOfAdvisories(), true) }
  _kindsOfAdvisories() {
    // Whether only devDependencies need a version in a lockfile (`usedIn`),
    // as its package rows tell (`_versions`): undefined where none locks it
    // there, as `neededIn` holds of those `usedIn` does.
    const devIn = (name, version, usedIn) => {
      let locked = false
      for (const row of this._versions.get(versionKey({ name, version })) ?? []) {
        if (row.neededIn.has(usedIn)) return false
        locked ||= row.usedIn.has(usedIn)
      }
      return locked || undefined
    }
    const reach = this._stasisReach()
    const kinds = { all: [], production: [], development: [], ...Object.fromEntries(Object.keys(reach.kinds).map(kind => [kind, []])) }
    for (const row of this._advisories.values()) {
      const versions = [...row.versions]
      if (isOther(row)) {
        this._otherKinds(kinds, row, reach)
        continue
      }
      // Each lockfile's versions, of development's where only devDependencies
      // need them there, else of production's; of one no lockfile read
      // locks, as its alert says.
      const told = { production: new Map(), development: new Map() }
      const tell = (at, usedIn, version) => (at.get(usedIn) ?? at.set(usedIn, new Set()).get(usedIn)).add(version)
      for (const [usedIn, versionsIn] of row.versionsIn) {
        for (const version of versionsIn) {
          tell(told[devIn(row.name, version, usedIn) ?? row.alerts?.get(usedIn)?.dev ? 'development' : 'production'], usedIn, version)
        }
      }
      for (const [usedIn, alert] of row.alerts ?? []) if (!row.versionsIn.get(usedIn)?.size) told[alert.dev ? 'development' : 'production'].set(usedIn, new Set())
      const all = { ...row, dev: told.production.size === 0 }
      kinds.all.push(all)
      if (row.malware) {
        kinds.production.push(all)
        kinds.development.push(all)
        for (const kind of Object.keys(reach.kinds)) kinds[kind].push(all)
        continue
      }
      // A kind's lockfiles alone, with their versions there.
      const kindOf = (at, dev) => ({ ...row, dev, versions: new Set(versions.filter(version => [...at.values()].some(each => each.has(version)))),
        usedIn: new Set([...row.usedIn].filter(usedIn => at.has(usedIn))) })
      if (told.production.size > 0) kinds.production.push(kindOf(told.production, false))
      if (told.development.size > 0) kinds.development.push(kindOf(told.development, true))
      // Each Stasis kind's where its builds install one of its versions, each
      // told of the lockfiles it is built from (builtFrom).
      for (const [kind, { versions: reached, at }] of Object.entries(reach.kinds)) {
        const built = versions.filter(version => reached.has(versionKey({ name: row.name, version })))
        if (built.length === 0) continue
        const stasis = new Map()
        for (const version of built) {
          // As npm or Dependabot tells it, or its package rows where a lockfile's advisories failed.
          const key = versionKey({ name: row.name, version }), locking = [...row.versionsIn].flatMap(([usedIn, versionsIn]) => versionsIn.has(version) ? [usedIn] : [])
          for (const usedIn of builtFrom([...locking, ...[...this._versions.get(key) ?? []].flatMap(each => [...each.usedIn])], key, at)) tell(stasis, usedIn, version)
        }
        kinds[kind].push({ ...kindOf(stasis, false), versions: new Set(built), usedIn: new Set(stasis.keys()) })
      }
    }
    kinds.actions = this._actionAdvisories()
    kinds.all.push(...kinds.actions)
    return kinds
  }

  // One of another ecosystem: of All's, and each Stasis kind's where its builds
  // reach one of its versions, told of those configs; never Prod's or Dev's,
  // which are of lockfiles' installs, but where it is malware, as npm's.
  _otherKinds(kinds, row, reach) {
    const all = { ...row, dev: false }
    kinds.all.push(all)
    if (row.malware) {
      for (const kind of ['production', 'development', ...Object.keys(reach.kinds)]) kinds[kind].push(all)
      return
    }
    for (const [kind, { versions: reached, at }] of Object.entries(reach.kinds)) {
      const built = [...row.versions].filter(version => reached.has(advisedKey({ ...row, version })))
      if (built.length === 0) continue
      const usedIn = [...row.usedIn].filter(used => built.some(version => at.get(used)?.has(advisedKey({ ...row, version }))))
      kinds[kind].push({ ...all, versions: new Set(built), usedIn: new Set(usedIn) })
    }
  }

  // The advisories of the actions and reusable workflows used: a row per advisory
  // and repository, its versions the commits run (`a012345 (v4.3.2, v4)`).
  _actionAdvisories() {
    return this._derived('action-advisories', () => this._advisoriesOfActions(), true)
  }
  _advisoriesOfActions() {
    const rows = new Map()
    for (const ref of this._actions.rows('actions')) {
      const name = ref.line?.repository?.fullName ?? ref.line?.repo ?? ref.uses?.repo
      for (const finding of name ? ref.findings : []) {
        if (finding.id !== 'advisory') continue
        const key = `${finding.advisory}\0${name.toLowerCase()}`
        let row = rows.get(key)
        if (!row) {
          const { id: _id, advisory, range: _range, versions: _versions, ...told } = finding
          rows.set(key, row = { ...told, kind: 'action', id: advisory, name, severity: finding.unrated ? undefined : finding.severity, malware: Boolean(finding.malware),
            ranges: new Set(), versions: new Set(), usedIn: [] })
        }
        if (finding.range) row.ranges.add(finding.range)
        // As _advise merges upstream's stamp: whatever the order references come in, any saying not decides.
        if (typeof finding.dosOnly === 'boolean' && row.dosOnly !== false) row.dosOnly = finding.dosOnly
        if (ref.line?.commit) row.versions.add(`${ref.line.commit.slice(0, 7)}${ref.line.tags?.length ? ` (${ref.line.tags.join(', ')})` : ''}`)
        row.usedIn.push(...ref.usedIn.filter(used => !row.usedIn.some(each => JSON.stringify(each) === JSON.stringify(used))))
      }
    }
    return [...rows.values()]
  }

  // Malware first, then the most severe.
  _advisoryRows() {
    const kind = this._kindShown(), query = this._query.trim().toLowerCase()
    return this._derived(`advisory-rows\0${kind}\0${query}`, () => this._advisoryKinds()[kind].filter(row => !query || row.name.toLowerCase().includes(query))
      .toSorted((a, b) => Number(b.malware) - Number(a.malware) || severityRank(a.severity) - severityRank(b.severity)
        || a.name.localeCompare(b.name) || a.id.localeCompare(b.id)), true)
  }

  // What reports tell of an advisory row by place (proofsOf), verdicts on Stasis's kinds alone,
  // and on every kind of another ecosystem's, all of Stasis builds.
  _rowProofs(row, kind) {
    const index = this._proofs()
    return index && row.kind !== 'action' ? proofsOf(index, row, isStasisKind(kind) || isOther(row)) : null
  }

  // Whether a row is of denial of service alone (dosOnlyOf): reports tell of a package's advisories, not an action's.
  _dosOnly(row) { return dosOnlyOf(row.kind === 'action' ? null : this._proofs(), row) }
  // The shown kind's rows of denial of service alone, each with who says so.
  _dosRows() {
    const kind = this._kindShown()
    return this._derived(`dos\0${kind}`, () => new Map(this._advisoryKinds()[kind].flatMap(row => {
      const dos = this._dosOnly(row)
      return dos?.dosOnly ? [[row, dos]] : []
    })))
  }

  // The shown kind's rows crossed out wholly (crossedOut).
  _crossedRows() {
    const kind = this._kindShown()
    return this._derived(`crossed\0${kind}`, () => new Set(this._advisoryKinds()[kind].filter(row => crossedOut(row, this._rowProofs(row, kind)))))
  }

  // Buttons of `kinds` ({ kind: label }), each counted, `value` pressed.
  _kindToggle(name, kinds, counts, value, choose) {
    return html`<div class="risk-scope segmented" role="group" aria-label=${name}>${Object.entries(kinds).map(([kind, label]) => html`<button type="button"
      aria-pressed=${value === kind} @click=${() => choose(kind)}>${label}<span class="n">${formatCount.format(counts[kind])}</span></button>`)}</div>`
  }

  // FILTERS of `kind`'s rows, those matching none left out (but All and
  // the one chosen); none where All alone is left.
  _filterToggle(kind) {
    const counts = this._derived(`filters\0${kind}`, () => Object.fromEntries(Object.entries(FILTERS).map(([filter, [, shown]]) => [filter, this._packageKinds()[kind].filter(shown).length])))
    const offered = Object.entries(FILTERS).filter(([filter]) => filter === 'all' || filter === this._filter || counts[filter] > 0)
    return offered.length === 1 ? nothing : this._kindToggle('Show packages', Object.fromEntries(offered.map(([filter, [label]]) => [filter, label])),
      counts, this._filter, filter => this._pickView({ _filter: filter }))
  }

  // Each lockfile's GitHub link at the commit read, by `usedIn`.
  _lockfileLinks() { return this._derived('links', () => this._linksOfLockfiles(), true) }
  _linksOfLockfiles() {
    const links = new Map()
    for (const repo of this._repos.values()) {
      for (const path of repo.commit ? repo.lockfiles?.keys() ?? [] : []) {
        links.set(`${repo.fullName}/${path}`, { href: githubHref(repo.fullName, repo.commit, path), repoId: repo.id, commit: repo.commit, path, format: repo.lockfiles.get(path).format })
      }
      // Configs, where advisories of other ecosystems are told.
      for (const path of repo.commit ? repo.stasis?.configs.keys() ?? [] : []) links.set(`${repo.fullName}/${path}`, { href: githubHref(repo.fullName, repo.commit, path) })
    }
    return links
  }

  render() {
    // A team's Risk tab sits under its team's header, its tabs beside Risk;
    // a repository's under its own, beside its Code and the rest.
    const embedded = Boolean(this.team || this.repo)
    return html`<div class=${embedded ? 'wrap is-embedded' : 'wrap'}>${embedded ? nothing : html`${this._nav()}
      <h1 class="sr-only">Repository risk</h1>`}
      ${embedded ? nothing : this._scopeBar()}
      ${this._progress()}
      ${this._error ? html`<p class="msg error" role="alert">${this._error}</p>` : nothing}
      ${this._repos.size === 0 ? nothing : html`<div class="manage-list">${this._lockfiles()}
        ${this._packages.size === 0 && this._advisories.size === 0 && this._actions.files.size === 0 ? nothing
          : this._tab === 'advisories' ? this._advisoryTable() : this._tab === 'actions' ? this._actionsTable() : this._packageTable()}</div>`}
    </div><slot name="finding-preview"></slot>`
  }

  // Advisories first, then packages and the Actions' references, each counted.
  _tabs() {
    const tabs = [['advisories', counted('Advisories', this._advisories.size + this._actionAdvisories().length)], ['packages', counted('Packages', this._packages.size)],
      ['actions', counted('Actions', this._actions.rows('actions').length)]]
    return tabList('Results', tabs, this._tab, tab => this._pickView({ _tab: tab }))
  }

  // The search and how many it shows, together, so that they wrap together.
  _search(count, total, what, by = 'package') {
    return html`<div class="risk-search"><input type="search" aria-label=${`Search ${what}`} placeholder=${`Search by ${by}…`} .value=${this._query} @input=${event => this._pickView({ _query: event.target.value }, true)}>
      <span class="result-count">${count === total ? '' : `${formatCount.format(count)} of `}${formatCount.format(total)} ${what}</span></div>`
  }

  _scopeBar() {
    const running = this._state === 'running'
    const loading = this._choices ? '' : 'Loading…'
    return html`<div class="risk-scope-bar">
      <div class="risk-scope segmented" role="group" aria-label="What to scan">${SCOPES.map(([scope, label]) => html`<button type="button"
        aria-pressed=${this._scope === scope} ?disabled=${running} @click=${() => this._pick(scope)}>${label}</button>`)}</div>
      ${this._scope === 'team' ? this._teamPicker(running, loading) : nothing}
      ${this._scope === 'repo' ? html`<repository-selector label="Which repository" placeholder=${loading || 'Choose a repository…'} ?disabled=${running || !this._choices}
        .options=${(this._choices?.repos ?? []).map(repo => ({ value: String(repo.repoId), label: repo.fullName }))} .value=${this._target || null}
        @repository-change=${event => this._pick('repo', event.detail.value)}></repository-selector>` : nothing}
    </div>
    ${this._unlisted ? html`<p class="msg" role="status">${this._unlisted === 'team' ? 'This link’s team isn’t listed. Choose a team.'
      : 'This link’s repository isn’t connected. Choose a repository.'}</p>` : nothing}`
  }

  // The teams but hidden ones (_shownTeams), those with the most
  // repositories first (each counted once, however many of its directories a
  // team holds), else as Teams lists them.
  _teamPicker(running, loading) {
    const repositories = team => new Set((team.repos ?? []).map(repo => repo.repoId)).size
    const teams = this._shownTeams().toSorted((a, b) => repositories(b) - repositories(a))
    if (teams.length > 0 && teams.length <= TEAM_BUTTONS) {
      return html`<div class="risk-scope segmented" role="group" aria-label="Which team">${teams.map(team => html`<button type="button"
        aria-pressed=${team.id === this._target} ?disabled=${running} @click=${() => this._pick('team', team.id)}>${team.name}</button>`)}</div>`
    }
    return html`<select aria-label="Which team" ?disabled=${running} @change=${event => this._pick('team', event.target.value)}>
      <option value="" ?selected=${!this._target}>${loading || 'Choose a team…'}</option>
      ${teams.map(team => html`<option value=${team.id} ?selected=${team.id === this._target}>${team.name}</option>`)}
    </select>`
  }

  // Each metric: `label`, `value` (of `of`), `bar` segments `[kind, n]` (of
  // `scale`, else `of`, else `value`), tooltip `split` `[kind, n, of]` and `note`.
  _metrics() {
    const counts = this._counts()
    const { needed, dev, advisories } = counts
    const count = value => formatCount.format(value)
    // A bar's segments, and the split of those not empty.
    const apart = parts => ({ bar: parts.map(([kind, value]) => [kind, value]), split: parts.filter(([, value, total = value]) => total > 0) })
    const flagged = needed.flagged + dev.flagged, stale = needed.stale + dev.stale, wasStale = needed.wasStale + dev.wasStale
    const { workflows, workflowsRead } = this._actions.counts()
    return [
      { label: 'Repositories', value: counts.reposRead, of: counts.repos, bar: [['read', counts.reposRead]],
        split: [['lockfiles', counts.lockfilesRead, counts.lockfiles], ['workflows', workflowsRead, workflows]].filter(([, , total]) => total > 0),
        note: counts.archived > 0 ? [`${plural(counts.archived, 'archived repository', 'archived repositories')} left out.`] : [] },
      { label: 'Packages', value: needed.told + dev.told, of: needed.total + dev.total,
        ...apart([['prod', needed.told, needed.total], ['dev', dev.told, dev.total]]) },
      { label: 'Flagged', value: flagged, ...apart([['prod', needed.flagged], ['dev', dev.flagged]]), tone: flagged > 0 ? 'high' : null },
      // Those still stale; the bar, those assessed again of all told stale.
      ...wasStale > 0 ? [{ label: 'Stale', value: stale, scale: wasStale,
        bar: [['prod', needed.wasStale - needed.stale], ['dev', dev.wasStale - dev.stale]], split: apart([['prod', needed.stale], ['dev', dev.stale]]).split,
        note: [...stale > 0 ? [`Assessed over an hour ago; ${this._state === 'running' ? 'to be assessed again once the rest are' : 'not assessed again yet'}.`] : [],
          `${count(wasStale - stale)} of ${count(wasStale)} assessed again.`] }] : [],
      ...advisories.total > 0 ? [{ label: 'Advisories', value: advisories.total,
        ...apart([['malware', advisories.malware], ['prod', advisories.needed], ['dev', advisories.dev], ...advisories.other > 0 ? [['non-npm', advisories.other]] : []]) }] : [],
      ...this._stasisMetrics(),
      ...this._actionsMetrics(),
    ]
  }

  // Stasis's builds, where a scan told of stasis.config.json files: those
  // built of all, those still to be made and those failed in its tooltip.
  _stasisMetrics() {
    const { total, built, pending, failed } = this._stasisCounts()
    if (total === 0 && failed === 0) return []
    return [{ label: 'Stasis', value: built, of: total, bar: [['read', built]], note: [
      ...pending > 0 ? [`${plural(pending, 'build')} still to be made, asked for again every 30 seconds while this page shows them.`] : [],
      ...failed > 0 ? [`${plural(failed, 'build')} failed.`] : []] }]
  }

  _actionsMetrics() {
    if (this._actions.listed.size === 0) return []
    const { actions, resolved } = this._actions.counts()
    const flagged = this._actions.rows('all').filter(row => row.severity && row.severity !== 'notice' && row.severity !== 'low').length
    return [{ label: 'Actions', value: resolved, of: actions, bar: [['read', resolved]] },
      { label: 'Actions flagged', value: flagged, bar: [], tone: flagged > 0 ? 'high' : null }]
  }

  // The scan's state (none before a first scan), announced as it changes, and
  // the button that stops or starts one.
  _scanControl() {
    const state = this._state === 'idle' ? null : { running: 'Scanning', stopped: 'Stopped', done: 'Done' }[this._state]
    const action = this._state === 'running' ? html`<button type="button" class="risk-scan-action" @click=${() => this.stop()}>Stop</button>`
      : html`<button type="button" class=${state ? 'risk-scan-action' : 'risk-scan-action is-start'} ?disabled=${this._scope !== 'all' && !this._target}
        @click=${() => { void this.start() }}>${state ? 'Scan again' : 'Start scan'}</button>`
    return html`<div class="risk-scan">${state ? html`<span class="risk-state" role="status" data-state=${this._state}>${state}</span>` : nothing}${action}</div>`
  }

  // Each metric with its bar and tooltip, its text said to screen readers
  // too, as the bar is hidden from them and the tooltip shows on hover.
  _progress() {
    // In the line the metrics will take, as tall, so that nothing beneath moves as a scan starts.
    if (this._state === 'idle') return html`<div class="risk-progress-line"><div class="risk-progress" role="status"><p class="risk-progress-idle">Not scanned yet. A scan reads each repository from GitHub and assesses each npm package it locks, which can take a while; a scan again within the hour is quicker.</p></div>${this._scanControl()}</div>`
    const count = value => formatCount.format(value)
    const said = ({ split = [], note = [] }) => [split.length > 0 ? `${split.map(([kind, value, total]) => `${count(value)}${total === undefined ? '' : `/${count(total)}`} ${kind}`).join(', ')}.` : '', ...note].filter(Boolean).join(' ')
    const tip = ({ split = [], note = [] }) => html`${split.length > 0 ? html`<div class="tooltip-counts">${split.map(([kind, value, total]) => html`<span class="tooltip-count">${count(value)}${
      total === undefined ? nothing : html`<span class="tooltip-count-of"><span class="tooltip-slash">/</span>${count(total)}</span>`}</span><span>${kind}</span>`)}</div>` : nothing}${
      note.map(line => html`<div class="tooltip-counts-note">${line}</div>`)}`
    return html`<div class="risk-progress-line"><div class="risk-progress" role="status">${this._metrics().map(metric => {
      const { label, value, of, scale = of ?? value, bar, tone } = metric, text = said(metric)
      return html`<span class=${tone ? `risk-metric risk-${tone}` : 'risk-metric'} data-tooltip=${text || nothing} .tooltipContent=${text ? tip(metric) : null}>
        <span class="risk-metric-label">${label}</span>
        <span class="risk-metric-value">${count(value)}${of === undefined ? nothing : html`<span class="risk-metric-of"><span class="risk-metric-slash">/</span>${count(of)}</span>`}${text ? html`<span class="sr-only"> ${text}</span>` : nothing}</span>
        <span class="risk-bar" aria-hidden="true">${bar.filter(([, some]) => some > 0).map(([kind, some]) => html`<span class=${`risk-bar-${kind}`}
          style=${styleMap({ width: `${some / scale * 100}%` })}></span>`)}</span>
      </span>`
    })}</div>${this._scanControl()}${this._filesToggle()}</div>`
  }

  _pending(running, otherwise) {
    return html`<span class="risk-pending">${this._state === 'running' ? running : otherwise}</span>`
  }

  // What a repository's row says instead of its lockfiles (or `workflows`);
  // null where it has some.
  _repoStatus(repo, tab = 'lockfiles') {
    if (repo.error) return failure(repo)
    if (repo.lockfiles === null) return this._pending('Waiting…', 'Not read')
    if (tab === 'stasis') return null
    if (tab === 'lockfiles') return repo.lockfiles.size === 0 ? html`<span class="risk-none">No npm lockfiles</span>` : null
    const listed = this._actions.listed.get(repo.id)
    if (!listed) return this._pending('Waiting…', 'Not read')
    return listed.error || this._actions.filesOf(repo.id).length > 0 ? null : html`<span class="risk-none">No workflows</span>`
  }

  _lockfileStatus(lockfile) {
    if (lockfile.error) return failure(lockfile)
    return lockfile.packages === null ? this._pending('Reading…', 'Not read') : `${formatCount.format(lockfile.packages)} packages`
  }

  // The files a scan read, by repository, on FILE_TABS' tabs. Drawn only while
  // open (_filesToggle), as there may be hundreds.
  _lockfiles() {
    if (!this._filesOpen) return nothing
    const { lockfiles, workflows } = this._filesTold()
    const tabs = [...this._hasStasis() ? [['stasis', counted('Stasis', this._stasisCounts().total)]] : [], ['lockfiles', counted('Lockfiles', lockfiles)],
      ...this._actions.listed.size > 0 ? [['workflows', counted('Workflows', workflows)]] : []]
    const tab = tabs.some(([each]) => each === this._files) ? this._files : 'lockfiles'
    // Stasis's, those with stasis.config.json files alone.
    const repos = [...this._repos.values()].filter(repo => tab !== 'stasis' || repo.stasis)
    const failed = repos.filter(repo => this._failed(repo, tab))
    const shown = this._filesShown === 'failed' && failed.length > 0 ? failed : repos
    const named = tabs.map(([each], at) => at === 0 ? FILE_TABS[each] : FILE_TABS[each].toLowerCase())
    return html`<section id="risk-files" class="risk-files" aria-label=${named.length > 1 ? `${named.slice(0, -1).join(', ')} and ${named.at(-1)}` : named[0]}>
      <div class="risk-files-head">
        ${tabs.length > 1 ? tabList('Files', tabs, tab, files => { this._files = files }) : html`<h2>${counted('Lockfiles', lockfiles)}</h2>`}
        ${failed.length > 0 ? this._kindToggle('Show repositories', { all: 'All', failed: 'Couldn’t be read' }, { all: repos.length, failed: failed.length },
          shown === failed ? 'failed' : 'all', kind => { this._filesShown = kind }) : nothing}
      </div>
      <ul class="risk-repos">${repeat(shown, repo => repo.id, repo => html`<li>
        ${repo.commit ? html`<a class="risk-repo-name risk-name" href=${githubHref(repo.fullName, repo.commit, '', 'tree')} target="_blank" rel="noopener noreferrer"
          data-tooltip-truncated data-tooltip=${repo.fullName}>${icon(GITHUB_ICON_SVG)}${repo.fullName}</a>`
          : html`<span class="risk-repo-name" data-tooltip-truncated data-tooltip=${repo.fullName}>${icon(GITHUB_ICON_SVG)}${repo.fullName}</span>`}
        ${this._repoStatus(repo, tab) ?? html`<ul class="risk-lockfiles">${tab === 'workflows' ? this._workflowItems(repo) : tab === 'stasis' ? this._stasisItems(repo)
          : [...repo.lockfiles.values()].map(lockfile => html`<li>
          ${this._fileLink(repo, lockfile.path)}<span class="risk-lockfile-meta">${lockfile.format} · ${this._lockfileStatus(lockfile)}</span>
        </li>`)}</ul>`}
      </li>`)}</ul>
    </section>`
  }

  // How many lockfiles and workflows were found, and how many repositories
  // and files couldn't be read, failed Stasis builds among them.
  _filesTold() {
    const repos = [...this._repos.values()]
    const lockfiles = repos.flatMap(repo => [...repo.lockfiles?.values() ?? []])
    const listings = [...this._actions.listed.values()]
    const workflowFiles = [...this._actions.files.values()].flatMap(files => [...files.values()])
    return { lockfiles: lockfiles.length, workflows: this._actions.counts().workflows, reposFailed: repos.filter(repo => repo.error).length,
      filesFailed: lockfiles.filter(lockfile => lockfile.error).length + listings.filter(line => line.error).length + workflowFiles.filter(file => file.error).length
        + this._stasisCounts().failed }
  }

  // The arrow showing or hiding the files read, at the progress's end, how
  // many couldn't be read in a bubble on it, its tooltip and name which.
  _filesToggle() {
    if (this._repos.size === 0) return nothing
    const { reposFailed, filesFailed } = this._filesTold()
    const failed = [reposFailed > 0 ? plural(reposFailed, 'repository', 'repositories') : '', filesFailed > 0 ? plural(filesFailed, 'file') : ''].filter(Boolean).join(' and ')
    const said = failed && `${failed} couldn’t be read`
    const named = ['Progress details', ...said ? [said] : []]
    return html`<button type="button" class="risk-files-toggle" aria-label=${named.join(', ')}
      aria-expanded=${this._filesOpen} aria-controls=${this._filesOpen ? 'risk-files' : nothing} data-tooltip=${named.join('\n')}
      @click=${() => { this._filesOpen = !this._filesOpen }}>${CHEVRON}${said ? html`<span class="n" aria-hidden="true">${formatCount.format(reposFailed + filesFailed)}</span>` : nothing}</button>`
  }

  // A repository's stasis.config.json files, on their tab: how many versions
  // each's build installs, that it is still to be made, or why it failed; or
  // why they couldn't be listed.
  _stasisItems(repo) {
    const { stasis } = repo
    if (!stasis) return nothing
    if (stasis.error) return html`<li><span class="mono">stasis.config.json</span><span class="risk-lockfile-meta">${failure(stasis)}</span></li>`
    return [...stasis.configs.values()].map(config => html`<li>${this._fileLink(repo, config.path)}<span class="risk-lockfile-meta">${stasisStatus(config)}</span></li>`)
  }

  // Whether a repository, or a file of it on `tab` (FILE_TABS), couldn't be
  // read, a Stasis build failed among them.
  _failed(repo, tab) {
    if (repo.error) return true
    if (tab === 'lockfiles') return [...repo.lockfiles?.values() ?? []].some(lockfile => lockfile.error)
    if (tab === 'stasis') return Boolean(repo.stasis?.error) || [...repo.stasis?.configs.values() ?? []].some(config => config.error)
    return Boolean(this._actions.listed.get(repo.id)?.error) || this._actions.filesOf(repo.id).some(file => file.error)
  }

  // A file's path, linked on GitHub at the commit read.
  _fileLink(repo, path) {
    return repo.commit ? html`<a class="mono risk-name" href=${githubHref(repo.fullName, repo.commit, path)} target="_blank" rel="noopener noreferrer">${path}</a>`
      : html`<span class="mono">${path}</span>`
  }

  _workflowItems(repo) {
    const listed = this._actions.listed.get(repo.id)
    if (!listed) return nothing
    if (listed.error) return html`<li><span class="mono">.github/workflows</span><span class="risk-lockfile-meta">${failure(listed)}</span></li>`
    return this._actions.filesOf(repo.id).map(file => html`<li>${this._fileLink(repo, file.path)}<span class="risk-lockfile-meta">${file.kind} · ${file.error ? failure(file)
      : `${formatCount.format(file.findings.length)} findings`}</span></li>`)
  }

  // Kept in view as the results scroll.
  _resultsHead(controls) {
    return html`<div class="risk-results-head"><div class="collection-toolbar">${this._tabs()}${controls}</div></div>`
  }

  _packageTable() {
    const byKind = this._packageKinds(), rows = this._rows()
    const kind = this._packageKindShown(), kinds = withStasis(KINDS, this._stasisKinds()), reach = this._stasisReach()
    const counts = Object.fromEntries(Object.entries(byKind).map(([each, of]) => [each, of.length]))
    const links = this._lockfileLinks(), owner = ownerOf(this._repos.values())
    // A Source column, unless all are from npm's registry, as most are.
    const sourced = byKind.all.some(row => row.source !== 'registry')
    return html`<section class="risk-section" aria-label="Packages">
      ${this._resultsHead(html`${this._kindToggle('Which packages', kinds, counts, kind, each => this._pickView({ _kind: each }))}
        ${this._filterToggle(kind)}
        ${this._search(rows.length, counts[kind], 'packages')}`)}
      ${isStasisKind(kind) ? this._stasisNote() : nothing}
      ${this._table(rows, this._filter === 'flagged' && !this._query.trim() ? noneFlagged(this._state) : null, html`<th>Package</th><th><span data-tooltip=${RISK_SAID}>Risk</span></th><th>Findings</th>${sourced ? html`<th>Source</th>` : nothing}<th class="risk-used-column">Used in</th>`,
        packageKey, row => this._packageRow(row, links, sourced, shownUsedIn(row, kind, reach), owner, kind, reach), 'Search or filter to see others.')}
    </section>`
  }

  // Its lockfiles each open the part of what depends on it there `kind` draws (chainsOnly).
  _packageRow(row, links, sourced, usedIn = row.usedIn, owner = null, kind = 'all', reach = null) {
    const path = assessable(row.source) ? managedRoutePath({ view: 'npm', packageName: row.name, packageSpec: row.version }) : null
    const versions = row.version ? [row.version] : []
    return html`<tr class=${row.risk?.stale ? 'is-stale' : ''}>
      <td>${packageCell(row, row.version, path, DEV_SAID)}</td>
      <td>${this._score(row)}</td>
      <td>${this._findings(row)}</td>
      ${sourced ? html`<td><span data-tooltip=${row.from ?? nothing}>${SOURCE_LABELS[row.source] ?? row.source}${row.source === 'mirror' && row.from ? ` (${new URL(row.from).host})` : ''}</span></td>` : nothing}
      <td>${usedInCell(usedIn, links, undefined, 'lockfiles', used => [row.name, versions, chainsOnly(kind, reach, used, row.name, versions)], owner, this._folds,
        `package\0${packageKey(row)}`)}</td>
    </tr>`
  }

  // Out of 100, in its level's color (npmRiskLevel); nothing where not told,
  // the findings cell saying why.
  _score(row) {
    const score = scoreOf(row)
    const told = score === null ? nothing : html`<span class=${`risk-score risk-${npmRiskLevel(score)}`}>${score}</span>`
    return row.risk?.stale ? html`${told}<span class="risk-stale" data-tooltip=${this._staleSaid(row.risk)}>stale</span>` : told
  }

  _staleSaid({ stale, refreshFailed }) {
    const next = refreshFailed ? `couldn’t be assessed again: ${refreshFailed}` : this._state === 'running' ? 'to be assessed again once the rest are' : 'not assessed again yet'
    return `Assessed ${ago(stale.assessedAt)}; ${next}`
  }

  // Each finding by its severity; or whether it is pending, failed or unasked.
  _findings(row) {
    const findings = findingsOf(row)
    if (findings.length > 0) {
      return html`<ul class="risk-findings">${findings.map(finding => {
        const label = FINDING_LABELS[finding.id] ?? finding.id
        const { text, tip } = packageFindingTip(finding, row, label)
        return html`<li class=${`risk-${finding.severity}`} data-tooltip=${text} .tooltipContent=${tip}>${label}</li>`
      })}</ul>`
    }
    if (!assessable(row.source)) return html`<span class="risk-none">Not assessed</span>`
    if (!row.risk) return this._pending('Waiting…', 'Not assessed')
    if (differs(row)) {
      const { text, tip } = findingTip({ label: errorText(row.risk.error), severity: 'critical', about: DIFFERS_SAID })
      return html`<ul class="risk-findings"><li class="risk-critical" data-tooltip=${text} .tooltipContent=${tip}>${errorText(row.risk.error)}</li></ul>`
    }
    if (row.risk.error) return failure(row.risk)
    return html`<span class="risk-none">None found</span>`
  }

  _advisoryTable() {
    const kinds = this._advisoryKinds()
    const links = this._lockfileLinks(), owner = ownerOf(this._repos.values())
    const crossed = this._crossedRows(), dosRows = this._dosRows(), listed = this._advisoryRows()
    // Those of denial of service alone that Dismissed doesn't hide, which alone the DoS switch shows or hides.
    const dos = new Set([...dosRows.keys()].filter(row => this._showCrossed || !crossed.has(row)))
    const rows = listed.filter(row => (this._showCrossed || !crossed.has(row)) && (this._showDos || !dos.has(row)))
    const hidden = [!this._showCrossed && listed.some(row => crossed.has(row)) && 'dismissed', !this._showDos && listed.some(row => dos.has(row)) && 'of denial of service alone']
    // A lockfile's npm advisories, or a config's of other ecosystems, that couldn't be had.
    const failed = [...this._repos.values()].flatMap(repo => [...[...repo.lockfiles?.values() ?? []].map(lockfile => [lockfile, false]),
      ...[...repo.stasis?.configs.values() ?? []].map(config => [config, true])].filter(([one]) => one.advisoriesError)
      .map(([one, config]) => ({ repo: repo.fullName, path: one.path, config, why: AUDIT_ERRORS[one.advisoriesError] ?? errorText(one.advisoriesError), detail: one.advisoriesDetail })))
    const configsFailed = failed.filter(each => each.config).length, failedSaid = configsFailed > 0 ? 'Advisories couldn’t be had' : AUDIT_FAILED
    // Whether a build reaches packages of other ecosystems, which npm doesn't tell of.
    const others = this._stasisConfigs().some(({ config }) => config.advised?.length > 0)
    const kind = this._kindShown(), reach = this._stasisReach()
    const versions = isStasisKind(kind) ? `the versions ${STASIS_INSTALLS[kind]}`
      : { all: 'any version locked', production: 'the versions an install for production takes', development: 'the versions only devDependencies need' }[kind]
    const none = kind === 'actions' ? 'GitHub tells of no advisories of the actions the workflows use.'
      : others ? `No advisories are told of ${versions}.` : this._alerted() ? `Neither npm nor Dependabot tells of advisories of ${versions}.` : `npm has no advisories of ${versions}.`
    const counts = Object.fromEntries(Object.entries(kinds).map(([each, rowsOf]) => [each, rowsOf.length]))
    return html`<section class="risk-section risk-advisories" aria-label="Advisories">
      ${this._resultsHead(html`${this._kindToggle('Which advisories', withStasis(ADVISORY_KINDS, this._stasisKinds()), counts, kind, each => this._pickView({ _kind: each }))}${
        crossed.size > 0 || this._showCrossed ? html`<label class="switch"><input type="checkbox" role="switch" .checked=${this._showCrossed}
          @change=${event => this._pickView({ _showCrossed: event.target.checked })}><span class="switch-track" aria-hidden="true"></span>Dismissed<span class="n">${
          formatCount.format(crossed.size)}</span></label>` : nothing}${dos.size > 0 ? html`<label class="switch"><input type="checkbox"
          role="switch" .checked=${this._showDos} @change=${event => this._pickView({ _showDos: event.target.checked })}><span class="switch-track" aria-hidden="true"></span>DoS<span
          class="n">${formatCount.format(dos.size)}</span></label>` : nothing}${this._search(rows.length, kinds[kind].length, 'advisories')}`)}
      ${this._notes(isStasisKind(kind) ? this._stasisNote() : nothing, this._dependabotStatus(), kind === 'actions' ? nothing : this._reportsNote())}
      ${failed.length > 0 ? html`<p class="msg error">${failedSaid} for <span data-tooltip=${failedText(failedSaid, failed)} .tooltipContent=${failedTip(failedSaid, failed)}>${
        failed.length === 1 ? `${failed[0].repo}/${failed[0].path}` : configsFailed === 0 ? `${formatCount.format(failed.length)} lockfiles`
        : configsFailed === failed.length ? `${formatCount.format(failed.length)} Stasis configs` : `${formatCount.format(failed.length)} lockfiles and Stasis configs`}</span>.</p>` : nothing}
      ${this._table(rows, listed.length > 0 ? `Each is ${hidden.filter(Boolean).join(' or ')}.` : this._state === 'running' ? 'None yet.' : none,
        html`<th>Package</th><th>Versions</th><th>Severity</th><th>Advisory</th><th>Title</th><th>Used in</th>`,
        row => `${row.kind ?? 'npm'}\0${advisoryKey(row)}`, row => this._advisoryRow(row, links, owner, this._rowProofs(row, kind), kind, reach,
          { muted: crossed.has(row), open: !this._showCrossed, dos: dosRows.get(row) ?? null }))}
    </section>`
  }

  _actionsTable() {
    const counts = Object.fromEntries(Object.keys(ACTION_KINDS).map(kind => [kind, this._actions.rows(kind).length]))
    const kindRows = this._actions.rows(this._actionKind)
    const filters = Object.fromEntries(Object.entries(ACTION_FILTERS).map(([filter, [, shown]]) => [filter, kindRows.filter(shown).length]))
    const rows = this._actions.rows(this._actionKind, this._query).filter(ACTION_FILTERS[this._actionFilter][1])
    const owner = ownerOf(this._repos.values())
    const empty = this._state === 'running' && this._actionFilter === 'all' ? 'None yet.' : this._actions.listed.size === 0 ? 'No workflows were read.'
      : this._actionFilter === 'flagged' && !this._query.trim() ? noneFlagged(this._state) : 'Nothing found.'
    return html`<section class="risk-section" aria-label="Actions">
      ${this._resultsHead(html`${this._kindToggle('Which', ACTION_KINDS, counts, this._actionKind, kind => this._pickView({ _actionKind: kind }))}
        ${this._kindToggle('Show rows', Object.fromEntries(Object.entries(ACTION_FILTERS).map(([filter, [label]]) => [filter, label])), filters, this._actionFilter,
          filter => { this._actionFilter = filter })}
        ${this._search(rows.length, counts[this._actionKind], 'rows', 'name')}`)}
      ${this._table(rows, empty, html`<th class="risk-half">Uses</th><th>Pinned to</th><th>Findings</th><th class="risk-half">Used in</th>`, row => row.key,
        row => this._actionRow(row, owner))}
    </section>`
  }

  // A table of `rows` under `head`, MAX_ROWS at most; `empty` where none are
  // (unless null), `more` where some are left out.
  _table(rows, empty, head, key, row, more = 'Search to see others.') {
    return html`${rows.length === 0 && empty != null ? html`<p class="msg">${empty}</p>` : html`<div class="link-table"><table>
        <thead><tr>${head}</tr></thead><tbody>${repeat(rows.slice(0, MAX_ROWS), key, row)}</tbody></table></div>`}
      ${rows.length > MAX_ROWS ? html`<p class="msg">Showing the first ${formatCount.format(MAX_ROWS)}. ${more}</p>` : nothing}`
  }

  // A reference, linked on GitHub, and what it is pinned to; or what a step
  // pulls in. Then its findings and where it is used.
  _actionRow(row, owner = null) {
    const href = row.kind === 'action' ? referenceHref(row) : null
    // A commit cut short, as GitHub shows one; the whole key in its tooltip then,
    // as an owner the app is installed on cases it (_casing).
    const full = row.key.replace(/^[^@]*@/u, ''), ref = full.replace(/^([\da-f]{7})[\da-f]{33}\b/u, '$1')
    const shown = this._casing()(row.key)
    const name = row.kind === 'action' ? html`<span data-tooltip=${ref === full ? nothing : shown}>${shown.replace(/@.*$/u, '')}<span class="risk-version">@${ref}</span></span>` : row.name
    const status = row.line?.error ? failure(row.line) : row.kind === 'action' && !row.line ? this._pending('Resolving…', 'Not resolved') : nothing
    return html`<tr>
      <td class="risk-uses"><span class="risk-package">${icon(row.kind === 'action' ? GITHUB_ICON_SVG : BUNDLE_ICON_SVG)}${href
        ? html`<a class="risk-name mono" href=${href} target="_blank" rel="noopener noreferrer">${name}</a>` : html`<span class="mono">${name}</span>`}</span></td>
      <td class="mono risk-pinned">${pinnedTo(row.line) ?? status}</td>
      <td>${row.findings.length > 0 ? findingsCell(row.findings) : row.line && !row.line.error ? html`<span class="risk-none">None found</span>` : nothing}</td>
      <td class="risk-used-half">${this._actionUsedIn(row.usedIn, owner, `action\0${row.key}`)}</td>
    </tr>`
  }

  // Keys are lowercase (risk/actions/uses.js usesKey): a key as GitHub cases its
  // repository or owner where the app or a scan knows it, e.g. `PreventiveMeasures/setup@v1`.
  _casing() {
    return this._derived('casing', () => {
      const names = [...this._choices?.repos ?? [], ...this._repos.values()].map(({ fullName }) => fullName).filter(name => typeof name === 'string' && name.includes('/'))
      const repos = new Map(names.map(name => [name.toLowerCase(), name]))
      const owners = new Map(names.map(name => name.split('/')[0]).map(owner => [owner.toLowerCase(), owner]))
      return key => {
        const [, owner, repo, rest] = /^([^/@\s]+)\/([^/@\s]+)(.*)$/su.exec(key) ?? []
        if (!owner) return key
        const known = repos.get(`${owner}/${repo}`.toLowerCase())
        return known ? `${known}${rest}` : owners.has(owner.toLowerCase()) ? `${owners.get(owner.toLowerCase())}/${repo}${rest}` : key
      }
    }, true)
  }

  // A file's line, linked on GitHub at the commit read, or a reference naming it.
  _actionUsedIn(usedIn, owner, key) {
    const links = new Map()
    const used = usedIn.map(({ repo, path, line, via }) => {
      if (via) {
        const named = this._casing()(via)
        links.set(`via ${named}`, { via: named })
        return `via ${named}`
      }
      const { fullName = String(repo), commit } = this._repos.get(repo) ?? {}
      const text = `${fullName}/${path}:${line}`
      if (commit) links.set(text, { href: `${githubHref(fullName, commit, path)}${line ? `#L${line}` : ''}` })
      return text
    })
    return usedInCell(used, links, undefined, 'places', null, owner, this._folds, key)
  }

  // An npm package's advisory, or an action's, as the Actions tab names one:
  // its repository on GitHub, each commit it runs with its tags kept on one
  // line, and the workflows' lines using it. `proofs` (proofsOf): what reports tell of it by place.
  // Its lockfiles each open the part of what depends on its versions there `kind` draws (chainsOnly).
  // `muted`: crossed out wholly; `open`: those of its places crossed out left out.
  _advisoryRow(row, links, owner = null, proofs = null, kind = 'all', reach = null, { muted = false, open = false, dos = null } = {}) {
    const action = row.kind === 'action', versions = [...row.versions]
    const chains = used => {
      const versionsIn = [...row.versionsIn?.get(used) ?? row.versions]
      return [row.name, versionsIn, chainsOnly(kind, reach, used, row.name, versionsIn)]
    }
    const severity = row.malware ? 'critical' : row.severity
    // Its title's tooltip its id's, wholly (advisoryTooltip).
    const advisory = { ...row, severity, versions, ranges: [...row.ranges], source: row.dependabot ? 'dependabot' : row.source }, tooltip = advisoryTooltip(advisory)
    return html`<tr class=${muted ? 'is-muted' : nothing}>
      <td>${action ? html`<span class="risk-package">${icon(GITHUB_ICON_SVG)}<a class="risk-name mono" href=${`https://github.com/${row.name}`} target="_blank"
        rel="noopener noreferrer">${row.name}</a></span>`
        : isOther(row) ? otherPackageCell(row, versions)
        : packageCell({ ...row, source: 'registry' }, null, managedRoutePath({ view: 'npm', packageName: row.name, packageSpec: versions[0] }), ADVISORY_DEV_SAID)}</td>
      <td class="mono risk-versions">${action ? versions.map((pin, at) => html`${at === 0 ? '' : ', '}<span class="risk-pin">${pin}</span>`) : versions.join(', ')}</td>
      <td>${row.malware ? html`<span class="risk-chip risk-critical">Malware</span>`
        : severity ? html`<span class=${`risk-chip risk-${severity}`}>${severityLabel(severity)}</span>` : nothing}${dos?.dosOnly
        ? html`<span class="risk-dos" data-tooltip=${DOS_BY[dos.by]}>DoS</span>` : nothing}</td>
      <td class="mono">${advisoryId(advisory)}</td>
      <td><span class="risk-clip" data-tooltip=${tooltip.text} .tooltipContent=${tooltip.tip}>${row.title ?? ''}</span></td>
      <td>${action ? this._actionUsedIn(row.usedIn, owner, `advisory\0${row.id}\0${row.name}`)
        : usedInCell(open ? [...row.usedIn].filter(used => crossedWhy(row.alerts?.get(used), proofs?.(used)).length === 0) : row.usedIn,
          links, row.alerts, isOther(row) ? 'configs' : 'lockfiles', chains, owner, this._folds, `advisory\0${advisoryKey(row)}`, proofs)}</td>
    </tr>`
  }

  // Notes told above a table, Stasis's builds and Dependabot's alerts, on
  // one line, each as it wraps; nothing where none are.
  _notes(...notes) {
    const told = notes.filter(note => note !== nothing)
    return told.length === 0 ? nothing : html`<div class="risk-notes">${told}</div>`
  }

  // How many alerts (open, dismissed) of how many repositories, and whose
  // couldn't be had, why in its tooltip alone, short as the line is that it
  // shares with Stasis's (_notes); nothing where none told any.
  _dependabotStatus() {
    const repos = [...this._repos.values()].filter(repo => repo.dependabot)
    if (repos.length === 0) return nothing
    const had = repos.filter(repo => repo.dependabot.alerts)
    const failed = repos.filter(repo => repo.dependabot.error)
    // How many open, and dismissed where any are, of `alerts`.
    const said = alerts => {
      const dismissed = alerts.filter(alert => alert.dismissed).length, open = alerts.length - dismissed
      return dismissed === 0 ? plural(open, 'open alert')
        : `${formatCount.format(open)} open and ${formatCount.format(dismissed)} dismissed ${alerts.length === 1 ? 'alert' : 'alerts'}`
    }
    const why = failed.map(({ fullName, dependabot: { error, detail } }) => ({ repo: fullName, why: errorText(error), detail }))
    return html`<p class="risk-dependabot" role="status">${icon(DEPENDABOT_ICON_SVG)}<span>Dependabot</span>
      ${had.length > 0 ? html`<span data-tooltip=${had.map(repo => `${repo.fullName}: ${said(repo.dependabot.alerts)}`).join('\n')}>${said(had.flatMap(repo => repo.dependabot.alerts))} of ${plural(had.length, 'repository', 'repositories')}</span>` : nothing}
      ${failed.length > 0 ? html`<span class="risk-dependabot-failed" data-tooltip=${failedText('Dependabot alerts unavailable', why)}
        .tooltipContent=${failedTip('Dependabot alerts unavailable', why)}>${had.length > 0 ? 'unavailable for ' : 'alerts unavailable for '}${failed.length === 1 ? failed[0].fullName : plural(failed.length, 'repository', 'repositories')}</span>` : nothing}
    </p>`
  }
}
customElements.define('managed-admin-repo-risk', ManagedAdminRepositoryRisk)
