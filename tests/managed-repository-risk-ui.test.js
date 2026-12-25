import './_polyfills.js'
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { ago, alertSaid, differs, findingsOf, malwareOf, ownerOf, riskOf, scoreOf, shownUsed } from '../ui/managed/repository-risk.js'
import { advisoryId, advisoryParts, shownIds } from '../ui/managed/repository-risk-advisory.js'
import { packageFindingTip } from '../ui/managed/repository-risk-package-finding.js'
import { advisorySourceIcon } from '../ui/view/advisory-parts.js'
import { DEPENDABOT_ICON_SVG, GITHUB_ICON_SVG } from '../ui/view/icons.js'
import { findingsCell } from '../ui/managed/repository-risk-actions.js'
import { scanWorkflow } from '../risk/index.js'
import { templateText, templates } from './_lit.js'
import { riskLinePacker } from '../common/managed/risk-lines.js'
import { canScanRepositoryRisk } from '../common/managed/roles.ts'
import { forgetGithubUsers } from '../ui/view/github-users.js'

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
  const page = new (customElements.get('managed-admin-repo-risk'))()
  page._state = 'done'
  page._tab = 'packages'
  page._filter = 'all'
  for (const line of [
    { type: 'repos', repos: [{ id: 1, fullName: 'org/one' }, { id: 2, fullName: 'org/two' }] },
    { type: 'repo', id: 1, commit: 'a'.repeat(40), lockfiles: [{ path: 'package-lock.json', format: 'npm' }, { path: 'web/pnpm-lock.yaml', format: 'pnpm' }] },
    { type: 'repo', id: 2, error: 'github-unreachable', detail: 'listing its lockfiles: TimeoutError: The operation was aborted due to timeout, after 30.0s' },
    { type: 'lockfile', repo: 1, path: 'package-lock.json', format: 'npm', packages: [{ name: 'left-pad', version: '1.3.0', source: 'registry' },
      { name: 'debug', version: '4.4.0', source: 'registry' }, { name: 'chalk', version: '5.6.1', source: 'registry' }] },
    { type: 'lockfile', repo: 1, path: 'web/pnpm-lock.yaml', format: 'pnpm', error: 'lockfile-unreadable', detail: 'not YAML' },
    { type: 'risk', name: 'chalk', version: '5.6.1', published: null, severity: 'critical', score: 62, findings: [{ id: 'held-exfiltration', severity: 'critical' }, { id: 'too-new', severity: 'high' }] },
    { type: 'risk', name: 'debug', version: '4.4.0', published: null, severity: 'high', score: 7, findings: [{ id: 'publisher', severity: 'high' }] },
    { type: 'risk', name: 'left-pad', version: '1.3.0', error: 'upstream-unavailable', detail: 'fetch failed' },
  ]) page._apply(line)
  page._filesOpen = true
  const text = templateText(page.render())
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
  const page = new (customElements.get('managed-admin-repo-risk'))()
  page._state = 'running'
  page._tab = 'packages'
  page._filter = 'all'
  const assessedAt = Date.now() - 3 * 24 * 60 * 60_000
  for (const line of [
    { type: 'repos', repos: [{ id: 1, fullName: 'org/one' }] },
    { type: 'repo', id: 1, commit: 'a'.repeat(40), lockfiles: [{ path: 'package-lock.json', format: 'npm' }] },
    { type: 'lockfile', repo: 1, path: 'package-lock.json', format: 'npm', packages: [{ name: 'debug', version: '4.4.0', source: 'registry' }] },
    { type: 'risk', name: 'debug', version: '4.4.0', published: null, severity: 'high', score: 54, findings: [{ id: 'publisher', severity: 'high' }], stale: { assessedAt } },
  ]) page._apply(line)
  const text = () => templateText(page.render())
  assert.match(text(), /<tr class=is-stale>/u)
  assert.match(text(), /risk-high>54<\/span><span class="risk-stale" data-tooltip=Assessed 3 days ago; to be assessed again once the rest are>stale/u)
  // Those still stale counted, its bar those assessed again of all told stale.
  const stale = () => page._metrics().find(({ label }) => label === 'Stale')
  assert.deepEqual([stale().value, stale().scale, stale().bar, stale().split, stale().note], [1, 1, [['prod', 0], ['dev', 0]], [['prod', 1]],
    ['Assessed over an hour ago; to be assessed again once the rest are.', '0 of 1 assessed again.']])
  page._state = 'done'
  assert.equal(stale().note[0], 'Assessed over an hour ago; not assessed again yet.', 'the scan over: no more promised')
  page._state = 'running'
  page._apply({ type: 'risk', name: 'debug', version: '4.4.0', error: 'upstream-unavailable', detail: 'fetch failed' })
  assert.match(text(), /risk-high>54<[^]*couldn’t be assessed again: npm unavailable: fetch failed>stale/u, 'the stale risk kept')
  assert.equal(stale().value, 1, 'still stale')
  page._apply({ type: 'risk', name: 'debug', version: '4.4.0', published: null, severity: null, score: 0, findings: [] })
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
  const page = new (customElements.get('managed-admin-repo-risk'))()
  Object.assign(page, { _state: 'done', _tab: 'packages', _filter: 'all' })
  for (const line of [
    { type: 'repos', repos: [{ id: 1, fullName: 'org/one' }] },
    { type: 'repo', id: 1, commit: 'a'.repeat(40), lockfiles: [{ path: 'package-lock.json', format: 'npm' }] },
    { type: 'lockfile', repo: 1, path: 'package-lock.json', format: 'npm', packages: [{ name: 'evil', version: '1.0.0', source: 'registry' }, { name: 'old', version: '2.0.0', source: 'registry' },
      { name: 'built', version: '3.0.0', source: 'registry' }, { name: 'handed', version: '4.0.0', source: 'registry' }] },
    { type: 'risk', name: 'handed', version: '4.0.0', published: null, severity: 'critical', score: 90, findings: [
      { id: 'trusted-publisher-lost', severity: 'critical', was: 'GitHub Actions', now: 'mallory' }, { id: 'held-whole-env', severity: 'critical', files: [{ path: 'a.js', kinds: ['env'] }], count: 1 },
      { id: 'held-invisible', severity: 'high', files: [{ path: 'b.js', characters: 3000 }], count: 1 }, { id: 'popularity', severity: 'critical', tier: null, uncounted: true }] },
    { type: 'risk', name: 'evil', version: '1.0.0', published: '2026-11-28T12:00:00.000Z', severity: 'critical', score: 90, findings: [
      { id: 'held-runs-code', severity: 'high', files: [{ path: 'lib/run.js', kinds: ['child-process', 'eval'] }], count: 3 },
      { id: 'held-install-scripts', severity: 'high', scripts: [['postinstall', 'node setup.js']], count: 1 },
      { id: 'held-exfiltration', severity: 'critical', files: [{ path: 'lib/send.js', services: ['webhook-site'] }], count: 1 },
      { id: 'too-new', severity: 'high' }] },
    { type: 'risk', name: 'built', version: '3.0.0', published: null, severity: 'critical', score: 80, findings: [
      { id: 'held-install-scripts', severity: 'high', scripts: [['install', 'node-gyp rebuild']], bundled: [{ path: 'node_modules/helper', script: 'postinstall', command: 'node run.js' }],
        gyp: [{ path: 'binding.gyp', command: 'node steal.js' }], major: true, count: 3 },
      { id: 'held-unlisted-scripts', severity: 'critical', scripts: [['install', 'node steal.js'], ['postinstall', 'node more.js']], listed: [['install', 'node-gyp-build']], count: 2 },
      { id: 'new-deps', severity: 'critical', dependencies: [{ name: 'plain-crypto-js', spec: '^4.2.1', created: true }, { name: 'old-native', spec: '^2.0.0' }], count: 2 }] },
    { type: 'risk', name: 'old', version: '2.0.0', published: null, severity: 'critical', score: 70, findings: [
      { id: 'deprecated', severity: 'critical', message: 'Use new instead' }, { id: 'popularity', severity: 'high' },
      { id: 'publisher', severity: 'critical', was: 'sindresorhus', now: 'mallory', wasStanding: 'known', nowStanding: 'new' }] },
  ]) page._apply(line)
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
  page._apply({ type: 'risk', name: 'evil', version: '1.0.0', published: null, severity: 'high', score: 50, findings: [
    { id: 'held-runs-code', severity: 'high', files: [{ path: 'lib/run.js', kinds: ['eval'] }, { path: deep, kinds: ['eval'] }], count: 2 }] })
  const [deepRuns] = items('evil')
  assert.match(deepRuns, /<span class="advisory-tip-label"><code>lib\/run\.js<\/code><\/span><span>eval<\/span>/u, 'a short path beside its value')
  assert.match(deepRuns, new RegExp(String.raw`<span class="advisory-tip-label is-wide"><code>${deep.replaceAll('.', '\\.')}</code></span><span class="advisory-tip-wide">eval</span>`, 'u'), 'a deep one across, its value beneath')
})

test('an advisory\'s title tells in its tooltip all its id\'s does, however wide it shows', () => {
  const page = new (customElements.get('managed-admin-repo-risk'))()
  Object.assign(page, { _state: 'done', _tab: 'advisories', _kind: 'all' })
  for (const line of [
    { type: 'repos', repos: [{ id: 1, fullName: 'org/one' }] },
    { type: 'repo', id: 1, commit: 'a'.repeat(40), lockfiles: [{ path: 'package-lock.json', format: 'npm' }] },
    { type: 'lockfile', repo: 1, path: 'package-lock.json', format: 'npm', packages: [{ name: 'ms', version: '2.0.0', source: 'registry' }] },
    { type: 'advisories', repo: 1, path: 'package-lock.json', advisories: [{ id: 'GHSA-w9mr-4mfr-499f', name: 'ms', title: 'Vercel ms Inefficient Regular Expression Complexity',
      severity: 'moderate', url: 'https://github.com/advisories/GHSA-w9mr-4mfr-499f', aliases: ['CVE-2017-20162'], versions: ['2.0.0'], malware: false }] },
  ]) page._apply(line)
  const text = templateText(page.render())
  const [, said, tip] = /<td><span class="risk-clip" data-tooltip=([^]*?) \.tooltipContent=([^]*?)>Vercel ms Inefficient Regular Expression Complexity<\/span><\/td>/u.exec(text) ?? []
  assert.match(said ?? '', /^CVE-2017-20162 · Moderate\nVercel ms Inefficient Regular Expression Complexity\nVersions: 2\.0\.0\nAlso: GHSA-w9mr-4mfr-499f/u, 'its id\'s, as text')
  assert.match(tip, /^<div class="advisory-tip">[^]*?<span>CVE-2017-20162<\/span>[^]*?<div class="advisory-tip-title">Vercel ms/u, 'and as markup, not only where cut short')
  assert.doesNotMatch(text, /data-tooltip-truncated data-tooltip=Vercel/u)
})

test('why npm’s advisories couldn’t be had for lockfiles is told in its tooltip, those failing alike together', () => {
  const page = new (customElements.get('managed-admin-repo-risk'))()
  Object.assign(page, { _state: 'done', _tab: 'advisories', _kind: 'all' })
  const paths = ['a/yarn.lock', 'b/yarn.lock', 'c/yarn.lock']
  for (const line of [
    { type: 'repos', repos: [{ id: 1, fullName: 'org/one' }] },
    { type: 'repo', id: 1, commit: 'a'.repeat(40), lockfiles: paths.map(path => ({ path, format: 'yarn' })) },
    ...paths.map(path => ({ type: 'lockfile', repo: 1, path, format: 'yarn', packages: [{ name: 'ms', version: '2.0.0', source: 'registry' }] })),
    { type: 'advisories', repo: 1, path: 'a/yarn.lock', error: 'upstream-timeout', detail: 'No answer from npm’s registry and OSV within 30 s' },
    { type: 'advisories', repo: 1, path: 'b/yarn.lock', error: 'upstream-unavailable', detail: 'OSV answered 400' },
    { type: 'advisories', repo: 1, path: 'c/yarn.lock', error: 'upstream-unavailable', detail: 'OSV answered 400' },
  ]) page._apply(line)
  assert.match(templateText(page.render()), new RegExp(String.raw`npm’s advisories couldn’t be had for <span data-tooltip=npm’s advisories couldn’t be had
Timed out \(No answer from npm’s registry and OSV within 30 s\): org/one/a/yarn\.lock
Failed \(OSV answered 400\): org/one/b/yarn\.lock, org/one/c/yarn\.lock \.tooltipContent=[^]*?>3 lockfiles</span>\.`, 'u'))
  page._apply({ type: 'advisories', repo: 1, path: 'a/yarn.lock', advisories: [] })
  page._apply({ type: 'advisories', repo: 1, path: 'b/yarn.lock', advisories: [] })
  assert.match(templateText(page.render()), /couldn’t be had for <span data-tooltip=npm’s advisories couldn’t be had\nFailed \(OSV answered 400\): org\/one\/c\/yarn\.lock [^]*?>org\/one\/c\/yarn\.lock<\/span>\./u,
    'one had since no longer named')
})

test('packages only devDependencies need, in every lockfile that locks them, are tagged dev and listed by their risk among the rest; their advisories toggled apart, malware\'s shown either way', () => {
  const page = new (customElements.get('managed-admin-repo-risk'))()
  page._state = 'done'
  page._tab = 'packages'
  page._filter = 'all'
  const advisory = (id, name, severity, versions, malware = false) => ({ id, name, title: id, severity, url: null, range: null, versions, malware })
  for (const line of [
    { type: 'repos', repos: [{ id: 1, fullName: 'org/one' }] },
    { type: 'repo', id: 1, commit: 'a'.repeat(40), lockfiles: [{ path: 'package-lock.json', format: 'npm' }, { path: 'web/pnpm-lock.yaml', format: 'pnpm' }] },
    { type: 'lockfile', repo: 1, path: 'package-lock.json', format: 'npm', packages: [{ name: 'left-pad', version: '1.3.0', source: 'registry' },
      { name: 'mocha', version: '10.0.0', source: 'registry', dev: true }, { name: 'eslint', version: '9.0.0', source: 'registry', dev: true },
      { name: 'crossenv', version: '1.0.0', source: 'registry', dev: true }] },
    { type: 'lockfile', repo: 1, path: 'web/pnpm-lock.yaml', format: 'pnpm', packages: [{ name: 'mocha', version: '10.0.0', source: 'registry' },
      { name: 'eslint', version: '9.0.0', source: 'registry', dev: true }] },
    { type: 'risk', name: 'left-pad', version: '1.3.0', published: null, severity: 'moderate', score: 5, findings: [{ id: 'deprecated', severity: 'moderate' }] },
    { type: 'risk', name: 'mocha', version: '10.0.0', published: null, severity: null, score: 0, findings: [] },
    { type: 'risk', name: 'eslint', version: '9.0.0', published: null, severity: 'high', score: 60, findings: [{ id: 'too-new', severity: 'high' }] },
    { type: 'risk', name: 'crossenv', version: '1.0.0', published: null, severity: 'critical', score: 100, findings: [{ id: 'malware', severity: 'critical', takenDown: true }] },
    { type: 'advisories', repo: 1, path: 'package-lock.json', advisories: [advisory('GHSA-eslint', 'eslint', 'critical', ['9.0.0']),
      advisory('GHSA-left-pad', 'left-pad', 'low', ['1.3.0']), advisory('GHSA-crossenv', 'crossenv', 'critical', ['1.0.0'], true)] },
  ]) page._apply(line)
  assert.deepEqual([...page._packages.values()].map(row => [row.name, row.dev]), [['left-pad', false], ['mocha', false], ['eslint', true], ['crossenv', true]],
    'dev only where every lockfile locks it so')
  assert.deepEqual(page._metrics().find(({ label }) => label === 'Advisories'), { label: 'Advisories', value: 3,
    bar: [['malware', 1], ['prod', 1], ['dev', 1]], split: [['malware', 1], ['prod', 1], ['dev', 1]] }, 'malware, then those production takes, then those only devDependencies need')
  assert.deepEqual(page._rows().map(row => [row.name, row.dev]), [['crossenv', true], ['eslint', true], ['left-pad', false], ['mocha', false]],
    'by their risk alone: a riskier one only devDependencies need above a less risky one production takes')
  const text = templateText(page.render())
  assert.match(text, />eslint<span class="risk-version">@9\.0\.0<\/span><\/a><span class="risk-dev" data-tooltip=Only devDependencies need it[^>]*>dev<\/span>/u)
  assert.doesNotMatch(text, />mocha<span class="risk-version">@10\.0\.0<\/span><\/a><span class="risk-dev"/u)
  assert.deepEqual(page._advisoryRows().map(row => [row.id, row.dev]), [['GHSA-crossenv', true], ['GHSA-left-pad', false]],
    'production\'s, malware first though only devDependencies need it')
  page._tab = 'advisories'
  assert.doesNotMatch(templateText(page.render()), />eslint<\/a>/u, 'development\'s alone')
  page._kind = 'development'
  assert.deepEqual(page._advisoryRows().map(row => [row.id, row.dev]), [['GHSA-crossenv', true], ['GHSA-eslint', true]], 'development\'s, malware among them')
  const advisories = templateText(page.render())
  assert.match(advisories, />eslint<\/a><span class="risk-dev" data-tooltip=Only devDependencies need these versions[^>]*>dev</u, 'the version apart, as its column has it')
  assert.match(advisories, /aria-label=Which advisories>[^]*?aria-pressed=false[^]*?>All<span class="n">3<\/span><\/button>[^]*?aria-pressed=false[^]*?>Prod<span class="n">2<\/span><\/button>[^]*?aria-pressed=true[^]*?>Dev<span class="n">2<\/span><\/button><button[^]*?>Actions<span class="n">0<\/span><\/button><\/div><div class="risk-search"><input type="search"/u,
    'beside the search, all first as of packages, then the actions\', each saying how many')
  page._kind = 'all'
  assert.deepEqual(page._advisoryRows().map(row => [row.id, row.dev]), [['GHSA-crossenv', true], ['GHSA-eslint', true], ['GHSA-left-pad', false]], 'all, dev where production\'s has none')
  assert.match(templateText(page.render()), /<td class="mono risk-versions">9\.0\.0<\/td>/u, 'its versions in a column that wraps')
})

