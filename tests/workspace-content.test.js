import assert from 'node:assert/strict'
import { mock, test } from 'node:test'
import { templateText } from './_lit.js'

// Compare's bundle, which draws a pull request's versions reviewed together, here at once.
mock.module('../ui/view/compare-load.js', { namedExports: { withCompare: template => template() } })
// The app's own markup (markup.js appMarkup), its icons, read as the markup it is.
mock.module('lit/directives/unsafe-html.js', { namedExports: { unsafeHTML: value => value } })
const { filesButtonTemplate, renderWorkspaceContent, teamHeaderTemplate, triageLoadingTemplate, workspaceContent, workspaceContentButton, workspaceTitleTemplate } =
  await import('../ui/view/workspace-content.js')
const icons = await import('../ui/view/icons.js')
// A template's text, its icons aside (but where a test reads them).
const text = value => templateText(value).replaceAll(/<svg[\s\S]*?<\/svg>/gu, '')

test('workspace bundle count and list share membership, including unavailable bundles', () => {
  const bundles = [{ integrity: 'one', name: 'one.stasis', size: 123, kind: 'stasis' }, { integrity: 'other', name: 'unrelated.map' }]
  const state = { currentWorkspace: 'w', currentManagedTeam: null, bundles }
  const context = workspaceContent(state, [{ id: 'w', name: 'App', bundles: ['missing', 'one', 'one'] }])
  assert.deepEqual(context.bundles.map(b => [b.integrity, b.available]), [['missing', false], ['one', true]])
  assert.match(text(workspaceContentButton(context, 'bundles')), /2 bundles/u)
  const list = text(renderWorkspaceContent(context, 'bundles'))
  assert.match(list, /one.stasis/u)
  assert.match(list, /Not available locally/u)
  assert.doesNotMatch(list, /unrelated.map/u)
  assert.equal(workspaceContent({ ...state, currentWorkspace: 'gone' }, []), null)
})

test('team bundle lists follow only their current catalog and preserve hidden status', () => {
  const state = { currentWorkspace: 'managed-team:a', currentManagedTeam: 'a', bundles: [{ name: 'local' }], managedTeams: [
    { id: 'a', name: 'First', bundles: [{ id: 'shared', filename: 'shared.stasis', visible: false, byteSize: 100 }] },
    { id: 'b', name: 'Second', bundles: [{ id: 'foreign', filename: 'foreign.map' }] },
  ] }
  const context = workspaceContent(state, [])
  assert.deepEqual(context.bundles.map(b => b.managedId), ['shared'])
  assert.match(text(workspaceContentButton(context, 'bundles')), /1 bundle</u)
  const list = text(renderWorkspaceContent(context, 'bundles'))
  assert.match(list, /workspace-content-hidden/u)
  assert.match(list, /Hidden/u)
  assert.doesNotMatch(list, /foreign.map/u)
  state.managedTeams[0].bundles = []
  assert.doesNotMatch(text(workspaceContentButton(workspaceContent(state, []), 'bundles')), /button/u)
  state.managedTeams = []
  assert.equal(workspaceContent(state, []), null)
})

// The span of class `workspace-content-${name}` in `html`, to its own end tag.
function spanOf(html, name) {
  const start = html.indexOf(`<span class="workspace-content-${name}"`)
  if (start < 0) return null
  let depth = 0
  for (const tag of html.slice(start).matchAll(/<(\/?)span\b[^>]*>/gu)) {
    depth += tag[1] ? -1 : 1
    if (depth === 0) return html.slice(start, start + tag.index + tag[0].length)
  }
  return null
}

