import { html, nothing } from 'lit'
import { classMap } from 'lit/directives/class-map.js'
import { keyed } from 'lit/directives/keyed.js'
import { formatBytes } from '../scan/metrics.js'
import { managedBundleEntry } from './managed-bundle-navigation.js'
import { managedListedReports, managedReportBundle, managedTeamFindings, managedTeamRepositories, managedTeamTabShown } from './managed-sidebar.js'
import { canReadRepositoryCode, canScanTeamRisk } from '../../common/managed/roles.ts'
import { BUNDLE_ICON_SVG, COMMIT_ICON_SVG, DEPENDENCIES_ICON_SVG, FINDINGS_ICON_SVG, REPORT_ICON_SVG, REPO_ICON_SVG, RISK_ICON_SVG,
  TAG_ICON_SVG } from './icons.js'
import { FILE_ICONS, PRODUCER_LABELS, displayName, reportGroup } from './file-display.js'
import { bundleCommitHash } from '../../common/bundle-commit.js'
import { appMarkup } from './markup.js'
import { installPageTooltips } from './tooltip.js'
import { withCompare } from './compare-load.js'
import { listDate } from './format.js'
import './repository-last-commit.js'
import './repository-stasis.js'
import { GITHUB_ICON } from './lit-icons.js'

// Resolve from the current catalog, so counts and rows share exactly one scope.
export function workspaceContent(state, workspaces, reportKind = () => null) {
  if (!state.currentWorkspace) return null
  if (state.currentManagedTeam) {
    const team = state.managedTeams.find(t => t.id === state.currentManagedTeam)
    if (!team) return null
    const reports = managedListedReports(team).filter(report => report.analyzer !== 'links').map(report => ({ ...report, managedId: report.id, name: report.filename,
      group: reportGroup(report.filename, report.analyzer), bundle: managedReportBundle(team, report), hidden: report.visible === false, available: true }))
    const bundles = (team.bundles ?? []).map(bundle => ({
      ...managedBundleEntry(bundle), hidden: bundle.visible === false, available: true,
    }))
    const session = state.managedSession
    // `risk` keys the scan by session and role, so another one scans afresh.
    return { id: team.id, scope: 'team', title: `Team: ${team.name}`, findings: managedTeamFindings(team.app), reports, bundles,
      repositories: teamRepositories(team, reports, bundles, canReadRepositoryCode(session)), dependencyReview: managedTeamTabShown(team, session, 'dependencies'),
      risk: managedTeamTabShown(team, session, 'risk') ? JSON.stringify([team.id, session.id, session.role]) : null, riskView: state.riskView,
      pullReview: state.teamDependenciesReview ?? null, session }
  }
  const workspace = workspaces.find(w => w.id === state.currentWorkspace)
  if (!workspace) return null
  const entries = new Map(state.bundles.map(bundle => [bundle.integrity, bundle]))
  const files = new Set(state.storedFiles ?? [])
  return { id: workspace.id, scope: 'workspace', title: `Workspace: ${workspace.name}`,
    reports: [...new Set(workspace.reports ?? [])].filter(name => reportKind(name) !== 'links')
      .map(name => ({ name, group: reportGroup(name, reportKind(name)), available: files.has(name) })),
    bundles: [...new Set(workspace.bundles ?? [])].map(integrity => {
      const entry = entries.get(integrity)
      return entry ? { ...entry, available: true } : { integrity, name: `${integrity.slice(0, 24)}…`, available: false }
    }),
  }
}

// A team's repositories, with how many of its `reports` and `bundles` are in
// each, `available` where the reader may open their code.
function teamRepositories(team, reports, bundles, browsable) {
  const repositories = managedTeamRepositories(team).map(repository => ({ ...repository, reports: 0, bundles: 0, available: browsable }))
  const named = new Map(repositories.map(repository => [repository.name, repository]))
  const byId = new Map(repositories.map(repository => [repository.repoId, repository]))
  for (const report of reports) if (named.has(report.repoFullName)) named.get(report.repoFullName).reports++
  for (const bundle of bundles) if (byId.has(bundle.repoId)) byId.get(bundle.repoId).bundles++
  return repositories
}