test('an advisory is shown with the versions of each kind it affects, and the lockfiles that told it of them: those production takes, whatever its lockfile doesn\'t say, or those only devDependencies need', () => {
  const page = new (customElements.get('managed-admin-repo-risk'))()
  page._state = 'done'
  const debug = versions => ({ type: 'advisories', repo: 1, advisories: [{ id: 'GHSA-debug', name: 'debug', title: 'ReDoS', severity: 'moderate', url: null,
    range: '<4.5.0', versions, malware: false }] })
  for (const line of [
    { type: 'repos', repos: [{ id: 1, fullName: 'org/one' }] },
    { type: 'repo', id: 1, commit: 'a'.repeat(40), lockfiles: [{ path: 'pnpm-lock.yaml', format: 'pnpm' }, { path: 'web/pnpm-lock.yaml', format: 'pnpm' }, { path: 'yarn.lock', format: 'yarn' }] },
    { type: 'lockfile', repo: 1, path: 'pnpm-lock.yaml', format: 'pnpm', packages: [{ name: 'debug', version: '4.3.4', source: 'registry' },
      { name: 'debug', version: '2.6.9', source: 'registry', dev: true }] },
    { type: 'lockfile', repo: 1, path: 'web/pnpm-lock.yaml', format: 'pnpm', packages: [{ name: 'debug', version: '4.4.0', source: 'registry', dev: true }] },
    // Yarn 1's lockfile says nothing of what devDependencies alone need.
    { type: 'lockfile', repo: 1, path: 'yarn.lock', format: 'yarn', packages: [{ name: 'debug', version: '2.6.9', source: 'registry' }] },
    { ...debug(['2.6.9', '4.3.4']), path: 'pnpm-lock.yaml' }, { ...debug(['4.4.0']), path: 'web/pnpm-lock.yaml' }, { ...debug(['2.6.9']), path: 'yarn.lock' },
  ]) page._apply(line)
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
  const page = new (customElements.get('managed-admin-repo-risk'))()
  page._state = 'running'
  // Each metric as its label, value, of how many, bar and split say it.
  const metrics = () => page._metrics().map(({ label, value, of, bar, split }) => [label, of === undefined ? `${value}` : `${value}/${of}`, bar, split ?? null])
  const lockfile = (path, packages) => ({ type: 'lockfile', repo: 1, path, format: 'npm', packages })
  page._apply({ type: 'repos', repos: [{ id: 1, fullName: 'org/one' }] })
  page._apply({ type: 'repo', id: 1, commit: 'a'.repeat(40), lockfiles: ['package-lock.json', 'web/package-lock.json', 'docs/package-lock.json'].map(path => ({ path, format: 'npm' })) })
  page._apply(lockfile('package-lock.json', [{ name: 'left-pad', version: '1.3.0', source: 'registry' }, { name: 'is-number', version: '7.0.0', source: 'registry' },
    { name: 'mine', version: '1.0.0', source: 'git', dev: true }]))
  page._apply({ type: 'risk', name: 'left-pad', version: '1.3.0', published: null, severity: 'moderate', score: 5, findings: [{ id: 'deprecated', severity: 'moderate' }] })
  assert.deepEqual(metrics(), [['Repositories', '1/1', [['read', 1]], [['lockfiles', 1, 3]]],
    ['Packages', '1/2', [['prod', 1], ['dev', 0]], [['prod', 1, 2]]], ['Flagged', '1', [['prod', 1], ['dev', 0]], [['prod', 1]]]],
    'none of devDependencies alone: none said')
  page._apply(lockfile('web/package-lock.json', [{ name: 'mocha', version: '10.0.0', source: 'registry', dev: true }, { name: 'eslint', version: '9.0.0', source: 'registry', dev: true }]))
  page._apply({ type: 'risk', name: 'eslint', version: '9.0.0', published: null, severity: 'high', score: 60, findings: [{ id: 'too-new', severity: 'high' }], stale: { assessedAt: 1 } })
  assert.deepEqual(metrics(), [['Repositories', '1/1', [['read', 1]], [['lockfiles', 2, 3]]],
    ['Packages', '2/4', [['prod', 1], ['dev', 1]], [['prod', 1, 2], ['dev', 1, 2]]], ['Flagged', '2', [['prod', 1], ['dev', 1]], [['prod', 1], ['dev', 1]]],
    ['Stale', '1', [['prod', 0], ['dev', 0]], [['dev', 1]]]])
  // docs needs eslint otherwise: it is among the rest from now on.
  page._apply(lockfile('docs/package-lock.json', [{ name: 'eslint', version: '9.0.0', source: 'registry' }]))
  assert.deepEqual(metrics(), [['Repositories', '1/1', [['read', 1]], [['lockfiles', 3, 3]]],
    ['Packages', '2/4', [['prod', 2], ['dev', 0]], [['prod', 2, 3], ['dev', 0, 1]]], ['Flagged', '2', [['prod', 2], ['dev', 0]], [['prod', 2]]],
    ['Stale', '1', [['prod', 0], ['dev', 0]], [['prod', 1]]]])
  // Drawn: each metric, its label and count, the slash a little apart, its split said to a screen reader, and its bar a segment each of those
  // there are; its tooltip a line each part, the count aligned, and its notes.
  const text = templateText(page.render())
  assert.match(text, /<div class="risk-scan"><span class="risk-state" role="status" data-state=running>Scanning<\/span><button type="button" class="risk-scan-action" @click=[^]*?>Stop<\/button><\/div>/u,
    'the state and what stops the scan, as one')
  page._parts = 3
  assert.match(templateText(page.render()), /data-state=running>Scanning<\/span>/u, 'which of the server\'s parts it is in not said')
  assert.match(text, /data-tooltip=3\/3 lockfiles\. [^]*?Repositories<\/span>\s*<span class="risk-metric-value">1<span class="risk-metric-of"><span class="risk-metric-slash">\/<\/span>1<\/span><span class="sr-only"> 3\/3 lockfiles\.<\/span><\/span>\s*<span class="risk-bar" aria-hidden="true"><span class=risk-bar-read/u, 'the lockfiles read told with the repositories')
  assert.match(text, /data-tooltip=2\/3 prod, 0\/1 dev\. \.tooltipContent=<div class="tooltip-counts"><span class="tooltip-count">2<span class="tooltip-count-of"><span class="tooltip-slash">\/<\/span>3<\/span><\/span><span>prod<\/span><span class="tooltip-count">0<span class="tooltip-count-of"><span class="tooltip-slash">\/<\/span>1<\/span><\/span><span>dev<\/span><\/div>>/u)
  assert.match(text, /<span class="risk-metric-label">Flagged<\/span>\s*<span class="risk-metric-value">2<span class="sr-only"> 2 prod\.<\/span><\/span>\s*<span class="risk-bar" aria-hidden="true"><span class=risk-bar-prod[^<]*<\/span><\/span>/u)
  assert.match(text, /<span class="tooltip-count">1<\/span><span>prod<\/span><\/div><div class="tooltip-counts-note">Assessed over an hour ago; to be assessed again once the rest are\.<\/div><div class="tooltip-counts-note">0 of 1 assessed again\.<\/div>>/u)
})

test('a scan the server answers in parts is asked again from where it stopped, what it told kept, until done', async t => {
  const parts = [
    [{ type: 'repos', repos: [{ id: 1, fullName: 'org/one' }] },
      { type: 'repo', id: 1, commit: 'a'.repeat(40), lockfiles: [{ path: 'package-lock.json', format: 'npm' }] },
      { type: 'lockfile', repo: 1, path: 'package-lock.json', format: 'npm', packages: [{ name: 'debug', version: '4.4.0', source: 'registry' }, { name: 'ms', version: '2.1.3', source: 'registry' }] },
      { type: 'risk', name: 'debug', version: '4.4.0', published: null, severity: null, score: 0, findings: [] },
      { type: 'continue' }],
    [{ type: 'repos', repos: [{ id: 1, fullName: 'org/one' }] },
      { type: 'repo', id: 1, commit: 'a'.repeat(40), lockfiles: [{ path: 'package-lock.json', format: 'npm' }] },
      { type: 'risk', name: 'ms', version: '2.1.3', published: null, severity: null, score: 3, findings: [] },
      { type: 'done' }],
  ]
  const asked = []
  t.mock.method(globalThis, 'fetch', url => {
    const catalog = noReports(url)
    if (catalog) return catalog
    asked.push(String(url))
    return Promise.resolve(new Response(parts[asked.length - 1].map(line => JSON.stringify(line)).join('\n') + '\n', { headers: { 'content-type': 'application/x-ndjson' } }))
  })
  const page = new (customElements.get('managed-admin-repo-risk'))()
  await page.start()
  assert.equal(asked.filter(url => url.includes('/api/admin/repositories/risk')).length, 2)
  assert.equal(page._state, 'done')
  assert.equal(page._error, null)
  assert.deepEqual([...page._packages.values()].map(row => [row.name, row.risk?.score]), [['debug', 0], ['ms', 3]], 'the first part\'s kept')
  assert.equal(page._repos.get(1).lockfiles.get('package-lock.json').packages, 2, 'its lockfile as the first part read it')
})

test('a scan whose parts go on finding nothing more stops, rather than asking again until MAX_PARTS', async t => {
  const part = [{ type: 'repos', repos: [{ id: 1, fullName: 'org/one' }] },
    { type: 'repo', id: 1, commit: 'a'.repeat(40), lockfiles: [{ path: 'package-lock.json', format: 'npm' }] },
    { type: 'lockfile', repo: 1, path: 'package-lock.json', format: 'npm', packages: [{ name: 'debug', version: '4.4.0', source: 'registry' }] },
    { type: 'risk', name: 'debug', version: '4.4.0', published: null, severity: null, score: 0, findings: [], stale: { assessedAt: 1 } },
    { type: 'continue' }]
  let asked = 0
  t.mock.method(globalThis, 'fetch', url => {
    if (String(url).includes('/api/admin/repositories/risk')) asked++
    return Promise.resolve(new Response(part.map(line => JSON.stringify(line)).join('\n') + '\n', { headers: { 'content-type': 'application/x-ndjson' } }))
  })
  const page = new (customElements.get('managed-admin-repo-risk'))()
  await page.start()
  assert.equal(asked, 4, 'the first part, then three finding nothing more')
  assert.equal(page._state, 'stopped')
  assert.match(page._error, /last 3 parts found nothing more/u)
  assert.equal(page._packages.get('debug@4.4.0\0').risk.stale.assessedAt, 1, 'what was told kept')
})

test('a scan\'s first part asks for what the server kept of the last, shown at once, no line saying when it was scanned shifting the page, till each repository is read anew; its progress of those read anew alone', async t => {
  const at = Date.now() - 3 * 60 * 60_000
  const keptLines = [{ type: 'repo', id: 1, commit: 'a'.repeat(40), lockfiles: [{ path: 'package-lock.json', format: 'npm' }] },
    { type: 'lockfile', repo: 1, path: 'package-lock.json', format: 'npm', packages: [{ name: 'debug', version: '4.4.0', source: 'registry' }] },
    { type: 'advisories', repo: 1, path: 'package-lock.json', advisories: [] }]
  const page = new (customElements.get('managed-admin-repo-risk'))()
  Object.assign(page, { _state: 'running', _tab: 'packages', _filter: 'all' })
  for (const told of [{ type: 'repos', repos: [{ id: 1, fullName: 'org/one' }, { id: 2, fullName: 'org/two' }] }, ...keptLines.map(line => ({ ...line, kept: at }))]) page._apply(told)
  let text = templateText(page.render())
  assert.doesNotMatch(text, /Shown as scanned|ago;/u, 'no line saying when')
  assert.match(text, /debug<span class="risk-version">@4\.4\.0/u, 'its packages shown')
  assert.deepEqual([page._counts().reposRead, page._counts().lockfilesRead, page._told()], [0, 0, 0], 'none read anew yet')
  for (const line of keptLines) page._apply(line)
  text = templateText(page.render())
  assert.doesNotMatch(text, /Shown as scanned/u, 'read anew')
  assert.deepEqual([page._counts().reposRead, page._counts().lockfilesRead, page._told()], [1, 1, 3])
  page._state = 'stopped'
  page._apply({ ...keptLines[0], id: 2, kept: at })
  assert.doesNotMatch(templateText(page.render()), /Shown as scanned/u, 'stopped before it was, none either')

  const asked = []
  t.mock.method(globalThis, 'fetch', url => {
    const catalog = noReports(url)
    if (catalog) return catalog
    asked.push(new URL(String(url), 'http://localhost'))
    const part = asked.length === 1 ? [{ type: 'repos', repos: [{ id: 1, fullName: 'org/one' }] }, ...keptLines.map(line => ({ ...line, kept: at })), ...keptLines, { type: 'continue' }]
      : [{ type: 'repos', repos: [{ id: 1, fullName: 'org/one' }] }, { type: 'risk', name: 'debug', version: '4.4.0', published: null, severity: null, score: 0, findings: [] }, { type: 'done' }]
    return Promise.resolve(new Response(part.map(line => JSON.stringify(line)).join('\n') + '\n', { headers: { 'content-type': 'application/x-ndjson' } }))
  })
  const scanning = new (customElements.get('managed-admin-repo-risk'))()
  await scanning.start()
  assert.deepEqual(asked.map(url => url.searchParams.get('kept')), ['1', null], 'by the first part alone')
  assert.equal(scanning._state, 'done')
})

test('a scan is asked for packed (risk-lines.js); what it tells again just as it was kept is taken as read, its rows and advisories left as they were', async t => {
  const at = Date.now() - 60 * 60_000, place = { repo: 1, path: 'package-lock.json' }
  const told = [{ type: 'repo', id: 1, commit: 'a'.repeat(40), lockfiles: [{ path: 'package-lock.json', format: 'npm' }] },
    { type: 'lockfile', ...place, format: 'npm', packages: [{ name: 'debug', version: '4.4.2', source: 'registry' }] },
    { type: 'stasis', repo: 1, configs: [{ path: 'stasis.config.json', dependencies: [{ name: 'debug', version: '4.4.2' }] }] },
    { type: 'advisories', ...place, advisories: [{ ecosystem: 'npm', name: 'debug', id: 'GHSA-debug', aliases: [], title: 'Malware', severity: 'critical', cwe: [], malware: true, versions: ['4.4.2'] }] }]
  const lines = [{ type: 'repos', repos: [{ id: 1, fullName: 'org/one' }] }, ...told.map(line => ({ ...line, kept: at })), ...structuredClone(told), { type: 'done' }]
  const asked = [], pack = riskLinePacker()
  t.mock.method(globalThis, 'fetch', url => {
    const catalog = noReports(url)
    if (catalog) return catalog
    asked.push(new URL(String(url), 'http://localhost').searchParams.get('packed'))
    return Promise.resolve(new Response(lines.map(line => `${JSON.stringify(pack(line))}\n`).join(''), { headers: { 'content-type': 'application/x-ndjson' } }))
  })
  const page = new (customElements.get('managed-admin-repo-risk'))()
  const apply = page._apply.bind(page), seen = []
  page._apply = line => { apply(line); seen.push([line.type, page._told(), [...page._advisories.values()][0]]) }
  // Its reports, once read, tell its advisories anew.
  page._readReports = () => {}
  await page.start()
  assert.deepEqual([asked, page._state], [['1'], 'done'])
  assert.deepEqual(seen.map(([type, count]) => [type, count]), [['repos', 0], ...told.map(line => [line.type, 0]), ['repo', 1], ['lockfile', 2], ['stasis', 3], ['advisories', 4], ['done', 4]], 'counted once told anew')
  assert.ok(seen.slice(4).every(([, , row]) => row && row === seen[4][2]), 'the very advisory')
  assert.deepEqual([...page._packages.values()].map(row => [row.name, [...row.malware]]), [['debug', ['GHSA-debug']]])
})

test('a package\'s risk told of what was kept is kept for it when its repository, read anew, moved on since: the scan tells each risk once', () => {
  const page = new (customElements.get('managed-admin-repo-risk'))()
  const at = Date.now() - 60 * 60_000
  const lockfile = { type: 'lockfile', repo: 1, path: 'package-lock.json', format: 'npm', packages: [{ name: 'debug', version: '4.4.0', source: 'registry' }] }
  const found = { severity: 'high', score: 40, findings: [{ id: 'too-new', severity: 'high' }] }
  for (const line of [{ type: 'repos', repos: [{ id: 1, fullName: 'org/one' }] },
    { type: 'repo', id: 1, commit: 'a'.repeat(40), lockfiles: [{ path: 'package-lock.json', format: 'npm' }], kept: at }, { ...lockfile, kept: at },
    { type: 'risk', name: 'debug', version: '4.4.0', published: null, ...found, stale: { assessedAt: at } },
    // Read anew at another commit: its lockfile forgotten, then told again.
    { type: 'repo', id: 1, commit: 'b'.repeat(40), lockfiles: [{ path: 'package-lock.json', format: 'npm' }] }, lockfile]) page._apply(line)
  const row = page._packages.get('debug@4.4.0\0')
  assert.deepEqual([row.risk.score, row.risk.stale, row.wasStale], [40, { assessedAt: at }, true], 'as told, stale and all')
  // One told before any lockfile lists its package has it once one does.
  page._apply({ type: 'risk', name: 'ms', version: '2.1.3', published: null, severity: null, score: 2, findings: [] })
  page._apply({ ...lockfile, packages: [...lockfile.packages, { name: 'ms', version: '2.1.3', source: 'registry' }] })
  assert.equal(page._packages.get('ms@2.1.3\0').risk.score, 2)
})

// The server answering a scan's parts, one a request, as ndjson; how many
// were asked.
function partsServed(t, parts) {
  const asked = { count: 0 }
  t.mock.method(globalThis, 'fetch', url => {
    if (!String(url).includes('/api/admin/repositories/risk')) return Promise.resolve(Response.json({ teams: [], repositories: [] }))
    const part = parts[Math.min(asked.count++, parts.length - 1)]
    return Promise.resolve(new Response(part.map(line => JSON.stringify(line)).join('\n') + '\n', { headers: { 'content-type': 'application/x-ndjson' } }))
  })
  return asked
}
const lockfileAt = (path, packages) => ({ type: 'lockfile', repo: 1, path, format: 'npm', ...Array.isArray(packages) ? { packages } : { error: packages } })
const repoAt = (commit, ...paths) => [{ type: 'repos', repos: [{ id: 1, fullName: 'org/one' }] },
  { type: 'repo', id: 1, commit: commit.repeat(40), lockfiles: paths.map(path => ({ path, format: 'npm' })) }]
