import assert from 'node:assert/strict'
import { beforeEach, mock, test } from 'node:test'
import { html, nothing } from 'lit'
import { templateText as renderText } from './_lit.js'

mock.module('lit', { namedExports: { html, nothing, render: (value, slot) => { slot.value = value } } })
mock.module('lit/directives/repeat.js', { namedExports: { repeat: (items, _key, template) => items.map(template) } })
mock.module('lit/directives/unsafe-html.js', { namedExports: { unsafeHTML: value => value } })
mock.module('../client/index.js', { namedExports: {
  LINKS_KIND: 'links', getKind: name => name.endsWith('.links') ? 'links' : 'report', getWorkspaceAppMetadata: () => null,
} })
// The teams' progress the landing reads (managed-team-progress.js), as a test sets it.
let teamProgress = null
mock.module('../ui/view/managed-team-progress.js', { namedExports: { landingTeamProgress: () => teamProgress } })
const { updateManagedLanding } = await import('../ui/view/landing-managed.js')
const { renderLandingWorkspaces } = await import('../ui/view/landing-workspaces.js')
const { GITHUB_ICON_SVG, ISSUE_ICON_SVG, PULL_ICON_SVG, REPO_ICON_SVG } = await import('../ui/view/icons.js')

const managedSlot = {}, workspaceSlot = {}
const landing = {
  dataset: {}, classList: { contains: () => false }, setAttribute() {}, querySelector: selector => selector === '.managed-landing' ? managedSlot : null,
}
const pending = { serverMode: 'managed', session: null, sessionPending: true }
const session = { role: 'view' }
const loadingTeams = { ...pending, session, sessionPending: false, teamsPending: true }
const team = { id: 'active', name: 'Active team', reports: ['report'] }
const managedText = () => renderText(managedSlot.value)
// Each team card as it reads: its name, the line under it (GitHub's mark as
// `github`, a repository's as `repo`), its main button, and its other links,
// a column of them each, each `<label> <count>` or a page's name; each line,
// button and link after `→ <its URL>` where it links one.
const said = (text, href) => `${text}${href ? ` → ${href}` : ''}`
const counted = (label, count) => `${label}${count ? ` ${count}` : ''}`
// A progress kind's: its kind, by its icon where it has one, its meter's
// share, the done of the total shown, and the same in words, told to screen
// readers alone.
const progressIcons = { [ISSUE_ICON_SVG]: 'issue', [PULL_ICON_SVG]: 'pull' }
const iconOf = svg => svg ? ` ${progressIcons[svg]}` : ''
const meterPattern = String.raw`<span class="managed-progress-meter" aria-hidden="true"\s+style=--done: ([^>]*)><\/span>`
const progressItem = new RegExp(String.raw`<span class="managed-progress-item" data-kind=(\w+)>(<svg[\s\S]*?<\/svg>)?${meterPattern}<b aria-hidden="true">([^<]*)<\/b><span class="sr-only">([^<]*)<\/span><\/span>`, 'gu')
const progressItems = markup => [...markup.matchAll(progressItem)]
  .map(([, kind, svg, done, shown, told]) => `${kind}:${iconOf(svg)} ${done} ${shown} (${told})`)