// A team's tabs; Dependencies and Risk only where managedTeamTabShown says.
// Files is the Findings tab's too.
const TEAM_TABS = [['findings', 'Findings', FINDINGS_ICON_SVG], ['reports', 'Reports', REPORT_ICON_SVG], ['bundles', 'Bundles', BUNDLE_ICON_SVG],
  ['repositories', 'Repositories', REPO_ICON_SVG], ['dependencies', 'Dependencies', DEPENDENCIES_ICON_SVG], ['risk', 'Risk', RISK_ICON_SVG]]
const teamTabShown = (kind, context) => kind === 'dependencies' ? context.dependencyReview : kind === 'risk' ? context.risk != null : true
const teamTab = view => view === 'findings' || view === 'files' ? 'findings' : view.slice(10)

// A team's header: its title, `statusBar` and tabs with their counts. A
// bundle's slide header, so it shares the native titlebar as they do.
export function teamHeaderTemplate(context, view, { findings = context.findings, statusBar = nothing } = {}) {
  const shown = teamTab(view)
  const counts = { findings, reports: context.reports.length, bundles: context.bundles.length, repositories: context.repositories.length }
  return html`<bundle-slide-header class="bundles-slide-header team-slide-header"><header class="bundles-slide-bar team-slide-bar">
    <h1 class="team-slide-name" data-tooltip-truncated data-tooltip=${context.title}>${context.title}</h1>
    ${statusBar}
    <div class="bundles-slide-tabs" role="tablist" aria-label="Team">${TEAM_TABS.filter(([kind]) => teamTabShown(kind, context))
      .map(([kind, label, icon]) => html`<button type="button"
      class=${classMap({ 'bundles-tab': true, 'team-slide-tab': true, active: shown === kind })} role="tab" aria-selected=${String(shown === kind)}
      data-action=${`workspace-${kind}`}>${appMarkup(icon)}${label}${counts[kind] == null ? nothing : html`<span class="n">${counts[kind].toLocaleString()}</span>`}</button>`)}</div>
  </header></bundle-slide-header>`
}

// Report triage loading (render.js renderTriageLoading), under a team's header.
export function triageLoadingTemplate(context) {
  return html`${context?.scope === 'team' ? teamHeaderTemplate(context, 'findings') : nothing}<p class="triage-loading" role="status">Loading report triage…</p>`
}

export function workspaceTitleTemplate(context, view) {
  return view === 'findings' ? context.title
    : html`<button type="button" class="workspace-title-link" data-action="workspace-findings">${context.title}</button>`
}

// The header's view toggles: a workspace's reports / bundles, a report's Files.
const toggleButton = (action, active, label) =>
  html`<button type="button" class=${`files-toggle-btn${active ? ' active' : ''}`} data-action=${action} aria-pressed=${String(active)}>${label}</button>`

export function workspaceContentButton(context, kind, view) {
  if (!context) return nothing
  const count = context[kind].length
  if (kind === 'bundles' && count === 0) return nothing
  return toggleButton(`workspace-${kind}`, view === `workspace-${kind}`, `${count} ${count === 1 ? kind.slice(0, -1) : kind}`)
}

export function filesButtonTemplate(count, view) {
  return count > 1 ? toggleButton('toggle-files', view === 'files', `${count} files`) : nothing
}

