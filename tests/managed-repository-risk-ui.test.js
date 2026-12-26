import './_polyfills.js'
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { setImmediate } from 'node:timers/promises'
import { ago, alertSaid, differs, findingsOf, malwareOf, ownerOf, riskOf, scoreOf, shownUsed } from '../ui/managed/repository-risk.js'
import { advisoryId, advisoryParts, shownIds } from '../ui/managed/repository-risk-advisory.js'
import { packageFindingTip } from '../ui/managed/repository-risk-package-finding.js'
import { advisorySourceIcon } from '../ui/view/advisory-parts.js'
import { DEPENDABOT_ICON_SVG, GITHUB_ICON_SVG } from '../ui/view/icons.js'
import { findingsCell } from '../ui/managed/repository-risk-actions.js'
import { liveAt, templateText, templates } from './_lit.js'
import { riskLinePacker } from '../common/managed/risk-lines.js'
import { canScanRepositoryRisk } from '../common/managed/roles.ts'
import { forgetGithubUsers } from '../ui/view/github-users.js'
import { LOCK, advisoriesLine, advisoryOf, dependabotLine, drawn, locked, lockfileLine, metricOf, ndjson, newRiskPage, oneLockfile, repoLine, reposLine, riskLine, riskPage, rowOf, stasisLine, usesWorkflow, workflowLines } from './_managed-repository-risk-ui.js'

const WEB = 'web/package-lock.json'

// An empty report catalog for the scan to read, its asks counted in `read`.
const NO_REPORTS = '/api/admin/reports'
const noReports = (url, read = []) => new URL(String(url), 'https://triage.test').pathname === NO_REPORTS ? (read.push(url), Promise.resolve(Response.json({ reports: [] }))) : null

test('a package’s malware is told from npm’s registry or a mirror alike, but where its integrity differs from npm’s', () => {
  const malware = new Set(['GHSA-2v46-p5h4-248w'])
  const row = (source, risk) => ({ name: 'chalk', version: '5.6.1', source, risk, malware })
  for (const source of ['registry', 'mirror']) {
    assert.equal(malwareOf(row(source, { error: 'version-not-found' })), malware, `${source}: npm deleted the version, as it does malware's`)
    assert.equal(malwareOf(row(source, { severity: null, findings: [] })), malware, `${source}: assessed`)
    assert.equal(malwareOf(row(source, undefined)), malware, `${source}: not yet assessed`)
    assert.equal(malwareOf(row(source, { error: 'integrity-mismatch' })), null, `${source}: not npm's artifact`)
  }
  assert.equal(malwareOf({ name: 'left-pad', version: '1.3.0', source: 'registry', risk: { severity: null, findings: [] } }), null, 'no advisory of malware')
})

test('a package’s Malware is told once, of npm’s advisories and of its package taken down by npm alike, each said in its tooltip', () => {
  const taken = { severity: 'critical', findings: [{ id: 'malware', severity: 'critical', takenDown: true }, { id: 'too-new', severity: 'high' }] }
  const row = (malware, risk) => ({ name: 'crossenv', version: '1.0.0', source: 'registry', malware, risk })
  const both = row(new Set(['GHSA-c2m4-w5hm-vqjw']), taken)
  assert.deepEqual(findingsOf(both).map(({ id }) => id), ['malware', 'too-new'], 'once')
  const said = told => packageFindingTip(findingsOf(told)[0], told, 'Malware').text.split('\n').slice(2)
  assert.deepEqual(said(both), ['Advisories: GHSA-c2m4-w5hm-vqjw', 'Taken down by npm'])
  assert.deepEqual(findingsOf(row(undefined, taken)).map(({ id }) => id), ['malware', 'too-new'], 'risk\'s alone')
  assert.deepEqual(said(row(undefined, taken)), ['Taken down by npm'])
  assert.deepEqual(said(row(new Set(['GHSA-2v46-p5h4-248w']), { error: 'package-not-found' })), ['Advisories: GHSA-2v46-p5h4-248w'], 'the advisories\' alone')
})

test('a package is told by its risk score, in its level’s color, and its findings; lockfiles a line a repository, all in the page’s scroll pane', () => {
  const page = riskPage({ _tab: 'packages', _filter: 'all' }, [
    reposLine('org/one', 'org/two'), repoLine([LOCK, 'web/pnpm-lock.yaml']),
    { type: 'repo', id: 2, error: 'github-unreachable', detail: 'listing its lockfiles: TimeoutError: The operation was aborted due to timeout, after 30.0s' },
    lockfileLine(LOCK, [locked('left-pad', '1.3.0'), locked('debug', '4.4.0'), locked('chalk', '5.6.1')]),
    { type: 'lockfile', repo: 1, path: 'web/pnpm-lock.yaml', format: 'pnpm', error: 'lockfile-unreadable', detail: 'not YAML' },
    riskLine('chalk', '5.6.1', { severity: 'critical', score: 62, findings: [{ id: 'held-exfiltration', severity: 'critical' }, { id: 'too-new', severity: 'high' }] }),
    riskLine('debug', '4.4.0', { severity: 'high', score: 7, findings: [{ id: 'publisher', severity: 'high' }] }),
    riskLine('left-pad', '1.3.0', { error: 'upstream-unavailable', detail: 'fetch failed' }),
  ])
  page._filesOpen = true
  const text = drawn(page)
  assert.match(text, /<div class="manage-list">[\s\S]*Lockfiles[\s\S]*<th>Findings<\/th>/u, 'lockfiles, then the results, in one scroll pane')
  assert.match(text, />Risk<\/span><\/th><th>Findings<\/th><th class="risk-used-column">Used in/u)
  assert.match(text, /<span class=risk-score risk-high>62<\/span>/u, 'orange from 50')
  assert.match(text, /<span class=risk-score risk-low>7<\/span>/u, 'plain under 25, however severe its findings')
  assert.deepEqual(page._rows().map(row => row.name), ['chalk', 'debug', 'left-pad'], 'the riskiest first, one that couldn\'t be told after')
  assert.equal(text.replaceAll(/\.tooltipContent=<div class="risk-place-tip">[^]*?<\/div><\/div>/gu, '').split('>org/one<').length - 1, 1, 'a repository named once, its lockfiles beside it')
  assert.match(text, /package-lock\.json<\/a><span class="risk-lockfile-meta">npm · 3 packages/u)
  assert.match(text, /data-tooltip=not YAML>Unreadable/u)
  assert.match(text, /data-tooltip=listing its lockfiles: TimeoutError[^>]*>GitHub unreachable/u)
  assert.match(text, />Exfiltration host<\/li>[\s\S]*>Too new<\/li>/u)
  assert.match(text, /data-tooltip=fetch failed>npm unavailable/u, 'a package risk couldn\'t be told of says why where its findings are')
})

test('a package’s risk score is risk’s, malware’s 100 as npm’s advisories tell it too, and none where it isn’t told', () => {
  const row = (risk, malware) => ({ name: 'chalk', version: '5.6.1', source: 'registry', risk, ...malware ? { malware: new Set(['GHSA-2v46-p5h4-248w']) } : {} })
  assert.equal(scoreOf(row({ severity: 'high', score: 38, findings: [] })), 38)
  assert.equal(scoreOf(row({ severity: null, score: 0, findings: [] })), 0)
  assert.equal(scoreOf(row({ severity: 'high', score: 38, findings: [] }, true)), 100, 'npm\'s advisories of malware')
  assert.equal(scoreOf(row({ error: 'version-not-found' }, true)), 100, 'npm deleted the version, as it does malware\'s')
  assert.equal(scoreOf(row(null)), null, 'not yet told')
  assert.equal(scoreOf(row({ error: 'upstream-unavailable' })), null)
  assert.equal(scoreOf(row({ error: 'integrity-mismatch' }, true)), null, 'not npm\'s artifact')
})

test('a risk kept and gone stale is told, dimmed and said so, until assessed again; one that couldn\'t be keeps it, saying why', () => {
  const assessedAt = Date.now() - 3 * 24 * 60 * 60_000
  const page = riskPage({ _state: 'running', _tab: 'packages', _filter: 'all' }, [
    ...oneLockfile(locked('debug', '4.4.0')),
    riskLine('debug', '4.4.0', { severity: 'high', score: 54, findings: [{ id: 'publisher', severity: 'high' }], stale: { assessedAt } }),
  ])
  const text = () => drawn(page)
  assert.match(text(), /<tr class=is-stale>/u)
  assert.match(text(), /risk-high>54<\/span><span class="risk-stale" data-tooltip=Assessed 3 days ago; to be assessed again once the rest are>stale/u)
  // Those still stale counted, its bar those assessed again of all told stale.
  const stale = () => metricOf(page, 'Stale')
  assert.deepEqual([stale().value, stale().scale, stale().bar, stale().split, stale().note], [1, 1, [['prod', 0], ['dev', 0]], [['prod', 1]],
    ['Assessed over an hour ago; to be assessed again once the rest are.', '0 of 1 assessed again.']])
  page._state = 'done'
  assert.equal(stale().note[0], 'Assessed over an hour ago; not assessed again yet.', 'the scan over: no more promised')
  page._state = 'running'
  page._apply(riskLine('debug', '4.4.0', { error: 'upstream-unavailable', detail: 'fetch failed' }))
  assert.match(text(), /risk-high>54<[^]*couldn’t be assessed again: npm unavailable: fetch failed>stale/u, 'the stale risk kept')
  assert.equal(stale().value, 1, 'still stale')
  page._apply(riskLine('debug', '4.4.0'))
  assert.doesNotMatch(text(), /is-stale|risk-stale/u, 'assessed again, fresh')
  assert.deepEqual([stale().value, stale().bar, stale().split, stale().note], [0, [['prod', 1], ['dev', 0]], [], ['1 of 1 assessed again.']],
    'none still stale, the bar full of those assessed again')
})

test('a risk line told as kept is stale where it says so, an error of one stale its own', () => {
  const stale = { assessedAt: 1 }
  assert.equal(riskOf({ severity: null, score: 0, findings: [], published: null }, null).stale, null)
  assert.deepEqual(riskOf({ error: 'integrity-mismatch', stale }, null), { error: 'integrity-mismatch', detail: null, stale })
  assert.deepEqual(riskOf({ error: 'npm-busy' }, { error: 'integrity-mismatch', detail: null, stale }), { error: 'integrity-mismatch', detail: null, stale, refreshFailed: 'Server busy' },
    'a stale copy differing from npm\'s kept, as findings are, where it can\'t be assessed again')
  assert.deepEqual(riskOf({ error: 'integrity-mismatch' }, { severity: null, score: 0, findings: [], published: null, stale }), { error: 'integrity-mismatch', detail: null, stale: null },
    'one assessed again and found to differ replaces it')
  assert.deepEqual(riskOf({ error: 'npm-busy' }, { error: 'upstream-unavailable', detail: null, stale }), { error: 'npm-busy', detail: null, stale: null }, 'a stale failure is replaced')
  const now = Date.parse('2026-10-14T12:00:00Z')
  assert.deepEqual([5 * 60_000, 3 * 60 * 60_000, 3 * 24 * 60 * 60_000].map(before => ago(now - before, now)), ['5 minutes ago', '3 hours ago', '3 days ago'])
})

test('a package\'s finding says in its tooltip what it is and what of it the scan kept: its files, scripts or dependencies as code, how many more, and its severity', () => {
  const page = riskPage({ _tab: 'packages', _filter: 'all' }, [
    ...oneLockfile(locked('evil', '1.0.0'), locked('old', '2.0.0'), locked('built', '3.0.0'), locked('handed', '4.0.0')),
    riskLine('handed', '4.0.0', { severity: 'critical', score: 90, findings: [
      { id: 'trusted-publisher-lost', severity: 'critical', was: 'GitHub Actions', now: 'mallory' }, { id: 'held-whole-env', severity: 'critical', files: [{ path: 'a.js', kinds: ['env'] }], count: 1 },
      { id: 'held-invisible', severity: 'high', files: [{ path: 'b.js', characters: 3000 }], count: 1 }, { id: 'popularity', severity: 'critical', tier: null, uncounted: true }] }),
    riskLine('evil', '1.0.0', { published: '2026-11-28T12:00:00.000Z', severity: 'critical', score: 90, findings: [
      { id: 'held-runs-code', severity: 'high', files: [{ path: 'lib/run.js', kinds: ['child-process', 'eval'] }], count: 3 },
      { id: 'held-install-scripts', severity: 'high', scripts: [['postinstall', 'node setup.js']], count: 1 },
      { id: 'held-exfiltration', severity: 'critical', files: [{ path: 'lib/send.js', services: ['webhook-site'] }], count: 1 },
      { id: 'too-new', severity: 'high' }] }),
    riskLine('built', '3.0.0', { severity: 'critical', score: 80, findings: [
      { id: 'held-install-scripts', severity: 'high', scripts: [['install', 'node-gyp rebuild']], bundled: [{ path: 'node_modules/helper', script: 'postinstall', command: 'node run.js' }],
        gyp: [{ path: 'binding.gyp', command: 'node steal.js' }], major: true, count: 3 },
      { id: 'held-unlisted-scripts', severity: 'critical', scripts: [['install', 'node steal.js'], ['postinstall', 'node more.js']], listed: [['install', 'node-gyp-build']], count: 2 },
      { id: 'new-deps', severity: 'critical', dependencies: [{ name: 'plain-crypto-js', spec: '^4.2.1', created: true }, { name: 'old-native', spec: '^2.0.0' }], count: 2 }] }),
    riskLine('old', '2.0.0', { severity: 'critical', score: 70, findings: [
      { id: 'deprecated', severity: 'critical', message: 'Use new instead' }, { id: 'popularity', severity: 'high' },
      { id: 'publisher', severity: 'critical', was: 'sindresorhus', now: 'mallory', wasStanding: 'known', nowStanding: 'new' }] }),
  ])
  const items = name => templateText(page._findings(page._packages.get([...page._packages.keys()].find(key => key.startsWith(`${name}@`))))).split('<li ').slice(1)
  const [runs, scripts, hosts, recent] = items('evil')
  assert.match(runs, /^class=risk-high data-tooltip=Runs code · High\nCode that runs other code or programs\.\nlib\/run\.js: child_process, eval\nAnd 2 more \.tooltipContent=/u, 'each kind by its name, how many more files')
  assert.match(runs, /<span class="advisory-tip-label"><code>lib\/run\.js<\/code><\/span><span>child_process, eval<\/span>/u, 'its path as code')
  assert.match(runs, /<div class="advisory-tip-note">And 2 more<\/div>/u)
  assert.match(scripts, /<span class="advisory-tip-label"><code>postinstall<\/code><\/span><span><code>node setup\.js<\/code><\/span>/u, 'a script and its command as code')
  assert.match(hosts, /data-tooltip=Exfiltration host · Critical\n[^\n]*\nlib\/send\.js: webhook\.site /u, 'a service by its name')
  assert.match(recent, /data-tooltip=Too new · High\nPublished too recently to trust yet\.\nPublished: Nov 28, 2026 /u, 'when, as the scan told it')
  const [deprecated, unpopular, publisher] = items('old')
  assert.match(publisher, /data-tooltip=Publisher changed · Critical\n[^\n]*\nBefore: ~sindresorhus, publishes a top package\nNow: ~mallory, new to the package /u)
  assert.match(publisher, /<span class=npm-compare-account is-known>~sindresorhus<\/span>, publishes a top package[^]*<span class=npm-compare-account is-unknown>~mallory<\/span>, new to the package/u,
    'each account in its standing\'s color, as the package\'s page tints it')
  assert.match(deprecated, /data-tooltip=Deprecated · Critical\nnpm marks this version deprecated\.\nnpm says: Use new instead /u)
  assert.match(unpopular, /data-tooltip=Unpopular · High\nFew downloads: outside npm’s top 20,000 packages\. It raises the score of what else is found, and nothing alone\. \.tooltipContent=/u, 'one kept before its detail was, what it is alone')
  const [handed, env, invisible, uncounted] = items('handed')
  assert.match(handed, /data-tooltip=Trusted publisher lost · Critical\n[^\n]*\nBefore: GitHub Actions\nNow: ~mallory /u)
  assert.match(env, /data-tooltip=Whole environment · Critical\nCode that reads out the whole environment\.\na\.js: process\.env, by /u)
  assert.match(invisible, /data-tooltip=Invisible characters · High\n[^\n]*\nb\.js: 3,000 characters /u)
  assert.match(uncounted, /\nDownloads: None counted by npm yet /u)
  // What an install runs: its own scripts, a bundled package's under its
  // directory, a command new to its build; those npm doesn't list, with what it
  // lists; and a new dependency whose package calls for a look.
  const [installs, unlisted, fresh] = items('built')
  assert.match(installs, /data-tooltip=Install scripts · High\n[^\n]*\ninstall: node-gyp rebuild\nnode_modules\/helper postinstall: node run\.js\nbinding\.gyp, new: node steal\.js\nIn a major release /u)
  assert.match(unlisted, /data-tooltip=Unlisted scripts · Critical\nIts package\.json runs install scripts npm’s registry doesn’t list for it\.\ninstall: node steal\.js, npm lists node-gyp-build\npostinstall: node more\.js, npm lists none /u)
  assert.match(fresh, /data-tooltip=New deps · Critical\nDependencies new since the version before whose packages call for a look\.\nplain-crypto-js: \^4\.2\.1, a new package\nold-native: \^2\.0\.0 /u)
  // A deep file's path takes the row, its value beneath, as beside it neither would read; a short one's beside it.
  const deep = 'vendor/flatmap-stream/dist/compiled/esm/internal/adapters.min.js'
  page._apply(riskLine('evil', '1.0.0', { severity: 'high', score: 50, findings: [
    { id: 'held-runs-code', severity: 'high', files: [{ path: 'lib/run.js', kinds: ['eval'] }, { path: deep, kinds: ['eval'] }], count: 2 }] }))
  const [deepRuns] = items('evil')
  assert.match(deepRuns, /<span class="advisory-tip-label"><code>lib\/run\.js<\/code><\/span><span>eval<\/span>/u, 'a short path beside its value')
  assert.match(deepRuns, new RegExp(String.raw`<span class="advisory-tip-label is-wide"><code>${deep.replaceAll('.', '\\.')}</code></span><span class="advisory-tip-wide">eval</span>`, 'u'), 'a deep one across, its value beneath')
})