// A Findings button's: those before its line, after its name and count, and those on it.
const progressOf = card => {
  const [top, under = ''] = card.split('<span class="managed-team-progress">')
  return { top: progressItems(top), under: progressItems(under) }
}
const cards = () => managedText().split('<div class="managed-team-card"').slice(1).map(card => {
  const repositories = /<(?:a|span) class=managed-team-repositories(?: href=(\S+))?[^>]*>(<svg[\s\S]*?<\/svg>)<span>([^<]*)<\/span>/u.exec(card)
  const findings = /<(?:a|span) class=managed-team-findings(?: href=(\S+))?[^>]*><span>Findings<\/span>(?: <span class="n">([^<]*)<\/span>)?/u.exec(card)
  return { name: /<strong class="managed-team-name">([^<]*)<\/strong>/u.exec(card)[1],
    repositories: repositories && said(`${{ [GITHUB_ICON_SVG]: 'github', [REPO_ICON_SVG]: 'repo' }[repositories[2]]} ${repositories[3]}`, repositories[1]),
    findings: said(counted('Findings', findings[2]), findings[1]),
    stacks: card.split('<div class="managed-team-stack">').slice(1).map(stack => [...stack.split('</div>')[0]
      .matchAll(/<(?:a|span) class=managed-team-link(?: href=(\S+))?[^>]*><svg[\s\S]*?<\/svg><span>(\w+)<\/span>(?: <span class="n">([^<]*)<\/span>)?/gu)]
      .map(([, href, label, count]) => said(counted(label, count), href))),
    // Its progress, where its Findings button counts any: those right after
    // its name and count, and those on the line under them.
    ...card.includes('class="managed-progress-item"') && { progress: progressOf(card) } }
})
const cardOf = name => cards().find(card => card.name === name)

beforeEach(t => {
  teamProgress = null
  const previous = globalThis.document
  globalThis.document = { querySelector: selector => selector === '#drop-zone' ? landing : workspaceSlot }
  t.mock.timers.enable({ apis: ['setTimeout'] })
  updateManagedLanding({ serverMode: 'local' })
  t.after(() => {
    updateManagedLanding({ serverMode: 'local' })
    if (previous === undefined) delete globalThis.document
    else globalThis.document = previous
  })
})