// A team's repository row, opening its code where the reader may browse it,
// with its paths under its name and, for a reader who may read it, its last
// commit in a column of its own (report.css).
function repositoryRowTemplate(item) {
  const stats = [item.reports ? `${item.reports.toLocaleString()} report${item.reports === 1 ? '' : 's'}` : null,
    item.bundles ? `${item.bundles.toLocaleString()} bundle${item.bundles === 1 ? '' : 's'}` : null].filter(Boolean).join(' · ')
  const content = html`<span class="workspace-content-icon">${appMarkup(REPO_ICON_SVG)}</span>
    <span class="workspace-content-label"><span class="workspace-content-name">${item.name}${item.available
      ? html`<repository-stasis .repoId=${item.repoId} .paths=${item.paths} .told=${item.toldStasis}></repository-stasis>` : nothing}</span>
      ${item.paths.length > 0 ? html`<span class="workspace-content-repo">${item.paths.join(', ')}</span>` : nothing}
    </span>
    ${item.available ? html`<repository-last-commit .repoId=${item.repoId} .paths=${item.paths} .told=${item.told} .toldWeeks=${item.toldWeeks}></repository-last-commit>` : nothing}
    <span class="workspace-content-stats">${stats}</span>
    ${item.available ? html`<span class="workspace-content-arrow" aria-hidden="true">→</span>` : nothing}`
  return html`<li>${item.available ? html`<button type="button" class="workspace-content-row" data-workspace-repository=${item.repoId}
    data-repository-name=${item.name} data-repository-path=${item.codePath}>${content}</button>`
    : html`<div class="workspace-content-row">${content}</div>`}</li>`
}

const BUNDLE_KINDS = { stasis: 'Stasis', sourcemap: 'Sourcemap' }
const STASIS_MARK = html`<img src="./stasis.svg" alt="">`

// A bundle's commit, where known: its short hash, first tag and date.
function commitTemplate(bundle) {
  const hash = bundleCommitHash(bundle?.commitInfo?.sha ?? bundle?.summary?.commit)
  if (!hash) return nothing
  const [tag] = bundle.commitInfo?.tags ?? [], time = bundle.commitInfo?.details?.committedAt ?? bundle.commitInfo?.details?.authoredAt
  return html`<span class="workspace-content-commit">${appMarkup(COMMIT_ICON_SVG)}<code>${hash.slice(0, 7)}</code></span>${
    tag ? html`<span class="workspace-content-tag">${appMarkup(TAG_ICON_SVG)}<span>${tag}</span></span>` : nothing}${
    time == null ? nothing : html`<span class="workspace-content-date">${listDate(time)}</span>`}`
}

// A bundle's name, its Stasis archive's suffix muted, so what it is of reads first.
const STASIS_SUFFIX = /\.stasis\.(?:code\.br|tgz)$/u
function bundleNameTemplate(name) {
  const suffix = STASIS_SUFFIX.exec(name)?.[0]
  return suffix ? html`${name.slice(0, -suffix.length)}<span class="workspace-content-suffix">${suffix}</span>` : name
}

const counted = (n, noun, nouns = `${noun}s`) => Number.isFinite(n) ? `${n.toLocaleString()} ${n === 1 ? noun : nouns}` : nothing