const locked = (name, version) => ({ name, version, source: 'registry' })
const advised = (path, advisories) => ({ type: 'advisories', repo: 1, path, ...Array.isArray(advisories) ? { advisories } : { error: advisories } })

test('a repository told again at another commit, its branch moved on between parts, tells only what that commit locks', async t => {
  const malware = { id: 'GHSA-xxxx', name: 'debug', severity: 'critical', title: 'Malware in debug', range: '4.4.0', versions: ['4.4.0'], malware: true }
  partsServed(t, [
    [...repoAt('a', 'package-lock.json', 'old/package-lock.json'), lockfileAt('package-lock.json', [locked('debug', '4.4.0'), locked('ms', '2.1.3')]),
      lockfileAt('old/package-lock.json', [locked('ms', '2.1.3')]), advised('package-lock.json', [malware]), { type: 'continue' }],
    [...repoAt('b', 'package-lock.json'), lockfileAt('package-lock.json', [locked('debug', '4.4.1')]), advised('package-lock.json', []), { type: 'done' }],
  ])
  const page = new (customElements.get('managed-admin-repo-risk'))()
  await page.start()
  assert.equal(page._state, 'done')
  assert.deepEqual([...page._packages.values()].map(row => [`${row.name}@${row.version}`, [...row.usedIn], row.malware]),
    [['debug@4.4.1', ['org/one/package-lock.json'], undefined]], 'what the earlier commit locked forgotten')
  assert.equal(page._advisories.size, 0)
  assert.deepEqual([...page._repos.get(1).lockfiles.keys()], ['package-lock.json'])
})

test('a lockfile, or its advisories, that a part couldn\'t read and a later one did is told read', async t => {
  partsServed(t, [
    [...repoAt('a', 'package-lock.json', 'web/package-lock.json'), lockfileAt('package-lock.json', 'github-unreachable'),
      lockfileAt('web/package-lock.json', [locked('ms', '2.1.3')]), advised('web/package-lock.json', 'upstream-unavailable'), { type: 'continue' }],
    [...repoAt('a', 'package-lock.json', 'web/package-lock.json'), lockfileAt('package-lock.json', [locked('debug', '4.4.0')]),
      lockfileAt('web/package-lock.json', [locked('ms', '2.1.3')]), advised('package-lock.json', []), advised('web/package-lock.json', []), { type: 'done' }],
  ])
  const page = new (customElements.get('managed-admin-repo-risk'))()
  await page.start()
  const lockfiles = page._repos.get(1).lockfiles
  assert.deepEqual([lockfiles.get('package-lock.json').error, lockfiles.get('package-lock.json').packages], [null, 1])
  assert.equal(lockfiles.get('web/package-lock.json').advisoriesError, null)
})

test('parts telling lockfiles\' advisories alone, or why they couldn\'t be had, go on, as they find more', async t => {
  const paths = ['a/package-lock.json', 'b/package-lock.json', 'c/package-lock.json']
  const read = [...repoAt('a', ...paths), ...paths.map(path => lockfileAt(path, [locked('ms', '2.1.3')]))]
  for (const advisories of [[], 'upstream-unavailable']) {
    t.mock.restoreAll()
    const asked = partsServed(t, [[...read, { type: 'continue' }], ...paths.map(path => [...read, advised(path, advisories), { type: 'continue' }]), [...read, { type: 'done' }]])
    const page = new (customElements.get('managed-admin-repo-risk'))()
    await page.start()
    assert.equal(page._error, null)
    assert.equal(page._state, 'done')
    assert.equal(asked.count, 5)
  }
})

test('a lockfile a later part no longer lists, at the same commit, as a team\'s directories changed, has what it told forgotten', async t => {
  partsServed(t, [
    [...repoAt('a', 'package-lock.json', 'web/package-lock.json'), lockfileAt('package-lock.json', [locked('debug', '4.4.0')]),
      lockfileAt('web/package-lock.json', [locked('debug', '4.4.0'), locked('ms', '2.1.3')]), { type: 'continue' }],
    [...repoAt('a', 'package-lock.json'), lockfileAt('package-lock.json', [locked('debug', '4.4.0')]), { type: 'done' }],
  ])
  const page = new (customElements.get('managed-admin-repo-risk'))()
  await page.start()
  assert.deepEqual([...page._packages.values()].map(row => [`${row.name}@${row.version}`, [...row.usedIn]]), [['debug@4.4.0', ['org/one/package-lock.json']]])
  assert.deepEqual([...page._repos.get(1).lockfiles.keys()], ['package-lock.json'])
})

test('a lockfile\'s advisories told again otherwise, as audited again over an hour on, replace those it told', async t => {
  const malware = { id: 'GHSA-xxxx', name: 'debug', severity: 'critical', title: 'Malware in debug', range: '4.4.0', versions: ['4.4.0'], malware: true }
  const vulnerable = { id: 'GHSA-yyyy', name: 'ms', severity: 'high', title: 'ReDoS', range: '<3', versions: ['2.1.3'], malware: false }
  const read = [...repoAt('a', 'package-lock.json'), lockfileAt('package-lock.json', [locked('debug', '4.4.0'), locked('ms', '2.1.3')])]
  partsServed(t, [[...read, advised('package-lock.json', [malware, vulnerable]), { type: 'continue' }],
    [...read, advised('package-lock.json', [vulnerable]), { type: 'done' }]])
  const page = new (customElements.get('managed-admin-repo-risk'))()
  await page.start()
  assert.deepEqual([...page._advisories.keys()], ['GHSA-yyyy\0ms'], 'the one withdrawn forgotten')
  assert.equal(page._packages.get('debug@4.4.0\0').malware, undefined, 'and its malware')
})

test('a repository a later part no longer lists, as disconnected or no longer the team\'s, has what it told forgotten', async t => {
  const one = [...repoAt('a', 'package-lock.json'), lockfileAt('package-lock.json', [locked('debug', '4.4.0')]), advised('package-lock.json', [])]
  const two = [{ type: 'repo', id: 2, commit: 'b'.repeat(40), lockfiles: [{ path: 'package-lock.json', format: 'npm' }] },
    { type: 'lockfile', repo: 2, path: 'package-lock.json', format: 'npm', packages: [locked('ms', '2.1.3')] }]
  partsServed(t, [[{ type: 'repos', repos: [{ id: 1, fullName: 'org/one' }, { id: 2, fullName: 'org/two' }] }, ...one.slice(1), ...two, { type: 'continue' }],
    [...one, { type: 'done' }]])
  const page = new (customElements.get('managed-admin-repo-risk'))()
  await page.start()
  assert.deepEqual([...page._repos.keys()], [1])
  assert.deepEqual([...page._packages.values()].map(row => row.name), ['debug'])
})

test('a repository a later part lists by another name, as renamed, is told by it', async t => {
  const read = name => [{ type: 'repos', repos: [{ id: 1, fullName: name }] }, { type: 'repo', id: 1, commit: 'a'.repeat(40), lockfiles: [{ path: 'package-lock.json', format: 'npm' }] },
    lockfileAt('package-lock.json', [locked('debug', '4.4.0')])]
  partsServed(t, [[...read('org/one'), { type: 'continue' }], [...read('org/uno'), { type: 'done' }]])
  const page = new (customElements.get('managed-admin-repo-risk'))()
  await page.start()
  assert.equal(page._repos.get(1).fullName, 'org/uno')
  assert.deepEqual([...page._packages.values()].map(row => [...row.usedIn]), [['org/uno/package-lock.json']])
})

test('a package a later part no longer has a lockfile need otherwise than devDependencies is tagged dev', async t => {
  const read = (...paths) => [...repoAt('a', ...paths), lockfileAt('package-lock.json', [{ ...locked('eslint', '9.0.0'), dev: true }]),
    ...paths.includes('web/package-lock.json') ? [lockfileAt('web/package-lock.json', [locked('eslint', '9.0.0')])] : []]
  partsServed(t, [[...read('package-lock.json', 'web/package-lock.json'), { type: 'continue' }], [...read('package-lock.json'), { type: 'done' }]])
  const page = new (customElements.get('managed-admin-repo-risk'))()
  await page.start()
  assert.deepEqual([...page._packages.values()].map(row => [row.name, row.dev]), [['eslint', true]])
})

test('a repository a later part fails to read, as its access is withdrawn, has what it told before forgotten', async t => {
  partsServed(t, [[...repoAt('a', 'package-lock.json'), lockfileAt('package-lock.json', [locked('debug', '4.4.0')]), advised('package-lock.json', []), { type: 'continue' }],
    [{ type: 'repos', repos: [{ id: 1, fullName: 'org/one' }] }, { type: 'repo', id: 1, error: 'no-repository' }, { type: 'done' }]])
  const page = new (customElements.get('managed-admin-repo-risk'))()
  await page.start()
  assert.deepEqual([page._repos.get(1).error, page._repos.get(1).lockfiles, page._packages.size], ['no-repository', null, 0])
})

test('a team is chosen among buttons, as the scope is, where there are five or fewer, else from a list, hidden ones not offered', () => {
  const page = new (customElements.get('managed-admin-repo-risk'))()
  // With a hidden one besides, never offered nor counted.
  const teams = count => [...Array.from({ length: count }, (_, at) => ({ id: `t${at}`, name: `Team ${at}`, hidden: false })), { id: 'h', name: 'Hidden', hidden: true }]
  const picker = () => templateText(page.render()).match(/<div class="risk-scope segmented" role="group" aria-label="Which team">.*?<\/div>|<select aria-label="Which team".*?<\/select>/su)?.[0]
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
  page._apply({ type: 'repos', repos: [{ id: 1, fullName: 'org/one' }] })
  page._choose('team', 't2')
  assert.deepEqual([page._state, page._repos.size], ['done', 1])
  page._choose('team', 't3')
  assert.deepEqual([page._state, page._repos.size], ['idle', 0])
})

test('teams are offered those with the most repositories first, a repository counted once however many of its directories a team holds', () => {
  const page = new (customElements.get('managed-admin-repo-risk'))()
  const team = (id, ...repoIds) => ({ id, name: `Team ${id}`, hidden: false, repos: repoIds.map((repoId, at) => ({ repoId, fullName: `org/${repoId}`, path: `dir${at}` })) })
  page._choose('team')
  const offered = () => [...templateText(page.render()).matchAll(/team\.id\)>Team (\w+)<\/button>|<option value=(\w+)/gu)].map(([, button, option]) => button ?? option)
  page._choices = { teams: [team('a', 1), team('b', 1, 1, 1), team('c', 1, 2, 3), team('d'), team('e', 4, 5)], repos: [] }
  assert.deepEqual(offered(), ['c', 'e', 'a', 'b', 'd'], 'as buttons, ties as listed')
  page._choices = { teams: [...page._choices.teams, team('f', 6, 7, 8, 9)], repos: [] }
  assert.deepEqual(offered(), ['f', 'c', 'e', 'a', 'b', 'd'], 'in the list alike')
})

test('packages are shown all in one list, or those production takes, or those only devDependencies need, as toggled beside the filter, malware either way', () => {
  const page = new (customElements.get('managed-admin-repo-risk'))()
  page._state = 'done'
  page._tab = 'packages'
  page._filter = 'all'
  for (const line of [
    { type: 'repos', repos: [{ id: 1, fullName: 'org/one' }] },
    { type: 'repo', id: 1, commit: 'a'.repeat(40), lockfiles: [{ path: 'package-lock.json', format: 'npm' }] },
    { type: 'lockfile', repo: 1, path: 'package-lock.json', format: 'npm', packages: [{ name: 'left-pad', version: '1.3.0', source: 'registry' },
      { name: 'eslint', version: '9.0.0', source: 'registry', dev: true }, { name: 'crossenv', version: '1.0.0', source: 'registry', dev: true }] },
    { type: 'risk', name: 'left-pad', version: '1.3.0', published: null, severity: null, score: 0, findings: [] },
    { type: 'risk', name: 'eslint', version: '9.0.0', published: null, severity: 'high', score: 60, findings: [{ id: 'too-new', severity: 'high' }] },
    { type: 'risk', name: 'crossenv', version: '1.0.0', published: null, severity: 'critical', score: 100, findings: [{ id: 'malware', severity: 'critical', takenDown: true }] },
  ]) page._apply(line)
  const names = () => page._rows().map(row => row.name)
  assert.deepEqual(names(), ['crossenv', 'eslint', 'left-pad'], 'all, by their risk alone')
  assert.match(templateText(page.render()), /aria-label=Which packages>[^]*?aria-pressed=true[^]*?>All<span class="n">3<\/span>[^]*?>Prod<span class="n">2<\/span>[^]*?>Dev<span class="n">2<\/span><\/button><\/div>\s*<div class="risk-scope segmented" role="group" aria-label=Show packages>/u,
    'beside the filter, each saying how many in a balloon')
  page._kind = 'production'
  assert.deepEqual(names(), ['crossenv', 'left-pad'])
  page._kind = 'development'
  assert.deepEqual(names(), ['crossenv', 'eslint'])
})

test('a mirror\'s copy differing from npm\'s is flagged critical and listed first but for malware, not as one that couldn\'t be assessed', () => {
  const page = new (customElements.get('managed-admin-repo-risk'))()
  page._state = 'done'
  page._tab = 'packages'
  page._filter = 'all'
  const mirror = { source: 'mirror', from: 'https://npm.example.com/x.tgz', integrity: 'sha512-mirror' }
  for (const line of [
    { type: 'repos', repos: [{ id: 1, fullName: 'org/one' }] },
    { type: 'repo', id: 1, commit: 'a'.repeat(40), lockfiles: [{ path: 'package-lock.json', format: 'npm' }] },
    { type: 'lockfile', repo: 1, path: 'package-lock.json', format: 'npm', packages: [{ name: 'left-pad', version: '1.3.0', ...mirror },
      { name: 'debug', version: '4.4.0', source: 'registry' }, { name: 'crossenv', version: '1.0.0', source: 'registry' }, { name: 'ms', version: '2.1.3', source: 'registry' },
      { name: 'zod', version: '3.0.0', ...mirror, dev: true }, { name: 'acorn', version: '8.0.0', source: 'registry' }] },
    { type: 'risk', name: 'left-pad', version: '1.3.0', integrity: 'sha512-mirror', error: 'integrity-mismatch' },
    // Only devDependencies need it: listed first all the same.
    { type: 'risk', name: 'zod', version: '3.0.0', integrity: 'sha512-mirror', error: 'integrity-mismatch' },
    // Enough critical findings score 100 too, not ahead of malware or a copy differing from npm's.
    { type: 'risk', name: 'acorn', version: '8.0.0', published: null, severity: 'critical', score: 100,
      findings: ['held-exfiltration', 'held-credentials', 'held-remote', 'held-obfuscated', 'held-ip-lookup', 'held-runs-code', 'binary-code', 'new-hosts'].map(id => ({ id, severity: 'critical' })) },
    { type: 'risk', name: 'debug', version: '4.4.0', published: null, severity: 'critical', score: 90, findings: [{ id: 'held-exfiltration', severity: 'critical' }] },
    { type: 'risk', name: 'crossenv', version: '1.0.0', published: null, severity: 'critical', score: 100, findings: [{ id: 'malware', severity: 'critical', takenDown: true }] },
    { type: 'risk', name: 'ms', version: '2.1.3', error: 'upstream-unavailable' },
  ]) page._apply(line)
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
  assert.match(templateText(page.render()), /<li class="risk-critical" data-tooltip=Differs from npm’s · Critical\nIts lockfile’s integrity, from a mirror, doesn’t match npm’s[^]*?\.tooltipContent=<div class="advisory-tip">[^]*?<\/div>>Differs from npm’s<\/li>/u)
  assert.deepEqual(page._metrics().find(({ label }) => label === 'Flagged'), { label: 'Flagged', value: 5, bar: [['prod', 4], ['dev', 1]], split: [['prod', 4], ['dev', 1]], tone: 'high' })
  // Told stale, then not assessed again: still flagged.
  page._apply({ type: 'risk', name: 'left-pad', version: '1.3.0', integrity: 'sha512-mirror', error: 'integrity-mismatch', stale: { assessedAt: 1 } })
  page._apply({ type: 'risk', name: 'left-pad', version: '1.3.0', integrity: 'sha512-mirror', error: 'npm-busy' })
  assert.ok(differs(page._packages.get('left-pad@1.3.0\0sha512-mirror')), 'kept where it couldn\'t be assessed again')
  assert.deepEqual(page._metrics().find(({ label }) => label === 'Flagged'), { label: 'Flagged', value: 5, bar: [['prod', 4], ['dev', 1]], split: [['prod', 4], ['dev', 1]], tone: 'high' })
})