test('an advisory\'s title tells in its tooltip all its id\'s does, however wide it shows', () => {
  const page = riskPage({ _tab: 'advisories', _kind: 'all' }, [
    ...oneLockfile(locked('ms', '2.0.0')),
    advisoriesLine(LOCK, [{ id: 'GHSA-w9mr-4mfr-499f', name: 'ms', title: 'Vercel ms Inefficient Regular Expression Complexity',
      severity: 'moderate', url: 'https://github.com/advisories/GHSA-w9mr-4mfr-499f', aliases: ['CVE-2017-20162'], versions: ['2.0.0'], malware: false }]),
  ])
  const text = drawn(page)
  const [, said, tip] = /<td><span class="risk-clip" data-tooltip=([^]*?) \.tooltipContent=([^]*?)>Vercel ms Inefficient Regular Expression Complexity<\/span><\/td>/u.exec(text) ?? []
  assert.match(said ?? '', /^CVE-2017-20162 · Moderate\nVercel ms Inefficient Regular Expression Complexity\nVersions: 2\.0\.0\nAlso: GHSA-w9mr-4mfr-499f/u, 'its id\'s, as text')
  assert.match(tip, /^<div class="advisory-tip">[^]*?<span>CVE-2017-20162<\/span>[^]*?<div class="advisory-tip-title">Vercel ms/u, 'and as markup, not only where cut short')
  assert.doesNotMatch(text, /data-tooltip-truncated data-tooltip=Vercel/u)
})

test('why npm’s advisories couldn’t be had for lockfiles is told in its tooltip, those failing alike together', () => {
  const paths = ['a/yarn.lock', 'b/yarn.lock', 'c/yarn.lock']
  const page = riskPage({ _tab: 'advisories', _kind: 'all' }, [
    reposLine('org/one'), repoLine(paths),
    ...paths.map(path => lockfileLine(path, [locked('ms', '2.0.0')])),
    { ...advisoriesLine(paths[0], 'upstream-timeout'), detail: 'No answer from npm’s registry and OSV within 30 s' },
    ...paths.slice(1).map(path => ({ ...advisoriesLine(path, 'upstream-unavailable'), detail: 'OSV answered 400' })),
  ])
  assert.match(drawn(page), new RegExp(String.raw`npm’s advisories couldn’t be had for <span data-tooltip=npm’s advisories couldn’t be had
Timed out \(No answer from npm’s registry and OSV within 30 s\): org/one/a/yarn\.lock
Failed \(OSV answered 400\): org/one/b/yarn\.lock, org/one/c/yarn\.lock \.tooltipContent=[^]*?>3 lockfiles</span>\.`, 'u'))
  page._apply(advisoriesLine('a/yarn.lock', []))
  page._apply(advisoriesLine('b/yarn.lock', []))
  assert.match(drawn(page), /couldn’t be had for <span data-tooltip=npm’s advisories couldn’t be had\nFailed \(OSV answered 400\): org\/one\/c\/yarn\.lock [^]*?>org\/one\/c\/yarn\.lock<\/span>\./u,
    'one had since no longer named')
})

test('packages only devDependencies need, in every lockfile that locks them, are tagged dev and listed by their risk among the rest; their advisories toggled apart, malware\'s shown either way', () => {
  const page = riskPage({ _tab: 'packages', _filter: 'all' }, [
    reposLine('org/one'), repoLine([LOCK, 'web/pnpm-lock.yaml']),
    lockfileLine(LOCK, [locked('left-pad', '1.3.0'), locked('mocha', '10.0.0', { dev: true }), locked('eslint', '9.0.0', { dev: true }),
      locked('crossenv', '1.0.0', { dev: true })]),
    lockfileLine('web/pnpm-lock.yaml', [locked('mocha', '10.0.0'), locked('eslint', '9.0.0', { dev: true })]),
    riskLine('left-pad', '1.3.0', { severity: 'moderate', score: 5, findings: [{ id: 'deprecated', severity: 'moderate' }] }),
    riskLine('mocha', '10.0.0'),
    riskLine('eslint', '9.0.0', { severity: 'high', score: 60, findings: [{ id: 'too-new', severity: 'high' }] }),
    riskLine('crossenv', '1.0.0', { severity: 'critical', score: 100, findings: [{ id: 'malware', severity: 'critical', takenDown: true }] }),
    advisoriesLine(LOCK, [advisoryOf('eslint', ['9.0.0'], { severity: 'critical' }), advisoryOf('left-pad', ['1.3.0'], { severity: 'low' }),
      advisoryOf('crossenv', ['1.0.0'], { severity: 'critical', malware: true })]),
  ])
  assert.deepEqual([...page._packages.values()].map(row => [row.name, row.dev]), [['left-pad', false], ['mocha', false], ['eslint', true], ['crossenv', true]],
    'dev only where every lockfile locks it so')
  assert.deepEqual(metricOf(page, 'Advisories'), { label: 'Advisories', value: 3,
    bar: [['malware', 1], ['prod', 1], ['dev', 1]], split: [['malware', 1], ['prod', 1], ['dev', 1]] }, 'malware, then those production takes, then those only devDependencies need')
  assert.deepEqual(page._rows().map(row => [row.name, row.dev]), [['crossenv', true], ['eslint', true], ['left-pad', false], ['mocha', false]],
    'by their risk alone: a riskier one only devDependencies need above a less risky one production takes')
  const text = drawn(page)
  assert.match(text, />eslint<span class="risk-version">@9\.0\.0<\/span><\/a><span class="risk-dev" data-tooltip=Only devDependencies need it[^>]*>dev<\/span>/u)
  assert.doesNotMatch(text, />mocha<span class="risk-version">@10\.0\.0<\/span><\/a><span class="risk-dev"/u)
  assert.deepEqual(page._advisoryRows().map(row => [row.id, row.dev]), [['GHSA-crossenv', true], ['GHSA-left-pad', false]],
    'production\'s, malware first though only devDependencies need it')
  page._tab = 'advisories'
  assert.doesNotMatch(drawn(page), />eslint<\/a>/u, 'development\'s alone')
  page._kind = 'development'
  assert.deepEqual(page._advisoryRows().map(row => [row.id, row.dev]), [['GHSA-crossenv', true], ['GHSA-eslint', true]], 'development\'s, malware among them')
  const advisories = drawn(page)
  assert.match(advisories, />eslint<\/a><span class="risk-dev" data-tooltip=Only devDependencies need these versions[^>]*>dev</u, 'the version apart, as its column has it')
  assert.match(advisories, /aria-label=Which advisories>[^]*?aria-pressed=false[^]*?>All<span class="n">3<\/span><\/button>[^]*?aria-pressed=false[^]*?>Prod<span class="n">2<\/span><\/button>[^]*?aria-pressed=true[^]*?>Dev<span class="n">2<\/span><\/button><button[^]*?>Actions<span class="n">0<\/span><\/button><\/div><div class="risk-search"><input type="search"/u,
    'beside the search, all first as of packages, then the actions\', each saying how many')
  page._kind = 'all'
  assert.deepEqual(page._advisoryRows().map(row => [row.id, row.dev]), [['GHSA-crossenv', true], ['GHSA-eslint', true], ['GHSA-left-pad', false]], 'all, dev where production\'s has none')
  assert.match(drawn(page), /<td class="mono risk-versions">9\.0\.0<\/td>/u, 'its versions in a column that wraps')
})

test('an advisory is shown with the versions of each kind it affects, and the lockfiles that told it of them: those production takes, whatever its lockfile doesn\'t say, or those only devDependencies need', () => {
  const debug = (path, ...versions) => advisoriesLine(path, [advisoryOf('debug', versions)])
  const page = riskPage({}, [
    reposLine('org/one'), repoLine(['pnpm-lock.yaml', 'web/pnpm-lock.yaml', 'yarn.lock']),
    lockfileLine('pnpm-lock.yaml', [locked('debug', '4.3.4'), locked('debug', '2.6.9', { dev: true })]),
    lockfileLine('web/pnpm-lock.yaml', [locked('debug', '4.4.0', { dev: true })]),
    // Yarn 1's lockfile says nothing of what devDependencies alone need.
    lockfileLine('yarn.lock', [locked('debug', '2.6.9')]),
    debug('pnpm-lock.yaml', '2.6.9', '4.3.4'), debug('web/pnpm-lock.yaml', '4.4.0'), debug('yarn.lock', '2.6.9'),
  ])
  const shown = () => page._advisoryRows().map(row => [row.id, [...row.versions], row.dev, [...row.usedIn]])
  assert.deepEqual(shown(), [['GHSA-debug', ['2.6.9', '4.3.4'], false, ['org/one/pnpm-lock.yaml', 'org/one/yarn.lock']]])
  page._kind = 'development'
  // 2.6.9 production's in yarn.lock, devDependencies' alone in pnpm-lock.yaml: of each kind with its own.
  assert.deepEqual(shown(), [['GHSA-debug', ['2.6.9', '4.4.0'], true, ['org/one/pnpm-lock.yaml', 'org/one/web/pnpm-lock.yaml']]],
    'the lockfiles only devDependencies need a version in, not one production takes it in')
  page._kind = 'all'
  assert.deepEqual(shown(), [['GHSA-debug', ['2.6.9', '4.3.4', '4.4.0'], false, ['org/one/pnpm-lock.yaml', 'org/one/web/pnpm-lock.yaml', 'org/one/yarn.lock']]], 'all, every version and lockfile')
})

test('the progress counts packages only devDependencies need apart from the rest, where there are any, one a later lockfile needs otherwise among the rest', () => {
  const page = riskPage({ _state: 'running' }, [reposLine('org/one'), repoLine([LOCK, WEB, 'docs/package-lock.json']),
    lockfileLine(LOCK, [locked('left-pad', '1.3.0'), locked('is-number', '7.0.0'), locked('mine', '1.0.0', { source: 'git', dev: true })]),
    riskLine('left-pad', '1.3.0', { severity: 'moderate', score: 5, findings: [{ id: 'deprecated', severity: 'moderate' }] })])
  // Each metric as its label, value, of how many, bar and split say it.
  const metrics = () => page._metrics().map(({ label, value, of, bar, split }) => [label, of === undefined ? `${value}` : `${value}/${of}`, bar, split ?? null])
  assert.deepEqual(metrics(), [['Repositories', '1/1', [['read', 1]], [['lockfiles', 1, 3]]],
    ['Packages', '1/2', [['prod', 1], ['dev', 0]], [['prod', 1, 2]]], ['Flagged', '1', [['prod', 1], ['dev', 0]], [['prod', 1]]]],
    'none of devDependencies alone: none said')
  page._apply(lockfileLine(WEB, [locked('mocha', '10.0.0', { dev: true }), locked('eslint', '9.0.0', { dev: true })]))
  page._apply(riskLine('eslint', '9.0.0', { severity: 'high', score: 60, findings: [{ id: 'too-new', severity: 'high' }], stale: { assessedAt: 1 } }))
  assert.deepEqual(metrics(), [['Repositories', '1/1', [['read', 1]], [['lockfiles', 2, 3]]],
    ['Packages', '2/4', [['prod', 1], ['dev', 1]], [['prod', 1, 2], ['dev', 1, 2]]], ['Flagged', '2', [['prod', 1], ['dev', 1]], [['prod', 1], ['dev', 1]]],
    ['Stale', '1', [['prod', 0], ['dev', 0]], [['dev', 1]]]])
  // docs needs eslint otherwise: it is among the rest from now on.
  page._apply(lockfileLine('docs/package-lock.json', [locked('eslint', '9.0.0')]))
  assert.deepEqual(metrics(), [['Repositories', '1/1', [['read', 1]], [['lockfiles', 3, 3]]],
    ['Packages', '2/4', [['prod', 2], ['dev', 0]], [['prod', 2, 3], ['dev', 0, 1]]], ['Flagged', '2', [['prod', 2], ['dev', 0]], [['prod', 2]]],
    ['Stale', '1', [['prod', 0], ['dev', 0]], [['prod', 1]]]])
  // Drawn: each metric, its label and count, the slash a little apart, its split said to a screen reader, and its bar a segment each of those
  // there are; its tooltip a line each part, the count aligned, and its notes.
  const text = drawn(page)
  assert.match(text, /<div class="risk-scan"><span class="risk-state" role="status" data-state=running>Scanning<\/span><button type="button" class="risk-scan-action" @click=[^]*?>Stop<\/button><\/div>/u,
    'the state and what stops the scan, as one')
  page._parts = 3
  assert.match(drawn(page), /data-state=running>Scanning<\/span>/u, 'which of the server\'s parts it is in not said')
  assert.match(text, /data-tooltip=3\/3 lockfiles\. [^]*?Repositories<\/span>\s*<span class="risk-metric-value">1<span class="risk-metric-of"><span class="risk-metric-slash">\/<\/span>1<\/span><span class="sr-only"> 3\/3 lockfiles\.<\/span><\/span>\s*<span class="risk-bar" aria-hidden="true"><span class=risk-bar-read/u, 'the lockfiles read told with the repositories')
  assert.match(text, /data-tooltip=2\/3 prod, 0\/1 dev\. \.tooltipContent=<div class="tooltip-counts"><span class="tooltip-count">2<span class="tooltip-count-of"><span class="tooltip-slash">\/<\/span>3<\/span><\/span><span>prod<\/span><span class="tooltip-count">0<span class="tooltip-count-of"><span class="tooltip-slash">\/<\/span>1<\/span><\/span><span>dev<\/span><\/div>>/u)
  assert.match(text, /<span class="risk-metric-label">Flagged<\/span>\s*<span class="risk-metric-value">2<span class="sr-only"> 2 prod\.<\/span><\/span>\s*<span class="risk-bar" aria-hidden="true"><span class=risk-bar-prod[^<]*<\/span><\/span>/u)
  assert.match(text, /<span class="tooltip-count">1<\/span><span>prod<\/span><\/div><div class="tooltip-counts-note">Assessed over an hour ago; to be assessed again once the rest are\.<\/div><div class="tooltip-counts-note">0 of 1 assessed again\.<\/div>>/u)
})

// The server answering a scan's `parts`, one a request, each but the last
// ending in `continue`: the addresses asked, but the report catalog's, in `read`.
function partsServed(t, parts, read = []) {
  const asked = []
  t.mock.method(globalThis, 'fetch', url => {
    const catalog = noReports(url, read)
    if (catalog) return catalog
    asked.push(new URL(String(url), 'https://triage.test'))
    return Promise.resolve(ndjson([...parts[asked.length - 1], { type: asked.length < parts.length ? 'continue' : 'done' }]))
  })
  return asked
}

// A page that scanned what the server answered in `parts`, and what it asked.
async function scannedInParts(t, parts) {
  const asked = partsServed(t, parts), page = newRiskPage()
  await page.start()
  return { page, asked }
}

test('a scan the server answers in parts is asked again from where it stopped, what it told kept, until done', async t => {
  const { page, asked } = await scannedInParts(t, [
    [...oneLockfile(locked('debug', '4.4.0'), locked('ms', '2.1.3')), riskLine('debug', '4.4.0')],
    [reposLine('org/one'), repoLine([LOCK]), riskLine('ms', '2.1.3', { score: 3 })],
  ])
  assert.deepEqual(asked.map(url => url.pathname), ['/api/admin/repositories/risk', '/api/admin/repositories/risk'])
  assert.equal(page._state, 'done')
  assert.equal(page._error, null)
  assert.deepEqual([...page._packages.values()].map(row => [row.name, row.risk?.score]), [['debug', 0], ['ms', 3]], 'the first part\'s kept')
  assert.equal(page._repos.get(1).lockfiles.get('package-lock.json').packages, 2, 'its lockfile as the first part read it')
})

test('a scan whose parts go on finding nothing more stops, rather than asking again until MAX_PARTS', async t => {
  const part = [...oneLockfile(locked('debug', '4.4.0')), riskLine('debug', '4.4.0', { stale: { assessedAt: 1 } })]
  const { page, asked } = await scannedInParts(t, Array.from({ length: 10 }, () => part))
  assert.equal(asked.length, 4, 'the first part, then three finding nothing more')
  assert.equal(page._state, 'stopped')
  assert.match(page._error, /last 3 parts found nothing more/u)
  assert.equal(page._packages.get('debug@4.4.0\0').risk.stale.assessedAt, 1, 'what was told kept')
})

test('a scan\'s first part asks for what the server kept of the last, shown at once, no line saying when it was scanned shifting the page, till each repository is read anew; its progress of those read anew alone', async t => {
  const anew = oneLockfile(locked('debug', '4.4.0')).slice(1).concat(advisoriesLine(LOCK, []))
  const at = Date.now() - 3 * 60 * 60_000, kept = anew.map(line => ({ ...line, kept: at }))
  const page = riskPage({ _state: 'running', _tab: 'packages', _filter: 'all' }, [reposLine('org/one', 'org/two'), ...kept])
  assert.doesNotMatch(drawn(page), /Shown as scanned|ago;/u, 'no line saying when')
  assert.match(drawn(page), /debug<span class="risk-version">@4\.4\.0/u, 'its packages shown')
  assert.deepEqual([page._counts().reposRead, page._counts().lockfilesRead, page._told()], [0, 0, 0], 'none read anew yet')
  for (const line of anew) page._apply(line)
  assert.doesNotMatch(drawn(page), /Shown as scanned/u, 'read anew')
  assert.deepEqual([page._counts().reposRead, page._counts().lockfilesRead, page._told()], [1, 1, 3])
  page._state = 'stopped'
  page._apply({ ...kept[0], id: 2 })
  assert.doesNotMatch(drawn(page), /Shown as scanned/u, 'stopped before it was, none either')

  const { page: scanning, asked } = await scannedInParts(t, [[reposLine('org/one'), ...kept, ...anew], [reposLine('org/one'), riskLine('debug', '4.4.0')]])
  assert.deepEqual(asked.map(url => url.searchParams.get('kept')), ['1', null], 'by the first part alone')
  assert.equal(scanning._state, 'done')
})

test('a scan is asked for packed (risk-lines.js); what it tells again just as it was kept is taken as read, its rows and advisories left as they were', async t => {
  const at = Date.now() - 60 * 60_000
  const told = [repoLine([LOCK]), lockfileLine(LOCK, [locked('debug', '4.4.2')]),
    stasisLine({ path: 'stasis.config.json', dependencies: [{ name: 'debug', version: '4.4.2' }] }),
    advisoriesLine(LOCK, [advisoryOf('debug', ['4.4.2'], { ecosystem: 'npm', aliases: [], cwe: [], malware: true })])]
  const pack = riskLinePacker()
  const asked = partsServed(t, [[reposLine('org/one'), ...told.map(line => ({ ...line, kept: at })), ...structuredClone(told)].map(line => pack(line))])
  const page = newRiskPage()
  const apply = page._apply.bind(page), seen = []
  page._apply = line => { apply(line); seen.push([line.type, page._told(), [...page._advisories.values()][0]]) }
  // Its reports, once read, tell its advisories anew.
  page._readReports = () => {}
  await page.start()
  assert.deepEqual([asked.map(url => url.searchParams.get('packed')), page._state], [['1'], 'done'])
  assert.deepEqual(seen.map(([type, count]) => [type, count]), [['repos', 0], ...told.map(line => [line.type, 0]), ['repo', 1], ['lockfile', 2], ['stasis', 3], ['advisories', 4], ['done', 4]], 'counted once told anew')
  assert.ok(seen.slice(4).every(([, , row]) => row && row === seen[4][2]), 'the very advisory')
  assert.deepEqual([...page._packages.values()].map(row => [row.name, [...row.malware]]), [['debug', ['GHSA-debug']]])
})

