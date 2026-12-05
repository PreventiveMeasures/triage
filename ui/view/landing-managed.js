import { html, nothing, render } from 'lit'
import { repeat } from 'lit/directives/repeat.js'
import { appMarkup } from './markup.js'
import { BUNDLE_ICON_SVG, DEPENDENCIES_ICON_SVG, GITHUB_ICON_SVG, ISSUE_CLOSED_ICON_SVG, ISSUE_OPEN_ICON_SVG, MANAGE_ICON_SVG, MERGED_ICON_SVG, NPM_ICON_SVG, PULL_ICON_SVG, REPORT_ICON_SVG, REPO_ICON_SVG, RISK_ICON_SVG, SCAN_ICON_SVG, WORKSPACE_ICON_SVG } from './icons.js'
import { getPublicShare, publicSharePath } from '../../client/managed/public-share.js'
import { managedRouteForIds, managedRoutePath } from '../../common/managed/routes.js'
import { canReadRepositoryCode } from '../../common/managed/roles.ts'
import { managedTeamCounts, managedTeamFindings, managedTeamRepositories, managedTeamTabShown, sortManagedTeams } from './managed-sidebar.js'
import { teamIcon } from './team-icon.js'

let pendingLanding = null

// A card's link to `href`, whose route a plain click opens in place
// (ingest.js), `repo` naming its repository for its header while it opens;
// where the catalog can't name its URL, the same content, no link.
const cardLink = (className, href, content, repo = nothing) => href
  ? html`<a class=${className} href=${href} draggable="false" data-team-card-link data-repository-name=${repo}>${content}</a>`
  : html`<span class=${className}>${content}</span>`

const countPill = count => count == null ? nothing : html` <span class="n">${count.toLocaleString()}</span>`

// What a team's progress (fetchTeamProgress) counts, or all teams': its
// findings by their triage, each by its color (toolbar.css triage-state-*),
// and the issues and pull requests linked to them, each by its icon and its
// color as GitHub marks it: open green, closed and merged purple.
const TRIAGE_COUNTS = [
  { state: 'inprogress', label: 'In progress', count: progress => progress.inprogress },
  { state: 'fixed', label: 'Fixed', count: progress => progress.fixed },
]
const GITHUB_COUNTS = [
  { tone: 'open', icon: ISSUE_OPEN_ICON_SVG, label: 'Open issues', one: 'open issue', count: progress => progress.issues.open },
  { tone: 'done', icon: ISSUE_CLOSED_ICON_SVG, label: 'Closed issues', one: 'closed issue', count: progress => progress.issues.closed },
  { tone: 'open', icon: PULL_ICON_SVG, label: 'Open pull requests', one: 'open pull request', count: progress => progress.pulls.open },
  { tone: 'done', icon: MERGED_ICON_SVG, label: 'Merged pull requests', one: 'merged pull request', count: progress => progress.pulls.merged },
]
const numberOf = count => count.toLocaleString()
// `count` of a GitHub item, in words: "1 open issue", "2 open issues".
const phrase = (item, count) => `${numberOf(count)} ${item.one}${count === 1 ? '' : 's'}`

// A team's progress, a line of its Findings button, of the counts it has any
// of: its findings In progress and Fixed by their names, then its issues and
// pull requests by their icons, each named to a screen reader and in its
// tooltip; none where it counts nothing.
function teamProgressTemplate(progress) {
  if (!progress) return nothing
  const triage = TRIAGE_COUNTS.filter(item => item.count(progress) > 0)
  const github = GITHUB_COUNTS.filter(item => item.count(progress) > 0)
  if (triage.length + github.length === 0) return nothing
  return html`<span class="managed-team-progress">
    ${triage.length > 0 ? html`<span class="managed-progress-set">${triage.map(item => html`<span class="managed-progress-item" data-triage=${item.state}><i></i><b>${numberOf(item.count(progress))}</b> ${item.label.toLowerCase()}</span>`)}</span>` : nothing}
    ${github.length > 0 ? html`<span class="managed-progress-set">${github.map(item => {
      const label = phrase(item, item.count(progress))
      return html`<span class="managed-progress-item" data-tone=${item.tone} data-tooltip=${label}>${appMarkup(item.icon)}<b aria-hidden="true">${numberOf(item.count(progress))}</b><span class="sr-only">${label}</span></span>`
    })}</span>` : nothing}
  </span>`
}

// All teams' progress, figures set in the landing's heading, not buttons:
// each count by its name, its dot or icon beside it, every finding and item
// once however many teams share it; findings, issues and pull requests apart.
function progressTotalsTemplate(total) {
  if (!total) return nothing
  const figure = (label, mark, count) => html`<div class="managed-progress-figure"><dt>${mark}<span>${label}</span></dt><dd>${numberOf(count)}</dd></div>`
  return html`<div class="managed-progress-totals" role="group" aria-label="Across your teams">
    <dl class="managed-progress-group">${TRIAGE_COUNTS.map(item => figure(item.label, html`<i data-triage=${item.state}></i>`, item.count(total)))}</dl>
    <dl class="managed-progress-group">${GITHUB_COUNTS.slice(0, 2).map(item => figure(item.label, html`<span data-tone=${item.tone}>${appMarkup(item.icon)}</span>`, item.count(total)))}</dl>
    <dl class="managed-progress-group">${GITHUB_COUNTS.slice(2).map(item => figure(item.label, html`<span data-tone=${item.tone}>${appMarkup(item.icon)}</span>`, item.count(total)))}</dl>
  </div>`
}