// A list's rows as they read: each row's cells by their class
// (`workspace-content-` aside), what each holds as its text reads, its icons
// named; a cell a row has not, none.
const CELLS = ['icon', 'name', 'repo', 'commit', 'tag', 'date', 'findings', 'producer', 'size', 'counts', 'stats', 'arrow']
function rowCells(list) {
  const named = svg => Object.entries(icons).find(([, icon]) => icon === svg)?.[0].replace(/_ICON_SVG$/u, '') ?? 'svg'
  const read = html => html.replaceAll(/<svg[\s\S]*?<\/svg>/gu, svg => `[${named(svg)}] `).replace(/<img src="\.\/stasis\.svg"[^>]*>/u, '[stasis] ')
    .replaceAll('</span><span>', ' ').replaceAll(/<[^>]*>/gu, '').replaceAll(/\s+/gu, ' ').trim()
  return list.split('<li').slice(1).map(row => Object.fromEntries(CELLS.flatMap(name => {
    const html = spanOf(row, name)
    return html === null ? [] : [[name, read(html)]]
  })))
}

test("a team's reports list a row each: its producer's mark, its name and Hidden over its repository and commit, its findings, its producer", () => {
  const commit = { sha: '3f9c2a1b7d4e5f60718293a4b5c6d7e8f9012345', github: 'https://github.com/o/r', tags: ['v2.4.0'],
    details: { subject: 'Release', authorName: null, authorLogin: 'alex', authoredAt: null, committedAt: Date.UTC(new Date().getUTCFullYear(), 2, 14, 12) } }
  const bundles = [{ id: 'bundle', slug: 'bundle', filename: 'app.stasis', kind: 'stasis', repoId: 1, repoFullName: 'o/r', repoDirectory: '', summary: { commit: commit.sha }, commitInfo: commit }]
  const reports = [{ id: 'a', filename: 'api.json', analyzer: 'claude-security', repoFullName: 'o/r', repoDirectory: 'packages/api', visible: false, findings: 37 },
    { id: 'b', filename: 'web.json', analyzer: null, repoFullName: 'o/web', repoDirectory: '', findings: 1, bundleId: 'bundle' },
    { id: 'c', filename: 'links.json', analyzer: 'links' }, { id: 'd', filename: 'other.json', analyzer: null, repoFullName: 'o/r', repoDirectory: '', bundleId: 'gone' }]
  const context = workspaceContent({ currentWorkspace: 'managed-team:t', currentManagedTeam: 't', managedTeams: [{ id: 't', name: 'T', reports, bundles }] }, [])
  const list = templateText(renderWorkspaceContent(context, 'reports'))
  assert.match(list, /<ul class=workspace-content-list is-reports>/u)
  const rows = rowCells(list)
  assert.equal(rows.length, 3, 'a links document lists as no report')
  assert.match(list, /<span class="workspace-content-icon"><svg class="file-icon brand-claude/u, "a Claude Security report by Claude's mark")
  assert.deepEqual(rows[0], { icon: '[svg]', name: 'api.json Hidden', repo: '[GITHUB] o/r/packages/api', findings: '37 findings', producer: 'Claude Security', arrow: '→' })
  assert.deepEqual(rows[1], { icon: '[svg]', name: 'web.json', repo: '[GITHUB] o/web', commit: '[COMMIT] 3f9c2a1', tag: '[TAG] v2.4.0',
    date: new Date(commit.details.committedAt).toLocaleDateString(undefined, { month: 'short', day: 'numeric' }), findings: '1 finding', producer: 'DeepView', arrow: '→' },
    "its commit, its bundle's, as its team lists that")
  assert.deepEqual(rows[2], { icon: '[svg]', name: 'other.json', repo: '[GITHUB] o/r', findings: '', producer: 'DeepView', arrow: '→' },
    'a bundle its team lists not, no commit; a count unknown, none')
  // Its repository and commit under its name, on the name's line's own label.
  const label = spanOf(list.split('<li')[2], 'label')
  for (const name of ['name', 'repo', 'commit', 'tag', 'date']) assert.ok(label.includes(`workspace-content-${name}`), name)
  assert.match(list, /<span class="workspace-content-visibility">Hidden<\/span>/u)
})

test("a team's bundles list a row each: its kind's mark, its name over its repository and commit, its size, its files over its lines", () => {
  const time = Date.UTC(new Date().getUTCFullYear(), 2, 14, 12)
  const commit = { sha: '3f9c2a1b7d4e5f60718293a4b5c6d7e8f9012345', github: 'https://github.com/o/r', tags: ['v2.4.0', 'latest'],
    details: { subject: 'Release', authorName: null, authorLogin: 'alex', authoredAt: time - 1000, committedAt: time } }
  const bundles = [
    { id: 's', slug: 's', filename: 'app-2.4.0.stasis.tgz', kind: 'stasis', byteSize: 4827136, repoId: 1, repoFullName: 'o/r', repoDirectory: '',
      summary: { files: 1204, lines: 98231, commit: commit.sha }, commitInfo: commit },
    { id: 'm', slug: 'm', filename: 'maps.zip', kind: 'sourcemap', byteSize: 512000, repoId: 1, repoFullName: 'o/r', repoDirectory: 'web', visible: false,
      summary: { files: 1, lines: null }, commitInfo: null },
    { id: 'c', slug: 'c', filename: 'web.stasis.code.br', kind: 'stasis', byteSize: 10, repoId: 1, repoFullName: 'o/r', repoDirectory: '' },
    { id: 'p', slug: 'p', filename: 'plain.stasis', kind: 'stasis', byteSize: 10, repoId: 1, repoFullName: 'o/r', repoDirectory: '' },
  ]
  const context = workspaceContent({ currentWorkspace: 'managed-team:t', currentManagedTeam: 't', managedTeams: [{ id: 't', name: 'T', bundles }] }, [])
  const list = templateText(renderWorkspaceContent(context, 'bundles'))
  assert.match(list, /<ul class=workspace-content-list is-bundles>/u)
  const [stasis, maps, code, plain] = rowCells(list)
  assert.deepEqual(stasis, { icon: '[stasis] Stasis', name: 'app-2.4.0.stasis.tgz', repo: '[GITHUB] o/r', commit: '[COMMIT] 3f9c2a1', tag: '[TAG] v2.4.0',
    date: new Date(time).toLocaleDateString(undefined, { month: 'short', day: 'numeric' }), size: '4.6 MiB', counts: '1,204 files 98,231 LoC', arrow: '→' },
    'Stasis by its mark, named for a screen reader; its first tag')
  assert.deepEqual(maps, { icon: '[BUNDLE] Sourcemap', name: 'maps.zip Hidden', repo: '[GITHUB] o/r/web', size: '500.0 KiB', counts: '1 file', arrow: '→' },
    'no commit known, none; a count unknown, none')
  // A Stasis archive's suffix muted, of either kind; no other.
  assert.match(list, /app-2\.4\.0<span class="workspace-content-suffix">\.stasis\.tgz<\/span>/u)
  assert.match(list, /web<span class="workspace-content-suffix">\.stasis\.code\.br<\/span>/u)
  assert.equal(code.name, 'web.stasis.code.br')
  assert.equal(plain.name, 'plain.stasis')
  assert.doesNotMatch(list, /plain<span class="workspace-content-suffix">/u)
})

test('workspace titles navigate from Files and bundle lists but are plain text in findings', () => {
  const context = { title: 'Workspace: App' }
  assert.equal(workspaceTitleTemplate(context, 'findings'), context.title)
  for (const view of ['files', 'workspace-reports', 'workspace-bundles']) {
    assert.match(text(workspaceTitleTemplate(context, view)), /data-action="workspace-findings"/u)
  }
})

test('report and bundle lists have no Files button, which a report keeps', () => {
  const workspace = { scope: 'workspace', title: 'Workspace: App', reports: [], bundles: [] }
  const team = { ...workspace, scope: 'team', title: 'Team: App', findings: 3, repositories: [] }
  for (const context of [workspace, team]) {
    for (const kind of ['reports', 'bundles']) assert.doesNotMatch(text(renderWorkspaceContent(context, kind)), /toggle-files|files</u)
  }
  assert.match(text(filesButtonTemplate(3, 'files')), /aria-pressed=true>3 files/u)
  assert.equal(text(filesButtonTemplate(1, 'findings')), '')
})

test('a team names its linked repositories, with their paths, reports and bundles, opening code where the reader may browse it', () => {
  const team = { id: 'a', name: 'First',
    repos: [{ repoId: 2, fullName: 'o/api', path: 'packages/a' }, { repoId: 2, fullName: 'o/api', path: 'packages/b', lastCommit: { sha: 'b'.repeat(40) } },
      { repoId: 1, fullName: 'o/web', path: null }, { repoId: 3, fullName: 'o/empty', path: null, lastCommit: null }],
    reports: [{ id: 'r1', filename: 'a.json', repoFullName: 'o/api' }, { id: 'r2', filename: 'b.json', repoFullName: 'o/api', visible: false },
      { id: 'links', filename: 'links.json', analyzer: 'links', repoFullName: 'o/web' }, { id: 'r3', filename: 'c.json', repoFullName: 'o/elsewhere' }],
    bundles: [{ id: 'b1', filename: 'web.stasis', repoId: 1, repoFullName: 'o/web' }] }
  const read = role => workspaceContent({ currentWorkspace: 'managed-team:a', currentManagedTeam: 'a', managedTeams: [team], managedSession: role && { id: 's', role } }, [])
  const context = read('manage')
  assert.deepEqual(context.repositories.map(r => [r.name, r.paths, r.reports, r.bundles, r.available]), [
    ['o/api', ['packages/a', 'packages/b'], 2, 0, true], ['o/web', [], 0, 1, true], ['o/empty', [], 0, 0, true],
  ])
  // The last commits the catalog came with, by path, for the rows to show at once.
  assert.deepEqual(context.repositories.map(r => r.told), [{ 'packages/b': { sha: 'b'.repeat(40) } }, {}, { '': null }])
  const list = text(renderWorkspaceContent(context, 'repositories'))
  assert.match(list, /data-workspace-repository=2[\s\S]*data-repository-path=>[\s\S]*o\/api[\s\S]*packages\/a, packages\/b[\s\S]*2 reports/u)
  assert.match(list, /data-workspace-repository=1\s+data-repository-name=o\/web data-repository-path=>/u)
  assert.match(list, /1 bundle</u)
  // Each one's last commit in a column of its own, past its name and paths, within the team's paths,
  // read for a reader who may read its code.
  assert.match(list, /packages\/a, packages\/b<\/span>\s*<\/span>\s*<repository-last-commit \.repoId=2 \.paths=packages\/apackages\/b \.told=\[object Object\] \.toldWeeks=\[object Object\]><\/repository-last-commit>\s*<span class="workspace-content-stats">2 reports/u)
  assert.match(list, /o\/web<repository-stasis \.repoId=1 \.paths= \.told=\[object Object\]><\/repository-stasis><\/span>\s*<\/span>\s*<repository-last-commit \.repoId=1 \.paths= \.told=\[object Object\] \.toldWeeks=\[object Object\]><\/repository-last-commit>/u,
    'its Stasis mark beside its name')
  // Any team member opens them: the server reads only what their grants
  // reach and their own GitHub account may read.
  for (const role of ['view', 'triage', 'admin']) {
    assert.match(text(renderWorkspaceContent(read(role), 'repositories')), /data-workspace-repository=1\s+data-repository-name=o\/web/u, role)
  }
  for (const role of ['none', null]) {
    const shown = text(renderWorkspaceContent(read(role), 'repositories'))
    assert.doesNotMatch(shown, /data-workspace-repository|<button type="button" class="workspace-content-row"/u, `${role}: listed, not opened`)
    assert.doesNotMatch(shown, /repository-last-commit|repository-stasis/u, `${role}: no last commit or stasis read`)
    assert.match(shown, /o\/empty/u)
  }
  assert.deepEqual(read('view').repositories.map(r => r.available), [true, true, true])
  assert.equal(workspaceContent({ currentWorkspace: 'managed-team:a', currentManagedTeam: 'a', managedSession: { id: 's', role: 'admin', publicShare: true },
    managedTeams: [team] }, []).repositories.some(r => r.available), false, 'a public share opens no code')
  assert.match(text(renderWorkspaceContent(workspaceContent({ currentWorkspace: 'managed-team:a', currentManagedTeam: 'a', managedTeams: [{ id: 'a', name: 'None' }] }, []), 'repositories')),
    /No repositories in this team/u)
})

test("a team's header is its title, its findings' bar and its tabs, each counting in a bubble", () => {
  const context = { scope: 'team', title: 'Team: triage.space', findings: 40, reports: [{}, {}], bundles: [{}],
    repositories: ['o/a', 'o/b', 'o/c'].map((name, repoId) => ({ repoId, name, paths: [], reports: 0, bundles: 0, available: false })) }
  const header = text(teamHeaderTemplate(context, 'findings', { findings: 224, statusBar: 'BAR' }))
  assert.match(header, /<bundle-slide-header[^>]*><header class="bundles-slide-bar team-slide-bar">/u)
  assert.match(header, /<h1 class="team-slide-name"[^>]*>Team: triage.space<\/h1>\s*BAR\s*<div class="bundles-slide-tabs" role="tablist"/u)
  const tabs = [...header.matchAll(/aria-selected=(true|false)\s+data-action=workspace-(\w+)>(\w+)<span class="n">(\d+)<\/span>/gu)].map(m => [m[2], m[3], m[4], m[1]])
  assert.deepEqual(tabs, [['findings', 'Findings', '224', 'true'], ['reports', 'Reports', '2', 'false'], ['bundles', 'Bundles', '1', 'false'], ['repositories', 'Repositories', '3', 'false']])
  assert.doesNotMatch(header, /repo-chip|toggle-files/u)
  // Each tab its icon before its name: Findings a bug, the rest as a team's
  // card shows them, Risk and Dependencies where they show.
  const everyTab = templateText(teamHeaderTemplate({ ...context, dependencyReview: true, risk: 'scan' }, 'findings'))
  for (const [kind, label, icon] of [['findings', 'Findings', 'FINDINGS'], ['reports', 'Reports', 'REPORT'], ['bundles', 'Bundles', 'BUNDLE'],
    ['repositories', 'Repositories', 'REPO'], ['dependencies', 'Dependencies', 'DEPENDENCIES'], ['risk', 'Risk', 'RISK']]) {
    assert.ok(everyTab.includes(`data-action=workspace-${kind}>${icons[`${icon}_ICON_SVG`]}${label}`), kind)
  }
  // Files is its findings' tab too; lists count the team's findings as its catalog does.
  assert.match(text(teamHeaderTemplate(context, 'files')), /aria-selected=true\s+data-action=workspace-findings>Findings<span class="n">40</u)
  const list = text(renderWorkspaceContent(context, 'repositories'))
  assert.match(list, /aria-selected=true\s+data-action=workspace-repositories>Repositories<span class="n">3</u)
  assert.match(list, /data-action=workspace-findings>Findings<span class="n">40</u)
  assert.doesNotMatch(text(teamHeaderTemplate({ ...context, findings: null }, 'workspace-reports')), /Findings<span/u, 'an unknown count shows none')
  assert.doesNotMatch(header, /workspace-dependencies/u, 'its dependencies only where its reader reviews them in it')
  assert.match(text(renderWorkspaceContent(context, 'dependencies')), /You review no dependencies in this team\./u)
  const reviewing = text(renderWorkspaceContent({ ...context, dependencyReview: true }, 'dependencies'))
  assert.match(reviewing, /data-action=workspace-repositories>Repositories<span class="n">3<\/span><\/button><button[^>]*aria-selected=true\s+data-action=workspace-dependencies>Dependencies<\/button>/u,
    'after its repositories, counting none')
  assert.match(reviewing, /<team-dependencies/u)
  assert.equal(workspaceContent({ currentWorkspace: 'managed-team:a', currentManagedTeam: 'a', managedTeams: [{ id: 'a', name: 'A', dependencyReview: true }] }, []).dependencyReview, true)
})

test("a team's Risk tab is its managers' and admins' alone, last, scanning the team as Manage's Risk does, one page a team and reader", () => {
  const team = { id: 'a', name: 'A', reports: [], bundles: [], repos: [{ repoId: 1, fullName: 'o/a', path: null }] }
  const riskView = { riskTab: 'packages' }
  const read = (session, teams = [team]) => workspaceContent({ currentWorkspace: 'managed-team:a', currentManagedTeam: 'a', managedTeams: teams, managedSession: session, riskView }, [])
  for (const role of ['admin', 'manage']) {
    const context = read({ id: 's', role })
    assert.equal(context.risk, JSON.stringify(['a', 's', role]), role)
    assert.equal(context.riskView, riskView, `${role}: the results its address names`)
    assert.match(text(teamHeaderTemplate(context, 'findings')), /data-action=workspace-repositories>Repositories<span class="n">1<\/span><\/button><button[^>]*aria-selected=false\s+data-action=workspace-risk>Risk<\/button><\/div>/u,
      `${role}: last, counting none`)
    const shown = text(renderWorkspaceContent(context, 'risk'))
    assert.match(shown, /<bundle-slide-header[^]*aria-selected=true\s+data-action=workspace-risk>Risk</u, `${role}: under the team's header`)
    assert.match(shown, /<managed-admin-repo-risk class="team-risk" \.team=a \.riskView=\[object Object\]\s+\.installTooltips=root => installShadowTooltipListener\(root[^]*?><\/managed-admin-repo-risk>/u, `${role}: its tooltips wired`)
  }
  for (const session of [{ id: 's', role: 'triage' }, { id: 's', role: 'view' }, { id: 's', role: 'admin', publicShare: true }, null]) {
    const context = read(session)
    assert.equal(context.risk, null, JSON.stringify(session))
    assert.doesNotMatch(text(teamHeaderTemplate(context, 'findings')), /workspace-risk/u)
    const shown = text(renderWorkspaceContent(context, 'risk'))
    assert.doesNotMatch(shown, /managed-admin-repo-risk/u)
    assert.match(shown, /Only the team’s managers and admins scan its risk\./u)
  }
  assert.notEqual(read({ id: 's', role: 'admin' }).risk, read({ id: 't', role: 'admin' }).risk, 'another reader\'s scan is their own')
  // A team with no repositories has none to scan, nor a Risk tab to scan them on.
  for (const role of ['admin', 'manage']) {
    const context = read({ id: 's', role }, [{ ...team, repos: [] }])
    assert.equal(context.risk, null, role)
    assert.doesNotMatch(text(teamHeaderTemplate(context, 'findings')), /workspace-risk/u, role)
    const shown = text(renderWorkspaceContent(context, 'risk'))
    assert.doesNotMatch(shown, /managed-admin-repo-risk/u, role)
    assert.match(shown, /This team has no repositories to scan\./u, role)
  }
})

test('report lists match workspace membership and expose missing local files without opening them', () => {
  const state = { currentWorkspace: 'w', currentManagedTeam: null, bundles: [], storedFiles: ['local.json', 'unrelated.json'] }
  const context = workspaceContent(state, [{ id: 'w', name: 'App', reports: ['local.json', 'missing.json', 'local.json', 'links.json'] }], name => name === 'links.json' ? 'links' : null)
  assert.deepEqual(context.reports.map(report => [report.name, report.available]), [['local.json', true], ['missing.json', false]])
  assert.match(text(workspaceContentButton(context, 'reports')), /2 reports/u)
  const list = text(renderWorkspaceContent(context, 'reports'))
  assert.match(list, /data-workspace-report=local.json/u)
  assert.match(list, /Not available locally/u)
  assert.doesNotMatch(list, /unrelated.json/u)
  assert.doesNotMatch(list, /links.json/u)
})

test('team reports include hidden individual previews from the current accessible catalog', () => {
  const state = { currentWorkspace: 'managed-team:a', currentManagedTeam: 'a', managedTeams: [
    { id: 'a', name: 'First', reports: [{ id: 'r1', filename: 'public.json' }, { id: 'r2', filename: 'preview.json', visible: false }, { id: 'links', filename: 'links.json', analyzer: 'links' }] },
    { id: 'b', name: 'Second', reports: [{ id: 'r3', filename: 'foreign.json' }] },
  ] }
  const context = workspaceContent(state, [])
  assert.deepEqual(context.reports.map(report => report.managedId), ['r1', 'r2'])
  const list = text(renderWorkspaceContent(context, 'reports'))
  assert.match(list, /workspace-content-hidden/u)
  assert.match(list, /data-workspace-report=r2/u)
  assert.doesNotMatch(list, /foreign.json/u)
  assert.match(text(workspaceContentButton(context, 'reports', 'workspace-reports')), /aria-pressed=true/u)
  assert.match(text(workspaceContentButton(context, 'reports', 'findings')), /aria-pressed=false/u)
})

test("a team's Reports tab lists no dependencies report showing its reader no findings, nor counts it or its repository", () => {
  const team = { id: 'a', name: 'A', repos: [{ repoId: 1, fullName: 'o/r', path: null }], reports: [
    { id: 'advised', filename: 'deps.json', type: 'dependencies', findings: 0, repoFullName: 'o/r' },
    { id: 'reached', filename: 'deps-reached.json', type: 'dependencies', findings: 2, repoFullName: 'o/r' },
    { id: 'blank', filename: 'blank.json', findings: 0, repoFullName: 'o/r' },
  ] }
  const context = workspaceContent({ currentWorkspace: 'managed-team:a', currentManagedTeam: 'a', managedTeams: [team] }, [])
  assert.deepEqual(context.reports.map(report => report.managedId), ['reached', 'blank'])
  assert.deepEqual(context.repositories.map(repository => repository.reports), [2])
  assert.doesNotMatch(text(renderWorkspaceContent(context, 'reports')), /deps\.json/u)
  assert.match(text(teamHeaderTemplate(context, 'workspace-reports')), /data-action=workspace-reports>Reports<span class="n">2</u)
})

test("a team's triage loads under its header, Findings selected, as its findings will show it; a report's shows the status alone", () => {
  const team = { id: 'a', name: 'First', app: { appMode: false, findings: 7 }, repos: [{ repoId: 1, fullName: 'o/a', path: null }],
    reports: [{ id: 'r1', filename: 'a.json', repoFullName: 'o/a' }], bundles: [] }
  const context = workspaceContent({ currentWorkspace: 'managed-team:a', currentManagedTeam: 'a', managedTeams: [team] }, [])
  const loading = text(triageLoadingTemplate(context))
  // The header the list shows, but for the tab selected, so moving between
  // them changes nothing else.
  const list = text(renderWorkspaceContent(context, 'reports'))
  const header = list.slice(list.indexOf('<bundle-slide-header'), list.indexOf('</bundle-slide-header>'))
  assert.equal(loading.slice(0, header.length).replace('aria-selected=true', 'aria-selected=false'), header.replace('aria-selected=true', 'aria-selected=false'))
  assert.match(loading, /aria-selected=true\s+data-action=workspace-findings>Findings<span class="n">7</u)
  assert.match(loading, /<\/bundle-slide-header><p class="triage-loading" role="status">Loading report triage…<\/p>$/u)
  for (const none of [null, { scope: 'workspace', title: 'Workspace: App', reports: [], bundles: [] }]) {
    assert.equal(text(triageLoadingTemplate(none)), '<p class="triage-loading" role="status">Loading report triage…</p>')
  }
})