test('a package\'s risk told of what was kept is kept for it when its repository, read anew, moved on since: the scan tells each risk once', () => {
  const at = Date.now() - 60 * 60_000
  const [repos, repo, lockfile] = oneLockfile(locked('debug', '4.4.0'))
  const page = riskPage({}, [repos, { ...repo, kept: at }, { ...lockfile, kept: at },
    riskLine('debug', '4.4.0', { severity: 'high', score: 40, findings: [{ id: 'too-new', severity: 'high' }], stale: { assessedAt: at } }),
    // Read anew at another commit: its lockfile forgotten, then told again.
    repoLine([LOCK], 1, 'b'), lockfile])
  const row = page._packages.get('debug@4.4.0\0')
  assert.deepEqual([row.risk.score, row.risk.stale, row.wasStale], [40, { assessedAt: at }, true], 'as told, stale and all')
  // One told before any lockfile lists its package has it once one does.
  page._apply(riskLine('ms', '2.1.3', { score: 2 }))
  page._apply(lockfileLine(LOCK, [locked('debug', '4.4.0'), locked('ms', '2.1.3')]))
  assert.equal(page._packages.get('ms@2.1.3\0').risk.score, 2)
})

test('a repository told again at another commit, its branch moved on between parts, tells only what that commit locks', async t => {
  const { page } = await scannedInParts(t, [
    [reposLine('org/one'), repoLine([LOCK, WEB]), lockfileLine(LOCK, [locked('debug', '4.4.0'), locked('ms', '2.1.3')]), lockfileLine(WEB, [locked('ms', '2.1.3')]),
      advisoriesLine(LOCK, [advisoryOf('debug', ['4.4.0'], { malware: true })])],
    [reposLine('org/one'), repoLine([LOCK], 1, 'b'), lockfileLine(LOCK, [locked('debug', '4.4.1')]), advisoriesLine(LOCK, [])],
  ])
  assert.equal(page._state, 'done')
  assert.deepEqual([...page._packages.values()].map(row => [`${row.name}@${row.version}`, [...row.usedIn], row.malware]),
    [['debug@4.4.1', ['org/one/package-lock.json'], undefined]], 'what the earlier commit locked forgotten')
  assert.equal(page._advisories.size, 0)
  assert.deepEqual([...page._repos.get(1).lockfiles.keys()], [LOCK])
})

test('a lockfile, or its advisories, that a part couldn\'t read and a later one did is told read', async t => {
  const opening = [reposLine('org/one'), repoLine([LOCK, WEB]), lockfileLine(WEB, [locked('ms', '2.1.3')])]
  const { page } = await scannedInParts(t, [
    [...opening, lockfileLine(LOCK, 'github-unreachable'), advisoriesLine(WEB, 'upstream-unavailable')],
    [...opening, lockfileLine(LOCK, [locked('debug', '4.4.0')]), advisoriesLine(LOCK, []), advisoriesLine(WEB, [])],
  ])
  const { lockfiles } = page._repos.get(1)
  assert.deepEqual([lockfiles.get(LOCK).error, lockfiles.get(LOCK).packages], [null, 1])
  assert.equal(lockfiles.get(WEB).advisoriesError, null)
})

test('parts telling lockfiles\' advisories alone, or why they couldn\'t be had, go on, as they find more', async t => {
  const paths = ['a/package-lock.json', 'b/package-lock.json', 'c/package-lock.json']
  const read = [reposLine('org/one'), repoLine(paths), ...paths.map(path => lockfileLine(path, [locked('ms', '2.1.3')]))]
  for (const advisories of [[], 'upstream-unavailable']) {
    const { page, asked } = await scannedInParts(t, [read, ...paths.map(path => [...read, advisoriesLine(path, advisories)]), read])
    assert.equal(page._error, null)
    assert.equal(page._state, 'done')
    assert.equal(asked.length, 5)
  }
})

test('a lockfile a later part no longer lists, at the same commit, as a team\'s directories changed, has what it told forgotten', async t => {
  const { page } = await scannedInParts(t, [
    [reposLine('org/one'), repoLine([LOCK, WEB]), lockfileLine(LOCK, [locked('debug', '4.4.0')]), lockfileLine(WEB, [locked('debug', '4.4.0'), locked('ms', '2.1.3')])],
    oneLockfile(locked('debug', '4.4.0')),
  ])
  assert.deepEqual([...page._packages.values()].map(row => [`${row.name}@${row.version}`, [...row.usedIn]]), [['debug@4.4.0', ['org/one/package-lock.json']]])
  assert.deepEqual([...page._repos.get(1).lockfiles.keys()], [LOCK])
})

test('a lockfile\'s advisories told again otherwise, as audited again over an hour on, replace those it told', async t => {
  const read = oneLockfile(locked('debug', '4.4.0'), locked('ms', '2.1.3')), vulnerable = advisoryOf('ms', ['2.1.3'])
  const { page } = await scannedInParts(t, [[...read, advisoriesLine(LOCK, [advisoryOf('debug', ['4.4.0'], { malware: true }), vulnerable])],
    [...read, advisoriesLine(LOCK, [vulnerable])]])
  assert.deepEqual([...page._advisories.keys()], ['GHSA-ms\0ms'], 'the one withdrawn forgotten')
  assert.equal(page._packages.get('debug@4.4.0\0').malware, undefined, 'and its malware')
})

test('a repository a later part no longer lists, as disconnected or no longer the team\'s, has what it told forgotten', async t => {
  const [repos, ...one] = [...oneLockfile(locked('debug', '4.4.0')), advisoriesLine(LOCK, [])]
  const { page } = await scannedInParts(t, [[reposLine('org/one', 'org/two'), ...one, repoLine([LOCK], 2, 'b'), lockfileLine(LOCK, [locked('ms', '2.1.3')], 2)], [repos, ...one]])
  assert.deepEqual([...page._repos.keys()], [1])
  assert.deepEqual([...page._packages.values()].map(row => row.name), ['debug'])
})

test('a repository a later part lists by another name, as renamed, is told by it', async t => {
  const [, ...read] = oneLockfile(locked('debug', '4.4.0'))
  const { page } = await scannedInParts(t, [[reposLine('org/one'), ...read], [reposLine('org/uno'), ...read]])
  assert.equal(page._repos.get(1).fullName, 'org/uno')
  assert.deepEqual([...page._packages.values()].map(row => [...row.usedIn]), [['org/uno/package-lock.json']])
})

test('a package a later part no longer has a lockfile need otherwise than devDependencies is tagged dev', async t => {
  const eslint = locked('eslint', '9.0.0', { dev: true })
  const { page } = await scannedInParts(t, [
    [reposLine('org/one'), repoLine([LOCK, WEB]), lockfileLine(LOCK, [eslint]), lockfileLine(WEB, [locked('eslint', '9.0.0')])], oneLockfile(eslint)])
  assert.deepEqual([...page._packages.values()].map(row => [row.name, row.dev]), [['eslint', true]])
})

test('a repository a later part fails to read, as its access is withdrawn, has what it told before forgotten', async t => {
  const { page } = await scannedInParts(t, [[...oneLockfile(locked('debug', '4.4.0')), advisoriesLine(LOCK, [])],
    [reposLine('org/one'), { type: 'repo', id: 1, error: 'no-repository' }]])
  assert.deepEqual([page._repos.get(1).error, page._repos.get(1).lockfiles, page._packages.size], ['no-repository', null, 0])
})

test('a team is chosen among buttons, as the scope is, where there are five or fewer, else from a list, hidden ones not offered', () => {
  const page = newRiskPage()
  // With a hidden one besides, never offered nor counted.
  const teams = count => [...Array.from({ length: count }, (_, at) => ({ id: `t${at}`, name: `Team ${at}`, hidden: false })), { id: 'h', name: 'Hidden', hidden: true }]
  const picker = () => drawn(page).match(/<div class="risk-scope segmented" role="group" aria-label="Which team">.*?<\/div>|<select aria-label="Which team".*?<\/select>/su)?.[0]
  page._choose('team', 't2')
  assert.match(picker(), /^<select/u, 'a list while the teams load')
  page._choices = { teams: teams(5), repos: [] }
  const buttons = [...picker().matchAll(/aria-pressed=(\w+)[^]*?team\.id\)>([^<]+)<\/button>/gu)].map(([, pressed, name]) => [name, pressed === 'true'])
  assert.deepEqual(buttons, [['Team 0', false], ['Team 1', false], ['Team 2', true], ['Team 3', false], ['Team 4', false]])
  page._choices = { teams: teams(6), repos: [] }
  assert.match(picker(), /^<select/u, 'six: a list')
  assert.match(picker(), /<option value=t5/u)
  assert.doesNotMatch(picker(), /Hidden|value=h\b/u)
  page._choices = { teams: teams(0), repos: [] }
  assert.match(picker(), /^<select[^]*Choose a team/u, 'none: the list, empty')
  // A scan of it done, the team chosen again keeps what it found; another doesn't.
  page._state = 'done'
  page._apply(reposLine('org/one'))
  page._choose('team', 't2')
  assert.deepEqual([page._state, page._repos.size], ['done', 1])
  page._choose('team', 't3')
  assert.deepEqual([page._state, page._repos.size], ['idle', 0])
})

test('the list of teams shows the one scanned whichever was picked in it before, as Back goes to another', () => {
  const page = new (customElements.get('managed-admin-repo-risk'))()
  page._choices = { teams: Array.from({ length: 6 }, (_, at) => ({ id: `t${at}`, name: `Team ${at}`, hidden: false })), repos: [] }
  // The list's own option, of none, then each team's.
  const shown = () => templates(page._teamPicker(false, '')).map(template => liveAt(template, '.selected'))
  page._choose('team', 't1')
  assert.deepEqual(shown(), [false, false, true, false, false, false, false])
  page._choose('team')
  assert.deepEqual(shown(), [true, false, false, false, false, false, false])
})

test('teams are offered those with the most repositories first, a repository counted once however many of its directories a team holds', () => {
  const page = newRiskPage()
  const team = (id, ...repoIds) => ({ id, name: `Team ${id}`, hidden: false, repos: repoIds.map((repoId, at) => ({ repoId, fullName: `org/${repoId}`, path: `dir${at}` })) })
  page._choose('team')
  const offered = () => [...drawn(page).matchAll(/team\.id\)>Team (\w+)<\/button>|<option value=(\w+)/gu)].map(([, button, option]) => button ?? option)
  page._choices = { teams: [team('a', 1), team('b', 1, 1, 1), team('c', 1, 2, 3), team('d'), team('e', 4, 5)], repos: [] }
  assert.deepEqual(offered(), ['c', 'e', 'a', 'b', 'd'], 'as buttons, ties as listed')
  page._choices = { teams: [...page._choices.teams, team('f', 6, 7, 8, 9)], repos: [] }
  assert.deepEqual(offered(), ['f', 'c', 'e', 'a', 'b', 'd'], 'in the list alike')
})

test('packages are shown all in one list, or those production takes, or those only devDependencies need, as toggled beside the filter, malware either way', () => {
  const page = riskPage({ _tab: 'packages', _filter: 'all' }, [
    ...oneLockfile(locked('left-pad', '1.3.0'), locked('eslint', '9.0.0', { dev: true }), locked('crossenv', '1.0.0', { dev: true })),
    riskLine('left-pad', '1.3.0'),
    riskLine('eslint', '9.0.0', { severity: 'high', score: 60, findings: [{ id: 'too-new', severity: 'high' }] }),
    riskLine('crossenv', '1.0.0', { severity: 'critical', score: 100, findings: [{ id: 'malware', severity: 'critical', takenDown: true }] }),
  ])
  const names = () => page._rows().map(row => row.name)
  assert.deepEqual(names(), ['crossenv', 'eslint', 'left-pad'], 'all, by their risk alone')
  assert.match(drawn(page), /aria-label=Which packages>[^]*?aria-pressed=true[^]*?>All<span class="n">3<\/span>[^]*?>Prod<span class="n">2<\/span>[^]*?>Dev<span class="n">2<\/span><\/button><\/div>\s*<div class="risk-scope segmented" role="group" aria-label=Show packages>/u,
    'beside the filter, each saying how many in a balloon')
  page._kind = 'production'
  assert.deepEqual(names(), ['crossenv', 'left-pad'])
  page._kind = 'development'
  assert.deepEqual(names(), ['crossenv', 'eslint'])
})

test('a mirror\'s copy differing from npm\'s is flagged critical and listed first but for malware, not as one that couldn\'t be assessed', () => {
  const mirror = { source: 'mirror', from: 'https://npm.example.com/x.tgz', integrity: 'sha512-mirror' }
  const page = riskPage({ _tab: 'packages', _filter: 'all' }, [
    ...oneLockfile(locked('left-pad', '1.3.0', mirror), locked('debug', '4.4.0'), locked('crossenv', '1.0.0'), locked('ms', '2.1.3'),
      locked('zod', '3.0.0', { ...mirror, dev: true }), locked('acorn', '8.0.0')),
    riskLine('left-pad', '1.3.0', { integrity: 'sha512-mirror', error: 'integrity-mismatch' }),
    // Only devDependencies need it: listed first all the same.
    riskLine('zod', '3.0.0', { integrity: 'sha512-mirror', error: 'integrity-mismatch' }),
    // Enough critical findings score 100 too, not ahead of malware or a copy differing from npm's.
    riskLine('acorn', '8.0.0', { severity: 'critical', score: 100,
      findings: ['held-exfiltration', 'held-credentials', 'held-remote', 'held-obfuscated', 'held-ip-lookup', 'held-runs-code', 'binary-code', 'new-hosts'].map(id => ({ id, severity: 'critical' })) }),
    riskLine('debug', '4.4.0', { severity: 'critical', score: 90, findings: [{ id: 'held-exfiltration', severity: 'critical' }] }),
    riskLine('crossenv', '1.0.0', { severity: 'critical', score: 100, findings: [{ id: 'malware', severity: 'critical', takenDown: true }] }),
    riskLine('ms', '2.1.3', { error: 'upstream-unavailable' }),
  ])
  assert.deepEqual(page._rows().map(row => row.name), ['crossenv', 'left-pad', 'zod', 'acorn', 'debug', 'ms'])
  assert.ok(differs(page._packages.get('left-pad@1.3.0\0sha512-mirror')))
  page._kind = 'production'
  assert.ok(page._rows().some(row => row.name === 'zod'), 'shown either way, as malware is')
  page._kind = 'all'
  page._filter = 'flagged'
  assert.deepEqual(page._rows().map(row => row.name), ['crossenv', 'left-pad', 'zod', 'acorn', 'debug', 'ms'], 'flagged, and those that couldn\'t be assessed')
  page._filter = 'failed'
  assert.deepEqual(page._rows().map(row => row.name), ['ms'], 'not among those that couldn\'t be assessed')
  page._filter = 'all'
  assert.match(drawn(page), /<li class="risk-critical" data-tooltip=Differs from npm’s · Critical\nIts lockfile’s integrity, from a mirror, doesn’t match npm’s[^]*?\.tooltipContent=<div class="advisory-tip">[^]*?<\/div>>Differs from npm’s<\/li>/u)
  assert.deepEqual(metricOf(page, 'Flagged'), { label: 'Flagged', value: 5, bar: [['prod', 4], ['dev', 1]], split: [['prod', 4], ['dev', 1]], tone: 'high' })
  // Told stale, then not assessed again: still flagged.
  page._apply(riskLine('left-pad', '1.3.0', { integrity: 'sha512-mirror', error: 'integrity-mismatch', stale: { assessedAt: 1 } }))
  page._apply(riskLine('left-pad', '1.3.0', { integrity: 'sha512-mirror', error: 'npm-busy' }))
  assert.ok(differs(page._packages.get('left-pad@1.3.0\0sha512-mirror')), 'kept where it couldn\'t be assessed again')
  assert.deepEqual(metricOf(page, 'Flagged'), { label: 'Flagged', value: 5, bar: [['prod', 4], ['dev', 1]], split: [['prod', 4], ['dev', 1]], tone: 'high' })
})

test('a lockfile a package or advisory is used in links to it on GitHub, at the commit read, as a package\'s name does', () => {
  const page = riskPage({ _tab: 'packages', _filter: 'all' }, [
    reposLine('org/one'), repoLine(['apps/web #1/pnpm-lock.yaml'], 1, 'c'),
    lockfileLine('apps/web #1/pnpm-lock.yaml', [locked('left-pad', '1.3.0')]),
    advisoriesLine('apps/web #1/pnpm-lock.yaml', [advisoryOf('left-pad', ['1.3.0'])]),
  ])
  const link = `<a class="risk-used-external" href=https://github.com/org/one/blob/${'c'.repeat(40)}/apps/web%20%231/pnpm-lock.yaml target="_blank"`
  assert.ok(drawn(page).includes(link), 'packages')
  page._tab = 'advisories'
  assert.ok(drawn(page).includes(link), 'advisories')
  // Locked by two: a line each; by three, how many, opening into a link to each.
  page._tab = 'packages'
  const lockfiles = ['apps/web #1/pnpm-lock.yaml', 'package-lock.json', 'docs/package-lock.json']
  page._apply(repoLine(lockfiles.slice(0, 2), 1, 'c'))
  page._apply(lockfileLine(LOCK, [locked('left-pad', '1.3.0')]))
  const text = drawn(page)
  assert.match(text, /<td><ul class="risk-used-lines"><li><span class="risk-used">[^]*?<\/li><li><span class="risk-used">[^]*?<\/li><\/ul><\/td>/u, 'two, a line each, open')
  assert.doesNotMatch(text, /<summary>/u)
  assert.ok(text.includes(link) && text.includes(`href=https://github.com/org/one/blob/${'c'.repeat(40)}/package-lock.json`), 'each linked')
  page._apply(repoLine(lockfiles, 1, 'c'))
  page._apply(lockfileLine('docs/package-lock.json', [locked('left-pad', '1.3.0')]))
  assert.match(drawn(page), /<details class="risk-used-all" data-fold=package\0left-pad@1\.3\.0\0 \?open=false @toggle=[^]*?><summary>3 lockfiles<\/summary><\/details>/u,
    'three, collapsed, their lines not drawn till opened')
  page._folds.opened.add('package\0left-pad@1.3.0\0')
  assert.match(drawn(page), /<details class="risk-used-all" data-fold=[^ ]+ \?open=true @toggle=[^]*?><summary>3 lockfiles<\/summary><ul class="risk-used-lines"><li>/u, 'opened, drawn')
})