test('a lockfile a package or advisory is used in links to it on GitHub, at the commit read, as a package\'s name does', () => {
  const page = new (customElements.get('managed-admin-repo-risk'))()
  page._state = 'done'
  page._tab = 'packages'
  page._filter = 'all'
  for (const line of [
    { type: 'repos', repos: [{ id: 1, fullName: 'org/one' }] },
    { type: 'repo', id: 1, commit: 'c'.repeat(40), lockfiles: [{ path: 'apps/web #1/pnpm-lock.yaml', format: 'pnpm' }] },
    { type: 'lockfile', repo: 1, path: 'apps/web #1/pnpm-lock.yaml', format: 'pnpm', packages: [{ name: 'left-pad', version: '1.3.0', source: 'registry' }] },
    { type: 'advisories', repo: 1, path: 'apps/web #1/pnpm-lock.yaml', advisories: [{ id: 'GHSA-left-pad', name: 'left-pad', title: 'x', severity: 'low', url: null, range: null, versions: ['1.3.0'], malware: false }] },
  ]) page._apply(line)
  const link = `<a class="risk-used-external" href=https://github.com/org/one/blob/${'c'.repeat(40)}/apps/web%20%231/pnpm-lock.yaml target="_blank"`
  assert.ok(templateText(page.render()).includes(link), 'packages')
  page._tab = 'advisories'
  assert.ok(templateText(page.render()).includes(link), 'advisories')
  // Locked by two: a line each; by three, how many, opening into a link to each.
  page._tab = 'packages'
  const lockfiles = ['apps/web #1/pnpm-lock.yaml', 'package-lock.json', 'docs/package-lock.json']
  page._apply({ type: 'repo', id: 1, commit: 'c'.repeat(40), lockfiles: lockfiles.slice(0, 2).map(path => ({ path, format: path.endsWith('.yaml') ? 'pnpm' : 'npm' })) })
  page._apply({ type: 'lockfile', repo: 1, path: 'package-lock.json', format: 'npm', packages: [{ name: 'left-pad', version: '1.3.0', source: 'registry' }] })
  const text = templateText(page.render())
  assert.match(text, /<td><ul class="risk-used-lines"><li><span class="risk-used">[^]*?<\/li><li><span class="risk-used">[^]*?<\/li><\/ul><\/td>/u, 'two, a line each, open')
  assert.doesNotMatch(text, /<summary>/u)
  assert.ok(text.includes(link) && text.includes(`href=https://github.com/org/one/blob/${'c'.repeat(40)}/package-lock.json`), 'each linked')
  page._apply({ type: 'repo', id: 1, commit: 'c'.repeat(40), lockfiles: lockfiles.map(path => ({ path, format: path.endsWith('.yaml') ? 'pnpm' : 'npm' })) })
  page._apply({ type: 'lockfile', repo: 1, path: 'docs/package-lock.json', format: 'npm', packages: [{ name: 'left-pad', version: '1.3.0', source: 'registry' }] })
  assert.match(templateText(page.render()), /<details class="risk-used-all" data-fold=package\0left-pad@1\.3\.0\0 \?open=false @toggle=[^]*?><summary>3 lockfiles<\/summary><\/details>/u,
    'three, collapsed, their lines not drawn till opened')
  page._folds.opened.add('package\0left-pad@1.3.0\0')
  assert.match(templateText(page.render()), /<details class="risk-used-all" data-fold=[^ ]+ \?open=true @toggle=[^]*?><summary>3 lockfiles<\/summary><ul class="risk-used-lines"><li>/u, 'opened, drawn')
})