test('a session loaded within one second never paints the login prompt', t => {
  updateManagedLanding(pending)
  assert.equal(managedText(), '')
  t.mock.timers.tick(999)
  assert.equal(managedText(), '')
  updateManagedLanding({ ...pending, session, sessionPending: false })
  assert.match(managedText(), /Your team's findings/u)
  t.mock.timers.tick(2000)
  assert.doesNotMatch(managedText(), /Continue with GitHub/u)
})

test('fast session and team responses paint the populated landing without an empty flash', t => {
  updateManagedLanding(pending)
  t.mock.timers.tick(400)
  updateManagedLanding(loadingTeams)
  assert.equal(managedText(), '')
  t.mock.timers.tick(599)
  assert.equal(managedText(), '')
  updateManagedLanding({ ...loadingTeams, teamsPending: false, teams: [team] })
  assert.match(managedText(), /Active team/u)
  assert.doesNotMatch(managedText(), /No team reports/u)
  t.mock.timers.tick(2000)
  assert.match(managedText(), /Active team/u)
})

test('slow teams share the session deadline instead of adding another second', t => {
  updateManagedLanding(pending)
  t.mock.timers.tick(750)
  updateManagedLanding(loadingTeams)
  t.mock.timers.tick(249)
  assert.equal(managedText(), '')
  t.mock.timers.tick(1)
  assert.match(managedText(), /Your team's findings/u)
  updateManagedLanding({ ...loadingTeams })
  assert.match(managedText(), /Your team's findings/u, 'repaints preserve the elapsed deadline')
  updateManagedLanding({ ...loadingTeams, teamsPending: false, teams: [team] })
  assert.match(managedText(), /Active team/u)
})

test('a confirmed empty team list is shown immediately', t => {
  updateManagedLanding(pending)
  t.mock.timers.tick(100)
  updateManagedLanding(loadingTeams)
  t.mock.timers.tick(100)
  updateManagedLanding({ ...loadingTeams, teamsPending: false })
  assert.match(managedText(), /No team reports are available yet/u)
})

test('an unresolved session shows login after one second, without resetting on repaint', t => {
  updateManagedLanding(pending)
  t.mock.timers.tick(750)
  updateManagedLanding({ ...pending, alternateMode: 'e2e' })
  t.mock.timers.tick(249)
  assert.equal(managedText(), '')
  t.mock.timers.tick(1)
  assert.match(managedText(), /Continue with GitHub/u)
  assert.match(managedText(), /e2e mode/u)
  updateManagedLanding(pending)
  assert.match(managedText(), /Continue with GitHub/u)
  updateManagedLanding(loadingTeams)
  assert.doesNotMatch(managedText(), /Continue with GitHub/u)
  assert.match(managedText(), /Your team's findings/u, 'slow session checks do not start a second grace period for teams')
})

test('a confirmed anonymous session offers login immediately', t => {
  updateManagedLanding(pending)
  t.mock.timers.tick(100)
  updateManagedLanding({ ...pending, sessionPending: false })
  assert.match(managedText(), /Continue with GitHub/u)
})

test('mode changes cancel the old timer and give a new session its own grace period', t => {
  updateManagedLanding(pending)
  t.mock.timers.tick(500)
  updateManagedLanding(loadingTeams)
  updateManagedLanding({ serverMode: 'local' })
  t.mock.timers.tick(500)
  assert.equal(managedText(), '')
  assert.equal(landing.dataset.serverMode, 'local')
  updateManagedLanding(pending)
  t.mock.timers.tick(999)
  assert.equal(managedText(), '')
  t.mock.timers.tick(1)
  assert.match(managedText(), /Continue with GitHub/u)
})

test('background checks preserve known sessions and no-access screens', () => {
  updateManagedLanding({ ...pending, session, teamsPending: false, teams: [team] })
  assert.match(managedText(), /Active team/u)
  updateManagedLanding({ ...loadingTeams, session: { role: 'none' } })
  assert.match(managedText(), /No workspace access/u)
  updateManagedLanding({ ...loadingTeams, session: null })
  assert.match(managedText(), /Continue with GitHub/u, 'anonymous users need not wait for teams')
})

test('managed landing omits empty teams and handles all-empty accounts', () => {
  const empty = { id: 'empty', name: 'Empty team', reports: [] }
  updateManagedLanding({ serverMode: 'managed', session, teams: [empty,
    { id: 'active', name: 'Active team', reports: ['report'] },
    { id: 'bundle', name: 'Bundle team', reports: [], bundles: ['bundle'] },
    { id: 'repository', name: 'Repository team', reports: [], repos: [{ repoId: 1, fullName: 'o/a', path: null }] },
    { id: 'links', name: 'Links team', reports: [{ id: 'links', analyzer: 'links' }] },
  ] })
  assert.match(managedText(), /Active team/u)
  assert.match(managedText(), /Bundle team/u)
  // A card has what it counts: a repository, but not a links document alone.
  assert.deepEqual(cardOf('Repository team'), { name: 'Repository team', repositories: 'github o/a → /repo/1', findings: 'Findings', stacks: [] })
  assert.doesNotMatch(managedText(), /Links team/u)
  assert.doesNotMatch(managedText(), /Empty team/u)
  updateManagedLanding({ serverMode: 'managed', session, teams: [empty] })
  assert.doesNotMatch(managedText(), /managed-team-list/u)
  assert.match(managedText(), /No team reports are available yet/u)
})

test('managed landing cards count the findings the server classified, and the reports and bundles a team has, its repositories under its name', () => {
  const repos = [{ repoId: 1, fullName: 'o/a', path: 'x' }, { repoId: 1, fullName: 'o/a', path: 'y' }, { repoId: 2, fullName: 'o/b', path: null }]
  updateManagedLanding({ serverMode: 'managed', session, teams: [
    { id: 'app', name: 'App team', reports: ['a', 'b'], bundles: ['b'], repos, app: { appMode: true, appFindings: 1234 } },
    { id: 'one', name: 'One finding', reports: ['a', { id: 'links', analyzer: 'links' }], repos: repos.slice(2), app: { appMode: true, appFindings: 1 } },
    { id: 'plain', name: 'Plain team', reports: ['a'], bundles: ['a', 'b'], app: { appMode: false, findings: 0 } },
    { id: 'unknown', name: 'Unknown team', reports: ['a', 'b', 'c'] },
    { id: 'bundles', name: 'Bundle team', reports: [], bundles: ['b'], repos },
  ] })
  assert.deepEqual(cards().map(({ name, repositories, findings, stacks }) => [name, repositories, findings, stacks]), [
    ['Unknown team', null, 'Findings', [['Reports 3']]],
    ['App team', 'repo 2 repositories', 'Findings 1,234', [['Reports 2', 'Bundles 1']]],
    ['One finding', 'github o/b → /repo/2', 'Findings 1', [['Reports 1']]],
    ['Plain team', null, 'Findings 0', [['Reports 1', 'Bundles 2']]],
    ['Bundle team', 'repo 2 repositories', 'Findings', [['Bundles 1']]],
  ], 'an unknown count shows none, nor does a links document count as a report')
})

test('managed landing links a team\'s one repository to its code, at the directory it is linked by, and counts several, linking its Repositories', () => {
  const repo = (repoId, fullName, path = null) => ({ repoId, fullName, path })
  const teams = [
    { id: 'paths', slug: 'paths', name: 'Paths', reports: ['a', 'b', 'c', 'd'], repos: [repo(1, 'o/mono', 'x'), repo(1, 'o/mono', 'y')] },
    { id: 'directory', slug: 'directory', name: 'Directory', reports: ['a', 'b', 'c'], repos: [repo(2, 'o/svc', 'services/worker')] },
    { id: 'wide', slug: 'wide', name: 'Wide', reports: ['a', 'b'], repos: Array.from({ length: 20 }, (_, i) => repo(i + 10, `o/r${i}`)) },
    { id: 'unlinked', slug: 'unlinked', name: 'Unlinked', reports: [{ id: 'a', repoFullName: 'o/web' }], bundles: [{ id: 'c', repoFullName: 'o/api' }] },
  ]
  updateManagedLanding({ serverMode: 'managed', session, teams })
  assert.deepEqual(cards().map(({ name, repositories }) => [name, repositories]), [
    ['Paths', 'github o/mono → /repo/1'],
    ['Directory', 'github o/svc → /repo/2?path=services/worker'],
    ['Wide', 'repo 20 repositories → /team/wide/repositories'],
    ['Unlinked', null],
  ])
  assert.doesNotMatch(managedText(), /o\/r1\b|data-tooltip/u, 'no repository list, nor any tooltip')
  updateManagedLanding({ serverMode: 'managed', session: { role: 'view', publicShare: true }, teams })
  assert.equal(cards()[0].repositories, 'github o/mono → /team/paths/repositories', 'a public link reads no code: its Repositories tab instead')
})

test('managed landing lists teams by their reports, then repositories, else in the catalog order', () => {
  const repos = n => Array.from({ length: n }, (_, i) => ({ repoId: i + 1, fullName: `o/${i}`, path: null }))
  updateManagedLanding({ serverMode: 'managed', session, teams: [
    { id: 'bundles', name: 'Bundles alone', reports: [], bundles: ['b'] },
    { id: 'few', name: 'Few reports', reports: ['a'], repos: repos(1) },
    { id: 'repos', name: 'Repositories alone', reports: [], repos: repos(3) },
    { id: 'many', name: 'Many reports', reports: ['a', 'b', 'c'] },
    { id: 'few-wide', name: 'Few reports, wide', reports: ['a'], repos: repos(2) },
    { id: 'links', name: 'Links and one report', reports: ['a', { id: 'l', analyzer: 'links' }, { id: 'm', analyzer: 'links' }] },
  ] })
  assert.deepEqual(cards().map(card => card.name), ['Many reports', 'Few reports, wide', 'Few reports', 'Links and one report', 'Repositories alone', 'Bundles alone'])
})

test('managed landing links a team\'s tabs, its findings the main one, Dependencies where the reader reviews them and Risk where they scan a team with repositories', () => {
  const repos = [{ repoId: 7, fullName: 'o/app', path: null }]
  const teams = [
    { id: 'reviewed', slug: 'reviewed', name: 'Reviewed', reports: [{ id: 'r', slug: 'r' }], bundles: [{ id: 'b', slug: 'b' }], repos, dependencyReview: true,
      app: { appMode: true, appFindings: 5 } },
    { id: 'plain', slug: 'plain', name: 'Plain', reports: [{ id: 'q', slug: 'q' }], repos },
    { id: 'no-repos', slug: 'no-repos', name: 'No repositories', reports: [{ id: 's', slug: 's' }], dependencyReview: true },
  ]
  for (const role of ['view', 'triage']) {
    updateManagedLanding({ serverMode: 'managed', session: { role }, teams })
    assert.equal(cardOf('Reviewed').findings, 'Findings 5 → /team/reviewed')
    assert.deepEqual(cardOf('Reviewed').stacks, [['Reports 1 → /team/reviewed/reports', 'Bundles 1 → /team/reviewed/bundles'],
      ['Dependencies → /team/reviewed/dependencies']], `${role}: no Risk`)
    assert.deepEqual(cardOf('Plain').stacks, [['Reports 1 → /team/plain/reports']], `${role}: no Dependencies unreviewed`)
  }
  for (const role of ['manage', 'admin']) {
    updateManagedLanding({ serverMode: 'managed', session: { role }, teams })
    assert.deepEqual(cardOf('Reviewed').stacks[1], ['Dependencies → /team/reviewed/dependencies', 'Risk → /team/reviewed/risk'], `${role}: stacked`)
    assert.deepEqual(cardOf('Plain').stacks, [['Reports 1 → /team/plain/reports'], ['Risk → /team/plain/risk']], role)
    assert.deepEqual(cardOf('No repositories').stacks, [['Reports 1 → /team/no-repos/reports'], ['Dependencies → /team/no-repos/dependencies']],
      `${role}: no repositories to scan, no Risk`)
  }
  updateManagedLanding({ serverMode: 'managed', session: { role: 'admin', publicShare: true }, teams })
  assert.deepEqual(cardOf('Plain').stacks, [['Reports 1 → /team/plain/reports']], 'a public link scans no risk')
  // Every link is one of its own, never inside another.
  assert.doesNotMatch(managedText(), /<a [^>]*>(?:(?!<\/a>)[\s\S])*<a /u)
})

test('managed landing counts each team\'s progress in its Findings button, each kind\'s done of its total, and all teams\' in its heading', () => {
  const progress = (inprogress, fixed, issues, pulls) => ({ inprogress, fixed, issues: { open: issues[0], closed: issues[1] }, pulls: { open: pulls[0], merged: pulls[1] } })
  const teams = [
    { id: 'busy', slug: 'busy', name: 'Busy', reports: ['a', 'b'] },
    { id: 'quiet', slug: 'quiet', name: 'Quiet', reports: ['a'] },
    { id: 'issues', slug: 'issues', name: 'Issues alone', reports: ['a'] },
    { id: 'unread', slug: 'unread', name: 'Unread', reports: ['a'] },
  ]
  const text = markup => markup.replaceAll(/<[^>]*>/gu, '').replaceAll(/\s+/gu, ' ').trim()
  // Each card's Findings button's progress, by the card's name.
  const findings = () => cards().map(card => [card.name, card.progress ?? null])
  // The heading's figures, a kind each: its icon and name, then its done of
  // its total and those open as shown, its meter's share, and in words.
  const figure = new RegExp(String.raw`<dl class="managed-progress-figure" data-kind=(\w+)>\s*<dt>(<svg[\s\S]*?<\/svg>)?<span>([^<]*)<\/span><\/dt>\s*<dd>\s*`
    + String.raw`<span class="managed-progress-value" aria-hidden="true">(<b>[^<]*<\/b>(?:<span>[^<]*<\/span>)?[^<]*)<\/span>\s*`
    + String.raw`(?:<span class="managed-progress-aside" aria-hidden="true">([^<]*)<\/span>\s*)?${meterPattern}\s*<span class="sr-only">([^<]*)<\/span>\s*<\/dd>\s*<\/dl>`, 'gu')
  const figures = () => [...managedText().matchAll(figure)].map(([, kind, svg, label, value, aside, done, told]) =>
    `${kind}:${iconOf(svg)} ${label} ${text(value)}${aside ? ` · ${aside}` : ''} ${done} (${told})`)
  updateManagedLanding({ serverMode: 'managed', session, teams })
  assert.deepEqual(findings().map(([, items]) => items), [null, null, null, null], 'none till progress is read')
  assert.deepEqual(figures(), [])
  teamProgress = {
    teams: new Map([['busy', progress(3, 1200, [2, 0], [1, 4])], ['quiet', progress(0, 0, [0, 0], [0, 0])], ['issues', progress(0, 0, [0, 1], [0, 0])]]),
    total: progress(3, 1200, [2, 5], [1, 4]),
  }
  updateManagedLanding({ serverMode: 'managed', session, teams })
  assert.deepEqual(findings(), [
    ['Busy', {
      top: ['findings: 99.8% 1,200/1,203 (1,200 of 1,203 findings fixed, 3 in progress)'],
      under: ['issues: issue 0% 0/2 (0 of 2 issues closed, 2 open)', 'pulls: pull 80% 4/5 (4 of 5 pull requests merged, 1 open)'],
    }],
    ['Quiet', null],
    ['Issues alone', { top: [], under: ['issues: issue 100% 1/1 (1 of 1 issue closed)'] }],
    ['Unread', null],
  ])
  assert.equal(cardOf('Busy').findings, 'Findings → /team/busy', 'its progress after its name and count')
  assert.match(managedText(), /<span>Findings<\/span>(?: <span class="n">[^<]*<\/span>)?<span class="managed-progress-item" data-kind=findings>/u,
    'its findings\' right after its name and count')
  assert.doesNotMatch(managedText(), /data-tooltip/u, 'no count has a tooltip')
  assert.match(managedText(), /<div class="managed-landing-hero">(?:(?!<\/div>\s*<nav)[\s\S])*<div class="managed-progress-totals" role="group"/u, 'the totals sit in the heading')
  assert.doesNotMatch(managedText(), /<(?:a|button)[^>]*>(?:(?!<\/(?:a|button)>)[\s\S])*managed-progress-figure/u, 'no total is a button or a link')
  assert.deepEqual(figures(), [
    'findings: Findings 1,200 / 1,203 fixed · 3 in progress 99.8% (1,200 of 1,203 findings fixed, 3 in progress)',
    'issues: issue Issues 5 / 7 closed · 2 open 71.4% (5 of 7 issues closed, 2 open)',
    'pulls: pull Pull requests 4 / 5 merged · 1 open 80% (4 of 5 pull requests merged, 1 open)',
  ])
  teamProgress = { teams: new Map(), total: progress(0, 2, [0, 0], [0, 0]) }
  updateManagedLanding({ serverMode: 'managed', session, teams })
  assert.deepEqual(figures(), [
    'findings: Findings 2 / 2 fixed 100% (2 of 2 findings fixed)',
    'issues: issue Issues 0 closed 0% (0 of 0 issues closed)',
    'pulls: pull Pull requests 0 merged 0% (0 of 0 pull requests merged)',
  ], 'a kind none counts of, none of a total')
  teamProgress = { teams: new Map(), total: progress(1, 0, [0, 0], [0, 0]) }
  updateManagedLanding({ serverMode: 'managed', session, teams: [] })
  assert.deepEqual(figures(), [], 'no totals without a team to show')
})

test('workspace quick links omit empty workspaces and retain bundle-only workspaces', () => {
  const workspaces = [
    { id: 'empty', name: 'Empty workspace', reports: [], bundles: [] },
    { id: 'bundle', name: 'Bundle workspace', reports: [], bundles: ['bundle'] },
    { id: 'report', name: 'Report workspace', reports: ['report'], bundles: [] },
  ]
  renderLandingWorkspaces(workspaces)
  const text = renderText(workspaceSlot.value)
  assert.doesNotMatch(text, /Empty workspace/u)
  assert.match(text, /Bundle workspace/u)
  assert.match(text, /Report workspace/u)
  assert.ok(text.indexOf('Report workspace') < text.indexOf('Bundle workspace'))
  assert.equal(workspaces[0].id, 'empty', 'rendering must not mutate the sidebar snapshot')
  renderLandingWorkspaces([workspaces[0]])
  assert.equal(workspaceSlot.value, nothing)
})