const CHEVRON = html`<svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.75" aria-hidden="true"><path d="m6 4 4 4-4 4"/></svg>`

// A team's page, by its URL, where the catalog's slugs name it; a public
// link's token kept in its fragment, as navigation keeps it.
function teamPageHref(team, teams, page) {
  const path = managedRoutePath(managedRouteForIds(page === 'findings' ? { view: 'findings', teamId: team.id, reportId: null }
    : { view: `workspace-${page}`, teamId: team.id }, teams))
  return path ? publicSharePath(path) : null
}

// The line under a card's team name, a link: the one repository the team
// covers, by name beside GitHub's mark, to its code where the reader may read
// it, as its Repositories tab opens it; several, by how many beside a
// repository's mark, to that tab, as is one whose code the reader may not read.
function teamRepositoriesTemplate(team, teams, session) {
  const repositories = managedTeamRepositories(team)
  if (repositories.length === 0) return nothing
  const only = repositories.length === 1 ? repositories[0] : null
  const content = html`${appMarkup(only ? GITHUB_ICON_SVG : REPO_ICON_SVG)}<span>${only ? only.name : `${repositories.length.toLocaleString()} repositories`}</span>`
  const code = only && canReadRepositoryCode(session) ? managedRoutePath({ view: 'repository-code', repoId: only.repoId, commit: null, path: only.codePath }) : null
  return code ? cardLink('managed-team-repositories', code, content, only.name) : cardLink('managed-team-repositories', teamPageHref(team, teams, 'repositories'), content)
}

// A card's other links, each a tab of its team's page where its header shows
// it (managedTeamTabShown): its lists, Reports and Bundles, counting theirs,
// where it has any; and its tools, Dependencies and Risk.
function teamLinks(team, session) {
  const { reports, bundles } = managedTeamCounts(team)
  return {
    lists: [{ page: 'reports', label: 'Reports', count: reports, icon: REPORT_ICON_SVG }, { page: 'bundles', label: 'Bundles', count: bundles, icon: BUNDLE_ICON_SVG }]
      .filter(link => link.count > 0),
    tools: [{ page: 'dependencies', label: 'Dependencies', icon: DEPENDENCIES_ICON_SVG }, { page: 'risk', label: 'Risk', icon: RISK_ICON_SVG }]
      .filter(link => managedTeamTabShown(team, session, link.page)),
  }
}

// A team's card: its name, over the repositories it covers; its lists and
// its tools, each a column of the two where it has both; then its main
// button, its findings, counted where its catalog counts them, over its
// progress where it was read, opened from anywhere on the card but its
// other links.
function teamCardTemplate(team, teams, session, progress) {
  const { lists, tools } = teamLinks(team, session)
  const stack = links => links.length > 0 ? html`<div class="managed-team-stack">${links.map(link => cardLink('managed-team-link',
    teamPageHref(team, teams, link.page), html`${appMarkup(link.icon)}<span>${link.label}</span>${countPill(link.count)}`))}</div>` : nothing
  return html`<div class="managed-team-card" role="group" aria-label=${team.name}>
    <span class="managed-team-icon" aria-hidden="true">${teamIcon(team, appMarkup(WORKSPACE_ICON_SVG))}</span>
    <div class="managed-team-copy">
      <strong class="managed-team-name">${team.name}</strong>
      ${teamRepositoriesTemplate(team, teams, session)}
    </div>
    ${lists.length + tools.length > 0 ? html`<div class="managed-team-links">${stack(lists)}${stack(tools)}</div>` : nothing}
    ${cardLink('managed-team-findings', teamPageHref(team, teams, 'findings'), html`<span>Findings</span>${countPill(managedTeamFindings(team.app))}${teamProgressTemplate(progress)}${CHEVRON}`)}
  </div>`
}