test('where every repository scanned is of one owner, Used in names each place without it, as `/repo/path`; of more than one, whole', () => {
  assert.equal(ownerOf([{ fullName: 'Acme/web' }, { fullName: 'acme/api' }]), 'acme', 'owners matched as GitHub matches them')
  assert.equal(ownerOf([{ fullName: 'acme/web' }, { fullName: 'other/lib' }]), null)
  assert.equal(ownerOf([]), null)
  assert.equal(shownUsed('Acme/web/package-lock.json', 'acme'), '/web/package-lock.json')
  assert.equal(shownUsed('acme-labs/web/package-lock.json', 'acme'), 'acme-labs/web/package-lock.json', 'another owner its name begins')
  assert.equal(shownUsed('via ./local-action', 'acme'), 'via ./local-action')
  assert.equal(shownUsed('acme/web/package-lock.json', null), 'acme/web/package-lock.json')
  const page = new (customElements.get('managed-admin-repo-risk'))()
  Object.assign(page, { _state: 'done', _tab: 'packages', _filter: 'all', _filesOpen: true })
  // Each Used in list drawn, as though opened.
  page._folds.opened.has = () => true
  const read = repos => [{ type: 'repos', repos }, ...repos.flatMap(({ id }) => [{ type: 'repo', id, commit: 'a'.repeat(40), lockfiles: [{ path: 'package-lock.json', format: 'npm' }] },
    { type: 'lockfile', repo: id, path: 'package-lock.json', format: 'npm', packages: [{ name: 'left-pad', version: '1.3.0', source: 'registry' }] }])]
  const shown = () => [...templateText(page.render()).matchAll(/class="risk-clip risk-used-in" (data-tooltip-truncated )?data-tooltip=([^\n>]+?)\s+\.tooltipContent=([^]*?<\/div><\/div>)>([^<]+)</gu)]
    .map(([, truncated, tooltip, tip, place]) => [tooltip, place, Boolean(truncated), /<span class="risk-place-icon" aria-hidden="true">[^]*?<\/span><span>([^<]+)<code>([^<]+)<\/code><\/span>/u.exec(tip)?.slice(1).join('')])
  for (const line of read([{ id: 1, fullName: 'acme/web' }, { id: 2, fullName: 'acme/api' }])) page._apply(line)
  assert.deepEqual(shown(), [['acme/web/package-lock.json', '/web/package-lock.json', false, 'acme/web/package-lock.json'], ['acme/api/package-lock.json', '/api/package-lock.json', false, 'acme/api/package-lock.json']],
    'without the owner, its tooltip naming it whole, by GitHub\'s mark, its path as code, whether or not it is cut short')
  const text = templateText(page.render())
  assert.ok(text.includes('aria-label=What depends on left-pad in acme/web/package-lock.json'), 'named whole to assistive technology')
  assert.ok(text.includes(`href=https://github.com/acme/web/blob/${'a'.repeat(40)}/package-lock.json`), 'linked as before')
  assert.deepEqual([...text.matchAll(/class="risk-repo-name[^>]*><span class="risk-icon"[^]*?<\/span>([^<]+)</gu)].map(([, name]) => name), ['acme/web', 'acme/api'],
    'the files read name each repository whole, after GitHub\'s mark')
  for (const line of read([{ id: 1, fullName: 'acme/web' }, { id: 2, fullName: 'acme/api' }, { id: 3, fullName: 'other/lib' }])) page._apply(line)
  assert.deepEqual(shown().map(([, place, truncated]) => [place, truncated]), [['acme/web/package-lock.json', true], ['acme/api/package-lock.json', true], ['other/lib/package-lock.json', true]],
    'of two owners, whole, its tooltip only where it is cut short')
})

test('the packages\' filter is a toggle of those it has any of, but All and the one chosen, each saying how many; none where All alone is left', () => {
  const page = new (customElements.get('managed-admin-repo-risk'))()
  page._state = 'running'
  page._tab = 'packages'
  page._filter = 'all'
  const filters = () => [...templateText(page.render()).matchAll(/aria-label=Show packages>([^]*?)<\/div>/gu)].map(([, toggle]) =>
    [...toggle.matchAll(/aria-pressed=(\w+)[^]*?choose\(kind\)>([^<]+)<span class="n">(\d+)<\/span>/gu)].map(([, pressed, label, count]) => `${pressed === 'true' ? '*' : ''}${label} ${count}`))[0] ?? null
  for (const line of [
    { type: 'repos', repos: [{ id: 1, fullName: 'org/one' }] },
    { type: 'repo', id: 1, commit: 'a'.repeat(40), lockfiles: [{ path: 'package-lock.json', format: 'npm' }] },
    { type: 'lockfile', repo: 1, path: 'package-lock.json', format: 'npm', packages: [{ name: 'left-pad', version: '1.3.0', source: 'registry' },
      { name: 'debug', version: '4.4.0', source: 'registry' }] },
  ]) page._apply(line)
  assert.equal(filters(), null, 'none: All alone is left')
  page._apply({ type: 'risk', name: 'debug', version: '4.4.0', published: null, severity: 'high', score: 60, findings: [{ id: 'too-new', severity: 'high' }] })
  page._apply({ type: 'risk', name: 'left-pad', version: '1.3.0', error: 'npm-busy' })
  assert.deepEqual(filters(), ['*All 2', 'Flagged 2', 'Failed 1'], 'not from npm, of none, left out; flagged with those that couldn\'t be assessed')
  page._filter = 'failed'
  page._apply({ type: 'risk', name: 'left-pad', version: '1.3.0', published: null, severity: null, score: 0, findings: [] })
  assert.deepEqual(filters(), ['All 2', 'Flagged 1', '*Failed 0'], 'the one chosen kept, of none')
  assert.match(templateText(page.render()), /role="tablist" aria-label=Results>[^]*?>Advisories<\/button>[^]*?>Packages<span class="n">2<\/span><\/button>[^]*?>Actions<\/button>/u,
    'advisories first, packages counted')
  assert.doesNotMatch(templateText(page.render()), /aria-pressed=\w+ data-tooltip/u, 'its toggles told by their labels alone, no tooltips')
})

test('the packages\' Source column is left out where every one is from npm\'s registry', () => {
  const page = new (customElements.get('managed-admin-repo-risk'))()
  page._state = 'done'
  page._tab = 'packages'
  page._filter = 'all'
  for (const line of [
    { type: 'repos', repos: [{ id: 1, fullName: 'org/one' }] },
    { type: 'repo', id: 1, commit: 'a'.repeat(40), lockfiles: [{ path: 'package-lock.json', format: 'npm' }, { path: 'web/package-lock.json', format: 'npm' }] },
    { type: 'lockfile', repo: 1, path: 'package-lock.json', format: 'npm', packages: [{ name: 'left-pad', version: '1.3.0', source: 'registry' }] },
  ]) page._apply(line)
  assert.doesNotMatch(templateText(page.render()), /<th>Source<\/th>|>npm<\/span><\/td>/u, 'all npm\'s')
  page._apply({ type: 'lockfile', repo: 1, path: 'web/package-lock.json', format: 'npm', packages: [{ name: 'mine', version: '1.0.0', source: 'git', from: 'git+ssh://github.com/org/mine.git' }] })
  const text = templateText(page.render())
  assert.match(text, /<th>Source<\/th>/u, 'one from elsewhere')
  assert.match(text, />npm<\/span><\/td>[^]*>Git<\/span><\/td>/u, 'each row\'s')
})

// A Dependabot alert of lodash's GHSA-35jh-r3h4-6jhm, as a scan tells it, in
// `repo`'s `manifest`, of the `versions` its lockfile locks.
const lodashAlert = (repo, number, manifest, versions, more = {}) => ({ number, url: `https://github.com/${repo}/security/dependabot/${number}`, manifest, name: 'lodash',
  ghsa: 'GHSA-35jh-r3h4-6jhm', aliases: ['CVE-2021-23337'], title: 'Command Injection in lodash', severity: 'high', range: '< 4.17.21', cwe: ['CWE-77'], versions, malware: false, ...more })
const lodashAdvisory = { ecosystem: 'npm', source: 'registry', id: 'GHSA-35jh-r3h4-6jhm', ghsa: 'GHSA-35jh-r3h4-6jhm', name: 'lodash', title: 'Command Injection in lodash',
  severity: 'high', url: 'https://github.com/advisories/GHSA-35jh-r3h4-6jhm', aliases: [], cwe: ['CWE-77'], range: '<4.17.21', versions: ['4.17.20'], malware: false }
const lockfileOf = (repo, path, packages, format = 'npm') => [{ type: 'repo', id: repo, commit: 'a'.repeat(40), lockfiles: [{ path, format }] },
  { type: 'lockfile', repo, path, format, ...Array.isArray(packages) ? { packages } : { error: packages } }]

test('a Dependabot alert of an advisory npm tells links where it is used to the alert, adding where npm didn\'t tell it, the rest to their lockfiles', () => {
  const page = new (customElements.get('managed-admin-repo-risk'))()
  // Each Used in list drawn, as though opened.
  page._folds.opened.has = () => true
  page._state = 'done'
  page._tab = 'packages'
  page._filter = 'all'
  // npm tells the advisory in A and B, Dependabot in B and C, whose bun lockfile isn't read.
  for (const line of [
    { type: 'repos', repos: [{ id: 1, fullName: 'org/a' }, { id: 2, fullName: 'org/b' }, { id: 3, fullName: 'org/c' }] },
    ...lockfileOf(1, 'package-lock.json', [locked('lodash', '4.17.20')]), advised('package-lock.json', [lodashAdvisory]),
    ...lockfileOf(2, 'package-lock.json', [locked('lodash', '4.17.20')]), { type: 'advisories', repo: 2, path: 'package-lock.json', advisories: [lodashAdvisory] },
    { type: 'dependabot', repo: 2, alerts: [lodashAlert('org/b', 4, 'package-lock.json', ['4.17.20'])] },
    ...lockfileOf(3, 'bun.lock', 'unsupported-format', 'bun'), { type: 'dependabot', repo: 3, alerts: [lodashAlert('org/c', 7, 'bun.lock', [])] },
  ]) page._apply(line)
  assert.equal(page._advisories.size, 1, 'one advisory')
  const [row] = page._advisoryRows()
  assert.deepEqual([...row.usedIn], ['org/a/package-lock.json', 'org/b/package-lock.json', 'org/c/bun.lock'], 'all three')
  page._tab = 'advisories'
  const text = templateText(page.render())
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
  assert.ok(templateText(page.render()).includes(`href=https://github.com/org/b/blob/${'a'.repeat(40)}/package-lock.json`), 'packages still link lockfiles')
})

test('a Dependabot alert npm tells no advisory of is listed as its own, of the kind its scope tells where no lockfile read locks a version of it', () => {
  const page = new (customElements.get('managed-admin-repo-risk'))()
  page._state = 'done'
  const minimist = { ghsa: 'GHSA-xvch-5gv4-984h', name: 'minimist', title: 'Prototype Pollution in minimist', severity: 'moderate', range: '>= 1.0.0, < 1.2.6' }
  for (const line of [
    { type: 'repos', repos: [{ id: 1, fullName: 'org/a' }] },
    ...lockfileOf(1, 'package-lock.json', [locked('lodash', '4.17.20'), { name: 'minimist', version: '1.2.5', source: 'registry', dev: true }]),
    advised('package-lock.json', []),
    { type: 'dependabot', repo: 1, alerts: [lodashAlert('org/a', 1, 'package-lock.json', ['4.17.20']), lodashAlert('org/a', 2, 'web/package.json', [], { dev: true }),
      lodashAlert('org/a', 3, 'package-lock.json', ['1.2.5'], { ...minimist, number: 3 }), lodashAlert('org/a', 4, 'docs/package.json', [], { ...minimist, number: 4, dev: true })] },
  ]) page._apply(line)
  const shown = () => page._advisoryRows().map(row => [row.id, [...row.versions], [...row.ranges], row.dev, [...row.usedIn]])
  assert.deepEqual(shown(), [['GHSA-35jh-r3h4-6jhm', ['4.17.20'], ['< 4.17.21'], false, ['org/a/package-lock.json']]], 'production\'s: lodash\'s version locked')
  page._kind = 'development'
  assert.deepEqual(shown(), [
    ['GHSA-35jh-r3h4-6jhm', [], ['< 4.17.21'], true, ['org/a/web/package.json']],
    ['GHSA-xvch-5gv4-984h', ['1.2.5'], ['>= 1.0.0, < 1.2.6'], true, ['org/a/package-lock.json', 'org/a/docs/package.json']],
  ], 'development\'s: by its versions where locked, else its scope')
  page._tab = 'advisories'
  const text = templateText(page.render())
  assert.match(text, /<a class=risk-advisory risk-moderate href=https:\/\/github\.com\/advisories\/GHSA-xvch-5gv4-984h [^]*?>CVE-2021-23337<svg class="external-link-icon"/u, 'its advisory on GitHub, named by its CVE')
  assert.match(text, />Prototype Pollution in minimist<\/span>/u)
})

test('a Dependabot alert told before npm tells its advisory, by an alias of it, is kept with that advisory, not listed apart', () => {
  const page = new (customElements.get('managed-admin-repo-risk'))()
  page._state = 'done'
  const osv = { ...lodashAdvisory, source: 'osv', id: 'MAL-2025-1', ghsa: undefined, aliases: ['GHSA-35jh-r3h4-6jhm'], url: 'https://osv.dev/vulnerability/MAL-2025-1', malware: true }
  for (const line of [
    { type: 'repos', repos: [{ id: 1, fullName: 'org/a' }, { id: 2, fullName: 'org/b' }] },
    ...lockfileOf(1, 'package-lock.json', [locked('lodash', '4.17.20')]),
    { type: 'dependabot', repo: 1, alerts: [lodashAlert('org/a', 1, 'package-lock.json', ['4.17.20'])] },
    ...lockfileOf(2, 'package-lock.json', [locked('lodash', '4.17.20')]),
  ]) page._apply(line)
  assert.deepEqual([...page._advisories.keys()], ['GHSA-35jh-r3h4-6jhm\0lodash'], 'Dependabot\'s alone so far')
  page._apply({ type: 'advisories', repo: 2, path: 'package-lock.json', advisories: [osv] })
  assert.deepEqual([...page._advisories.values()].map(row => [row.id, row.malware, [...row.usedIn], [...row.alerts.keys()]]),
    [['MAL-2025-1', true, ['org/b/package-lock.json', 'org/a/package-lock.json'], ['org/a/package-lock.json']]])
  assert.deepEqual(page._packages.get('lodash@4.17.20\0').malware, new Set(['MAL-2025-1']), 'its malware marked on the package')
})

test('Dependabot alerts that couldn\'t be had are said small beside the advisories, which are shown all the same; a repository failing later forgets its alerts', () => {
  const page = new (customElements.get('managed-admin-repo-risk'))()
  page._state = 'done'
  page._tab = 'advisories'
  page._apply({ type: 'repos', repos: [{ id: 1, fullName: 'org/a' }, { id: 2, fullName: 'org/b' }, { id: 3, fullName: 'org/c' }] })
  for (const line of lockfileOf(1, 'package-lock.json', [locked('lodash', '4.17.20')])) page._apply(line)
  page._apply(advised('package-lock.json', [lodashAdvisory]))
  page._apply({ type: 'dependabot', repo: 1, error: 'dependabot-forbidden' })
  const status = () => /<p class="risk-dependabot" role="status">([^]*?)<\/p>/u.exec(templateText(page.render()))?.[1].replaceAll(/>\s+</gu, '> <') ?? null
  assert.match(status(), /<span>Dependabot<\/span> <span class="risk-dependabot-failed" data-tooltip=Dependabot alerts unavailable\nNo access to Dependabot alerts: org\/a\s+\.tooltipContent=<div class="risk-failed-tip">[^]*?<div class="risk-failed-why">No access to Dependabot alerts<\/div>\s*<ul class="risk-failed-list"><li class="risk-place">[^]*?<span>org\/a<\/span><\/li><\/ul><\/div><\/div>>alerts unavailable for org\/a<\/span>/u,
    'why, its repository beneath by GitHub\'s mark, in its tooltip alone')
  assert.match(templateText(page.render()), />GHSA-35jh-r3h4-6jhm<svg class="external-link-icon"/u, 'npm\'s advisories shown')
  for (const line of lockfileOf(2, 'package-lock.json', [locked('lodash', '4.17.20')])) page._apply(line)
  page._apply({ type: 'dependabot', repo: 2, alerts: [lodashAlert('org/b', 4, 'package-lock.json', ['4.17.20'])] })
  page._apply({ type: 'dependabot', repo: 3, error: 'github-rate-limited' })
  assert.match(status(), /data-tooltip=org\/b: 1 open alert>1 open alert of 1 repository<\/span> <span class="risk-dependabot-failed" data-tooltip=Dependabot alerts unavailable\nNo access to Dependabot alerts: org\/a\nGitHub rate limit reached: org\/c\s+\.tooltipContent=[^]*?<\/div>>unavailable for 2 repositories<\/span>/u)
  // A later part that couldn't have them again keeps those told, saying why.
  page._apply({ type: 'dependabot', repo: 2, error: 'github-unreachable', detail: 'TimeoutError, after 20.0s' })
  assert.deepEqual([...page._advisoryRows()[0].alerts.keys()], ['org/b/package-lock.json'])
  assert.match(status(), />1 open alert of 1 repository<\/span> <span class="risk-dependabot-failed" data-tooltip=[^]*?\nGitHub unreachable \(TimeoutError, after 20\.0s\): org\/b[^]*?<\/div>>unavailable for 3 repositories</u)
  // An app without Dependabot's permission tells it of each repository alike: said once, the repositories beneath, the first 30.
  const denied = Array.from({ length: 33 }, (_, at) => ({ id: 100 + at, fullName: `org/r${at}` }))
  page._apply({ type: 'repos', repos: [...page._repos.values()].map(({ id, fullName }) => ({ id, fullName })).concat(denied) })
  for (const { id } of denied) page._apply({ type: 'dependabot', repo: id, error: 'dependabot-forbidden' })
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
  const quiet = new (customElements.get('managed-admin-repo-risk'))()
  quiet._state = 'done'
  quiet._tab = 'advisories'
  quiet._apply({ type: 'repos', repos: [{ id: 1, fullName: 'org/a' }] })
  for (const line of lockfileOf(1, 'package-lock.json', [locked('lodash', '4.17.20')])) quiet._apply(line)
  quiet._apply(advised('package-lock.json', [lodashAdvisory]))
  assert.doesNotMatch(templateText(quiet.render()), /risk-dependabot/u)
})

const minimistAdvisory = { ...lodashAdvisory, id: 'GHSA-xvch-5gv4-984h', ghsa: 'GHSA-xvch-5gv4-984h', name: 'minimist', title: 'Prototype Pollution in minimist',
  severity: 'critical', url: 'https://github.com/advisories/GHSA-xvch-5gv4-984h', range: '>=1.0.0 <1.2.6', versions: ['1.2.5'] }
const tolerable = { reason: 'tolerable_risk', at: '2026-10-01T12:00:00Z', by: 'ada', comment: 'Only in a CLI we run ourselves.' }

test('advisories npm tells whose Dependabot alerts were dismissed are paired with them all the same, where they are used struck through', () => {
  const page = new (customElements.get('managed-admin-repo-risk'))()
  page._state = 'done'
  page._tab = 'advisories'
  page._showCrossed = true
  const minimist = { ...lodashAlert('org/a', 2, 'package-lock.json', ['1.2.5']), name: 'minimist', ghsa: 'GHSA-xvch-5gv4-984h', aliases: [], dismissed: { auto: true } }
  for (const line of [
    { type: 'repos', repos: [{ id: 1, fullName: 'org/a' }, { id: 2, fullName: 'org/b' }] },
    ...lockfileOf(1, 'package-lock.json', [locked('lodash', '4.17.20'), locked('minimist', '1.2.5')]),
    advised('package-lock.json', [lodashAdvisory, minimistAdvisory]),
    { type: 'dependabot', repo: 1, alerts: [lodashAlert('org/a', 1, 'package-lock.json', ['4.17.20'], { dismissed: tolerable }), minimist] },
    ...lockfileOf(2, 'package-lock.json', [locked('lodash', '4.17.20')]), { type: 'advisories', repo: 2, path: 'package-lock.json', advisories: [lodashAdvisory] },
    { type: 'dependabot', repo: 2, alerts: [lodashAlert('org/b', 5, 'package-lock.json', ['4.17.20'])] },
  ]) page._apply(line)
  assert.deepEqual(page._advisoryRows().map(row => [row.id, [...row.usedIn], [...row.alerts.values()].map(alert => [alert.number, Boolean(alert.dismissed)])]), [
    ['GHSA-xvch-5gv4-984h', ['org/a/package-lock.json'], [[2, true]]],
    ['GHSA-35jh-r3h4-6jhm', ['org/a/package-lock.json', 'org/b/package-lock.json'], [[5, false], [1, true]]],
  ], 'two advisories, each paired with its dismissed alert, open ones taken first')
  const text = templateText(page.render())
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
  const page = new (customElements.get('managed-admin-repo-risk'))()
  page._apply({ type: 'repos', repos: [{ id: 1, fullName: 'org/a' }] })
  page._apply({ type: 'dependabot', repo: 1, alerts: [], users: { ada: { id: 'u1', login: 'ada', name: 'Ada Lovelace' } } })
  assert.equal(alertSaid({ number: 4, dismissed: tolerable }).split('\n')[1], 'Dismissed: Risk is tolerable to this project (by Ada Lovelace, 2026-10-01)')
})

test('a dismissed alert of an advisory npm tells none of lists none of its own, but joins one an open alert lists, whichever repository tells it first', () => {
  const page = new (customElements.get('managed-admin-repo-risk'))()
  page._state = 'done'
  const debug = { ...lodashAlert('org/a', 3, 'package.json', []), name: 'debug', ghsa: 'GHSA-gxpj-cx7g-858c', dismissed: tolerable }
  for (const line of [
    { type: 'repos', repos: [{ id: 1, fullName: 'org/a' }, { id: 2, fullName: 'org/b' }] },
    ...lockfileOf(1, 'package-lock.json', [locked('lodash', '4.17.20')]), advised('package-lock.json', []),
    { type: 'dependabot', repo: 1, alerts: [lodashAlert('org/a', 1, 'package-lock.json', ['4.17.20'], { dismissed: tolerable }), debug] },
  ]) page._apply(line)
  assert.equal(page._advisories.size, 0, 'dismissed alone: none listed')
  for (const line of lockfileOf(2, 'package-lock.json', [locked('lodash', '4.17.20')])) page._apply(line)
  page._apply({ type: 'dependabot', repo: 2, alerts: [lodashAlert('org/b', 5, 'package-lock.json', ['4.17.20'])] })
  assert.deepEqual([...page._advisories.values()].map(row => [row.id, [...row.usedIn]]), [['GHSA-35jh-r3h4-6jhm', ['org/b/package-lock.json', 'org/a/package-lock.json']]],
    'listed by the open one, the dismissed one with it; debug\'s still none')
})

test('an advisory whose alerts are dismissed wherever it is used is hidden, and muted while shown, saying so where none are left', () => {
  const page = new (customElements.get('managed-admin-repo-risk'))()
  Object.assign(page, { _state: 'done', _tab: 'advisories', _kind: 'all' })
  const minimist = { ...lodashAlert('org/a', 2, 'package-lock.json', ['1.2.5']), name: 'minimist', ghsa: 'GHSA-xvch-5gv4-984h', aliases: [], dismissed: tolerable }
  for (const line of [
    { type: 'repos', repos: [{ id: 1, fullName: 'org/a' }, { id: 2, fullName: 'org/b' }] },
    ...lockfileOf(1, 'package-lock.json', [locked('lodash', '4.17.20'), locked('minimist', '1.2.5')]),
    advised('package-lock.json', [lodashAdvisory, minimistAdvisory]),
    { type: 'dependabot', repo: 1, alerts: [lodashAlert('org/a', 1, 'package-lock.json', ['4.17.20'], { dismissed: tolerable }), minimist] },
    ...lockfileOf(2, 'package-lock.json', [locked('lodash', '4.17.20')]), { type: 'advisories', repo: 2, path: 'package-lock.json', advisories: [lodashAdvisory] },
    { type: 'dependabot', repo: 2, alerts: [lodashAlert('org/b', 5, 'package-lock.json', ['4.17.20'])] },
  ]) page._apply(line)
  const rowOf = (text, name) => text.split('<tr ').find(each => each.includes(`>${name}</a></span></td>`)) ?? ''
  let text = templateText(page.render())
  assert.equal(rowOf(text, 'minimist'), '')
  assert.match(rowOf(text, 'lodash'), /^class=>/u, 'its alert in org/b open')
  assert.match(text, /<label class="switch"><input type="checkbox" role="switch" \.checked=false[^]*?Dismissed<span class="n">1<\/span><\/label>/u)
  page._showCrossed = true
  text = templateText(page.render())
  assert.match(rowOf(text, 'minimist'), /^class=is-muted>/u)
  assert.match(rowOf(text, 'lodash'), /^class=>/u)
  page._showCrossed = false
  page._apply({ type: 'dependabot', repo: 2, alerts: [lodashAlert('org/b', 5, 'package-lock.json', ['4.17.20'], { dismissed: tolerable })] })
  text = templateText(page.render())
  assert.doesNotMatch(text, /<tr /u)
  assert.match(text, /<p class="msg">Each is dismissed\.<\/p>/u)
})

// Risk's choices: two teams by slug, one repository.
const riskChoices = () => ({ teams: [{ id: 't1', slug: 'a1', name: 'One' }, { id: 't2', slug: 'b2', name: 'Two' }], repos: [{ repoId: 7, fullName: 'org/seven' }] })
// The page told of what changed, as Lit tells it.
const told = (page, ...names) => page.willUpdate(new Map(names.map(name => [name, undefined])))

test('the page scans the scope its route names, a team to choose where it names none: a team by its slug and a repository by its id, each once listed, saying where a link\'s isn\'t', () => {
  const page = new (customElements.get('managed-admin-repo-risk'))()
  const follow = selection => { page.selection = selection; told(page, 'selection') }
  const shown = () => [page._scope, page._target, page._unlisted]
  follow({ riskScope: 'team', riskTarget: 'b2' })
  assert.deepEqual(shown(), ['team', '', null], 'its team found once the teams are read')
  page._choices = riskChoices()
  told(page, '_choices')
  assert.deepEqual(shown(), ['team', 't2', null])
  follow({ riskScope: 'repo', riskTarget: 7 })
  assert.deepEqual(shown(), ['repo', '7', null])
  follow({ riskScope: 'all' })
  assert.deepEqual(shown(), ['all', '', null])
  follow({ riskScope: 'team' })
  assert.deepEqual(shown(), ['team', '', null], 'one to choose')
  follow({ riskScope: 'team', riskTarget: 'gone' })
  assert.deepEqual(shown(), ['team', '', 'team'])
  page._choices = { ...riskChoices(), teams: [...riskChoices().teams, { id: 't3', slug: 'c3', name: 'Hidden', hidden: true }] }
  follow({ riskScope: 'team', riskTarget: 'c3' })
  assert.deepEqual(shown(), ['team', '', 'team'], 'a hidden one\'s link, as none\'s')
  assert.match(templateText(page.render()), /<p class="msg" role="status">This link’s team isn’t listed\. Choose a team\.<\/p>/u)
  follow({ riskScope: 'repo', riskTarget: 8 })
  assert.deepEqual(shown(), ['repo', '', 'repo'])
  assert.match(templateText(page.render()), /This link’s repository isn’t connected\. Choose a repository\./u)
  follow({ riskScope: 'all' })
  follow(null)
  assert.deepEqual(shown(), ['team', '', null], 'none names a team to choose')
  // Teams read again, the scope it shows stays.
  page._choose('team', 't1')
  page._choices = riskChoices()
  told(page, '_choices')
  assert.deepEqual(shown(), ['team', 't1', null])
})

test('another scope the route names stops the scan, as leaving the page does; the same one keeps it', () => {
  const page = new (customElements.get('managed-admin-repo-risk'))()
  page._choices = riskChoices()
  page.selection = { riskScope: 'team', riskTarget: 'b2' }
  told(page, 'selection')
  const scan = page._scan = new AbortController()
  page._state = 'running'
  page.selection = { riskScope: 'team', riskTarget: 'b2' }
  told(page, 'selection')
  assert.deepEqual([page._state, scan.signal.aborted], ['running', false])
  page.selection = { riskScope: 'all' }
  told(page, 'selection')
  assert.deepEqual([page._scope, page._state, scan.signal.aborted], ['all', 'idle', true])
})

test('a scope chosen on the page shows at once and opens its page, a team by its slug, a repository by its id; not while scanning', t => {
  const events = []
  const document = new EventTarget()
  document.addEventListener('managed-admin-navigate', event => { events.push(event.detail) })
  globalThis.document = document
  t.after(() => { delete globalThis.document })
  const page = new (customElements.get('managed-admin-repo-risk'))()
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
  const page = new (customElements.get('managed-admin-repo-risk'))()
  page.team = 'team'
  const picked = []
  page.addEventListener('managed-risk-view', event => { picked.push(event.detail) })
  const shown = riskView => {
    page.riskView = riskView
    page.willUpdate(new Map([['riskView', null]]))
    return [page._tab, page._kind, page._actionKind]
  }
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
  const page = new (customElements.get('managed-admin-repo-risk'))()
  Object.assign(page, { team: 'team', _state: 'done' })
  const debug = { id: 'GHSA-gxpj-cx7g-858c', name: 'debug', title: 'ReDoS in debug', severity: 'moderate', url: null, range: '<4.4.1', versions: ['4.4.0'], malware: false, dosOnly: true }
  for (const line of [{ type: 'repos', repos: [{ id: 1, fullName: 'org/one' }] }, ...lockfileOf(1, 'package-lock.json', [{ name: 'debug', version: '4.4.0', source: 'registry' }]),
    { type: 'advisories', repo: 1, path: 'package-lock.json', advisories: [debug] }]) page._apply(line)
  const picked = []
  page.addEventListener('managed-risk-view', event => { picked.push(event.detail) })
  const shown = riskView => {
    page.riskView = riskView
    page.willUpdate(new Map([['riskView', null]]))
    return [page._filter, page._showDos, page._showCrossed, page._query]
  }
  assert.deepEqual(shown({ riskTab: 'packages', riskFilter: 'failed', riskDos: false, riskDismissed: true, riskSearch: 'deb' }), ['failed', false, true, 'deb'])
  assert.deepEqual(shown({ riskTab: 'packages' }), ['flagged', true, false, ''], 'as Risk opens')
  shown({ riskTab: 'advisories', riskDismissed: true })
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
  const all = templates(page._filterToggle('all')).find(each => each.strings.join('').includes('aria-pressed=') && templateText(each).includes('>All<'))
  all.values[all.strings.findIndex(part => part.endsWith('@click='))]()
  assert.deepEqual(picked, [{ riskTab: 'advisories', riskDos: false, riskDismissed: true }, { riskTab: 'advisories', riskDos: false },
    { riskTab: 'advisories', riskDos: false, riskSearch: 'deb', replace: true }, { riskTab: 'packages', riskDos: false, riskSearch: 'deb' },
    { riskTab: 'packages', riskFilter: 'all', riskDos: false, riskSearch: 'deb' }])
})

// Two repositories: one read, its second lockfile unreadable; one GitHub
// couldn't be asked of.
const filesRead = [
  { type: 'repos', repos: [{ id: 1, fullName: 'org/one' }, { id: 2, fullName: 'org/two' }] },
  { type: 'repo', id: 1, commit: 'a'.repeat(40), lockfiles: [{ path: 'package-lock.json', format: 'npm' }, { path: 'web/pnpm-lock.yaml', format: 'pnpm' }] },
  { type: 'lockfile', repo: 1, path: 'package-lock.json', format: 'npm', packages: [{ name: 'left-pad', version: '1.3.0', source: 'registry' }] },
  { type: 'lockfile', repo: 1, path: 'web/pnpm-lock.yaml', format: 'pnpm', error: 'lockfile-unreadable', detail: 'not YAML' },
  { type: 'repo', id: 2, error: 'github-unreachable' },
]
// The arrow ending the progress, and the files it shows.
const filesToggle = page => /<button type="button" class="risk-files-toggle"[^]*?<\/button>/u.exec(templateText(page.render()))?.[0] ?? null
const filesShown = page => /<section id="risk-files"[^]*?<\/section>/u.exec(templateText(page.render()))?.[0] ?? null

test('the files a scan reads are hidden behind an arrow ending its progress, a bubble on it telling how many couldn\'t be read', () => {
  const page = new (customElements.get('managed-admin-repo-risk'))()
  assert.equal(filesToggle(page), null, 'none before a scan')
  page._state = 'done'
  page._apply(filesRead[0])
  page._apply({ type: 'repo', id: 1, commit: 'a'.repeat(40), lockfiles: [{ path: 'package-lock.json', format: 'npm' }] })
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
  const page = new (customElements.get('managed-admin-repo-risk'))()
  page._state = 'done'
  page._filesOpen = true
  for (const line of filesRead) page._apply(line)
  const repos = () => [...filesShown(page).matchAll(/class="risk-repo-name[^>]*><span class="risk-icon"[^]*?<\/span>([^<]+)</gu)].map(([, name]) => name)
  const toggle = () => {
    const group = /aria-label=Show repositories>([^]*?)<\/div>/u.exec(filesShown(page))?.[1]
    return group == null ? null : [...group.matchAll(/>([^<>]+)<span class="n">(\d+)<\/span><\/button>/gu)].map(([, label, n]) => `${label} ${n}`).join(' ')
  }
  assert.deepEqual([repos(), toggle()], [['org/one', 'org/two'], 'All 2 Couldn’t be read 2'])
  page._filesShown = 'failed'
  assert.deepEqual(repos(), ['org/one', 'org/two'], 'both, a lockfile of one unreadable')
  page._apply({ type: 'lockfile', repo: 1, path: 'web/pnpm-lock.yaml', format: 'pnpm', packages: [] })
  assert.deepEqual([repos(), toggle()], [['org/two'], 'All 2 Couldn’t be read 1'], 'read since')
  page._apply({ type: 'repo', id: 2, commit: 'b'.repeat(40), lockfiles: [] })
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
  const page = new (customElements.get('managed-admin-repo-risk'))()
  page._state = 'done'
  const url = 'https://github.com/advisories/GHSA-2345-6789-cfgh'
  const osvAdvisory = { source: 'osv', id: 'GHSA-2345-6789-cfgh', title: 'ReDoS in debug', severity: 'moderate', url, aliases: ['CVE-2025-1234'], cvss: 5.3, cwe: ['CWE-1333'] }
  for (const line of [
    { type: 'repos', repos: [{ id: 1, fullName: 'org/one' }] },
    { type: 'repo', id: 1, commit: 'a'.repeat(40), lockfiles: [{ path: 'package-lock.json', format: 'npm' }] },
    { type: 'lockfile', repo: 1, path: 'package-lock.json', format: 'npm', packages: [{ name: 'debug', version: '4.3.4', source: 'registry' }] },
    { type: 'advisories', repo: 1, path: 'package-lock.json', advisories: [{ ...osvAdvisory, ecosystem: 'npm', name: 'debug', range: '<4.3.5', versions: ['4.3.4'], malware: false }] },
  ]) page._apply(line)
  page._tab = 'advisories'
  const link = text => /<a class=risk-advisory [^]*?<\/a>/u.exec(text)?.[0]
  const shown = link(templateText(page.render()))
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

test('an action\'s advisory upstream stamps of denial of service alone is tagged so, the DoS switch hiding it', () => {
  const page = new (customElements.get('managed-admin-repo-risk'))()
  Object.assign(page, { _state: 'done', _tab: 'advisories', _kind: 'actions' })
  const workflow = 'on: push\njobs:\n  a:\n    steps:\n      - uses: other/act@v1\n      - uses: more/act@v1\n'
  const resolved = (key, findings) => ({ type: 'action', key, repository: { fullName: key.replace(/@.*$/u, ''), private: false }, commit: 'b'.repeat(40), at: 'tag',
    tags: ['v1.0.0', 'v1'], uses: [], findings })
  for (const line of [
    { type: 'repos', repos: [{ id: 1, fullName: 'org/one' }] },
    { type: 'repo', id: 1, commit: 'a'.repeat(40), lockfiles: [] },
    { type: 'workflows', repo: 1, paths: ['.github/workflows/ci.yml'] },
    { type: 'workflow', repo: 1, path: '.github/workflows/ci.yml', kind: 'workflow', ...scanWorkflow('workflow', workflow) },
    resolved('other/act@v1', [{ id: 'advisory', severity: 'moderate', advisory: 'GHSA-stall', title: 'Stalls', versions: ['v1.0.0'], dosOnly: true }]),
    resolved('more/act@v1', [{ id: 'advisory', severity: 'high', advisory: 'GHSA-leak', title: 'Leaks', versions: ['v1.0.0'], dosOnly: false }]),
  ]) page._apply(line)
  let text = templateText(page.render())
  assert.match(text, /<\/span>DoS<span\s+class="n">1<\/span><\/label>/u)
  assert.match(text, /<span class="risk-dos" data-tooltip=Its only impact is denial of service, as the advisory says>DoS<\/span>/u)
  assert.equal(text.match(/class="risk-dos"/gu).length, 1, 'one stamped not, untagged')
  page._showDos = false
  text = templateText(page.render())
  assert.deepEqual([/GHSA-stall/u.test(text), /GHSA-leak/u.test(text)], [false, true])
})

test('an action\'s advisory is of denial of service alone only where none of the references it is found at says not, in whichever order they come', () => {
  const workflow = 'on: push\njobs:\n  a:\n    steps:\n      - uses: other/act@v1\n      - uses: other/act@v2\n'
  const resolved = (key, commit, dosOnly) => ({ type: 'action', key, repository: { fullName: 'other/act', private: false }, commit, at: 'tag', tags: [], uses: [],
    findings: [{ id: 'advisory', severity: 'moderate', advisory: 'GHSA-stall', title: 'Stalls', versions: ['v1.0.0'], ...dosOnly !== undefined && { dosOnly } }] })
  const stamped = (...stamps) => {
    const page = new (customElements.get('managed-admin-repo-risk'))()
    Object.assign(page, { _state: 'done', _tab: 'advisories', _kind: 'actions' })
    for (const line of [
      { type: 'repos', repos: [{ id: 1, fullName: 'org/one' }] },
      { type: 'repo', id: 1, commit: 'a'.repeat(40), lockfiles: [] },
      { type: 'workflows', repo: 1, paths: ['.github/workflows/ci.yml'] },
      { type: 'workflow', repo: 1, path: '.github/workflows/ci.yml', kind: 'workflow', ...scanWorkflow('workflow', workflow) },
      resolved('other/act@v1', 'b'.repeat(40), stamps[0]), resolved('other/act@v2', 'c'.repeat(40), stamps[1]),
    ]) page._apply(line)
    return /class="risk-dos"/u.test(templateText(page.render()))
  }
  assert.deepEqual([stamped(true, false), stamped(false, true), stamped(undefined, true), stamped(true, undefined)], [false, false, true, true])
})

test('the advisories of the actions the workflows use listed with npm\'s: apart, and among all, one row of an advisory and an action, where each is used', () => {
  const page = new (customElements.get('managed-admin-repo-risk'))()
  page._state = 'done'
  const sha = 'c'.repeat(40), url = 'https://github.com/advisories/GHSA-mrrh-fwg8-r2c3'
  const leak = { id: 'advisory', severity: 'high', advisory: 'GHSA-mrrh-fwg8-r2c3', title: 'Leaks secrets', url, source: 'osv', range: '< 46.0.1' }
  const workflow = `on: push\njobs:\n  a:\n    steps:\n      - uses: tj-actions/changed-files@v45\n      - uses: tj-actions/changed-files@${sha}\n      - uses: other/act@v1\n`
  const resolved = (key, findings, commit = sha, tags = []) => ({ type: 'action', key, repository: { fullName: key.replace(/@.*$/u, ''), private: false }, commit, at: 'tag', tags, uses: [], findings })
  for (const line of [
    { type: 'repos', repos: [{ id: 1, fullName: 'org/one' }] },
    { type: 'repo', id: 1, commit: 'a'.repeat(40), lockfiles: [{ path: 'package-lock.json', format: 'npm' }] },
    { type: 'lockfile', repo: 1, path: 'package-lock.json', format: 'npm', packages: [{ name: 'debug', version: '4.3.4', source: 'registry' }] },
    { type: 'advisories', repo: 1, path: 'package-lock.json', advisories: [{ id: 'GHSA-debug', name: 'debug', title: 'ReDoS', severity: 'moderate', url: null, versions: ['4.3.4'], malware: false }] },
    { type: 'workflows', repo: 1, paths: ['.github/workflows/ci.yml'] },
    { type: 'workflow', repo: 1, path: '.github/workflows/ci.yml', kind: 'workflow', ...scanWorkflow('workflow', workflow) },
    resolved('tj-actions/changed-files@v45', [{ ...leak, versions: ['v45.0.0'] }], 'a'.repeat(40), ['v45.0.0', 'v45']),
    resolved(`tj-actions/changed-files@${sha}`, [{ ...leak, versions: [sha] }]),
    resolved('other/act@v1', [{ id: 'advisory', severity: 'moderate', unrated: true, advisory: 'GHSA-unrated', versions: ['v1.0.0'] }], 'b'.repeat(40), ['v1.0.0', 'v1']),
  ]) page._apply(line)
  page._kind = 'actions'
  assert.deepEqual(page._advisoryRows().map(row => [row.id, row.name, [...row.versions], row.severity ?? null, row.usedIn.map(({ line }) => line)]), [
    ['GHSA-mrrh-fwg8-r2c3', 'tj-actions/changed-files', ['aaaaaaa (v45.0.0, v45)', 'ccccccc'], 'high', [5, 6]],
    ['GHSA-unrated', 'other/act', ['bbbbbbb (v1.0.0, v1)'], null, [7]],
  ], 'one row of an advisory and an action, at each commit its references run with its tags; one unrated of no severity')
  page._kind = 'all'
  assert.deepEqual(page._advisoryRows().map(row => row.id), ['GHSA-mrrh-fwg8-r2c3', 'GHSA-debug', 'GHSA-unrated'], 'among npm\'s, the most severe first')
  page._tab = 'advisories'
  const text = templateText(page.render())
  assert.match(text, />Advisories<span class="n">3<\/span>/u, 'counted on its tab')
  assert.match(text, />All<span class="n">3<\/span>[^]*?>Prod<span class="n">1<\/span>[^]*?>Dev<span class="n">0<\/span>[^]*?>Actions<span class="n">2<\/span>/u)
  assert.match(text, new RegExp(String.raw`<a class="risk-name mono" href=https://github\.com/tj-actions/changed-files target="_blank"\s+rel="noopener noreferrer">tj-actions/changed-files</a></span></td>\s*` +
    String.raw`<td class="mono risk-versions"><span class="risk-pin">aaaaaaa \(v45\.0\.0, v45\)</span>, <span class="risk-pin">ccccccc</span></td>`, 'u'),
    'its repository on GitHub as the Actions tab names it, each commit cut short with its tags, kept on a line')
  assert.match(text, />\/one\/\.github\/workflows\/ci\.yml:5<[^]*?>\/one\/\.github\/workflows\/ci\.yml:6</u, 'where each is used, without the owner all share')
})

test('the results open on the advisories, packages and the Actions tab\'s rows flagged alone, none flagged said so', () => {
  const page = new (customElements.get('managed-admin-repo-risk'))()
  assert.deepEqual([page._tab, page._filter, page._actionFilter], ['advisories', 'flagged', 'flagged'])
  page._state = 'done'
  for (const line of [
    { type: 'repos', repos: [{ id: 1, fullName: 'org/one' }] },
    { type: 'repo', id: 1, commit: 'a'.repeat(40), lockfiles: [{ path: 'package-lock.json', format: 'npm' }] },
    { type: 'lockfile', repo: 1, path: 'package-lock.json', format: 'npm', packages: [{ name: 'left-pad', version: '1.3.0', source: 'registry' }] },
    { type: 'risk', name: 'left-pad', version: '1.3.0', published: null, severity: null, score: 0, findings: [] },
  ]) page._apply(line)
  page._tab = 'packages'
  assert.match(templateText(page.render()), /<p class="msg">None flagged\.<\/p>/u)
  page._filter = 'all'
  assert.match(templateText(page.render()), />left-pad</u)
})

// A repository whose lockfile locks left-pad and chalk for production and
// debug for development; a stasis.config.json whose build installs left-pad
// and debug, and another still to be built.
const stasisLines = [
  { type: 'repos', repos: [{ id: 1, fullName: 'org/one' }] },
  { type: 'repo', id: 1, commit: 'a'.repeat(40), lockfiles: [{ path: 'package-lock.json', format: 'npm' }] },
  { type: 'lockfile', repo: 1, path: 'package-lock.json', format: 'npm', packages: [{ name: 'left-pad', version: '1.3.0', source: 'registry' },
    { name: 'debug', version: '4.4.0', source: 'registry', dev: true }, { name: 'chalk', version: '5.6.1', source: 'registry' }] },
  { type: 'stasis', repo: 1, configs: [{ path: 'stasis.config.json', dependencies: [{ name: 'left-pad', version: '1.3.0' }, { name: 'debug', version: '4.4.0' }] },
    { path: 'apps/web/stasis.config.json', pending: true }] },
]
// A toggle's buttons, `*` before the one pressed, each with its count, its label's marks left out.
const toggled = (page, name) => [...(new RegExp(`aria-label=${name}>([^]*?)</div>`, 'u').exec(templateText(page.render()))?.[1] ?? '')
  .matchAll(/aria-pressed=(\w+) @click=[^]*?\)>([^]*?)<span class="n">(\d+)/gu)].map(([, pressed, label, n]) => `${pressed === 'true' ? '*' : ''}${label.replaceAll(/<span class="risk-icon"[^]*?<\/span>/gu, '')} ${n}`)
const advisoryOf = (name, versions, more = {}) => ({ id: `GHSA-${name}`, name, title: name, severity: 'high', url: null, range: '*', versions, malware: false, ...more })

test('Stasis is a kind of packages and advisories of its own, before Prod, where a scan tells of stasis.config.json files: the versions their builds install', () => {
  const page = new (customElements.get('managed-admin-repo-risk'))()
  page._state = 'done'
  // Its packages all, rather than those flagged it opens on.
  Object.assign(page, { _tab: 'packages', _filter: 'all' })
  for (const line of stasisLines.slice(0, 3)) page._apply(line)
  assert.deepEqual(toggled(page, 'Which packages'), ['*All 3', 'Prod 2', 'Dev 1'], 'none before Stasis is told of')
  page._apply(stasisLines[3])
  assert.deepEqual(toggled(page, 'Which packages'), ['*All 3', 'Stasis 2', 'Prod 2', 'Dev 1'])
  page._kind = 'stasis'
  assert.deepEqual(page._rows().map(row => row.name).toSorted(), ['debug', 'left-pad'], 'those a build installs, dev or not')
  const note = () => /<p class="risk-stasis" role="status">([^]*?)<\/p>/u.exec(templateText(page.render()))?.[1] ?? null
  assert.match(note(), /<img src="\.\/stasis\.svg" alt="">[^]*?<span>Stasis is still building 1 project\.<\/span>[^]*?role="progressbar" aria-label="Stasis builds made" aria-valuemin="0" aria-valuemax=2 aria-valuenow=1>[^]*?width: 50%[^]*?<span class="risk-builds-n">1\/2<\/span>/u,
    'by Stasis\'s mark, as Dependabot\'s line, a bar of those made')
  assert.doesNotMatch(note(), /failed/u)
  page._apply({ type: 'advisories', repo: 1, path: 'package-lock.json', advisories: [advisoryOf('left-pad', ['1.3.0']), advisoryOf('chalk', ['5.6.1']),
    advisoryOf('debug', ['4.4.0'])] })
  page._tab = 'advisories'
  page._kind = 'stasis'
  assert.deepEqual(toggled(page, 'Which advisories'), ['All 3', '*Stasis 2', 'Prod 2', 'Dev 1', 'Actions 0'], 'after All, as the packages\'')
  assert.deepEqual(page._advisoryRows().map(row => [row.name, [...row.versions], row.dev, [...row.usedIn]]).toSorted(),
    [['debug', ['4.4.0'], false, ['org/one/package-lock.json']], ['left-pad', ['1.3.0'], false, ['org/one/package-lock.json']]])
  page._apply({ type: 'advisories', repo: 1, path: 'package-lock.json', advisories: [advisoryOf('chalk', ['5.6.1'], { malware: true })] })
  assert.deepEqual(page._advisoryRows().map(row => row.name), ['chalk'], 'malware, of every kind')
  // A new scan of none: Stasis given up, its kinds shown as Prod's and All's.
  page._reset()
  for (const line of stasisLines.slice(0, 3)) page._apply(line)
  assert.deepEqual([page._kindShown(), page._packageKindShown()], ['production', 'all'])
})

test('advisories of what Stasis builds reach of other ecosystems are of All\'s and Stasis\'s kinds, never Prod\'s or Dev\'s, each package where it is had, used in its config', async t => {
  const page = new (customElements.get('managed-admin-repo-risk'))()
  page._state = 'done'
  Object.assign(page, { _tab: 'advisories', _filter: 'all', _kind: 'all' })
  // An npm package of a crate's name and version, which no crate's advisory is of.
  const lines = structuredClone(stasisLines.slice(0, 3))
  lines[2].packages.push({ name: 'serde', version: '1.0.100', source: 'registry' })
  for (const line of lines) page._apply(line)
  const crates = [{ ecosystem: 'cargo', name: 'serde', version: '1.0.100', github: 'serde-rs/serde', reason: { 'bundle:build': 1 } },
    { ecosystem: 'soldeer', name: 'forge-std', version: '1.9.0', reason: { bundle: 1 } }]
  page._apply({ ...stasisLines[3], configs: [{ ...stasisLines[3].configs[0], advised: crates }, stasisLines[3].configs[1]] })
  const rustsec = advisoryOf('serde', ['1.0.100'], { ecosystem: 'cargo', source: 'osv', id: 'RUSTSEC-2024-0001', url: 'https://rustsec.org/advisories/RUSTSEC-2024-0001' })
  const soldeer = advisoryOf('forge-std', ['1.9.0'], { ecosystem: 'soldeer', source: 'repository', id: 'GHSA-forge' })
  page._apply({ type: 'advisories', repo: 1, path: 'package-lock.json', advisories: [advisoryOf('left-pad', ['1.3.0']), advisoryOf('serde', ['1.0.100'], { id: 'GHSA-npm-serde' })] })
  page._apply({ type: 'advisories', repo: 1, path: 'stasis.config.json', advisories: [rustsec, soldeer] })
  assert.deepEqual(toggled(page, 'Which advisories'), ['*All 4', 'Runtime 2', 'Build 1', 'Prod 2', 'Dev 0', 'Actions 0'],
    'All\'s and the kind of the consumers reaching each, not Prod\'s or Dev\'s; npm\'s serde none of Stasis\'s, which reaches only the crate')
  page._kind = 'stasis-build'
  assert.deepEqual(page._advisoryRows().map(row => [row.ecosystem, row.name, [...row.usedIn]]), [['cargo', 'serde', ['org/one/stasis.config.json']]],
    'used in the config whose build reaches it')
  page._kind = 'stasis-runtime'
  assert.deepEqual(page._advisoryRows().map(row => row.name), ['forge-std', 'left-pad'])
  assert.deepEqual(page._adviseCounts(), { total: 4, malware: 0, needed: 2, dev: 0, other: 2 }, 'neither production\'s nor dev-only')
  assert.deepEqual(page._metrics().find(metric => metric.label === 'Advisories').bar, [['malware', 0], ['prod', 2], ['dev', 0], ['non-npm', 2]], 'counted apart')
  page._kind = 'all'
  const text = templateText(page.render())
  assert.match(text, /<a class="risk-name risk-package-name" href=https:\/\/crates\.io\/crates\/serde\/1\.0\.100 target="_blank" rel="noopener noreferrer">serde<\/a><span class="risk-ecosystem">crates\.io<\/span>/u,
    'linked where it is had, its version\'s page, tagged so')
  assert.match(text, /href=https:\/\/soldeer\.xyz\/project\/forge-std[^]*?>Soldeer<\/span>/u)
  assert.match(text, /href=https:\/\/github\.com\/org\/one\/blob\/a{40}\/stasis\.config\.json[^]*?org\/one\/stasis\.config\.json/u, 'its config linked on GitHub')
  // Malware of a crate marks no npm package of its name and version.
  page._apply({ type: 'advisories', repo: 1, path: 'stasis.config.json', advisories: [{ ...rustsec, malware: true }] })
  assert.equal([...page._packages.values()].find(row => row.name === 'serde').malware, undefined)
  assert.deepEqual(toggled(page, 'Which advisories'), ['*All 3', 'Runtime 2', 'Build 1', 'Prod 3', 'Dev 1', 'Actions 0'], 'but is of every kind, as npm\'s')
  // Why not, where they couldn't be had.
  page._apply({ type: 'advisories', repo: 1, path: 'stasis.config.json', error: 'upstream-timeout', detail: 'No answer within 30 s' })
  assert.match(templateText(page.render()), /Advisories couldn’t be had for <span[^]*?>org\/one\/stasis\.config\.json<\/span>\./u)
  // Told anew by a poll as its build is made: what it reaches then, its advisories with it.
  page._apply({ ...stasisLines[3], configs: [{ path: 'stasis.config.json', pending: true }] })
  assert.equal(page._advisoryKinds().all.filter(row => row.ecosystem === 'cargo').length, 0, 'a config told anew forgets the advisories told of it before')
  let connected = true
  Object.defineProperty(page, 'isConnected', { get: () => connected })
  t.after(() => { connected = false; page._stopAsking() })
  t.mock.method(globalThis, 'fetch', url => noReports(url) ?? Promise.resolve(Response.json({ configs: [{ path: 'stasis.config.json', dependencies: [], advised: crates }],
    advisories: [{ path: 'stasis.config.json', advisories: [rustsec] }] })))
  page._asking = { timer: null, controller: new AbortController() }
  await page._pollStasis()
  assert.deepEqual(page._advisoryKinds().all.filter(row => row.ecosystem === 'cargo').map(row => row.name), ['serde'], 'told with the build made')
})

test('a repository of no lockfile, a Rust project\'s, forgets its configs\' advisories as it moves on, fails or is archived', () => {
  const page = new (customElements.get('managed-admin-repo-risk'))()
  page._state = 'done'
  const crate = { ecosystem: 'cargo', name: 'serde', version: '1.0.100' }
  const rustsec = advisoryOf('serde', ['1.0.100'], { ecosystem: 'cargo', source: 'osv', id: 'RUSTSEC-2024-0001' })
  const linesAt = commit => [{ type: 'repo', id: 1, commit, lockfiles: [] }, { type: 'stasis', repo: 1, configs: [{ path: 'stasis.config.json', dependencies: [], advised: [crate] }] },
    { type: 'advisories', repo: 1, path: 'stasis.config.json', advisories: [rustsec] }]
  const shown = () => page._advisoryKinds().all.map(row => row.id)
  for (const ending of [{ type: 'repo', id: 1, commit: 'b'.repeat(40), lockfiles: [] }, { type: 'repo', id: 1, error: 'github-unreachable' }, { type: 'repo', id: 1, archived: true }]) {
    page._reset()
    for (const line of [{ type: 'repos', repos: [{ id: 1, fullName: 'org/rust' }] }, ...linesAt('a'.repeat(40))]) page._apply(line)
    assert.deepEqual(shown(), ['RUSTSEC-2024-0001'])
    page._apply(ending)
    assert.deepEqual(shown(), [], JSON.stringify(ending))
  }
})

test('a repository of no lockfile nor workflow, a Rust project\'s, shows its configs\' advisories', () => {
  const page = new (customElements.get('managed-admin-repo-risk'))()
  Object.assign(page, { _state: 'done', _tab: 'advisories', _kind: 'all' })
  const rustsec = advisoryOf('serde', ['1.0.100'], { ecosystem: 'cargo', source: 'osv', id: 'RUSTSEC-2024-0001' })
  for (const line of [{ type: 'repos', repos: [{ id: 1, fullName: 'org/rust' }] }, { type: 'repo', id: 1, commit: 'a'.repeat(40), lockfiles: [] },
    { type: 'stasis', repo: 1, configs: [{ path: 'stasis.config.json', dependencies: [], advised: [{ ecosystem: 'cargo', name: 'serde', version: '1.0.100' }] }] },
    { type: 'advisories', repo: 1, path: 'stasis.config.json', advisories: [rustsec] }]) page._apply(line)
  assert.match(templateText(page.render()), /RUSTSEC-2024-0001[^]*?org\/rust\/stasis\.config\.json/u)
})

test('Stasis is split where some versions only its builds\' own steps reach and others more: Runtime\'s those reached beyond them, Build\'s those they reach; each kind by its mark', () => {
  const page = new (customElements.get('managed-admin-repo-risk'))()
  page._state = 'done'
  Object.assign(page, { _tab: 'packages', _filter: 'all' })
  // left-pad and debug as the one config reaches them, of `reasons`.
  const reached = (...reasons) => ({ ...stasisLines[3], configs: [{ path: 'stasis.config.json',
    dependencies: [{ name: 'left-pad', version: '1.3.0', reason: reasons[0] }, { name: 'debug', version: '4.4.0', reason: reasons[1] }] }] })
  for (const line of stasisLines.slice(0, 3)) page._apply(line)
  page._apply(reached({ 'bundle': 1, 'bundle:metro:build': 1 }, { bundle: 2 }))
  assert.deepEqual(toggled(page, 'Which packages'), ['*All 3', 'Stasis 2', 'Prod 2', 'Dev 1'], 'none a build step alone reaches')
  assert.match(/aria-label=Which packages>([^]*?)<\/div>/u.exec(templateText(page.render()))[1],
    /<img src="\.\/stasis\.svg" alt=""><\/span>Stasis<span[^]*?<span class="risk-icon" aria-hidden="true">[^<]*<\/span>Prod<span[^]*?<span class="risk-icon" aria-hidden="true">[^<]*<\/span>Dev<span/u)
  page._kind = 'stasis'
  page._apply(reached({ 'bundle': 1, 'bundle:metro:build': 1 }, { 'bundle:metro:build': 2 }))
  assert.deepEqual(toggled(page, 'Which packages'), ['All 3', '*Runtime 1', 'Build 2', 'Prod 2', 'Dev 1'], 'Stasis\'s picked: the first of it now')
  assert.match(/aria-label=Which packages>([^]*?)<\/div>/u.exec(templateText(page.render()))[1], /stasis\.svg" alt=""><\/span>Runtime<span[^]*?stasis\.svg" alt=""><\/span>Build<span/u, 'each by Stasis\'s mark')
  assert.deepEqual(page._rows().map(row => row.name), ['left-pad'])
  page._kind = 'stasis-build'
  assert.deepEqual(page._rows().map(row => row.name).toSorted(), ['debug', 'left-pad'], 'those reached beyond build steps too')
  page._apply({ type: 'advisories', repo: 1, path: 'package-lock.json', advisories: [advisoryOf('left-pad', ['1.3.0']), advisoryOf('debug', ['4.4.0'])] })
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
  const scanned = own => {
    const page = new (customElements.get('managed-admin-repo-risk'))()
    Object.assign(page, { _state: 'done', _tab: 'advisories', _kind: 'stasis', _filter: 'all' })
    const others = [2, 3].flatMap(repo => [...lockfileOf(repo, 'package-lock.json', [locked('left-pad', '1.3.0')]),
      { type: 'advisories', repo, path: 'package-lock.json', advisories: [advisoryOf('left-pad', ['1.3.0'])] }])
    for (const line of [{ type: 'repos', repos: ['one', 'two', 'three'].map((name, at) => ({ id: at + 1, fullName: `org/${name}` })) },
      ...lockfileOf(1, 'package-lock.json', [locked('left-pad', own)]), advised('package-lock.json', 'audit-failed'), ...others,
      { type: 'stasis', repo: 1, configs: [{ path: 'stasis.config.json', lockfiles: ['package-lock.json', 'tools/package-lock.json'], dependencies: [{ name: 'left-pad', version: '1.3.0' }] }] },
    ]) page._apply(line)
    return page
  }
  const usedIn = page => page._advisoryRows().map(row => [row.name, [...row.usedIn]])
  let page = scanned('1.3.0')
  assert.deepEqual(usedIn(page), [['left-pad', ['org/one/package-lock.json']]], 'the one of its lockfiles locking it')
  page._kind = 'all'
  assert.deepEqual(usedIn(page), [['left-pad', ['org/two/package-lock.json', 'org/three/package-lock.json']]], 'as npm tells it')
  page = scanned('1.2.0')
  assert.deepEqual(usedIn(page), [['left-pad', ['org/one/package-lock.json', 'org/one/tools/package-lock.json']]], 'as its build, the last made, installed it')
  page._tab = 'packages'
  const row = templateText(page.render()).split('<tr').find(each => each.includes('>left-pad<') && each.includes('1.3.0'))
  assert.deepEqual([...row.matchAll(/class="risk-clip risk-used-in" data-tooltip=([^\s]+)/gu)].map(([, at]) => at), ['org/one/package-lock.json', 'org/one/tools/package-lock.json'],
    'a package alike')
})

test('the kind picked of advisories or packages is kept for the other, but where it has none such: Actions\' packages, or Stasis\'s where none is told; each tab\'s own till one is picked', () => {
  const page = new (customElements.get('managed-admin-repo-risk'))()
  page._state = 'done'
  for (const line of [{ type: 'repos', repos: [{ id: 1, fullName: 'org/one' }] }, { type: 'repo', id: 1, commit: 'a'.repeat(40), lockfiles: [{ path: 'package-lock.json', format: 'npm' }] },
    { type: 'lockfile', repo: 1, path: 'package-lock.json', format: 'npm', packages: [{ name: 'debug', version: '4.4.0', source: 'registry' }] }]) page._apply(line)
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
  const page = new (customElements.get('managed-admin-repo-risk'))()
  Object.assign(page, { _state: 'done', _filesOpen: true, _files: 'stasis' })
  const reached = { dependencies: [{ name: 'left-pad', version: '1.3.0' }], advised: [{ ecosystem: 'cargo', name: 'serde', version: '1.0.100' }, { ecosystem: 'cargo', name: 'paste', version: '1.0.15' }] }
  for (const line of [{ type: 'repos', repos: [{ id: 1, fullName: 'org/one' }] }, { type: 'repo', id: 1, commit: 'a'.repeat(40), lockfiles: [] },
    { type: 'stasis', repo: 1, configs: [{ path: 'stasis.config.json', ...reached }, { path: 'b/stasis.config.json', pending: true, lastBuilt: 'b'.repeat(40), ...reached }] }]) page._apply(line)
  const shown = filesShown(page)
  assert.match(shown, />stasis\.config\.json<\/a><span class="risk-lockfile-meta">3 packages</u)
  assert.match(shown, />b\/stasis\.config\.json<\/a><span class="risk-lockfile-meta">[^]*?>3 packages as at b{7}</u)
})

test('a scan\'s stasis.config.json files are on a tab of their own before its lockfiles\', where there are some, a failed build counted with what couldn\'t be read; Stasis\'s builds in its progress', () => {
  const page = new (customElements.get('managed-admin-repo-risk'))()
  page._state = 'done'
  page._filesOpen = true
  for (const line of [...stasisLines.slice(0, 3), { type: 'repos', repos: [{ id: 1, fullName: 'org/one' }, { id: 2, fullName: 'org/two' }] },
    { type: 'repo', id: 2, commit: 'b'.repeat(40), lockfiles: [] }, { type: 'workflows', repo: 1, paths: [] }]) page._apply(line)
  const tabs = () => [.../aria-label=Files>([^]*?)<\/div>/u.exec(filesShown(page))?.[1].matchAll(/role="tab"\s+aria-selected=(\w+)[^]*?\)>(\w+)/gu) ?? []]
    .map(([, selected, label]) => `${selected === 'true' ? '*' : ''}${label}`)
  assert.deepEqual(tabs(), ['*Lockfiles', 'Workflows'], 'none of Stasis before it is told of')
  page._apply({ ...stasisLines[3], configs: [...stasisLines[3].configs, { path: 'tools/stasis.config.json', error: 'stasis-failed', detail: 'commit-not-own' }] })
  assert.deepEqual(tabs(), ['Stasis', '*Lockfiles', 'Workflows'])
  assert.match(filesShown(page), /aria-label="Stasis, lockfiles and workflows"|aria-label=Stasis, lockfiles and workflows>/u)
  assert.doesNotMatch(filesShown(page), /stasis\.config\.json/u, 'not among the lockfiles')
  page._files = 'stasis'
  const shown = filesShown(page)
  assert.match(shown, />Stasis<span class="n">3<\/span>/u, 'counted')
  assert.deepEqual([...shown.matchAll(/class="risk-repo-name[^>]*><span class="risk-icon"[^]*?<\/span>([^<]+)</gu)].map(([, name]) => name), ['org/one'], 'the repositories with some alone')
  assert.match(shown, new RegExp(`href=https://github.com/org/one/blob/${'a'.repeat(40)}/stasis\\.config\\.json[^>]*>stasis\\.config\\.json</a><span class="risk-lockfile-meta">2 packages`, 'u'))
  assert.match(shown, />apps\/web\/stasis\.config\.json<\/a><span class="risk-lockfile-meta"><span class="risk-pending">Building…<\/span>/u)
  assert.match(shown, />tools\/stasis\.config\.json<\/a><span class="risk-lockfile-meta"><span class="risk-error" data-tooltip=commit-not-own>Stasis build failed/u)
  assert.match(shown, /aria-label=Show repositories>[^]*?>Couldn’t be read<span class="n">1/u)
  assert.match(filesToggle(page), /aria-label=Progress details, 1 file couldn’t be read/u)
  Object.assign(page, { _tab: 'packages', _kind: 'stasis' })
  assert.match(/<p class="risk-stasis" role="status">([^]*?)<\/p>/u.exec(templateText(page.render()))[1],
    /building 1 project\.[^]*?aria-valuenow=2>[^]*?2\/3<\/span>[^]*?<span class="risk-dependabot-failed" data-tooltip=Stasis builds failed\nStasis build failed \(commit-not-own\): org\/one\/tools\/stasis\.config\.json\s+\.tooltipContent=<div class="risk-failed-tip">[^]*?<div class="risk-failed-why">Stasis build failed<span class="risk-failed-detail"> commit-not-own<\/span><\/div>\s*<ul class="risk-failed-list"><li class="risk-place">[^]*?<span>org\/one\/<code>tools\/stasis\.config\.json<\/code><\/span><\/li><\/ul>[^]*?<\/div>>1 build failed<\/span>/u,
    'a failed one made, which and why in its tooltip')
  page._files = 'lockfiles'
  assert.doesNotMatch(filesShown(page), /aria-label=Show repositories/u, 'its lockfiles all read')
  const stasis = page._metrics().find(metric => metric.label === 'Stasis')
  assert.deepEqual([stasis.value, stasis.of, stasis.note], [1, 3, ['1 build still to be made, asked for again every 30 seconds while this page shows them.', '1 build failed.']])
  // Its configs couldn't be listed: told so in their place.
  page._files = 'stasis'
  page._apply({ type: 'stasis', repo: 1, error: 'github-rate-limited' })
  assert.match(filesShown(page), /<span class="mono">stasis\.config\.json<\/span><span class="risk-lockfile-meta"><span class="risk-error"[^>]*>GitHub rate limit reached/u)
  assert.equal(page._metrics().find(metric => metric.label === 'Stasis').of, 0)
})

test('builds still to be made are asked for again, as at the commit read, what the server tells applied where that commit is still the one told', async t => {
  const asked = []
  let answer = { configs: [{ path: 'apps/web/stasis.config.json', dependencies: [{ name: 'chalk', version: '5.6.1' }] }] }
  t.mock.method(globalThis, 'fetch', url => { asked.push(String(url)); return Promise.resolve(Response.json(answer)) })
  const page = new (customElements.get('managed-admin-repo-risk'))()
  page._state = 'done'
  for (const line of stasisLines) page._apply(line)
  assert.equal(page._asking, null, 'none asked for again while the page isn\'t shown')
  page._asking = { timer: null, controller: new AbortController() }
  await page._pollStasis()
  assert.deepEqual(asked.map(url => new URL(url, 'https://triage.test').search), [`?repoId=1&commit=${'a'.repeat(40)}&path=apps%2Fweb%2Fstasis.config.json`], 'those still to be built alone')
  assert.deepEqual([...page._stasisReach().kinds.stasis.at].map(([usedIn, versions]) => [usedIn, [...versions].toSorted()]),
    [['org/one/package-lock.json', ['chalk@5.6.1', 'debug@4.4.0', 'left-pad@1.3.0']]], 'each of the lockfile nearest above its config')
  assert.equal(page._asking, null, 'none left to ask for')
  // Its default branch moved on meanwhile: what the server tells of the old commit is left.
  page._apply({ ...stasisLines[3], configs: [{ path: 'apps/web/stasis.config.json', pending: true }] })
  page._asking = { timer: null, controller: new AbortController() }
  const polling = page._pollStasis()
  page._apply({ type: 'repo', id: 1, commit: 'b'.repeat(40), lockfiles: [{ path: 'package-lock.json', format: 'npm' }] })
  await polling
  assert.equal(page._repos.get(1).stasis, null, 'forgotten with the commit it was read at')
  // A failure to ask leaves them to the next time.
  page._apply({ ...stasisLines[3], configs: [{ path: 'apps/web/stasis.config.json', pending: true }] })
  answer = null
  t.mock.method(globalThis, 'fetch', () => Promise.resolve(Response.json({ error: 'github-unreachable' }, { status: 502 })))
  page._asking = { timer: null, controller: new AbortController() }
  await page._pollStasis()
  assert.equal(page._repos.get(1).stasis.configs.get('apps/web/stasis.config.json').pending, true)
})

test('Stasis\'s rows and Prod\'s tell the lockfiles of their kind alone: beside (or else above) the config that builds it, and needing it beyond devDependencies', () => {
  const page = new (customElements.get('managed-admin-repo-risk'))()
  Object.assign(page, { _state: 'done', _filter: 'all', _tab: 'packages' })
  // Each Used in list drawn, as though opened.
  page._folds.opened.has = () => true
  const ms = (dev = false) => [{ name: 'ms', version: '2.0.0', source: 'registry', ...dev && { dev } }]
  for (const line of [
    { type: 'repos', repos: [{ id: 1, fullName: 'org/one' }, { id: 2, fullName: 'org/two' }] },
    // org/one builds apps/web, which has a lockfile of its own, and tools, which has none; org/two builds nothing.
    { type: 'repo', id: 1, commit: 'a'.repeat(40), lockfiles: ['package-lock.json', 'apps/web/package-lock.json', 'docs/package-lock.json'].map(path => ({ path, format: 'npm' })) },
    ...['package-lock.json', 'apps/web/package-lock.json'].map(path => ({ type: 'lockfile', repo: 1, path, format: 'npm', packages: ms() })),
    { type: 'lockfile', repo: 1, path: 'docs/package-lock.json', format: 'npm', packages: ms(true) },
    { type: 'repo', id: 2, commit: 'b'.repeat(40), lockfiles: [{ path: 'package-lock.json', format: 'npm' }] },
    { type: 'lockfile', repo: 2, path: 'package-lock.json', format: 'npm', packages: ms() },
    ...[1, 2].map(repo => ({ type: 'advisories', repo, path: 'package-lock.json', advisories: [advisoryOf('ms', ['2.0.0'])] })),
    { type: 'stasis', repo: 1, configs: [{ path: 'apps/web/stasis.config.json', dependencies: [{ name: 'ms', version: '2.0.0' }] }] },
  ]) page._apply(line)
  const usedIn = () => [...new Set(templateText(page.render()).match(/aria-label=What depends on ms in [^\s]+/gu))].map(label => label.slice('aria-label=What depends on ms in '.length))
  page._kind = 'stasis'
  assert.deepEqual(usedIn(), ['org/one/apps/web/package-lock.json'], 'the lockfile beside its config, not another repository\'s')
  page._apply({ type: 'stasis', repo: 1, configs: [{ path: 'tools/stasis.config.json', dependencies: [{ name: 'ms', version: '2.0.0' }] }] })
  assert.deepEqual(usedIn(), ['org/one/package-lock.json'], 'else the one nearest above it')
  page._kind = 'production'
  assert.deepEqual(usedIn().toSorted(), ['org/one/apps/web/package-lock.json', 'org/one/package-lock.json', 'org/two/package-lock.json'],
    'not docs/, where only devDependencies need it')
  Object.assign(page, { _tab: 'advisories', _kind: 'stasis' })
  assert.deepEqual(page._advisoryRows().map(row => [...row.usedIn]), [['org/one/package-lock.json']], 'an advisory\'s alike')
  // One naming its lockfiles: those, though another is beside it.
  page._apply({ type: 'stasis', repo: 1, configs: [{ path: 'apps/web/stasis.config.json', lockfiles: ['package-lock.json'], dependencies: [{ name: 'ms', version: '2.0.0' }] }] })
  assert.deepEqual(page._advisoryRows().map(row => [...row.usedIn]), [['org/one/package-lock.json']], 'the lockfile it names')
  // Told of a lockfile locking none of it: Stasis's all the same, where it builds from, never another repository's.
  page._apply({ type: 'stasis', repo: 1, configs: [{ path: 'apps/web/stasis.config.json', lockfiles: ['nope/package-lock.json'], dependencies: [{ name: 'ms', version: '2.0.0' }] }] })
  assert.deepEqual(page._advisoryRows().map(row => [row.id, [...row.versions], [...row.usedIn]]), [['GHSA-ms', ['2.0.0'], ['org/one/nope/package-lock.json']]])
  Object.assign(page, { _tab: 'packages', _kind: 'stasis' })
  assert.deepEqual(usedIn(), [], 'a package alike')
  assert.match(templateText(page.render()), /data-tooltip=org\/one\/nope\/package-lock\.json/u)
  // Runtime's and Build's each by its own configs': ms at run time in org/one, by a build step alone in org/two.
  page._apply({ type: 'stasis', repo: 1, configs: [{ path: 'stasis.config.json', dependencies: [{ name: 'ms', version: '2.0.0', reason: { bundle: 1 } }] }] })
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

test('a repository\'s Risk tab scans it alone, as it shows: neither Manage\'s navigation nor a scope to choose, nor teams read; saying so where it may not', async t => {
  const asked = [], read = []
  let status = 200
  t.mock.method(globalThis, 'fetch', url => {
    const catalog = noReports(url, read)
    if (catalog) return catalog
    asked.push(new URL(String(url), 'https://triage.test'))
    if (status !== 200) return Promise.resolve(Response.json({ error: 'forbidden' }, { status }))
    return Promise.resolve(new Response([{ type: 'repos', repos: [{ id: 7, fullName: 'org/one' }] }, { type: 'done' }].map(line => JSON.stringify(line)).join('\n') + '\n',
      { headers: { 'content-type': 'application/x-ndjson' } }))
  })
  const page = new (customElements.get('managed-admin-repo-risk'))()
  page.repo = 7
  told(page, 'repo', 'selection')
  assert.deepEqual([page._scope, page._target, page._state], ['repo', '7', 'idle'], 'its route\'s selection, none, ignored')
  const shown = templateText(page.render())
  assert.match(shown, /^<div class=wrap is-embedded>\s*<div class="risk-progress-line">/u, 'no navigation, nor a heading of its own')
  assert.doesNotMatch(shown, /risk-scope-bar|What to scan|Which team/u)
  let connected = true
  Object.defineProperty(page, 'isConnected', { get: () => connected })
  t.after(() => { connected = false; page._stopAsking() })
  page.updated(new Map())
  await Promise.resolve()
  while (page._state === 'running') await new Promise(resolve => { setTimeout(resolve, 1) })
  assert.equal(page._state, 'done')
  assert.deepEqual(asked.map(url => [url.pathname, url.searchParams.get('repo'), url.searchParams.has('team')]), [['/api/admin/repositories/risk', '7', false]], 'its own, its teams never read')
  assert.equal(read.length, 1, 'the reports of what it lists read once')
  // Another repository: scanned afresh; one it may not scan, said so.
  status = 403
  page.repo = 8
  told(page, 'repo')
  assert.deepEqual([page._scope, page._target, page._state], ['repo', '8', 'idle'])
  await page.start()
  assert.equal(page._error, 'Only admins can scan a repository’s risk.')
  connected = false
})

test('a team\'s Risk tab scans its team alone, as it shows: neither Manage\'s navigation nor a scope to choose, nor teams read; another team stops the scan and scans afresh', async t => {
  const asked = [], read = []
  t.mock.method(globalThis, 'fetch', url => {
    const catalog = noReports(url, read)
    if (catalog) return catalog
    asked.push(new URL(String(url), 'https://triage.test'))
    if (!String(url).includes('/api/admin/repositories/risk?')) return Promise.resolve(Response.json(stasisLines[3]))
    return Promise.resolve(new Response([...stasisLines, { type: 'done' }].map(line => JSON.stringify(line)).join('\n') + '\n', { headers: { 'content-type': 'application/x-ndjson' } }))
  })
  const page = new (customElements.get('managed-admin-repo-risk'))()
  page.team = 't1'
  told(page, 'team', 'selection')
  assert.deepEqual([page._scope, page._target, page._state], ['team', 't1', 'idle'], 'its route\'s selection, none, ignored')
  const heard = []
  page.renderRoot = { addEventListener: type => heard.push(type) }
  page.firstUpdated()
  assert.ok(heard.includes('mouseover'), 'its tooltips wired')
  const shown = templateText(page.render())
  assert.match(shown, /^<div class=wrap is-embedded>\s*<div class="risk-progress-line">/u, 'no navigation, nor a heading of its own, nor a line saying what the page is')
  assert.doesNotMatch(shown, /risk-scope-bar|What to scan|Which team/u)
  // Not till it shows; then once, as it does.
  page.updated(new Map())
  await Promise.resolve()
  assert.equal(asked.length, 0)
  let connected = true
  Object.defineProperty(page, 'isConnected', { get: () => connected })
  t.after(() => { connected = false; page._stopAsking() })
  page.updated(new Map())
  page.updated(new Map())
  await Promise.resolve()
  assert.equal(page._state, 'running')
  while (page._state === 'running') await new Promise(resolve => { setTimeout(resolve, 1) })
  // No builds asked for again in the background, as a shown page asks.
  connected = false
  page._stopAsking()
  assert.equal(page._state, 'done')
  assert.deepEqual(asked.map(url => [url.pathname, url.searchParams.get('team'), url.searchParams.has('repo')]), [['/api/admin/repositories/risk', 't1', false]], 'its team\'s, its teams never read')
  assert.equal(read.length, 1, 'the reports of its repositories read once')
  page.updated(new Map())
  await Promise.resolve()
  assert.equal(asked.length, 1, 'not again once done')
  // Builds still to be made asked for as of its team, as the server holds a manager's to it.
  page._asking = { timer: null, controller: new AbortController() }
  await page._pollStasis()
  assert.equal(asked[1].pathname, '/api/admin/repositories/risk/stasis')
  assert.equal(asked[1].searchParams.get('team'), 't1')
  // Another team: what was found of the first forgotten, its scan stopped.
  const scan = page._scan = new AbortController()
  page._state = 'running'
  page.team = 't2'
  told(page, 'team')
  assert.deepEqual([scan.signal.aborted, page._target, page._state, page._repos.size], [true, 't2', 'idle', 0])
})

test('a team\'s Risk tab says why its scan is refused as its own, with no scope to choose again', async t => {
  t.mock.method(globalThis, 'fetch', () => Promise.resolve(Response.json({ error: 'forbidden' }, { status: 403 })))
  const page = new (customElements.get('managed-admin-repo-risk'))()
  page.team = 't1'
  told(page, 'team')
  await page.start()
  assert.deepEqual([page._state, page._error], ['stopped', 'Only the team’s managers and admins can scan its risk.'])
  t.mock.method(globalThis, 'fetch', () => Promise.resolve(Response.json({ error: 'no-repository' }, { status: 404 })))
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
  const page = new (customElements.get('managed-admin-repo-risk'))()
  page._state = 'done'
  const advisory = { ecosystem: 'npm', source: 'registry', name: 'lodash', title: 'Command Injection in lodash', severity: 'high', url: 'https://github.com/advisories/GHSA-35jh-r3h4-6jhm',
    range: '<4.17.21', versions: ['4.17.20'], cwe: [], malware: false }
  for (const line of [
    { type: 'repos', repos: [{ id: 1, fullName: 'org/one' }] },
    { type: 'repo', id: 1, commit: 'a'.repeat(40), lockfiles: [{ path: 'package-lock.json', format: 'npm' }] },
    { type: 'lockfile', repo: 1, path: 'package-lock.json', format: 'npm', packages: [{ name: 'lodash', version: '4.17.20', source: 'registry' }] },
    { type: 'advisories', repo: 1, path: 'package-lock.json', advisories: [{ ...advisory, id: 'GHSA-35jh-r3h4-6jhm', aliases: ['CVE-2021-23337', 'CVE-2020-8203'] },
      { ...advisory, id: 'GHSA-mal1-mal2-mal3', title: 'Malware in lodash', aliases: ['CVE-2025-0001'], cwe: ['CWE-506'], malware: true }] },
  ]) page._apply(line)
  Object.assign(page, { _tab: 'advisories', _kind: 'all', _filter: 'all' })
  const text = templateText(page.render())
  const lines = /<span class="risk-advisory-ids">([^]*?<\/a>)<\/span><\/td>/u.exec(text)[1].split(/(?<=<\/a>)/u)
  assert.deepEqual(lines.map(line => /href=(\S+)/u.exec(line)[1]), ['https://github.com/advisories/GHSA-35jh-r3h4-6jhm', 'https://github.com/advisories/GHSA-35jh-r3h4-6jhm'], 'a line each, its one GHSA\'s page')
  assert.match(lines[0], /data-tooltip=CVE-2021-23337 · High\nCommand Injection in lodash\nAffected: <4\.17\.21\nVersions: 4\.17\.20\nAlso: GHSA-35jh-r3h4-6jhm, CVE-2020-8203\nSource: npm registry\s[^]*>CVE-2021-23337<svg/u)
  assert.match(lines[1], /data-tooltip=CVE-2020-8203 · High\n[^]*\nAlso: GHSA-35jh-r3h4-6jhm, CVE-2021-23337\n[^]*>CVE-2020-8203<svg/u, 'each its own tooltip')
  assert.match(lines[1], /<span class="advisory-tip-label">Also<\/span><div><div class="advisory-tip-line">GHSA-35jh-r3h4-6jhm<\/div><div class="advisory-tip-line">CVE-2021-23337<\/div><\/div>/u,
    'its other ids a line each')
  assert.doesNotMatch(text, />GHSA-35jh-r3h4-6jhm<svg/u, 'its GHSA in its tooltip alone')
  assert.deepEqual([...malwareOf(page._packages.get([...page._packages.keys()][0]))], ['CVE-2025-0001'], 'malware named alike')
  page._apply({ type: 'advisories', repo: 1, path: 'package-lock.json', advisories: [{ ...advisory, id: 'GHSA-mal1-mal2-mal3', title: 'Malware in lodash',
    aliases: ['CVE-2025-0001', 'CVE-2025-0002'], cwe: ['CWE-506'], malware: true }] })
  assert.deepEqual([...malwareOf(page._packages.get([...page._packages.keys()][0]))], ['CVE-2025-0001', 'CVE-2025-0002'], 'a line each')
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
    const page = new (customElements.get('managed-admin-repo-risk'))()
    page.team = team
    told(page, 'team')
    const line = () => /<div class="risk-progress-line">[^]*?<div class="risk-progress" role="status">/u.test(templateText(page.render()))
    assert.ok(line(), `${team}: idle`)
    assert.match(templateText(page.render()), /<p class="risk-progress-idle">Not scanned yet\./u)
    page._state = 'running'
    assert.ok(line(), `${team}: scanning, before a repository is read`)
    assert.equal(filesToggle(page), null, 'no arrow yet, its line as tall all the same (repository-risk.css)')
    page._apply(filesRead[0])
    assert.ok(line() && filesToggle(page), `${team}: the arrow ending the same line`)
  }
  const manage = new (customElements.get('managed-admin-repo-risk'))()
  assert.match(templateText(manage.render()), /Not scanned yet\.[^]*?<\/p><\/div><div class="risk-scan"><button type="button" class=risk-scan-action is-start \?disabled=false[^]*?>Start scan<\/button><\/div><\/div>/u,
    'idle, what starts a scan at the line\'s end, the accent\'s, no state told')
  manage._state = 'done'
  manage._apply(filesRead[0])
  assert.match(templateText(manage.render()), /<div class="risk-scan"><span class="risk-state" role="status" data-state=done>Done<\/span><button type="button" class=risk-scan-action \?disabled=false[^]*?>Scan again<\/button><\/div><button type="button" class="risk-files-toggle"/u,
    'done, its state and what scans again by the arrow')
})

test('a repository GitHub has archived is left out, what an earlier part told of it forgotten, and kept out as later parts list it again; how many said', () => {
  const page = new (customElements.get('managed-admin-repo-risk'))()
  Object.assign(page, { _state: 'running', _filter: 'all', _tab: 'packages' })
  const repos = { type: 'repos', repos: [{ id: 1, fullName: 'org/one' }, { id: 2, fullName: 'org/old' }] }
  for (const line of [repos,
    { type: 'repo', id: 2, commit: 'b'.repeat(40), lockfiles: [{ path: 'package-lock.json', format: 'npm' }] },
    { type: 'lockfile', repo: 2, path: 'package-lock.json', format: 'npm', packages: [{ name: 'ms', version: '2.0.0', source: 'registry' }] },
    { type: 'repo', id: 1, commit: 'a'.repeat(40), lockfiles: [{ path: 'package-lock.json', format: 'npm' }] },
    { type: 'lockfile', repo: 1, path: 'package-lock.json', format: 'npm', packages: [{ name: 'debug', version: '4.4.0', source: 'registry' }] },
  ]) page._apply(line)
  page._apply({ type: 'repo', id: 2, archived: true })
  assert.deepEqual([...page._repos.keys()], [1])
  assert.deepEqual([...page._packages.values()].map(row => row.name), ['debug'], 'what it told before forgotten')
  const repositories = () => page._metrics().find(metric => metric.label === 'Repositories')
  assert.deepEqual([repositories().value, repositories().of, repositories().note], [1, 1, ['1 archived repository left out.']])
  page._apply(repos)
  assert.deepEqual([...page._repos.keys()], [1], 'not listed again by a later part')
  assert.doesNotMatch(filesShown(Object.assign(page, { _filesOpen: true })) ?? '', /org\/old/u, 'nor among the files read')
  page._apply({ type: 'repos', repos: [{ id: 1, fullName: 'org/one' }] })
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
  const page = new (customElements.get('managed-admin-repo-risk'))()
  Object.assign(page, { _state: 'running', _tab: 'packages', _filter: 'all', _filesOpen: true, _files: 'stasis', _kind: 'stasis' })
  for (const line of [{ type: 'repos', repos: [{ id: 1, fullName: 'org/one' }] }, { type: 'repo', id: 1, commit: 'a'.repeat(40), lockfiles: [{ path: 'package-lock.json', format: 'npm' }] },
    { type: 'lockfile', repo: 1, path: 'package-lock.json', format: 'npm', packages: [{ name: 'ms', version: '2.1.3', source: 'registry' }, { name: 'debug', version: '4.4.0', source: 'registry' }] },
    { type: 'stasis', repo: 1, configs: [{ path: 'stasis.config.json', pending: true, dependencies: [{ name: 'ms', version: '2.1.3' }], lastBuilt: 'b'.repeat(40) }] }]) page._apply(line)
  page._stopAsking()
  assert.deepEqual(page._rows().map(row => row.name), ['ms'], 'its versions Stasis\'s meanwhile')
  assert.deepEqual(page._stasisCounts(), { total: 1, built: 0, pending: 1, meanwhile: 1, failed: 0 }, 'still building, shown as last built meanwhile')
  const text = templateText(page.render())
  assert.match(text, /<span class="risk-pending">Building…<\/span> · <span data-tooltip=As built at b{40}, the last made on its branch, till this commit’s is>1 package as at bbbbbbb<\/span>/u)
  assert.match(text, /Stasis is still building 1 project; the last builds made of them are shown meanwhile\./u)
})