// A report's or a bundle's row, in its list's columns (report.css): each cell
// rendered whether known or not, so the rest stay in their columns.
function contentRowTemplate(kind, item) {
  const report = kind === 'reports'
  const repo = item.repoFullName ? `${item.repoFullName}${item.repoDirectory ? `/${item.repoDirectory}` : ''}` : null
  const commit = commitTemplate(report ? item.bundle : item)
  return html`<li class=${item.hidden ? 'workspace-content-hidden' : ''}>
    <button type="button" class="workspace-content-row"
      data-workspace-report=${report ? item.managedId ?? item.name : nothing}
      data-workspace-bundle=${report ? nothing : item.managedId ?? item.integrity} ?disabled=${!item.available}>
      <span class="workspace-content-icon">${report ? appMarkup(FILE_ICONS[item.group] ?? FILE_ICONS.default)
        : item.kind === 'stasis' ? STASIS_MARK : appMarkup(BUNDLE_ICON_SVG)}${BUNDLE_KINDS[item.kind] && !report
        ? html`<span class="sr-only">${BUNDLE_KINDS[item.kind]}</span>` : nothing}</span>
      <span class="workspace-content-label">
        <span class="workspace-content-name">${report ? displayName(item.name) : bundleNameTemplate(item.name)}${item.hidden
          ? html` <span class="workspace-content-visibility">Hidden</span>` : nothing}</span>
        ${repo || commit !== nothing ? html`<span class="workspace-content-meta">${repo
          ? html`<span class="workspace-content-repo">${GITHUB_ICON}<span>${repo}</span></span>` : nothing}${commit}</span>` : nothing}
      </span>
      ${item.available ? report ? html`<span class="workspace-content-findings">${counted(item.findings, 'finding')}</span>
          <span class="workspace-content-producer">${PRODUCER_LABELS[item.group] ?? nothing}</span>`
        : html`<span class="workspace-content-size">${Number.isFinite(item.size) ? formatBytes(item.size) : nothing}</span>
          <span class="workspace-content-counts"><span>${counted(item.summary?.files, 'file')}</span><span>${
            Number.isFinite(item.summary?.lines) ? `${item.summary.lines.toLocaleString()} LoC` : nothing}</span></span>`
        : html`<span class="workspace-content-stats">Not available locally</span>`}
      <span class="workspace-content-arrow" aria-hidden="true">${item.available ? '→' : nothing}</span>
    </button>
  </li>`
}

export function renderWorkspaceContent(context, kind) {
  if (!context) return html`<p class="workspace-content-empty">This workspace is no longer available.</p>`
  const view = `workspace-${kind}`
  if (kind === 'dependencies' && context.scope === 'team') {
    const pull = context.pullReview, session = context.session
    return html`<section class="workspace-content-view">${teamHeaderTemplate(context, view)}
      ${context.dependencyReview ? pull ? keyed(JSON.stringify([context.id, pull.repoId, pull.number, session?.id, session?.role]), withCompare(() => html`<pull-dependency-review
          .team=${context.id} .repositories=${context.repositories} .pull=${pull} .session=${session}></pull-dependency-review>`))
        : html`<team-dependencies .repositories=${context.repositories} .team=${context.id}></team-dependencies>`
        : html`<p class="workspace-content-empty">You review no dependencies in this team.</p>`}</section>`
  }
  // Manage's Risk for the team (repository-risk.js), its tooltips wired here,
  // which the page's own bundle can't (repository-risk.js installTooltips).
  if (kind === 'risk' && context.scope === 'team') {
    return html`<section class="workspace-content-view">${teamHeaderTemplate(context, view)}
      ${context.risk == null ? html`<p class="workspace-content-empty">${canScanTeamRisk(context.session)
        ? 'This team has no repositories to scan.' : 'Only the team’s managers and admins scan its risk.'}</p>`
        : keyed(context.risk, html`<managed-admin-repo-risk class="team-risk" .team=${context.id} .riskView=${context.riskView}
          .installTooltips=${installPageTooltips}></managed-admin-repo-risk>`)}</section>`
  }
  const items = context[kind] ?? []
  return html`<section class="workspace-content-view">
    ${context.scope === 'team' ? teamHeaderTemplate(context, view) : html`<header class="page-head"><div class="page-title">
      <h1>${workspaceTitleTemplate(context, view)}${workspaceContentButton(context, 'reports', view)}${workspaceContentButton(context, 'bundles', view)}</h1>
    </div></header>`}
    ${items.length > 0 ? html`<ul class=${`workspace-content-list is-${kind}`}>
      ${kind === 'repositories' ? items.map(repositoryRowTemplate) : items.map(item => contentRowTemplate(kind, item))}
    </ul>` : html`<p class="workspace-content-empty">No ${kind} in this ${context.scope}.</p>`}
  </section>`
}