export function updateManagedLanding(options) {
  const { serverMode, session, sessionPending = false, teamsPending = false, teams = [], progress = null, alternateMode = 'local', onSwitchMode } = options
  const landing = document.querySelector('#drop-zone')
  const slot = landing?.querySelector('.managed-landing')
  if (!slot) return
  const managed = serverMode === 'managed'
  // Session and initial team loading share one deadline, so quick responses
  // paint neither a login prompt nor an empty team landing in between.
  const waiting = managed && (session ? session.role !== 'none' && teamsPending : sessionPending)
  if (!waiting) {
    clearTimeout(pendingLanding?.timer)
    pendingLanding = null
  } else if (pendingLanding) pendingLanding.options = options
  else {
    pendingLanding = { options, elapsed: false, timer: setTimeout(() => {
      pendingLanding.elapsed = true
      updateManagedLanding(pendingLanding.options)
    }, 1000) }
  }
  const deferLanding = waiting && !pendingLanding.elapsed
  landing.dataset.serverMode = managed ? 'managed' : 'local'
  landing.setAttribute('aria-label', managed ? deferLanding ? session ? 'Loading teams' : 'Loading session' : session?.role === 'none' ? 'No workspace access' : session ? 'Team findings' : 'Log in' : 'Drop reports here')
  const localCopy = landing.querySelector('.drop-local-copy')
  if (localCopy) localCopy.textContent = serverMode === 'local' ? 'Review locally in your browser.' : 'Review locally in your browser. Sync across devices when you need it.'
  if (!managed || deferLanding) { render(nothing, slot); return }
  const canManage = session?.role === 'admin' || session?.role === 'manage'
  const nonemptyTeams = sortManagedTeams(teams).filter(team => Object.values(managedTeamCounts(team)).some(Boolean))
  render(session == null && getPublicShare() ? html`<section class="managed-login"><h1>Public link unavailable</h1><p>This link is invalid, has been revoked, or public sharing is disabled.</p></section>`
  : session == null ? html`
    <section class="managed-login">
      <button type="button" class="managed-login-button" data-managed-login>
        <svg viewBox="0 0 16 16" width="20" height="20" fill="currentColor" aria-hidden="true"><path d="M8 0C3.58 0 0 3.58 0 8c0 3.54 2.29 6.53 5.47 7.59.4.07.55-.17.55-.38 0-.19-.01-.82-.01-1.49-2.01.37-2.53-.49-2.69-.94-.09-.23-.48-.94-.82-1.13-.28-.15-.68-.52-.01-.53.63-.01 1.08.58 1.23.82.72 1.21 1.87.87 2.33.66.07-.52.28-.87.51-1.07-1.78-.2-3.64-.89-3.64-3.95 0-.87.31-1.59.82-2.15-.08-.2-.36-1.02.08-2.12 0 0 .67-.21 2.2.82.64-.18 1.32-.27 2-.27.68 0 1.36.09 2 .27 1.53-1.04 2.2-.82 2.2-.82.44 1.1.16 1.92.08 2.12.51.56.82 1.27.82 2.15 0 3.07-1.87 3.75-3.65 3.95.29.25.54.73.54 1.48 0 1.07-.01 1.93-.01 2.2 0 .21.15.46.55.38A8.013 8.013 0 0 0 16 8c0-4.42-3.58-8-8-8z"/></svg>
        <span>Continue with GitHub</span>
      </button>
      <div class="managed-login-alternative">
        <span>or continue to</span>
        <button type="button" @click=${onSwitchMode}>${alternateMode} mode</button>
      </div>
    </section>
  ` : session.role === 'none' ? html`
    <section class="managed-login" aria-labelledby="managed-no-access-title">
      <h1 id="managed-no-access-title">No workspace access</h1>
      <p>Ask an administrator to grant access to this workspace.</p>
    </section>
  ` : html`
    <div class="managed-landing-hero">
      <p class="drop-eyebrow">Your security workspace</p>
      <h1>Your team's findings, in focus.</h1>
      <p class="drop-prompt-intro">${nonemptyTeams.length > 0
        ? 'Review the security findings shared with your account and turn them into clear next steps.'
        : 'Reports shared with your teams will appear here.'}</p>
      ${nonemptyTeams.length > 0 ? progressTotalsTemplate(progress?.total) : nothing}
    </div>
    ${nonemptyTeams.length > 0 ? html`
      <nav class="managed-team-list" aria-label="Teams">
        ${repeat(nonemptyTeams, (team) => team.id, (team) => teamCardTemplate(team, teams, session, progress?.teams.get(team.id)))}
      </nav>
    ` : html`<p class="managed-landing-empty">No team reports are available yet.</p>`}
    <nav class="managed-content-links" aria-label="Content and activity">
      ${[
        ...canManage ? [
          ['manage-bundles', 'Bundles', BUNDLE_ICON_SVG],
          ['manage-scans', 'Scans', SCAN_ICON_SVG],
          ['manage-reports', 'Reports', REPORT_ICON_SVG],
        ] : [],
        // The npm viewer is open to every role; what it can open is not.
        ['npm', 'npm packages', NPM_ICON_SVG],
      ].map(([view, label, icon]) => html`
        <button type="button" class="managed-content-card" data-managed-page=${view}>
          <span class="managed-content-icon" aria-hidden="true">${appMarkup(icon)}</span>
          <span>${label}</span>
        </button>
      `)}
    </nav>
    ${canManage ? html`
      <div class="managed-landing-actions">
        <button type="button" class="managed-manage-button" data-managed-page="manage"><span aria-hidden="true">${appMarkup(MANAGE_ICON_SVG)}</span><span>Manage</span></button>
      </div>
    ` : nothing}
  `, slot)
}