const lockfileOf = (repo, packages, path = LOCK) => [repoLine([path], repo), lockfileLine(path, packages, repo)]
// The page drawing each Used in list, as though opened.
const unfolded = page => {
  page._folds.opened.has = () => true
  return page
}
// The repositories the files read name, after GitHub's mark.
const repoNames = text => [...text.matchAll(/class="risk-repo-name[^>]*><span class="risk-icon"[^]*?<\/span>([^<]+)</gu)].map(([, name]) => name)

test('where every repository scanned is of one owner, Used in names each place without it, as `/repo/path`; of more than one, whole', () => {
  assert.equal(ownerOf([{ fullName: 'Acme/web' }, { fullName: 'acme/api' }]), 'acme', 'owners matched as GitHub matches them')
  assert.equal(ownerOf([{ fullName: 'acme/web' }, { fullName: 'other/lib' }]), null)
  assert.equal(ownerOf([]), null)
  assert.equal(shownUsed('Acme/web/package-lock.json', 'acme'), '/web/package-lock.json')
  assert.equal(shownUsed('acme-labs/web/package-lock.json', 'acme'), 'acme-labs/web/package-lock.json', 'another owner its name begins')
  assert.equal(shownUsed('via ./local-action', 'acme'), 'via ./local-action')
  assert.equal(shownUsed('acme/web/package-lock.json', null), 'acme/web/package-lock.json')
  const read = (...names) => [reposLine(...names), ...names.flatMap((_, at) => lockfileOf(at + 1, [locked('left-pad', '1.3.0')]))]
  const page = unfolded(riskPage({ _tab: 'packages', _filter: 'all', _filesOpen: true }, read('acme/web', 'acme/api')))
  const shown = () => [...drawn(page).matchAll(/class="risk-clip risk-used-in" (data-tooltip-truncated )?data-tooltip=([^\n>]+?)\s+\.tooltipContent=([^]*?<\/div><\/div>)>([^<]+)</gu)]
    .map(([, truncated, tooltip, tip, place]) => [tooltip, place, Boolean(truncated), /<span class="risk-place-icon" aria-hidden="true">[^]*?<\/span><span>([^<]+)<code>([^<]+)<\/code><\/span>/u.exec(tip)?.slice(1).join('')])
  assert.deepEqual(shown(), [['acme/web/package-lock.json', '/web/package-lock.json', false, 'acme/web/package-lock.json'], ['acme/api/package-lock.json', '/api/package-lock.json', false, 'acme/api/package-lock.json']],
    'without the owner, its tooltip naming it whole, by GitHub\'s mark, its path as code, whether or not it is cut short')
  const text = drawn(page)
  assert.ok(text.includes('aria-label=What depends on left-pad in acme/web/package-lock.json'), 'named whole to assistive technology')
  assert.ok(text.includes(`href=https://github.com/acme/web/blob/${'a'.repeat(40)}/package-lock.json`), 'linked as before')
  assert.deepEqual(repoNames(text), ['acme/web', 'acme/api'], 'the files read name each repository whole, after GitHub\'s mark')
  for (const line of read('acme/web', 'acme/api', 'other/lib')) page._apply(line)
  assert.deepEqual(shown().map(([, place, truncated]) => [place, truncated]), [['acme/web/package-lock.json', true], ['acme/api/package-lock.json', true], ['other/lib/package-lock.json', true]],
    'of two owners, whole, its tooltip only where it is cut short')
})

test('the packages\' filter is a toggle of those it has any of, but All and the one chosen, each saying how many; none where All alone is left', () => {
  const page = riskPage({ _state: 'running', _tab: 'packages', _filter: 'all' }, oneLockfile(locked('left-pad', '1.3.0'), locked('debug', '4.4.0')))
  const filters = () => [...drawn(page).matchAll(/aria-label=Show packages>([^]*?)<\/div>/gu)].map(([, toggle]) =>
    [...toggle.matchAll(/aria-pressed=(\w+)[^]*?choose\(kind\)>([^<]+)<span class="n">(\d+)<\/span>/gu)].map(([, pressed, label, count]) => `${pressed === 'true' ? '*' : ''}${label} ${count}`))[0] ?? null
  assert.equal(filters(), null, 'none: All alone is left')
  page._apply(riskLine('debug', '4.4.0', { severity: 'high', score: 60, findings: [{ id: 'too-new', severity: 'high' }] }))
  page._apply(riskLine('left-pad', '1.3.0', { error: 'npm-busy' }))
  assert.deepEqual(filters(), ['*All 2', 'Flagged 2', 'Failed 1'], 'not from npm, of none, left out; flagged with those that couldn\'t be assessed')
  page._filter = 'failed'
  page._apply(riskLine('left-pad', '1.3.0'))
  assert.deepEqual(filters(), ['All 2', 'Flagged 1', '*Failed 0'], 'the one chosen kept, of none')
  assert.match(drawn(page), /role="tablist" aria-label=Results>[^]*?>Advisories<\/button>[^]*?>Packages<span class="n">2<\/span><\/button>[^]*?>Actions<\/button>/u,
    'advisories first, packages counted')
  assert.doesNotMatch(drawn(page), /aria-pressed=\w+ data-tooltip/u, 'its toggles told by their labels alone, no tooltips')
})

test('the packages\' Source column is left out where every one is from npm\'s registry', () => {
  const page = riskPage({ _tab: 'packages', _filter: 'all' }, [
    reposLine('org/one'), repoLine([LOCK, WEB]),
    lockfileLine(LOCK, [locked('left-pad', '1.3.0')]),
  ])
  assert.doesNotMatch(drawn(page), /<th>Source<\/th>|>npm<\/span><\/td>/u, 'all npm\'s')
  page._apply(lockfileLine(WEB, [{ name: 'mine', version: '1.0.0', source: 'git', from: 'git+ssh://github.com/org/mine.git' }]))
  const text = drawn(page)
  assert.match(text, /<th>Source<\/th>/u, 'one from elsewhere')
  assert.match(text, />npm<\/span><\/td>[^]*>Git<\/span><\/td>/u, 'each row\'s')
})

// A Dependabot alert of lodash's GHSA-35jh-r3h4-6jhm, as a scan tells it, of
// the version `repo`'s lockfile locks.
const lodashAlert = (repo, number, more = {}) => ({ number, url: `https://github.com/${repo}/security/dependabot/${number}`, manifest: LOCK, name: 'lodash',
  ghsa: 'GHSA-35jh-r3h4-6jhm', aliases: ['CVE-2021-23337'], title: 'Command Injection in lodash', severity: 'high', range: '< 4.17.21', cwe: ['CWE-77'], versions: ['4.17.20'], malware: false, ...more })
const lodashAdvisory = { ecosystem: 'npm', source: 'registry', id: 'GHSA-35jh-r3h4-6jhm', ghsa: 'GHSA-35jh-r3h4-6jhm', name: 'lodash', title: 'Command Injection in lodash',
  severity: 'high', url: 'https://github.com/advisories/GHSA-35jh-r3h4-6jhm', aliases: [], cwe: ['CWE-77'], range: '<4.17.21', versions: ['4.17.20'], malware: false }
const locksLodash = repo => lockfileOf(repo, [locked('lodash', '4.17.20')])

test('a Dependabot alert of an advisory npm tells links where it is used to the alert, adding where npm didn\'t tell it, the rest to their lockfiles', () => {
  // npm tells the advisory in A and B, Dependabot in B and C, whose bun lockfile isn't read.
  const page = unfolded(riskPage({ _tab: 'packages', _filter: 'all' }, [
    reposLine('org/a', 'org/b', 'org/c'),
    ...locksLodash(1), advisoriesLine(LOCK, [lodashAdvisory]),
    ...locksLodash(2), advisoriesLine(LOCK, [lodashAdvisory], 2), dependabotLine([lodashAlert('org/b', 4)], 2),
    ...lockfileOf(3, 'unsupported-format', 'bun.lock'), dependabotLine([lodashAlert('org/c', 7, { manifest: 'bun.lock', versions: [] })], 3),
  ]))
  assert.equal(page._advisories.size, 1, 'one advisory')
  const [row] = page._advisoryRows()
  assert.deepEqual([...row.usedIn], ['org/a/package-lock.json', 'org/b/package-lock.json', 'org/c/bun.lock'], 'all three')
  page._tab = 'advisories'
  const text = drawn(page)
  assert.ok(text.includes(`href=https://github.com/org/a/blob/${'a'.repeat(40)}/package-lock.json`), 'A to its lockfile')
  assert.doesNotMatch(text, /org\/b\/blob\//u, 'B not to its lockfile')
  // Each repository of one owner: where each is used named without it.
  // B's lockfile read, as Dependabot alerts of it: what depends on it opened, its alert linked beside it.
  assert.match(text, new RegExp(String.raw`<span class="risk-used"><button type="button" class="risk-name risk-used-why" aria-haspopup="dialog" aria-label=What depends on lodash in org/b/package-lock\.json\s+@click=[^]*?` +
    String.raw`data-tooltip=org/b/package-lock\.json\nDependabot alert #4\s+\.tooltipContent=<div class="risk-place-tip"><div class="risk-place"><span class="risk-place-icon" aria-hidden="true">[^<]*</span><span>org/b/<code>package-lock\.json</code></span></div>` +
    String.raw`<div class="risk-place"><span class="risk-place-icon" aria-hidden="true">[^<]*</span><span>Dependabot alert #4</span></div></div>>/b/package-lock\.json</span></button>` +
    String.raw`<a class="risk-used-external" href=https://github\.com/org/b/security/dependabot/4 target="_blank"\s+rel="noopener noreferrer" aria-label=Dependabot alert #4 on GitHub>`, 'u'),
    'B opening what depends on it, its alert an arrow beside it, its tooltip the lockfile and the alert a line each')
  assert.match(text, /href=https:\/\/github\.com\/org\/c\/security\/dependabot\/7 [^]*?data-tooltip=org\/c\/bun\.lock\nDependabot alert #7\s+\.tooltipContent=[^]*?<\/div><\/div>>\/c\/bun\.lock</u, 'C to its alert')
  assert.match(text, /<td class="mono risk-versions">4\.17\.20<\/td>[^]*?data-tooltip=[^]*?\nAffected: <4\.17\.21\nVersions: 4\.17\.20\n/u, 'npm\'s range alone, in its advisory\'s tooltip, not GitHub\'s beside it')
  assert.doesNotMatch(text, /<th>Affected<\/th>/u, 'no column of its own')
  page._tab = 'packages'
  assert.ok(drawn(page).includes(`href=https://github.com/org/b/blob/${'a'.repeat(40)}/package-lock.json`), 'packages still link lockfiles')
})

test('a Dependabot alert npm tells no advisory of is listed as its own, of the kind its scope tells where no lockfile read locks a version of it', () => {
  const minimist = { ghsa: 'GHSA-xvch-5gv4-984h', name: 'minimist', title: 'Prototype Pollution in minimist', severity: 'moderate', range: '>= 1.0.0, < 1.2.6' }
  const page = riskPage({}, [
    reposLine('org/a'), ...lockfileOf(1, [locked('lodash', '4.17.20'), locked('minimist', '1.2.5', { dev: true })]), advisoriesLine(LOCK, []),
    dependabotLine([lodashAlert('org/a', 1), lodashAlert('org/a', 2, { manifest: 'web/package.json', versions: [], dev: true }),
      lodashAlert('org/a', 3, { ...minimist, versions: ['1.2.5'] }), lodashAlert('org/a', 4, { ...minimist, manifest: 'docs/package.json', versions: [], dev: true })]),
  ])
  const shown = () => page._advisoryRows().map(row => [row.id, [...row.versions], [...row.ranges], row.dev, [...row.usedIn]])
  assert.deepEqual(shown(), [['GHSA-35jh-r3h4-6jhm', ['4.17.20'], ['< 4.17.21'], false, ['org/a/package-lock.json']]], 'production\'s: lodash\'s version locked')
  page._kind = 'development'
  assert.deepEqual(shown(), [
    ['GHSA-35jh-r3h4-6jhm', [], ['< 4.17.21'], true, ['org/a/web/package.json']],
    ['GHSA-xvch-5gv4-984h', ['1.2.5'], ['>= 1.0.0, < 1.2.6'], true, ['org/a/package-lock.json', 'org/a/docs/package.json']],
  ], 'development\'s: by its versions where locked, else its scope')
  page._tab = 'advisories'
  const text = drawn(page)
  assert.match(text, /<a class=risk-advisory risk-moderate href=https:\/\/github\.com\/advisories\/GHSA-xvch-5gv4-984h [^]*?>CVE-2021-23337<svg class="external-link-icon"/u, 'its advisory on GitHub, named by its CVE')
  assert.match(text, />Prototype Pollution in minimist<\/span>/u)
})

test('a Dependabot alert told before npm tells its advisory, by an alias of it, is kept with that advisory, not listed apart', () => {
  const osv = { ...lodashAdvisory, source: 'osv', id: 'MAL-2025-1', ghsa: undefined, aliases: ['GHSA-35jh-r3h4-6jhm'], url: 'https://osv.dev/vulnerability/MAL-2025-1', malware: true }
  const page = riskPage({}, [reposLine('org/a', 'org/b'), ...locksLodash(1), dependabotLine([lodashAlert('org/a', 1)]), ...locksLodash(2)])
  assert.deepEqual([...page._advisories.keys()], ['GHSA-35jh-r3h4-6jhm\0lodash'], 'Dependabot\'s alone so far')
  page._apply(advisoriesLine(LOCK, [osv], 2))
  assert.deepEqual([...page._advisories.values()].map(row => [row.id, row.malware, [...row.usedIn], [...row.alerts.keys()]]),
    [['MAL-2025-1', true, ['org/b/package-lock.json', 'org/a/package-lock.json'], ['org/a/package-lock.json']]])
  assert.deepEqual(page._packages.get('lodash@4.17.20\0').malware, new Set(['MAL-2025-1']), 'its malware marked on the package')
})

test('Dependabot alerts that couldn\'t be had are said small beside the advisories, which are shown all the same; a repository failing later forgets its alerts', () => {
  const page = riskPage({ _tab: 'advisories' }, [reposLine('org/a', 'org/b', 'org/c'), ...locksLodash(1), advisoriesLine(LOCK, [lodashAdvisory]), dependabotLine('dependabot-forbidden')])
  const status = () => /<p class="risk-dependabot" role="status">([^]*?)<\/p>/u.exec(drawn(page))?.[1].replaceAll(/>\s+</gu, '> <') ?? null
  assert.match(status(), /<span>Dependabot<\/span> <span class="risk-dependabot-failed" data-tooltip=Dependabot alerts unavailable\nNo access to Dependabot alerts: org\/a\s+\.tooltipContent=<div class="risk-failed-tip">[^]*?<div class="risk-failed-why">No access to Dependabot alerts<\/div>\s*<ul class="risk-failed-list"><li class="risk-place">[^]*?<span>org\/a<\/span><\/li><\/ul><\/div><\/div>>alerts unavailable for org\/a<\/span>/u,
    'why, its repository beneath by GitHub\'s mark, in its tooltip alone')
  assert.match(drawn(page), />GHSA-35jh-r3h4-6jhm<svg class="external-link-icon"/u, 'npm\'s advisories shown')
  for (const line of [...locksLodash(2), dependabotLine([lodashAlert('org/b', 4)], 2), dependabotLine('github-rate-limited', 3)]) page._apply(line)
  assert.match(status(), /data-tooltip=org\/b: 1 open alert>1 open alert of 1 repository<\/span> <span class="risk-dependabot-failed" data-tooltip=Dependabot alerts unavailable\nNo access to Dependabot alerts: org\/a\nGitHub rate limit reached: org\/c\s+\.tooltipContent=[^]*?<\/div>>unavailable for 2 repositories<\/span>/u)
  // A later part that couldn't have them again keeps those told, saying why.
  page._apply({ type: 'dependabot', repo: 2, error: 'github-unreachable', detail: 'TimeoutError, after 20.0s' })
  assert.deepEqual([...page._advisoryRows()[0].alerts.keys()], ['org/b/package-lock.json'])
  assert.match(status(), />1 open alert of 1 repository<\/span> <span class="risk-dependabot-failed" data-tooltip=[^]*?\nGitHub unreachable \(TimeoutError, after 20\.0s\): org\/b[^]*?<\/div>>unavailable for 3 repositories</u)
  // An app without Dependabot's permission tells it of each repository alike: said once, the repositories beneath, the first 30.
  const denied = Array.from({ length: 33 }, (_, at) => ({ id: 100 + at, fullName: `org/r${at}` }))
  page._apply({ type: 'repos', repos: [...page._repos.values()].map(({ id, fullName }) => ({ id, fullName })).concat(denied) })
  for (const { id } of denied) page._apply(dependabotLine('dependabot-forbidden', id))
  const [, grouped, groupedTip] = /data-tooltip=([^]*?)\s+\.tooltipContent=([^]*?<\/div>)>unavailable for/u.exec(status()) ?? []
  assert.match(grouped, new RegExp(String.raw`\nNo access to Dependabot alerts: org/a, ${Array.from({ length: 29 }, (_, at) => `org/r${at}`).join(', ')} and 4 more(?:\n|$)`, 'u'), 'its why once')
  assert.equal(groupedTip.split('No access to Dependabot alerts').length, 2, 'once in its markup too')
  const noAccess = groupedTip.split('<div class="risk-failed">').find(group => group.includes('No access to Dependabot alerts'))
  assert.equal(noAccess.split('<li class="risk-place">').length - 1, 30, 'the first 30 of its repositories')
  assert.match(groupedTip, /<span>org\/r28<\/span><\/li><li class="risk-failed-more">and 4 more<\/li><\/ul>/u)
  // Its access withdrawn in a later part: its alert forgotten, where npm didn't tell it.
  page._apply({ type: 'repo', id: 2, error: 'no-repository' })
  assert.deepEqual([...page._advisoryRows()[0].usedIn], ['org/a/package-lock.json'])
  assert.equal(page._advisoryRows()[0].alerts, undefined)
  // A scan that told no repository's alerts says nothing of them.
  assert.doesNotMatch(drawn(riskPage({ _tab: 'advisories' }, [reposLine('org/a'), ...locksLodash(1), advisoriesLine(LOCK, [lodashAdvisory])])), /risk-dependabot/u)
})

const minimistAdvisory = { ...lodashAdvisory, id: 'GHSA-xvch-5gv4-984h', ghsa: 'GHSA-xvch-5gv4-984h', name: 'minimist', title: 'Prototype Pollution in minimist',
  severity: 'critical', url: 'https://github.com/advisories/GHSA-xvch-5gv4-984h', range: '>=1.0.0 <1.2.6', versions: ['1.2.5'] }
const tolerable = { reason: 'tolerable_risk', at: '2026-10-01T12:00:00Z', by: 'ada', comment: 'Only in a CLI we run ourselves.' }
// Two advisories in org/a whose alerts are dismissed, minimist's as `dismissed`, lodash's open in org/b.
const dismissedLines = dismissed => [
  reposLine('org/a', 'org/b'), ...lockfileOf(1, [locked('lodash', '4.17.20'), locked('minimist', '1.2.5')]), advisoriesLine(LOCK, [lodashAdvisory, minimistAdvisory]),
  dependabotLine([lodashAlert('org/a', 1, { dismissed: tolerable }),
    lodashAlert('org/a', 2, { name: 'minimist', ghsa: 'GHSA-xvch-5gv4-984h', aliases: [], versions: ['1.2.5'], dismissed })]),
  ...locksLodash(2), advisoriesLine(LOCK, [lodashAdvisory], 2), dependabotLine([lodashAlert('org/b', 5)], 2),
]

test('advisories npm tells whose Dependabot alerts were dismissed are paired with them all the same, where they are used struck through', () => {
  const page = riskPage({ _tab: 'advisories', _showCrossed: true }, dismissedLines({ auto: true }))
  assert.deepEqual(page._advisoryRows().map(row => [row.id, [...row.usedIn], [...row.alerts.values()].map(alert => [alert.number, Boolean(alert.dismissed)])]), [
    ['GHSA-xvch-5gv4-984h', ['org/a/package-lock.json'], [[2, true]]],
    ['GHSA-35jh-r3h4-6jhm', ['org/a/package-lock.json', 'org/b/package-lock.json'], [[5, false], [1, true]]],
  ], 'two advisories, each paired with its dismissed alert, open ones taken first')
  const text = drawn(page)
  assert.match(text, /<span class="risk-used is-dismissed"><button type="button" class="risk-name risk-used-why" [^]*?data-tooltip=org\/a\/package-lock\.json\nDependabot alert #2\nAuto-dismissed by a rule\s+\.tooltipContent=<div class="risk-place-tip">[^]*?<\/div><\/div>>\/a\/package-lock\.json<\/span><span class="sr-only"> \(dismissed\)<\/span><\/button><a class="risk-used-external" href=https:\/\/github\.com\/org\/a\/security\/dependabot\/2 /u,
    'struck, opening what depends on it, its alert linked beside it')
  assert.doesNotMatch(text, /<summary>2 lockfiles/u, 'two, a line each')
  assert.match(text, /<span class="risk-used is-dismissed"><button [^]*?<a class="risk-used-external" href=https:\/\/github\.com\/org\/a\/security\/dependabot\/1 /u)
  assert.match(text, /<span class="risk-used"><button [^]*?<a class="risk-used-external" href=https:\/\/github\.com\/org\/b\/security\/dependabot\/5 /u, 'the open one not struck')
  assert.match(text, /<p class="risk-dependabot" role="status">[^]*?data-tooltip=org\/a: 0 open and 2 dismissed alerts\norg\/b: 1 open alert>1 open and 2 dismissed alerts of 2 repositories<\/span>/u)
})

test('a dismissed alert says why, by whom and when, and what they said, its dismissal a line of its own, its dismisser as the app knows them', t => {
  assert.equal(alertSaid({ number: 4 }), 'Dependabot alert #4')
  assert.equal(alertSaid({ number: 4, dismissed: tolerable }), 'Dependabot alert #4\nDismissed: Risk is tolerable to this project (by @ada, 2026-10-01)\n“Only in a CLI we run ourselves.”')
  assert.equal(alertSaid({ number: 4, dismissed: {} }), 'Dependabot alert #4\nDismissed')
  assert.equal(alertSaid({ number: 4, dismissed: { auto: true, at: '2026-09-30T08:00:00Z' } }), 'Dependabot alert #4\nAuto-dismissed by a rule (2026-09-30)')
  // A scan's Dependabot line names the app's users its dismissers are.
  t.after(() => forgetGithubUsers())
  riskPage({}, [reposLine('org/a'), { ...dependabotLine([]), users: { ada: { id: 'u1', login: 'ada', name: 'Ada Lovelace' } } }])
  assert.equal(alertSaid({ number: 4, dismissed: tolerable }).split('\n')[1], 'Dismissed: Risk is tolerable to this project (by Ada Lovelace, 2026-10-01)')
})

test('a dismissed alert of an advisory npm tells none of lists none of its own, but joins one an open alert lists, whichever repository tells it first', () => {
  const debug = lodashAlert('org/a', 3, { manifest: 'package.json', versions: [], name: 'debug', ghsa: 'GHSA-gxpj-cx7g-858c', dismissed: tolerable })
  const page = riskPage({}, [reposLine('org/a', 'org/b'), ...locksLodash(1), advisoriesLine(LOCK, []), dependabotLine([lodashAlert('org/a', 1, { dismissed: tolerable }), debug])])
  assert.equal(page._advisories.size, 0, 'dismissed alone: none listed')
  for (const line of [...locksLodash(2), dependabotLine([lodashAlert('org/b', 5)], 2)]) page._apply(line)
  assert.deepEqual([...page._advisories.values()].map(row => [row.id, [...row.usedIn]]), [['GHSA-35jh-r3h4-6jhm', ['org/b/package-lock.json', 'org/a/package-lock.json']]],
    'listed by the open one, the dismissed one with it; debug\'s still none')
})

test('an advisory whose alerts are dismissed wherever it is used is hidden, and muted while shown, saying so where none are left', () => {
  const page = riskPage({ _tab: 'advisories', _kind: 'all' }, dismissedLines(tolerable))
  let text = drawn(page)
  assert.equal(rowOf(text, 'minimist'), '')
  assert.match(rowOf(text, 'lodash'), /^class=>/u, 'its alert in org/b open')
  assert.match(text, /<label class="switch"><input type="checkbox" role="switch" \.checked=false[^]*?Dismissed<span class="n">1<\/span><\/label>/u)
  page._showCrossed = true
  text = drawn(page)
  assert.match(rowOf(text, 'minimist'), /^class=is-muted>/u)
  assert.match(rowOf(text, 'lodash'), /^class=>/u)
  page._showCrossed = false
  page._apply(dependabotLine([lodashAlert('org/b', 5, { dismissed: tolerable })], 2))
  text = drawn(page)
  assert.doesNotMatch(text, /<tr /u)
  assert.match(text, /<p class="msg">Each is dismissed\.<\/p>/u)
})

test('a lockfile of an open and a dismissed alert of one advisory, each of its own range, is told by the open one, never crossed out', () => {
  const page = new (customElements.get('managed-admin-repo-risk'))()
  Object.assign(page, { _state: 'done', _tab: 'advisories', _kind: 'all' })
  const ofRange = (number, version, more = {}) => lodashAlert('org/a', number, 'package-lock.json', [version], more)
  for (const alerts of [[ofRange(2, '4.17.20'), ofRange(1, '3.10.1', { dismissed: tolerable })], [ofRange(1, '3.10.1', { dismissed: tolerable }), ofRange(2, '4.17.20')]]) {
    page._reset()
    for (const line of [
      { type: 'repos', repos: [{ id: 1, fullName: 'org/a' }] },
      ...lockfileOf(1, 'package-lock.json', [locked('lodash', '4.17.20'), locked('lodash', '3.10.1')]),
      { type: 'dependabot', repo: 1, alerts },
    ]) page._apply(line)
    const [row] = page._advisoryRows()
    assert.deepEqual([...row.alerts].map(([used, { number }]) => [used, number]), [['org/a/package-lock.json', 2]])
    const text = templateText(page.render())
    assert.match(text, /class="risk-used-external" href=https:\/\/github\.com\/org\/a\/security\/dependabot\/2 /u, 'linked to the open one')
    assert.doesNotMatch(text, /is-dismissed|Each is dismissed/u)
  }
})

test('a search that finds no advisory or action says so, scanning or not, never that there are none', () => {
  const page = new (customElements.get('managed-admin-repo-risk'))()
  Object.assign(page, { _tab: 'advisories', _actionFilter: 'all', _query: 'lodahs' })
  for (const line of [
    { type: 'repos', repos: [{ id: 1, fullName: 'org/a' }] },
    ...lockfileOf(1, 'package-lock.json', [locked('lodash', '4.17.20')]), advised('package-lock.json', [lodashAdvisory]),
    { type: 'workflows', repo: 1, paths: ['.github/workflows/ci.yml'] },
    { type: 'workflow', repo: 1, path: '.github/workflows/ci.yml', kind: 'workflow', uses: [{ key: 'actions/checkout@v4', line: 3 }], findings: [] },
  ]) page._apply(line)
  const said = tab => { page._tab = tab; return templateText(page.render()).match(/<p class="msg">([^<]*)<\/p>/u)?.[1] }
  for (const state of ['running', 'done']) {
    page._state = state
    assert.deepEqual(['advisories', 'actions'].map(said), ['Nothing found.', 'Nothing found.'], state)
  }
  // Of a kind that has none, searched or not.
  page._kind = 'development'
  assert.equal(said('advisories'), 'npm has no advisories of the versions only devDependencies need.')
})

// Risk's choices: two teams by slug, one repository.
const riskChoices = () => ({ teams: [{ id: 't1', slug: 'a1', name: 'One' }, { id: 't2', slug: 'b2', name: 'Two' }], repos: [{ repoId: 7, fullName: 'org/seven' }] })
// The page told of what changed, as Lit tells it.
const told = (page, ...names) => page.willUpdate(new Map(names.map(name => [name, undefined])))
const follow = (page, selection) => { page.selection = selection; told(page, 'selection') }
const view = (page, riskView) => { page.riskView = riskView; told(page, 'riskView') }
// What is picked on the page, as it tells it for its address.
const viewsPicked = page => {
  const picked = []
  page.addEventListener('managed-risk-view', event => { picked.push(event.detail) })
  return picked
}

test('the page scans the scope its route names, a team to choose where it names none: a team by its slug and a repository by its id, each once listed, saying where a link\'s isn\'t', () => {
  const page = newRiskPage()
  const shown = () => [page._scope, page._target, page._unlisted]
  follow(page, { riskScope: 'team', riskTarget: 'b2' })
  assert.deepEqual(shown(), ['team', '', null], 'its team found once the teams are read')
  page._choices = riskChoices()
  told(page, '_choices')
  assert.deepEqual(shown(), ['team', 't2', null])
  follow(page, { riskScope: 'repo', riskTarget: 7 })
  assert.deepEqual(shown(), ['repo', '7', null])
  follow(page, { riskScope: 'all' })
  assert.deepEqual(shown(), ['all', '', null])
  follow(page, { riskScope: 'team' })
  assert.deepEqual(shown(), ['team', '', null], 'one to choose')
  follow(page, { riskScope: 'team', riskTarget: 'gone' })
  assert.deepEqual(shown(), ['team', '', 'team'])
  page._choices = { ...riskChoices(), teams: [...riskChoices().teams, { id: 't3', slug: 'c3', name: 'Hidden', hidden: true }] }
  follow(page, { riskScope: 'team', riskTarget: 'c3' })
  assert.deepEqual(shown(), ['team', '', 'team'], 'a hidden one\'s link, as none\'s')
  assert.match(drawn(page), /<p class="msg" role="status">This link’s team isn’t listed\. Choose a team\.<\/p>/u)
  follow(page, { riskScope: 'repo', riskTarget: 8 })
  assert.deepEqual(shown(), ['repo', '', 'repo'])
  assert.match(drawn(page), /This link’s repository isn’t connected\. Choose a repository\./u)
  follow(page, { riskScope: 'all' })
  follow(page, null)
  assert.deepEqual(shown(), ['team', '', null], 'none names a team to choose')
  // Teams read again, the scope it shows stays.
  page._choose('team', 't1')
  page._choices = riskChoices()
  told(page, '_choices')
  assert.deepEqual(shown(), ['team', 't1', null])
})

test('another scope the route names stops the scan, as leaving the page does; the same one keeps it', () => {
  const page = newRiskPage()
  page._choices = riskChoices()
  follow(page, { riskScope: 'team', riskTarget: 'b2' })
  const scan = page._scan = new AbortController()
  page._state = 'running'
  follow(page, { riskScope: 'team', riskTarget: 'b2' })
  assert.deepEqual([page._state, scan.signal.aborted], ['running', false])
  follow(page, { riskScope: 'all' })
  assert.deepEqual([page._scope, page._state, scan.signal.aborted], ['all', 'idle', true])
})

test('a scope chosen on the page shows at once and opens its page, a team by its slug, a repository by its id; not while scanning', t => {
  const events = []
  const document = new EventTarget()
  document.addEventListener('managed-admin-navigate', event => { events.push(event.detail) })
  globalThis.document = document
  t.after(() => { delete globalThis.document })
  const page = newRiskPage()
  page._choices = riskChoices()
  page._pick('team')
  page._pick('team', 't2')
  assert.deepEqual([page._scope, page._target], ['team', 't2'])
  page._pick('repo', '7')
  page._pick('all')
  page._kind = 'stasis-build'
  page._pick('all')
  const tab = { riskTab: 'advisories' }
  assert.deepEqual(events, [{ view: 'manage-repo-risk', riskScope: 'team', ...tab }, { view: 'manage-repo-risk', riskScope: 'team', riskTarget: 'b2', ...tab },
    { view: 'manage-repo-risk', riskScope: 'repo', riskTarget: 7, ...tab }, { view: 'manage-repo-risk', riskScope: 'all', ...tab },
    { view: 'manage-repo-risk', riskScope: 'all', ...tab, riskKind: 'build' }], 'its results kept')
  page._state = 'running'
  page._pick('team', 't1')
  assert.deepEqual([page._scope, events.length], ['all', 5])
})

test('the results tab and kind its address names are shown, the first where none, and those picked told for its address as it names them', () => {
  const page = newRiskPage()
  page.team = 'team'
  const picked = viewsPicked(page)
  const shown = riskView => { view(page, riskView); return [page._tab, page._kind, page._actionKind] }
  assert.deepEqual(shown({ riskTab: 'packages', riskKind: 'runtime' }), ['packages', 'stasis-runtime', 'all'])
  assert.deepEqual(shown({ riskTab: 'actions', riskKind: 'steps' }), ['actions', 'stasis-runtime', 'steps'], 'the others\' kind kept')
  assert.deepEqual(shown({ riskTab: 'advisories', riskKind: 'actions' }), ['advisories', 'actions', 'steps'])
  assert.deepEqual(shown({}), ['advisories', null, 'steps'])
  page._pickView({ _kind: 'development' })
  page._pickView({ _tab: 'actions' })
  page._pickView({ _tab: 'packages' })
  assert.deepEqual(picked, [{ riskTab: 'advisories', riskKind: 'dev' }, { riskTab: 'actions', riskKind: 'steps' }, { riskTab: 'packages', riskKind: 'dev' }])
  assert.deepEqual([page._tab, page._kind], ['packages', 'development'])
})

test('the switches, Packages\' filter and search an address names are shown, as Risk opens where it names none; each picked told for it, a search typed in place of the last', () => {
  const page = riskPage({ team: 'team' }, [...oneLockfile(locked('debug', '4.4.0')), advisoriesLine(LOCK, [advisoryOf('debug', ['4.4.0'], { dosOnly: true })])])
  const picked = viewsPicked(page)
  const shown = riskView => { view(page, riskView); return [page._filter, page._showDos, page._showCrossed, page._query] }
  assert.deepEqual(shown({ riskTab: 'packages', riskFilter: 'failed', riskDos: false, riskDismissed: true, riskSearch: 'deb' }), ['failed', false, true, 'deb'])
  assert.deepEqual(shown({ riskTab: 'packages' }), ['flagged', true, false, ''], 'as Risk opens')
  view(page, { riskTab: 'advisories', riskDismissed: true })
  // The handler `@<event>=` binds in the template whose own markup holds `marked`, drawn as holding `said`.
  const handler = (value, event, marked, said = '') => {
    const template = templates(value).find(each => each.strings.join('').includes(marked) && templateText(each).includes(said))
    return template.values[template.strings.findIndex(part => part.endsWith(`@${event}=`))]
  }
  const shownPage = page.render()
  handler(shownPage, 'change', 'class="switch"', '>DoS<span')({ target: { checked: false } })
  handler(shownPage, 'change', 'class="switch"', '>Dismissed<span')({ target: { checked: false } })
  handler(shownPage, 'input', 'class="risk-search"')({ target: { value: 'deb' } })
  page._pickView({ _tab: 'packages' })
  handler(page._filterToggle('all'), 'click', 'aria-pressed=', '>All<')()
  assert.deepEqual(picked, [{ riskTab: 'advisories', riskDos: false, riskDismissed: true }, { riskTab: 'advisories', riskDos: false },
    { riskTab: 'advisories', riskDos: false, riskSearch: 'deb', replace: true }, { riskTab: 'packages', riskDos: false, riskSearch: 'deb' },
    { riskTab: 'packages', riskFilter: 'all', riskDos: false, riskSearch: 'deb' }])
})

// Two repositories: one read, its second lockfile unreadable; one GitHub
// couldn't be asked of.
const filesRead = [
  reposLine('org/one', 'org/two'), repoLine([LOCK, 'web/pnpm-lock.yaml']),
  lockfileLine(LOCK, [locked('left-pad', '1.3.0')]),
  { ...lockfileLine('web/pnpm-lock.yaml', 'lockfile-unreadable'), detail: 'not YAML' },
  { type: 'repo', id: 2, error: 'github-unreachable' },
]
// The arrow ending the progress, and the files it shows.
const filesToggle = page => /<button type="button" class="risk-files-toggle"[^]*?<\/button>/u.exec(drawn(page))?.[0] ?? null
const filesShown = page => /<section id="risk-files"[^]*?<\/section>/u.exec(drawn(page))?.[0] ?? null

test('the files a scan reads are hidden behind an arrow ending its progress, a bubble on it telling how many couldn\'t be read', () => {
  const page = newRiskPage()
  assert.equal(filesToggle(page), null, 'none before a scan')
  page._state = 'done'
  page._apply(filesRead[0])
  page._apply(repoLine([LOCK]))
  assert.match(filesToggle(page), /aria-label=Progress details\s+aria-expanded=false[^]*?data-tooltip=Progress details\s+@click/u, 'collapsed, its name and tooltip alone where all was read')
  assert.doesNotMatch(filesToggle(page), /class="n"/u, 'no bubble')
  assert.equal(filesShown(page), null, 'hidden, its tabs too')
  for (const line of filesRead.slice(1)) page._apply(line)
  assert.match(filesToggle(page), /aria-label=Progress details, 1 repository and 1 file couldn’t be read\s+aria-expanded=false/u)
  assert.match(filesToggle(page), /data-tooltip=Progress details\n1 repository and 1 file couldn’t be read\s+@click/u)
  assert.match(filesToggle(page), /<span class="n" aria-hidden="true">2<\/span><\/button>$/u, 'how many, in a bubble')
  page._filesOpen = true
  assert.match(filesToggle(page), /aria-expanded=true aria-controls=risk-files/u)
  assert.match(filesShown(page), /<h2>Lockfiles<span class="n">2<\/span><\/h2>/u, 'shown, counted, with no workflows to tab to')
  assert.match(filesShown(page), new RegExp(`href=https://github.com/org/one/tree/${'a'.repeat(40)}[^>]*><span class="risk-icon" aria-hidden="true">[^]*?</span>org/one</a>`, 'u'),
    'a repository linked at the commit read, after GitHub\'s mark, its owner named though all share it')
  assert.match(filesShown(page), new RegExp(`href=https://github.com/org/one/blob/${'a'.repeat(40)}/package-lock\\.json[^>]*>package-lock\\.json</a>`, 'u'), 'a lockfile too')
  assert.match(filesShown(page), /<span class="risk-repo-name"[^>]*><span class="risk-icon" aria-hidden="true">[^]*?<\/span>org\/two<\/span>/u, 'one not read, unlinked')
})

test('the files shown are all repositories\', or those with what couldn\'t be read where there are some, on each tab', () => {
  const page = riskPage({ _filesOpen: true }, filesRead)
  const repos = () => repoNames(filesShown(page))
  const toggle = () => {
    const group = /aria-label=Show repositories>([^]*?)<\/div>/u.exec(filesShown(page))?.[1]
    return group == null ? null : [...group.matchAll(/>([^<>]+)<span class="n">(\d+)<\/span><\/button>/gu)].map(([, label, n]) => `${label} ${n}`).join(' ')
  }
  assert.deepEqual([repos(), toggle()], [['org/one', 'org/two'], 'All 2 Couldn’t be read 2'])
  page._filesShown = 'failed'
  assert.deepEqual(repos(), ['org/one', 'org/two'], 'both, a lockfile of one unreadable')
  page._apply(lockfileLine('web/pnpm-lock.yaml', []))
  assert.deepEqual([repos(), toggle()], [['org/two'], 'All 2 Couldn’t be read 1'], 'read since')
  page._apply(repoLine([], 2, 'b'))
  assert.deepEqual([repos(), toggle()], [['org/one', 'org/two'], null], 'all, none failing: no filter offered')
  // Workflows: of the second repository unlisted, on their tab alone.
  page._apply({ type: 'workflows', repo: 1, paths: ['.github/workflows/ci.yml'] })
  page._apply({ type: 'workflows', repo: 2, error: 'github-unreachable' })
  assert.match(filesShown(page), /aria-label=Files>[^]*>Lockfiles<span class="n">2<\/span>[^]*>Workflows<span class="n">1<\/span>/u, 'each tab counted')
  assert.equal(toggle(), null, 'their lockfiles all read')
  page._files = 'workflows'
  assert.deepEqual([repos(), toggle()], [['org/two'], 'All 2 Couldn’t be read 1'], 'still asked for')
  assert.match(filesToggle(page), /aria-label=Progress details, 1 file couldn’t be read\s/u)
})

test('an advisory\'s id shown as the Actions tab shows one: linking to it in its severity\'s color, its tooltip what tells it apart', () => {
  const url = 'https://github.com/advisories/GHSA-2345-6789-cfgh'
  const osvAdvisory = { source: 'osv', id: 'GHSA-2345-6789-cfgh', title: 'ReDoS in debug', severity: 'moderate', url, aliases: ['CVE-2025-1234'], cvss: 5.3, cwe: ['CWE-1333'] }
  const page = riskPage({ _tab: 'advisories' }, [
    ...oneLockfile(locked('debug', '4.3.4')),
    advisoriesLine(LOCK, [{ ...osvAdvisory, ecosystem: 'npm', name: 'debug', range: '<4.3.5', versions: ['4.3.4'], malware: false }]),
  ])
  const link = text => /<a class=risk-advisory [^]*?<\/a>/u.exec(text)?.[0]
  const shown = link(drawn(page))
  assert.match(shown, /data-tooltip=CVE-2025-1234 · Moderate, CVSS 5\.3\nReDoS in debug\nAffected: <4\.3\.5\nVersions: 4\.3\.4\nCWE: CWE-1333\nAlso: GHSA-2345-6789-cfgh\nSource: OSV\s/u)
  assert.match(shown, />CVE-2025-1234<svg/u, 'named by its CVE')
  assert.equal(shown, link(templateText(findingsCell([{ ...osvAdvisory, id: 'advisory', advisory: osvAdvisory.id, range: '<4.3.5', versions: ['4.3.4'] }]))),
    'the same as a reference\'s finding of it')
  // Of many release lines, as minimatch's GHSA-7r86-cg39-jmmj: a line each.
  const lines = link(templateText(findingsCell([{ ...osvAdvisory, id: 'advisory', advisory: osvAdvisory.id, range: '>= 10.0.0, < 10.2.3 || >= 9.0.0, < 9.0.7' }])))
  assert.match(lines, /\nAffected: >= 10\.0\.0, < 10\.2\.3 \|\| >= 9\.0\.0, < 9\.0\.7\n/u, 'as text, joined')
  assert.match(lines, /Affected<\/span><div><div class="advisory-tip-line">>= 10\.0\.0, < 10\.2\.3<\/div><div class="advisory-tip-line">>= 9\.0\.0, < 9\.0\.7<\/div><\/div>/u,
    'in its tooltip, a line each')
})

// An action a workflow names, resolved.
const resolved = (key, findings, commit = 'b', tags = ['v1.0.0', 'v1']) => ({ type: 'action', key, repository: { fullName: key.replace(/@.*$/u, ''), private: false },
  commit: commit.repeat(40), at: 'tag', tags, uses: [], findings })

test('an action\'s advisory upstream stamps of denial of service alone is tagged so, the DoS switch hiding it', () => {
  const page = riskPage({ _tab: 'advisories', _kind: 'actions' }, [
    reposLine('org/one'), repoLine([]), ...workflowLines(usesWorkflow('other/act@v1', 'more/act@v1')),
    resolved('other/act@v1', [{ id: 'advisory', severity: 'moderate', advisory: 'GHSA-stall', title: 'Stalls', versions: ['v1.0.0'], dosOnly: true }]),
    resolved('more/act@v1', [{ id: 'advisory', severity: 'high', advisory: 'GHSA-leak', title: 'Leaks', versions: ['v1.0.0'], dosOnly: false }]),
  ])
  let text = drawn(page)
  assert.match(text, /<\/span>DoS<span\s+class="n">1<\/span><\/label>/u)
  assert.match(text, /<span class="risk-dos" data-tooltip=Its only impact is denial of service, as the advisory says>DoS<\/span>/u)
  assert.equal(text.match(/class="risk-dos"/gu).length, 1, 'one stamped not, untagged')
  page._showDos = false
  text = drawn(page)
  assert.deepEqual([/GHSA-stall/u.test(text), /GHSA-leak/u.test(text)], [false, true])
})

test('an action\'s advisory is of denial of service alone only where none of the references it is found at says not, in whichever order they come', () => {
  const stall = dosOnly => [{ id: 'advisory', severity: 'moderate', advisory: 'GHSA-stall', title: 'Stalls', versions: ['v1.0.0'], ...dosOnly !== undefined && { dosOnly } }]
  const stamped = (...stamps) => /class="risk-dos"/u.test(drawn(riskPage({ _tab: 'advisories', _kind: 'actions' }, [
    reposLine('org/one'), repoLine([]), ...workflowLines(usesWorkflow('other/act@v1', 'other/act@v2')),
    resolved('other/act@v1', stall(stamps[0]), 'b', []), resolved('other/act@v2', stall(stamps[1]), 'c', []),
  ])))
  assert.deepEqual([stamped(true, false), stamped(false, true), stamped(undefined, true), stamped(true, undefined)], [false, false, true, true])
})

test('the advisories of the actions the workflows use listed with npm\'s: apart, and among all, one row of an advisory and an action, where each is used', () => {
  const sha = 'c'.repeat(40), url = 'https://github.com/advisories/GHSA-mrrh-fwg8-r2c3'
  const leak = { id: 'advisory', severity: 'high', advisory: 'GHSA-mrrh-fwg8-r2c3', title: 'Leaks secrets', url, source: 'osv', range: '< 46.0.1' }
  const page = riskPage({ _kind: 'actions' }, [
    ...oneLockfile(locked('debug', '4.3.4')), advisoriesLine(LOCK, [advisoryOf('debug', ['4.3.4'], { severity: 'moderate' })]),
    ...workflowLines(usesWorkflow('tj-actions/changed-files@v45', `tj-actions/changed-files@${sha}`, 'other/act@v1')),
    resolved('tj-actions/changed-files@v45', [{ ...leak, versions: ['v45.0.0'] }], 'a', ['v45.0.0', 'v45']),
    resolved(`tj-actions/changed-files@${sha}`, [{ ...leak, versions: [sha] }], 'c', []),
    resolved('other/act@v1', [{ id: 'advisory', severity: 'moderate', unrated: true, advisory: 'GHSA-unrated', versions: ['v1.0.0'] }]),
  ])
  assert.deepEqual(page._advisoryRows().map(row => [row.id, row.name, [...row.versions], row.severity ?? null, row.usedIn.map(({ line }) => line)]), [
    ['GHSA-mrrh-fwg8-r2c3', 'tj-actions/changed-files', ['aaaaaaa (v45.0.0, v45)', 'ccccccc'], 'high', [5, 6]],
    ['GHSA-unrated', 'other/act', ['bbbbbbb (v1.0.0, v1)'], null, [7]],
  ], 'one row of an advisory and an action, at each commit its references run with its tags; one unrated of no severity')
  page._kind = 'all'
  assert.deepEqual(page._advisoryRows().map(row => row.id), ['GHSA-mrrh-fwg8-r2c3', 'GHSA-debug', 'GHSA-unrated'], 'among npm\'s, the most severe first')
  page._tab = 'advisories'
  const text = drawn(page)
  assert.match(text, />Advisories<span class="n">3<\/span>/u, 'counted on its tab')
  assert.match(text, />All<span class="n">3<\/span>[^]*?>Prod<span class="n">1<\/span>[^]*?>Dev<span class="n">0<\/span>[^]*?>Actions<span class="n">2<\/span>/u)
  assert.match(text, new RegExp(String.raw`<a class="risk-name mono" href=https://github\.com/tj-actions/changed-files target="_blank"\s+rel="noopener noreferrer">tj-actions/changed-files</a></span></td>\s*` +
    String.raw`<td class="mono risk-versions"><span class="risk-pin">aaaaaaa \(v45\.0\.0, v45\)</span>, <span class="risk-pin">ccccccc</span></td>`, 'u'),
    'its repository on GitHub as the Actions tab names it, each commit cut short with its tags, kept on a line')
  assert.match(text, />\/one\/\.github\/workflows\/ci\.yml:5<[^]*?>\/one\/\.github\/workflows\/ci\.yml:6</u, 'where each is used, without the owner all share')
})

test('the results open on the advisories, packages and the Actions tab\'s rows flagged alone, none flagged said so', () => {
  const page = newRiskPage()
  assert.deepEqual([page._tab, page._filter, page._actionFilter], ['advisories', 'flagged', 'flagged'])
  page._state = 'done'
  for (const line of [...oneLockfile(locked('left-pad', '1.3.0')), riskLine('left-pad', '1.3.0')]) page._apply(line)
  page._tab = 'packages'
  assert.match(drawn(page), /<p class="msg">None flagged\.<\/p>/u)
  page._filter = 'all'
  assert.match(drawn(page), />left-pad</u)
})

// A repository whose lockfile locks left-pad and chalk for production and
// debug for development; a stasis.config.json whose build installs left-pad
// and debug, and another still to be built.
const stasisLocked = oneLockfile(locked('left-pad', '1.3.0'), locked('debug', '4.4.0', { dev: true }), locked('chalk', '5.6.1'))
const stasisConfigs = [{ path: 'stasis.config.json', dependencies: [{ name: 'left-pad', version: '1.3.0' }, { name: 'debug', version: '4.4.0' }] },
  { path: 'apps/web/stasis.config.json', pending: true }]
// The packages other ecosystems' advisories are of that a build reaches, and one such advisory.
const SERDE = { ecosystem: 'cargo', name: 'serde', version: '1.0.100' }
const serdeAdvisory = advisoryOf('serde', ['1.0.100'], { ecosystem: 'cargo', source: 'osv', id: 'RUSTSEC-2024-0001' })
// Builds still to be made asked for again, as a shown page does every while.
const pollStasis = page => {
  page._asking = { timer: null, controller: new AbortController() }
  return page._pollStasis()
}
// The page shown till the test ends, or till what this returns is called.
function showing(t, page) {
  let connected = true
  Object.defineProperty(page, 'isConnected', { get: () => connected })
  const leave = () => { connected = false; page._stopAsking() }
  t.after(leave)
  return leave
}
// A toggle's buttons, `*` before the one pressed, each with its count, its label's marks left out.
const toggled = (page, name) => [...(new RegExp(`aria-label=${name}>([^]*?)</div>`, 'u').exec(drawn(page))?.[1] ?? '')
  .matchAll(/aria-pressed=(\w+) @click=[^]*?\)>([^]*?)<span class="n">(\d+)/gu)].map(([, pressed, label, n]) => `${pressed === 'true' ? '*' : ''}${label.replaceAll(/<span class="risk-icon"[^]*?<\/span>/gu, '')} ${n}`)

test('Stasis is a kind of packages and advisories of its own, before Prod, where a scan tells of stasis.config.json files: the versions their builds install', () => {
  const page = riskPage({ _tab: 'packages', _filter: 'all' }, stasisLocked)
  assert.deepEqual(toggled(page, 'Which packages'), ['*All 3', 'Prod 2', 'Dev 1'], 'none before Stasis is told of')
  page._apply(stasisLine(...stasisConfigs))
  assert.deepEqual(toggled(page, 'Which packages'), ['*All 3', 'Stasis 2', 'Prod 2', 'Dev 1'])
  page._kind = 'stasis'
  assert.deepEqual(page._rows().map(row => row.name).toSorted(), ['debug', 'left-pad'], 'those a build installs, dev or not')
  const note = () => /<p class="risk-stasis" role="status">([^]*?)<\/p>/u.exec(drawn(page))?.[1] ?? null
  assert.match(note(), /<img src="\.\/stasis\.svg" alt="">[^]*?<span>Stasis is still building 1 project\.<\/span>[^]*?role="progressbar" aria-label="Stasis builds made" aria-valuemin="0" aria-valuemax=2 aria-valuenow=1>[^]*?width: 50%[^]*?<span class="risk-builds-n">1\/2<\/span>/u,
    'by Stasis\'s mark, as Dependabot\'s line, a bar of those made')
  assert.doesNotMatch(note(), /failed/u)
  page._apply(advisoriesLine(LOCK, [advisoryOf('left-pad', ['1.3.0']), advisoryOf('chalk', ['5.6.1']), advisoryOf('debug', ['4.4.0'])]))
  page._tab = 'advisories'
  assert.deepEqual(toggled(page, 'Which advisories'), ['All 3', '*Stasis 2', 'Prod 2', 'Dev 1', 'Actions 0'], 'after All, as the packages\'')
  assert.deepEqual(page._advisoryRows().map(row => [row.name, [...row.versions], row.dev, [...row.usedIn]]).toSorted(),
    [['debug', ['4.4.0'], false, ['org/one/package-lock.json']], ['left-pad', ['1.3.0'], false, ['org/one/package-lock.json']]])
  page._apply(advisoriesLine(LOCK, [advisoryOf('chalk', ['5.6.1'], { malware: true })]))
  assert.deepEqual(page._advisoryRows().map(row => row.name), ['chalk'], 'malware, of every kind')
  // A new scan of none: Stasis given up, its kinds shown as Prod's and All's.
  page._reset()
  for (const line of stasisLocked) page._apply(line)
  assert.deepEqual([page._kindShown(), page._packageKindShown()], ['production', 'all'])
})

test('advisories of what Stasis builds reach of other ecosystems are of All\'s and Stasis\'s kinds, never Prod\'s or Dev\'s, each package where it is had, used in its config', async t => {
  const advised = [{ ...SERDE, github: 'serde-rs/serde', reason: { 'bundle:build': 1 } }, { ecosystem: 'soldeer', name: 'forge-std', version: '1.9.0', reason: { bundle: 1 } }]
  const page = riskPage({ _tab: 'advisories', _filter: 'all', _kind: 'all' }, [
    // Beside stasisLocked's, an npm package of a crate's name and version, which no crate's advisory is of.
    ...oneLockfile(...stasisLocked[2].packages, locked('serde', '1.0.100')), stasisLine({ ...stasisConfigs[0], advised }, stasisConfigs[1]),
    advisoriesLine(LOCK, [advisoryOf('left-pad', ['1.3.0']), advisoryOf('serde', ['1.0.100'], { id: 'GHSA-npm-serde' })]),
    advisoriesLine('stasis.config.json', [serdeAdvisory, advisoryOf('forge-std', ['1.9.0'], { ecosystem: 'soldeer', source: 'repository', id: 'GHSA-forge' })]),
  ])
  assert.deepEqual(toggled(page, 'Which advisories'), ['*All 4', 'Runtime 2', 'Build 1', 'Prod 2', 'Dev 0', 'Actions 0'],
    'All\'s and the kind of the consumers reaching each, not Prod\'s or Dev\'s; npm\'s serde none of Stasis\'s, which reaches only the crate')
  page._kind = 'stasis-build'
  assert.deepEqual(page._advisoryRows().map(row => [row.ecosystem, row.name, [...row.usedIn]]), [['cargo', 'serde', ['org/one/stasis.config.json']]],
    'used in the config whose build reaches it')
  page._kind = 'stasis-runtime'
  assert.deepEqual(page._advisoryRows().map(row => row.name), ['forge-std', 'left-pad'])
  assert.deepEqual(page._adviseCounts(), { total: 4, malware: 0, needed: 2, dev: 0, other: 2 }, 'neither production\'s nor dev-only')
  assert.deepEqual(metricOf(page, 'Advisories').bar, [['malware', 0], ['prod', 2], ['dev', 0], ['non-npm', 2]], 'counted apart')
  page._kind = 'all'
  const text = drawn(page)
  assert.match(text, /<a class="risk-name risk-package-name" href=https:\/\/crates\.io\/crates\/serde\/1\.0\.100 target="_blank" rel="noopener noreferrer">serde<\/a><span class="risk-ecosystem">crates\.io<\/span>/u,
    'linked where it is had, its version\'s page, tagged so')
  assert.match(text, /href=https:\/\/soldeer\.xyz\/project\/forge-std[^]*?>Soldeer<\/span>/u)
  assert.match(text, /href=https:\/\/github\.com\/org\/one\/blob\/a{40}\/stasis\.config\.json[^]*?org\/one\/stasis\.config\.json/u, 'its config linked on GitHub')
  // Malware of a crate marks no npm package of its name and version.
  page._apply(advisoriesLine('stasis.config.json', [{ ...serdeAdvisory, malware: true }]))
  assert.equal([...page._packages.values()].find(row => row.name === 'serde').malware, undefined)
  assert.deepEqual(toggled(page, 'Which advisories'), ['*All 3', 'Runtime 2', 'Build 1', 'Prod 3', 'Dev 1', 'Actions 0'], 'but is of every kind, as npm\'s')
  // Why not, where they couldn't be had.
  page._apply(advisoriesLine('stasis.config.json', 'upstream-timeout'))
  assert.match(drawn(page), /Advisories couldn’t be had for <span[^]*?>org\/one\/stasis\.config\.json<\/span>\./u)
  // Told anew by a poll as its build is made: what it reaches then, its advisories with it.
  page._apply(stasisLine({ path: 'stasis.config.json', pending: true }))
  assert.equal(page._advisoryKinds().all.filter(row => row.ecosystem === 'cargo').length, 0, 'a config told anew forgets the advisories told of it before')
  showing(t, page)
  t.mock.method(globalThis, 'fetch', url => noReports(url) ?? Promise.resolve(Response.json({ configs: [{ path: 'stasis.config.json', dependencies: [], advised }],
    advisories: [{ path: 'stasis.config.json', advisories: [serdeAdvisory] }] })))
  await pollStasis(page)
  assert.deepEqual(page._advisoryKinds().all.filter(row => row.ecosystem === 'cargo').map(row => row.name), ['serde'], 'told with the build made')
})

const rustProject = [reposLine('org/rust'), repoLine([]), stasisLine({ path: 'stasis.config.json', dependencies: [], advised: [SERDE] }), advisoriesLine('stasis.config.json', [serdeAdvisory])]

test('a repository of no lockfile, a Rust project\'s, forgets its configs\' advisories as it moves on, fails, is archived, renamed or no longer listed', () => {
  for (const ending of [repoLine([], 1, 'b'), { type: 'repo', id: 1, error: 'github-unreachable' }, { type: 'repo', id: 1, archived: true },
    { type: 'repos', repos: [{ id: 1, fullName: 'org/crab' }] }, { type: 'repos', repos: [] }]) {
    const page = riskPage({}, rustProject)
    const ids = () => page._advisoryKinds().all.map(row => row.id)
    assert.deepEqual(ids(), ['RUSTSEC-2024-0001'])
    page._apply(ending)
    assert.deepEqual(ids(), [], JSON.stringify(ending))
  }
})

test('a repository of no lockfile nor workflow, a Rust project\'s, shows its configs\' advisories', () => {
  assert.match(drawn(riskPage({ _tab: 'advisories', _kind: 'all' }, rustProject)), /RUSTSEC-2024-0001[^]*?org\/rust\/stasis\.config\.json/u)
})

test('Stasis is split where some versions only its builds\' own steps reach and others more: Runtime\'s those reached beyond them, Build\'s those they reach; each kind by its mark', () => {
  // left-pad and debug as the one config reaches them, of `reasons`.
  const reached = (...reasons) => stasisLine({ path: 'stasis.config.json', dependencies: stasisConfigs[0].dependencies.map((each, at) => ({ ...each, reason: reasons[at] })) })
  const page = riskPage({ _tab: 'packages', _filter: 'all' }, [...stasisLocked, reached({ 'bundle': 1, 'bundle:metro:build': 1 }, { bundle: 2 })])
  assert.deepEqual(toggled(page, 'Which packages'), ['*All 3', 'Stasis 2', 'Prod 2', 'Dev 1'], 'none a build step alone reaches')
  assert.match(/aria-label=Which packages>([^]*?)<\/div>/u.exec(drawn(page))[1],
    /<img src="\.\/stasis\.svg" alt=""><\/span>Stasis<span[^]*?<span class="risk-icon" aria-hidden="true">[^<]*<\/span>Prod<span[^]*?<span class="risk-icon" aria-hidden="true">[^<]*<\/span>Dev<span/u)
  page._kind = 'stasis'
  page._apply(reached({ 'bundle': 1, 'bundle:metro:build': 1 }, { 'bundle:metro:build': 2 }))
  assert.deepEqual(toggled(page, 'Which packages'), ['All 3', '*Runtime 1', 'Build 2', 'Prod 2', 'Dev 1'], 'Stasis\'s picked: the first of it now')
  assert.match(/aria-label=Which packages>([^]*?)<\/div>/u.exec(drawn(page))[1], /stasis\.svg" alt=""><\/span>Runtime<span[^]*?stasis\.svg" alt=""><\/span>Build<span/u, 'each by Stasis\'s mark')
  assert.deepEqual(page._rows().map(row => row.name), ['left-pad'])
  page._kind = 'stasis-build'
  assert.deepEqual(page._rows().map(row => row.name).toSorted(), ['debug', 'left-pad'], 'those reached beyond build steps too')
  page._apply(advisoriesLine(LOCK, [advisoryOf('left-pad', ['1.3.0']), advisoryOf('debug', ['4.4.0'])]))
  page._tab = 'advisories'
  assert.deepEqual(toggled(page, 'Which advisories'), ['All 2', 'Runtime 1', '*Build 2', 'Prod 1', 'Dev 1', 'Actions 0'])
  assert.deepEqual(page._advisoryRows().map(row => row.name).toSorted(), ['debug', 'left-pad'])
  page._apply(reached(undefined, { build: 1 }))
  assert.deepEqual(toggled(page, 'Which advisories').slice(1, 3), ['Runtime 1', '*Build 1'], '`build` a build\'s; one told no reason, not')
  page._apply(reached({ build: 1 }, { 'bundle:next:build': 1 }))
  assert.deepEqual(toggled(page, 'Which advisories').slice(1, 3), ['*Stasis 2', 'Prod 1'], 'joined again where build steps alone reach all')
  // Tools' consumers alike, their tab between Runtime's and Build's where some version is reached at no run time by one.
  const stasisTabs = () => toggled(page, 'Which advisories').map(label => label.replace(/^\*/u, '')).filter(label => !/^(?:All|Prod|Dev|Actions) /u.test(label))
  page._apply(reached({ 'bundle': 1, 'lint:tool': 1 }, { 'bundle:metro:build': 2 }))
  assert.deepEqual(stasisTabs(), ['Runtime 1', 'Build 1'], 'none where tools reach only what a run does too')
  page._apply(reached({ bundle: 1 }, { 'lint:tool': 1 }))
  assert.deepEqual(stasisTabs(), ['Runtime 1', 'Tool 1'], 'nor Build\'s where no build step reaches one')
  page._apply(reached({ 'bundle': 1, 'tool': 1 }, { 'lint:tool': 1, 'bundle:metro:build': 1 }))
  assert.deepEqual(stasisTabs(), ['Runtime 1', 'Tool 2', 'Build 1'], 'one reached by both, of each')
  page._apply(reached({ tool: 1 }, { 'bundle:next:build': 1 }))
  assert.deepEqual(stasisTabs(), ['Tool 1', 'Build 1'], 'and no Runtime\'s where no run reaches one')
  // Tests' alike, after Build's.
  page._apply(reached({ 'bundle': 1, 'jest:test': 1 }, { 'bundle:metro:build': 1 }))
  assert.deepEqual(stasisTabs(), ['Runtime 1', 'Build 1'], 'none where tests reach only what a run does too')
  page._apply(reached({ 'bundle': 1, 'test': 1 }, { 'jest:test': 1, 'lint:tool': 1 }))
  assert.deepEqual(stasisTabs(), ['Runtime 1', 'Tool 1', 'Test 2'])
})

test('a Stasis kind tells a version used where its builds install it from, though that lockfile\'s advisories failed or it locks another now, never where none does', () => {
  // org/one's build installs left-pad 1.3.0 from its lockfiles, its own locking `own`, its advisories failed; org/two and org/three lock 1.3.0, building nothing.
  const scanned = own => riskPage({ _tab: 'advisories', _kind: 'stasis', _filter: 'all' }, [reposLine('org/one', 'org/two', 'org/three'),
    ...lockfileOf(1, [locked('left-pad', own)]), advisoriesLine(LOCK, 'audit-failed'),
    ...[2, 3].flatMap(repo => [...lockfileOf(repo, [locked('left-pad', '1.3.0')]), advisoriesLine(LOCK, [advisoryOf('left-pad', ['1.3.0'])], repo)]),
    stasisLine({ path: 'stasis.config.json', lockfiles: [LOCK, 'tools/package-lock.json'], dependencies: [{ name: 'left-pad', version: '1.3.0' }] })])
  const usedIn = page => page._advisoryRows().map(row => [row.name, [...row.usedIn]])
  let page = scanned('1.3.0')
  assert.deepEqual(usedIn(page), [['left-pad', ['org/one/package-lock.json']]], 'the one of its lockfiles locking it')
  page._kind = 'all'
  assert.deepEqual(usedIn(page), [['left-pad', ['org/two/package-lock.json', 'org/three/package-lock.json']]], 'as npm tells it')
  page = scanned('1.2.0')
  assert.deepEqual(usedIn(page), [['left-pad', ['org/one/package-lock.json', 'org/one/tools/package-lock.json']]], 'as its build, the last made, installed it')
  page._tab = 'packages'
  const row = drawn(page).split('<tr').find(each => each.includes('>left-pad<') && each.includes('1.3.0'))
  assert.deepEqual([...row.matchAll(/class="risk-clip risk-used-in" data-tooltip=([^\s]+)/gu)].map(([, at]) => at), ['org/one/package-lock.json', 'org/one/tools/package-lock.json'],
    'a package alike')
})

test('the kind picked of advisories or packages is kept for the other, but where it has none such: Actions\' packages, or Stasis\'s where none is told; each tab\'s own till one is picked', () => {
  const page = riskPage({}, oneLockfile(locked('debug', '4.4.0')))
  const pressed = name => toggled(page, name).find(label => label.startsWith('*'))?.replaceAll(/^\*|\s\d+$/gu, '')
  page._tab = 'advisories'
  assert.equal(pressed('Which advisories'), 'Prod', 'Prod\'s, none picked')
  page._tab = 'packages'
  assert.equal(pressed('Which packages'), 'All', 'All\'s, none picked')
  page._kind = 'development'
  page._tab = 'advisories'
  assert.equal(pressed('Which advisories'), 'Dev', 'Dev picked of packages, kept for advisories')
  page._kind = 'actions'
  page._tab = 'packages'
  assert.equal(pressed('Which packages'), 'All', 'Actions, which packages have none of')
  page._tab = 'advisories'
  assert.equal(pressed('Which advisories'), 'Actions', 'kept as picked')
  page._kind = 'stasis'
  assert.equal(pressed('Which advisories'), 'Prod', 'Stasis\'s, where none is told')
})

test('a stasis.config.json on its tab counts every package its build reaches, of npm and of other ecosystems, made or as last made', () => {
  const reached = { dependencies: [{ name: 'left-pad', version: '1.3.0' }], advised: [SERDE, { ecosystem: 'cargo', name: 'paste', version: '1.0.15' }] }
  const page = riskPage({ _filesOpen: true, _files: 'stasis' }, [reposLine('org/one'), repoLine([]),
    stasisLine({ path: 'stasis.config.json', ...reached }, { path: 'b/stasis.config.json', pending: true, lastBuilt: 'b'.repeat(40), ...reached })])
  const shown = filesShown(page)
  assert.match(shown, />stasis\.config\.json<\/a><span class="risk-lockfile-meta">3 packages</u)
  assert.match(shown, />b\/stasis\.config\.json<\/a><span class="risk-lockfile-meta">[^]*?>3 packages as at b{7}</u)
})

test('a scan\'s stasis.config.json files are on a tab of their own before its lockfiles\', where there are some, a failed build counted with what couldn\'t be read; Stasis\'s builds in its progress', () => {
  const page = riskPage({ _filesOpen: true }, [...stasisLocked, reposLine('org/one', 'org/two'), repoLine([], 2, 'b'), { type: 'workflows', repo: 1, paths: [] }])
  const tabs = () => [.../aria-label=Files>([^]*?)<\/div>/u.exec(filesShown(page))?.[1].matchAll(/role="tab"\s+aria-selected=(\w+)[^]*?\)>(\w+)/gu) ?? []]
    .map(([, selected, label]) => `${selected === 'true' ? '*' : ''}${label}`)
  assert.deepEqual(tabs(), ['*Lockfiles', 'Workflows'], 'none of Stasis before it is told of')
  page._apply(stasisLine(...stasisConfigs, { path: 'tools/stasis.config.json', error: 'stasis-failed', detail: 'commit-not-own' }))
  assert.deepEqual(tabs(), ['Stasis', '*Lockfiles', 'Workflows'])
  assert.match(filesShown(page), /aria-label="Stasis, lockfiles and workflows"|aria-label=Stasis, lockfiles and workflows>/u)
  assert.doesNotMatch(filesShown(page), /stasis\.config\.json/u, 'not among the lockfiles')
  page._files = 'stasis'
  const shown = filesShown(page)
  assert.match(shown, />Stasis<span class="n">3<\/span>/u, 'counted')
  assert.deepEqual(repoNames(shown), ['org/one'], 'the repositories with some alone')
  assert.match(shown, new RegExp(`href=https://github.com/org/one/blob/${'a'.repeat(40)}/stasis\\.config\\.json[^>]*>stasis\\.config\\.json</a><span class="risk-lockfile-meta">2 packages`, 'u'))
  assert.match(shown, />apps\/web\/stasis\.config\.json<\/a><span class="risk-lockfile-meta"><span class="risk-pending">Building…<\/span>/u)
  assert.match(shown, />tools\/stasis\.config\.json<\/a><span class="risk-lockfile-meta"><span class="risk-error" data-tooltip=commit-not-own>Stasis build failed/u)
  assert.match(shown, /aria-label=Show repositories>[^]*?>Couldn’t be read<span class="n">1/u)
  assert.match(filesToggle(page), /aria-label=Progress details, 1 file couldn’t be read/u)
  Object.assign(page, { _tab: 'packages', _kind: 'stasis' })
  assert.match(/<p class="risk-stasis" role="status">([^]*?)<\/p>/u.exec(drawn(page))[1],
    /building 1 project\.[^]*?aria-valuenow=2>[^]*?2\/3<\/span>[^]*?<span class="risk-dependabot-failed" data-tooltip=Stasis builds failed\nStasis build failed \(commit-not-own\): org\/one\/tools\/stasis\.config\.json\s+\.tooltipContent=<div class="risk-failed-tip">[^]*?<div class="risk-failed-why">Stasis build failed<span class="risk-failed-detail"> commit-not-own<\/span><\/div>\s*<ul class="risk-failed-list"><li class="risk-place">[^]*?<span>org\/one\/<code>tools\/stasis\.config\.json<\/code><\/span><\/li><\/ul>[^]*?<\/div>>1 build failed<\/span>/u,
    'a failed one made, which and why in its tooltip')
  page._files = 'lockfiles'
  assert.doesNotMatch(filesShown(page), /aria-label=Show repositories/u, 'its lockfiles all read')
  const stasis = metricOf(page, 'Stasis')
  assert.deepEqual([stasis.value, stasis.of, stasis.note], [1, 3, ['1 build still to be made, asked for again every 30 seconds while this page shows them.', '1 build failed.']])
  // Its configs couldn't be listed: told so in their place.
  page._files = 'stasis'
  page._apply({ type: 'stasis', repo: 1, error: 'github-rate-limited' })
  assert.match(filesShown(page), /<span class="mono">stasis\.config\.json<\/span><span class="risk-lockfile-meta"><span class="risk-error"[^>]*>GitHub rate limit reached/u)
  assert.equal(metricOf(page, 'Stasis').of, 0)
})

test('builds still to be made are asked for again, as at the commit read, what the server tells applied where that commit is still the one told', async t => {
  const asked = []
  t.mock.method(globalThis, 'fetch', url => {
    asked.push(String(url))
    return Promise.resolve(Response.json({ configs: [{ path: 'apps/web/stasis.config.json', dependencies: [{ name: 'chalk', version: '5.6.1' }] }] }))
  })
  const page = riskPage({}, [...stasisLocked, stasisLine(...stasisConfigs)])
  assert.equal(page._asking, null, 'none asked for again while the page isn\'t shown')
  await pollStasis(page)
  assert.deepEqual(asked.map(url => new URL(url, 'https://triage.test').search), [`?repoId=1&commit=${'a'.repeat(40)}&path=apps%2Fweb%2Fstasis.config.json`], 'those still to be built alone')
  assert.deepEqual([...page._stasisReach().kinds.stasis.at].map(([usedIn, versions]) => [usedIn, [...versions].toSorted()]),
    [['org/one/package-lock.json', ['chalk@5.6.1', 'debug@4.4.0', 'left-pad@1.3.0']]], 'each of the lockfile nearest above its config')
  assert.equal(page._asking, null, 'none left to ask for')
  // Its default branch moved on meanwhile: what the server tells of the old commit is left.
  page._apply(stasisLine(stasisConfigs[1]))
  const polling = pollStasis(page)
  page._apply(repoLine([LOCK], 1, 'b'))
  await polling
  assert.equal(page._repos.get(1).stasis, null, 'forgotten with the commit it was read at')
  // A failure to ask leaves them to the next time.
  page._apply(stasisLine(stasisConfigs[1]))
  t.mock.method(globalThis, 'fetch', () => Promise.resolve(Response.json({ error: 'github-unreachable' }, { status: 502 })))
  await pollStasis(page)
  assert.equal(page._repos.get(1).stasis.configs.get('apps/web/stasis.config.json').pending, true)
})

test('Stasis\'s rows and Prod\'s tell the lockfiles of their kind alone: beside (or else above) the config that builds it, and needing it beyond devDependencies', () => {
  const ms = locked('ms', '2.0.0')
  // org/one builds apps/web, which has a lockfile of its own, and tools, which has none; org/two builds nothing.
  const page = unfolded(riskPage({ _filter: 'all', _tab: 'packages' }, [
    reposLine('org/one', 'org/two'), repoLine([LOCK, 'apps/web/package-lock.json', 'docs/package-lock.json']),
    ...[LOCK, 'apps/web/package-lock.json'].map(path => lockfileLine(path, [ms])), lockfileLine('docs/package-lock.json', [{ ...ms, dev: true }]), ...lockfileOf(2, [ms]),
    ...[1, 2].map(repo => advisoriesLine(LOCK, [advisoryOf('ms', ['2.0.0'])], repo)),
    stasisLine({ path: 'apps/web/stasis.config.json', dependencies: [{ name: 'ms', version: '2.0.0' }] }),
  ]))
  const usedIn = () => [...new Set(drawn(page).match(/aria-label=What depends on ms in [^\s]+/gu))].map(label => label.slice('aria-label=What depends on ms in '.length))
  page._kind = 'stasis'
  assert.deepEqual(usedIn(), ['org/one/apps/web/package-lock.json'], 'the lockfile beside its config, not another repository\'s')
  page._apply(stasisLine({ path: 'tools/stasis.config.json', dependencies: [{ name: 'ms', version: '2.0.0' }] }))
  assert.deepEqual(usedIn(), ['org/one/package-lock.json'], 'else the one nearest above it')
  page._kind = 'production'
  assert.deepEqual(usedIn().toSorted(), ['org/one/apps/web/package-lock.json', 'org/one/package-lock.json', 'org/two/package-lock.json'],
    'not docs/, where only devDependencies need it')
  Object.assign(page, { _tab: 'advisories', _kind: 'stasis' })
  assert.deepEqual(page._advisoryRows().map(row => [...row.usedIn]), [['org/one/package-lock.json']], 'an advisory\'s alike')
  // One naming its lockfiles: those, though another is beside it.
  page._apply(stasisLine({ path: 'apps/web/stasis.config.json', lockfiles: ['package-lock.json'], dependencies: [{ name: 'ms', version: '2.0.0' }] }))
  assert.deepEqual(page._advisoryRows().map(row => [...row.usedIn]), [['org/one/package-lock.json']], 'the lockfile it names')
  // Told of a lockfile locking none of it: Stasis's all the same, where it builds from, never another repository's.
  page._apply(stasisLine({ path: 'apps/web/stasis.config.json', lockfiles: ['nope/package-lock.json'], dependencies: [{ name: 'ms', version: '2.0.0' }] }))
  assert.deepEqual(page._advisoryRows().map(row => [row.id, [...row.versions], [...row.usedIn]]), [['GHSA-ms', ['2.0.0'], ['org/one/nope/package-lock.json']]])
  Object.assign(page, { _tab: 'packages', _kind: 'stasis' })
  assert.deepEqual(usedIn(), [], 'a package alike')
  assert.match(drawn(page), /data-tooltip=org\/one\/nope\/package-lock\.json/u)
  // Runtime's and Build's each by its own configs': ms at run time in org/one, by a build step alone in org/two.
  page._apply(stasisLine({ path: 'stasis.config.json', dependencies: [{ name: 'ms', version: '2.0.0', reason: { bundle: 1 } }] }))
  page._apply({ type: 'stasis', repo: 2, configs: [{ path: 'stasis.config.json', dependencies: [{ name: 'ms', version: '2.0.0', reason: { 'bundle:metro:build': 1 } }] }] })
  page._kind = 'stasis-runtime'
  assert.deepEqual(usedIn(), ['org/one/package-lock.json'], 'not where a build step alone reaches it')
  page._kind = 'stasis-build'
  assert.deepEqual(usedIn(), ['org/two/package-lock.json'], 'not where it is reached at run time alone')
  page._tab = 'advisories'
  assert.deepEqual(page._advisoryRows().map(row => [...row.usedIn]), [['org/two/package-lock.json']], 'an advisory\'s alike')
})

test('a repository\'s Risk tab is an admin\'s alone, as the server scans one repository for an admin alone; a public link\'s none', () => {
  assert.deepEqual(['admin', 'manage', 'triage', 'view'].map(role => canScanRepositoryRisk({ role })), [true, false, false, false])
  assert.equal(canScanRepositoryRisk({ role: 'admin', publicShare: true }), false)
  assert.equal(canScanRepositoryRisk(null), false)
})

const scanEnded = async page => { while (page._state === 'running') await setImmediate() }
const scanRefused = (t, error, status) => t.mock.method(globalThis, 'fetch', () => Promise.resolve(Response.json({ error }, { status })))

test('a repository\'s Risk tab scans it alone, as it shows: neither Manage\'s navigation nor a scope to choose, nor teams read; saying so where it may not', async t => {
  const read = []
  const asked = partsServed(t, [[{ type: 'repos', repos: [{ id: 7, fullName: 'org/one' }] }]], read)
  const page = newRiskPage()
  page.repo = 7
  told(page, 'repo', 'selection')
  assert.deepEqual([page._scope, page._target, page._state], ['repo', '7', 'idle'], 'its route\'s selection, none, ignored')
  const text = drawn(page)
  assert.match(text, /^<div class=wrap is-embedded>\s*<div class="risk-progress-line">/u, 'no navigation, nor a heading of its own')
  assert.doesNotMatch(text, /risk-scope-bar|What to scan|Which team/u)
  showing(t, page)
  page.updated(new Map())
  await Promise.resolve()
  await scanEnded(page)
  assert.equal(page._state, 'done')
  assert.deepEqual(asked.map(url => [url.pathname, url.searchParams.get('repo'), url.searchParams.has('team')]), [['/api/admin/repositories/risk', '7', false]], 'its own, its teams never read')
  assert.equal(read.length, 1, 'the reports of what it lists read once')
  // Another repository: scanned afresh; one it may not scan, said so.
  scanRefused(t, 'forbidden', 403)
  page.repo = 8
  told(page, 'repo')
  assert.deepEqual([page._scope, page._target, page._state], ['repo', '8', 'idle'])
  await page.start()
  assert.equal(page._error, 'Only admins can scan a repository’s risk.')
})

test('a team\'s Risk tab scans its team alone, as it shows: neither Manage\'s navigation nor a scope to choose, nor teams read; another team stops the scan and scans afresh', async t => {
  const read = []
  const asked = partsServed(t, [[...stasisLocked, stasisLine(...stasisConfigs)]], read)
  const page = newRiskPage()
  page.team = 't1'
  told(page, 'team', 'selection')
  assert.deepEqual([page._scope, page._target, page._state], ['team', 't1', 'idle'], 'its route\'s selection, none, ignored')
  const heard = []
  page.renderRoot = { addEventListener: type => heard.push(type) }
  page.firstUpdated()
  assert.ok(heard.includes('mouseover'), 'its tooltips wired')
  const text = drawn(page)
  assert.match(text, /^<div class=wrap is-embedded>\s*<div class="risk-progress-line">/u, 'no navigation, nor a heading of its own, nor a line saying what the page is')
  assert.doesNotMatch(text, /risk-scope-bar|What to scan|Which team/u)
  // Not till it shows; then once, as it does.
  page.updated(new Map())
  await Promise.resolve()
  assert.equal(asked.length, 0)
  const leave = showing(t, page)
  page.updated(new Map())
  page.updated(new Map())
  await Promise.resolve()
  assert.equal(page._state, 'running')
  await scanEnded(page)
  // No builds asked for again in the background, as a shown page asks.
  leave()
  assert.equal(page._state, 'done')
  assert.deepEqual(asked.map(url => [url.pathname, url.searchParams.get('team'), url.searchParams.has('repo')]), [['/api/admin/repositories/risk', 't1', false]], 'its team\'s, its teams never read')
  assert.equal(read.length, 1, 'the reports of its repositories read once')
  page.updated(new Map())
  await Promise.resolve()
  assert.equal(asked.length, 1, 'not again once done')
  // Builds still to be made asked for as of its team, as the server holds a manager's to it.
  const polled = []
  t.mock.method(globalThis, 'fetch', url => { polled.push(new URL(String(url), 'https://triage.test')); return Promise.resolve(Response.json(stasisLine(...stasisConfigs))) })
  await pollStasis(page)
  assert.equal(polled[0].pathname, '/api/admin/repositories/risk/stasis')
  assert.equal(polled[0].searchParams.get('team'), 't1')
  // Another team: what was found of the first forgotten, its scan stopped.
  const scan = page._scan = new AbortController()
  page._state = 'running'
  page.team = 't2'
  told(page, 'team')
  assert.deepEqual([scan.signal.aborted, page._target, page._state, page._repos.size], [true, 't2', 'idle', 0])
})

test('a team\'s Risk tab says why its scan is refused as its own, with no scope to choose again', async t => {
  scanRefused(t, 'forbidden', 403)
  const page = newRiskPage()
  page.team = 't1'
  told(page, 'team')
  await page.start()
  assert.deepEqual([page._state, page._error], ['stopped', 'Only the team’s managers and admins can scan its risk.'])
  scanRefused(t, 'no-repository', 404)
  await page.start()
  assert.equal(page._error, 'This team is no longer listed.')
})

test('a GHSA of CVEs is named by them, each once, in its other ids\' order; one of none, or another source\'s id, by its id', () => {
  assert.deepEqual(shownIds({ id: 'GHSA-35jh-r3h4-6jhm', aliases: ['cve-2021-23337', 'GHSA-abcd-efgh-ijkl', 'CVE-2020-8203', 'CVE-2021-23337'] }), ['CVE-2021-23337', 'CVE-2020-8203'])
  assert.deepEqual(shownIds({ id: 'GHSA-35jh-r3h4-6jhm', aliases: ['GHSA-abcd-efgh-ijkl'] }), ['GHSA-35jh-r3h4-6jhm'])
  assert.deepEqual(shownIds({ id: 'GHSA-35jh-r3h4-6jhm' }), ['GHSA-35jh-r3h4-6jhm'], 'of no other ids')
  assert.deepEqual(shownIds({ id: 'RUSTSEC-2023-0001', aliases: ['CVE-2023-1234'] }), ['RUSTSEC-2023-0001'], 'not a GHSA')
})

test('an advisory of CVEs is named by them on the Advisories tab, its GHSA among its other ids, and in a package\'s Malware tooltip', () => {
  const advisory = { ecosystem: 'npm', source: 'registry', name: 'lodash', title: 'Command Injection in lodash', severity: 'high', url: 'https://github.com/advisories/GHSA-35jh-r3h4-6jhm',
    range: '<4.17.21', versions: ['4.17.20'], cwe: [], malware: false }
  const malware = (...aliases) => ({ ...advisory, id: 'GHSA-mal1-mal2-mal3', title: 'Malware in lodash', aliases, cwe: ['CWE-506'], malware: true })
  const page = riskPage({ _tab: 'advisories', _kind: 'all', _filter: 'all' }, [
    ...oneLockfile(locked('lodash', '4.17.20')),
    advisoriesLine(LOCK, [{ ...advisory, id: 'GHSA-35jh-r3h4-6jhm', aliases: ['CVE-2021-23337', 'CVE-2020-8203'] }, malware('CVE-2025-0001')]),
  ])
  const text = drawn(page)
  const lines = /<span class="risk-advisory-ids">([^]*?<\/a>)<\/span><\/td>/u.exec(text)[1].split(/(?<=<\/a>)/u)
  assert.deepEqual(lines.map(line => /href=(\S+)/u.exec(line)[1]), ['https://github.com/advisories/GHSA-35jh-r3h4-6jhm', 'https://github.com/advisories/GHSA-35jh-r3h4-6jhm'], 'a line each, its one GHSA\'s page')
  assert.match(lines[0], /data-tooltip=CVE-2021-23337 · High\nCommand Injection in lodash\nAffected: <4\.17\.21\nVersions: 4\.17\.20\nAlso: GHSA-35jh-r3h4-6jhm, CVE-2020-8203\nSource: npm registry\s[^]*>CVE-2021-23337<svg/u)
  assert.match(lines[1], /data-tooltip=CVE-2020-8203 · High\n[^]*\nAlso: GHSA-35jh-r3h4-6jhm, CVE-2021-23337\n[^]*>CVE-2020-8203<svg/u, 'each its own tooltip')
  assert.match(lines[1], /<span class="advisory-tip-label">Also<\/span><div><div class="advisory-tip-line">GHSA-35jh-r3h4-6jhm<\/div><div class="advisory-tip-line">CVE-2021-23337<\/div><\/div>/u,
    'its other ids a line each')
  assert.doesNotMatch(text, />GHSA-35jh-r3h4-6jhm<svg/u, 'its GHSA in its tooltip alone')
  assert.deepEqual([...malwareOf(page._packages.get('lodash@4.17.20\0'))], ['CVE-2025-0001'], 'malware named alike')
  page._apply(advisoriesLine(LOCK, [malware('CVE-2025-0001', 'CVE-2025-0002')]))
  assert.deepEqual([...malwareOf(page._packages.get('lodash@4.17.20\0'))], ['CVE-2025-0001', 'CVE-2025-0002'], 'a line each')
})

test('an advisory OSV tells as one with another GHSA, each of a CVE of its own, links each CVE to GitHub\'s search for it, which tells them apart', () => {
  // As OSV tells path-to-regexp's GHSA-37ch-88jc-xwx2, GitHub's of CVE-2026-4867 alone.
  const shown = templateText(advisoryId({ id: 'GHSA-37ch-88jc-xwx2', url: 'https://github.com/advisories/GHSA-37ch-88jc-xwx2', severity: 'high',
    aliases: ['CVE-2024-45296', 'CVE-2026-4867', 'GHSA-9wv6-86v2-598j'], title: 'path-to-regexp vulnerable to Regular Expression Denial of Service via multiple route parameters' }))
  assert.deepEqual([...shown.matchAll(/href=(\S+)[^]*?>(CVE-[\d-]+)<svg/gu)].map(([, href, cve]) => [cve, href]), [
    ['CVE-2024-45296', 'https://github.com/advisories?query=CVE-2024-45296'], ['CVE-2026-4867', 'https://github.com/advisories?query=CVE-2026-4867']])
  assert.match(shown, /data-tooltip=CVE-2026-4867 · High\n[^]*\nAlso: GHSA-37ch-88jc-xwx2, CVE-2024-45296, GHSA-9wv6-86v2-598j\s/u)
})

test('an advisory\'s source told by its icon in its tooltip, as an advisory\'s row tells it: npm\'s, GitHub\'s, OSV\'s, and Dependabot\'s; none of another', () => {
  // An icon's markup: a string's as app markup carries it, else a template's.
  const markupOf = icon => icon?.['_$litDirective$'] ? icon.values[0] : icon && templateText(icon)
  const sourceOf = source => advisoryParts({ id: 'GHSA-aaaa-bbbb-cccc', source }).source
  assert.deepEqual(Object.fromEntries(['registry', 'repository', 'osv'].map(source => [source, sourceOf(source).icon === advisorySourceIcon(source)])),
    { registry: true, repository: true, osv: true }, 'npm\'s, GitHub\'s and OSV\'s as an advisory\'s row has them')
  assert.equal(markupOf(sourceOf('repository').icon), GITHUB_ICON_SVG)
  assert.equal(markupOf(sourceOf('dependabot').icon), DEPENDABOT_ICON_SVG, 'Dependabot\'s its own')
  assert.deepEqual(sourceOf('packagist'), { said: 'Packagist', icon: null }, 'none of another')
  const shown = /class="advisory-tip-source">([^]*?)<\/span><\/div><\/div>/u.exec(templateText(findingsCell([{ id: 'advisory', advisory: 'GHSA-aaaa-bbbb-cccc',
    severity: 'high', versions: ['1.0.0'], source: 'osv' }])))[1]
  assert.match(shown, /^<span class="advisory-tip-source-icon" aria-hidden="true">[^]*?<svg[^]*?<\/svg>[^<]*<\/span>OSV$/u, 'its icon before what it is')
})

test('the progress is one line from idle on, Manage\'s and a team\'s alike: the metrics where the scan\'s state was told, the arrow ending it once a repository is read', () => {
  for (const team of [null, 't1']) {
    const page = newRiskPage()
    page.team = team
    told(page, 'team')
    const line = () => /<div class="risk-progress-line">[^]*?<div class="risk-progress" role="status">/u.test(drawn(page))
    assert.ok(line(), `${team}: idle`)
    assert.match(drawn(page), /<p class="risk-progress-idle">Not scanned yet\./u)
    page._state = 'running'
    assert.ok(line(), `${team}: scanning, before a repository is read`)
    assert.equal(filesToggle(page), null, 'no arrow yet, its line as tall all the same (repository-risk.css)')
    page._apply(filesRead[0])
    assert.ok(line() && filesToggle(page), `${team}: the arrow ending the same line`)
  }
  const manage = newRiskPage()
  assert.match(drawn(manage), /Not scanned yet\.[^]*?<\/p><\/div><div class="risk-scan"><button type="button" class=risk-scan-action is-start \?disabled=false[^]*?>Start scan<\/button><\/div><\/div>/u,
    'idle, what starts a scan at the line\'s end, the accent\'s, no state told')
  manage._state = 'done'
  manage._apply(filesRead[0])
  assert.match(drawn(manage), /<div class="risk-scan"><span class="risk-state" role="status" data-state=done>Done<\/span><button type="button" class=risk-scan-action \?disabled=false[^]*?>Scan again<\/button><\/div><button type="button" class="risk-files-toggle"/u,
    'done, its state and what scans again by the arrow')
})

test('a repository GitHub has archived is left out, what an earlier part told of it forgotten, and kept out as later parts list it again; how many said', () => {
  const repos = reposLine('org/one', 'org/old')
  const page = riskPage({ _state: 'running', _filter: 'all', _tab: 'packages' }, [repos, ...lockfileOf(2, [locked('ms', '2.0.0')]), ...lockfileOf(1, [locked('debug', '4.4.0')])])
  page._apply({ type: 'repo', id: 2, archived: true })
  assert.deepEqual([...page._repos.keys()], [1])
  assert.deepEqual([...page._packages.values()].map(row => row.name), ['debug'], 'what it told before forgotten')
  const repositories = () => metricOf(page, 'Repositories')
  assert.deepEqual([repositories().value, repositories().of, repositories().note], [1, 1, ['1 archived repository left out.']])
  page._apply(repos)
  assert.deepEqual([...page._repos.keys()], [1], 'not listed again by a later part')
  assert.doesNotMatch(filesShown(Object.assign(page, { _filesOpen: true })) ?? '', /org\/old/u, 'nor among the files read')
  page._apply(reposLine('org/one'))
  assert.equal(repositories().note.length, 0, 'one no longer listed no longer said')
  page._reset()
  assert.equal(page._archived.size, 0, 'a scan again asks afresh')
})

test('an advisory upstream tells apart from those OSV joins it with is named by its own CVE, linking to its own page, those it is related to beneath Related', () => {
  // As upstream tells path-to-regexp's GHSA-37ch-88jc-xwx2 since it reads GitHub's own record of it.
  const shown = templateText(advisoryId({ id: 'GHSA-37ch-88jc-xwx2', url: 'https://github.com/advisories/GHSA-37ch-88jc-xwx2', severity: 'high', aliases: ['CVE-2026-4867'],
    related: ['CVE-2024-45296', 'GHSA-9wv6-86v2-598j'], title: 'path-to-regexp vulnerable to Regular Expression Denial of Service via multiple route parameters' }))
  assert.match(shown, /^<a class=risk-advisory risk-high href=https:\/\/github\.com\/advisories\/GHSA-37ch-88jc-xwx2 [^]*>CVE-2026-4867<svg/u, 'one line, to its own GHSA\'s page')
  assert.doesNotMatch(shown, />CVE-2024-45296<svg/u)
  assert.match(shown, /data-tooltip=CVE-2026-4867 · High\n[^]*\nAlso: GHSA-37ch-88jc-xwx2\nRelated: CVE-2024-45296, GHSA-9wv6-86v2-598j\s/u)
  assert.match(shown, /<span class="advisory-tip-label">Related<\/span><div><div class="advisory-tip-line">CVE-2024-45296<\/div><div class="advisory-tip-line">GHSA-9wv6-86v2-598j<\/div><\/div>/u,
    'a line each')
})

test('a stasis.config.json still to be built at the commit read shows what the last built of it on its branch installs meanwhile, as its kind\'s, said so, and is counted as still building', () => {
  const page = riskPage({ _state: 'running', _tab: 'packages', _filter: 'all', _filesOpen: true, _files: 'stasis', _kind: 'stasis' }, [...oneLockfile(locked('ms', '2.1.3'), locked('debug', '4.4.0')),
    stasisLine({ path: 'stasis.config.json', pending: true, dependencies: [{ name: 'ms', version: '2.1.3' }], lastBuilt: 'b'.repeat(40) })])
  page._stopAsking()
  assert.deepEqual(page._rows().map(row => row.name), ['ms'], 'its versions Stasis\'s meanwhile')
  assert.deepEqual(page._stasisCounts(), { total: 1, built: 0, pending: 1, meanwhile: 1, failed: 0 }, 'still building, shown as last built meanwhile')
  const text = drawn(page)
  assert.match(text, /<span class="risk-pending">Building…<\/span> · <span data-tooltip=As built at b{40}, the last made on its branch, till this commit’s is>1 package as at bbbbbbb<\/span>/u)
  assert.match(text, /Stasis is still building 1 project; the last builds made of them are shown meanwhile\./u)
})

