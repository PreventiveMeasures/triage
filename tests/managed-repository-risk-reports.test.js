import './_polyfills.js'
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { setImmediate } from 'node:timers/promises'
import { dosOnlyOf, fetchRiskReports, lockfilesAt, proofsByPlace, proofsOf, readFindingTriage, reportProofs } from '../ui/managed/repository-risk-reports.js'
import { managedReportRows } from '../client/managed/workspace.js'
import { findingTip } from '../ui/managed/repository-risk-finding.js'
import { templateText } from './_lit.js'
import { LOCK, advisoriesLine, advisoryOf, dependabotLine, drawn, locked, lockfileLine, oneLockfile, repoLine, reposLine, riskPage, rowOf, stasisLine } from './_managed-repository-risk-ui.js'

// A repository as the page keeps one, of lockfiles at `paths`.
const repoOf = (id, fullName, paths, configs = []) => ({ id, fullName, lockfiles: new Map(paths.map(path => [path, { path }])),
  stasis: { configs: new Map(configs.map(config => [config.path, { lockfiles: null, ...config }])) } })

test('a directory installs from the lockfiles a stasis.config.json there names, else the nearest at or above it, else those under it', () => {
  const repo = repoOf(1, 'org/one', ['package-lock.json', 'apps/web/package-lock.json', 'tools/cli/yarn.lock'],
    [{ path: 'apps/api/stasis.config.json', lockfiles: ['apps/web/package-lock.json'] }, { path: 'apps/web/stasis.config.json' }])
  assert.deepEqual(lockfilesAt(repo, ''), ['org/one/package-lock.json'])
  assert.deepEqual(lockfilesAt(repo, 'apps/web'), ['org/one/apps/web/package-lock.json'], 'its own, a config naming none aside')
  assert.deepEqual(lockfilesAt(repo, 'apps/web/src'), ['org/one/apps/web/package-lock.json'], 'the nearest above')
  assert.deepEqual(lockfilesAt(repo, 'apps/webby'), ['org/one/package-lock.json'], 'no directory by a name it begins')
  assert.deepEqual(lockfilesAt(repo, 'apps/api'), ['org/one/apps/web/package-lock.json'], 'its config\'s')
  assert.deepEqual(lockfilesAt(repoOf(2, 'org/two', ['web/package-lock.json', 'api/pnpm-lock.yaml']), ''), ['org/two/web/package-lock.json', 'org/two/api/pnpm-lock.yaml'], 'none above: those under it')
  assert.deepEqual(lockfilesAt(repoOf(2, 'org/two', ['web/package-lock.json']), 'docs'), [], 'none at all')
})

// The example a deepview dependencies report gives: a finding on an
// advisory, rows telling whether each is reached, one by a finding.
const finding = (id, more = {}) => ({ id, file: 'node_modules/qs/lib/parse.js', title: `Finding ${id}`, severity: 'high', package: { npm: { name: 'qs', version: '6.5.2' } }, ...more })
const ONE = { github: 'org/one', directory: '' }
const report = (id, uploadedAt, data, repo = ONE) => ({ id, filename: `${id}.json`, uploadedAt, repo, data: { type: 'dependencies', repo, ...data } })
// `page` once it read `reports`.
function readReports(page, ...reports) {
  page._reports = { key: '1', controller: new AbortController(), error: null, proofs: reportProofs(reports) }
  page._changed()
}
// A report as the catalog lists it.
const listed = (id, more = {}) => ({ id, filename: `${id}.json`, repoId: 1, visible: true, byteSize: 1, uploadedAt: 1, ...more })
// The server telling `catalog` of its reports, and of those asked for by id the `data` of each; its triage as `triageOf` tells a report's.
const reportsServed = (t, catalog, data, triageOf = () => ({})) => {
  const asked = []
  t.mock.method(globalThis, 'fetch', (url, init) => {
    const [, triaged] = /^\/api\/reports\/(\w+)\/triage$/u.exec(String(url)) ?? []
    if (triaged) return Promise.resolve(Response.json({ entries: triageOf(triaged) }))
    if (String(url) === '/api/admin/reports') return Promise.resolve(Response.json({ reports: catalog }))
    asked.push(JSON.parse(init.body).ids)
    return Promise.resolve(Response.json({ reports: asked.at(-1).map(id => ({ id, data, repo: ONE })) }))
  })
  return asked
}
const row = (advisory, more = {}) => ({ advisory, reachable: true, triggerable: true, significant: true, verdict: 'reached', ...more })
const QS = { ecosystem: 'npm', name: 'qs', source: 'osv', id: 'GHSA-6rw7-vpxm-498p' }
const LODASH = { ecosystem: 'npm', name: 'lodash', id: 'GHSA-35jh-r3h4-6jhm' }
const DEBUG = { ecosystem: 'npm', name: 'debug', id: 'GHSA-gxpj-cx7g-858c' }
const advisoryRow = (id, name, more = {}) => ({ id, name, aliases: [], ...more })

test('a finding on an advisory, or one a dependencies row names, proves it reached where the report is; a row\'s verdict may prove it isn\'t, the latest report\'s deciding', () => {
  const repos = [repoOf(1, 'org/one', ['package-lock.json', 'web/package-lock.json']), repoOf(2, 'Org/Two', ['web/package-lock.json'])]
  const reports = [
    report('first', 1, { findings: [finding('on-qs', { advisory: { ghsa: 'ghsa-6RW7-vpxm-498p', package: 'qs' } }), finding('named', { file: 'src/app.js', package: undefined }),
      finding('cargo', { advisory: { ecosystem: 'cargo', name: 'qs', id: 'GHSA-6rw7-vpxm-498p' } })],
    dependencies: [row({ ecosystem: 'npm', name: 'minimist', id: 'GHSA-xvch-5gv4-984h' }, { finding: 'named' }),
      row({ ecosystem: 'npm', name: 'lodash', id: 'CVE-2021-23337' }, { reachable: false, verdict: 'nothing imports it' }),
      row(LODASH, { reachable: false, repo: { github: 'org/two', directory: 'web' } }), row(DEBUG, { significant: false, repo: { github: 'debug-js/debug' } }),
      row({ ecosystem: 'npm', name: 'ms', id: 'GHSA-ms' }, { triggerable: false, repo: { github: 'org/gone' } })] }),
    // Later: lodash's reached after all at the root, and qs's said unreachable where a finding proves it reached.
    report('second', 2, { findings: [], dependencies: [row({ ecosystem: 'npm', name: 'lodash', id: 'CVE-2021-23337' }),
      row(QS, { reachable: false })] }),
  ]
  const index = proofsByPlace(reportProofs(reports), repos)
  const at = (advisory, usedIn, verdicts = true) => {
    const told = proofsOf(index, advisory, verdicts)?.(usedIn) ?? null
    return told && { findings: told.findings.map(proof => `${proof.report.id}:${proof.finding.id}`), verdict: told.verdict && `${told.verdict.report.id}:${told.verdict.proven}` }
  }
  const qs = advisoryRow('GHSA-6rw7-vpxm-498p', 'qs')
  assert.deepEqual(at(qs, 'org/one/package-lock.json'), { findings: ['first:on-qs'], verdict: null }, 'by its GHSA in any case; a later verdict overruled; another ecosystem\'s none')
  assert.equal(at(qs, 'org/one/web/package-lock.json'), null, 'the report\'s directory\'s lockfile alone')
  assert.equal(at(advisoryRow('GHSA-6rw7-vpxm-498p', 'other'), 'org/one/package-lock.json'), null, 'nor of another package')
  assert.deepEqual(at(advisoryRow('GHSA-xvch-5gv4-984h', 'minimist'), 'org/one/package-lock.json'), { findings: ['first:named'], verdict: null }, 'a row\'s finding, on no advisory of its own')
  const lodash = advisoryRow('GHSA-35jh-r3h4-6jhm', 'lodash', { aliases: ['CVE-2021-23337'] })
  assert.equal(at(lodash, 'org/one/package-lock.json'), null, 'by an alias; the latest report tells it reached')
  assert.deepEqual(at(lodash, 'Org/Two/web/package-lock.json'), { findings: [], verdict: 'first:unreachable' }, 'where its own repo stamp says, its owner cased otherwise')
  assert.equal(at(lodash, 'Org/Two/web/package-lock.json', false), null, 'verdicts only where asked for')
  assert.deepEqual(at(advisoryRow('GHSA-gxpj-cx7g-858c', 'debug'), 'org/one/package-lock.json'), { findings: [], verdict: 'first:insignificant' },
    'a stamp naming the advised package\'s own repository ignored')
  assert.equal(at(advisoryRow('GHSA-ms', 'ms'), 'org/one/package-lock.json'), null, 'one on a repository not scanned is nowhere')
  // Earlier and later reversed: the later verdict holds.
  const reversed = proofsByPlace(reportProofs([{ ...reports[1], uploadedAt: 0 }, reports[0]]), repos)
  assert.equal(proofsOf(reversed, lodash, true)('org/one/package-lock.json').verdict.proven, 'unreachable')
})

test('a dependencies row on another ecosystem\'s advisory tells of it at the stasis.config.json of its report\'s directory, of that ecosystem\'s package alone', () => {
  const repos = [repoOf(1, 'org/one', ['a/b/package-lock.json'], [{ path: 'a/b/stasis.config.json' }, { path: 'stasis.config.json' }])]
  const index = proofsByPlace(reportProofs([report('deps', 1, { findings: [], dependencies: [row({ ecosystem: 'cargo', name: 'paste', id: 'RUSTSEC-2024-0436' }, { significant: false }),
    row({ ecosystem: 'github', name: 'Actions/Checkout', id: 'GHSA-gh' }, { reachable: false })] }, { github: 'org/one', directory: 'a/b' }),
  report('root', 2, { findings: [], dependencies: [row({ ecosystem: 'cargo', name: 'serde', id: 'RUSTSEC-serde' }, { reachable: false })] })]), repos)
  const verdict = (advisory, usedIn) => proofsOf(index, advisory, true)?.(usedIn)?.verdict?.proven ?? null
  const config = 'org/one/a/b/stasis.config.json', paste = advisoryRow('RUSTSEC-2024-0436', 'paste', { ecosystem: 'cargo' })
  assert.equal(verdict(paste, config), 'insignificant')
  assert.equal(verdict(paste, 'org/one/stasis.config.json'), null, 'its directory\'s alone')
  const serde = advisoryRow('RUSTSEC-serde', 'serde', { ecosystem: 'cargo' })
  assert.deepEqual([verdict(serde, 'org/one/stasis.config.json'), verdict(serde, config)], ['unreachable', null], 'not those under it')
  assert.equal(verdict(advisoryRow('RUSTSEC-2024-0436', 'paste'), 'org/one/a/b/package-lock.json'), null, 'nor npm\'s of its name')
  assert.equal(verdict(advisoryRow('RUSTSEC-2024-0436', 'other', { ecosystem: 'cargo' }), config), null, 'nor another crate')
  assert.equal(verdict(advisoryRow('GHSA-gh', 'actions/checkout', { ecosystem: 'github' }), config), 'unreachable', 'a GitHub repository in any case')
})

test('another ecosystem\'s advisory a verdict rules out at its config is crossed out there, on every kind, as all of it is Stasis\'s', () => {
  const page = riskPage({ _tab: 'advisories', _showCrossed: true }, [reposLine('org/rust'), repoLine([LOCK]), lockfileLine(LOCK, [locked('left-pad', '1.3.0')]),
    stasisLine({ path: 'a/b/stasis.config.json', dependencies: [], advised: [{ ecosystem: 'cargo', name: 'paste', version: '1.0.15' }] }),
    advisoriesLine('a/b/stasis.config.json', [advisoryOf('paste', ['1.0.15'], { ecosystem: 'cargo', source: 'osv', id: 'RUSTSEC-2024-0436' })])])
  readReports(page, report('deps', 1, { findings: [], dependencies: [row({ ecosystem: 'cargo', name: 'paste', id: 'RUSTSEC-2024-0436' }, { significant: false })] },
    { github: 'org/rust', directory: 'a/b' }))
  for (const kind of ['all', 'stasis']) {
    page._kind = kind
    assert.deepEqual([...page._crossedRows()].map(each => each.id), ['RUSTSEC-2024-0436'], kind)
  }
  assert.match(drawn(page), /class=risk-name risk-used is-dismissed href=https:\/\/github\.com\/org\/rust\/blob\/a{40}\/a\/b\/stasis\.config\.json[^>]*>[^]*?data-tooltip=org\/rust\/a\/b\/stasis\.config\.json\nInsignificant, as deps\.json tells/u,
    'its config struck through, its verdict said')
})

test('the reports read are those of the repositories listed, visible to teams, but links files, asked for in batches of their stored bytes', async t => {
  const asked = reportsServed(t, [
    listed('a', { byteSize: 40 * 1024 * 1024, uploadedAt: 1 }), listed('b', { analyzer: 'claude-security', byteSize: 40 * 1024 * 1024, uploadedAt: 2 }), listed('c', { uploadedAt: 3 }),
    listed('hidden', { visible: false }), listed('other', { repoId: 2 }), listed('unassigned', { repoId: null }), listed('links', { analyzer: 'links' }),
  ], { findings: [] })
  const reports = await fetchRiskReports(new Set([1]))
  assert.deepEqual(asked, [['a'], ['b', 'c']])
  assert.deepEqual(reports.map(({ id, filename, analyzer, uploadedAt, repo }) => [id, filename, analyzer, uploadedAt, repo.github]),
    [['a', 'a.json', undefined, 1, 'org/one'], ['b', 'b.json', 'claude-security', 2, 'org/one'], ['c', 'c.json', undefined, 3, 'org/one']])
})

// Lines of a scan of one repository: a lockfile locking qs, lodash and debug,
// a Stasis build of it installing qs and lodash.
const scan = [
  ...oneLockfile(locked('qs', '6.5.2'), locked('lodash', '4.17.20'), locked('debug', '4.4.0')),
  stasisLine({ path: 'stasis.config.json', dependencies: [{ name: 'qs', version: '6.5.2' }, { name: 'lodash', version: '4.17.20' }] }),
  advisoriesLine(LOCK, [
    advisoryOf('qs', ['6.5.2'], { id: 'GHSA-6rw7-vpxm-498p' }), advisoryOf('lodash', ['4.17.20'], { id: 'GHSA-35jh-r3h4-6jhm', aliases: ['CVE-2021-23337'] }),
    advisoryOf('debug', ['4.4.0'], { id: 'GHSA-gxpj-cx7g-858c', title: 'Regular Expression Denial of Service in debug', severity: 'moderate' })]),
]
const deps = report('deps', 3, {
  findings: [finding('32c09665', { advisory: QS })],
  dependencies: [row(QS, { finding: '32c09665', verdict: 'get() takes a caller path' }),
    row({ ecosystem: 'npm', name: 'lodash', id: 'CVE-2021-23337' }, { significant: false, severity: 'none', title: 'ReDoS with no server to stall',
      description: 'only ever the app\'s own strings', verdict: 'nothing the server runs reaches it' }),
    row(DEBUG, { reachable: false, triggerable: false, verdict: 'nothing the app runs imports it' })],
})

const proofsRead = async page => {
  while (!page._reports.proofs && !page._reports.error) await setImmediate()
  assert.equal(page._reports.error, null)
}

// The value a template binds to `.name=`, wherever in it.
function bound(value, name) {
  if (Array.isArray(value)) return value.map(each => bound(each, name)).find(Boolean) ?? null
  if (!value?.strings) return null
  for (const [at, part] of value.strings.entries()) {
    if (at < value.values.length && part.endsWith(`.${name}=`)) return value.values[at]
    const inner = bound(value.values[at], name)
    if (inner) return inner
  }
  return null
}

test('the reports\' findings are told where an advisory is used, on every kind, opening in place; their verdicts cross out where it is on Stasis\'s alone', () => {
  const page = riskPage({ _tab: 'advisories', _showCrossed: true }, scan)
  page._reports = { key: '1', controller: new AbortController(), proofs: null, error: null }
  assert.match(drawn(page), /<p class="risk-reports" role="status">[^]*?<span class="risk-pending">Reading reports…<\/span><\/p>/u, 'said while being read')
  page._reports.proofs = reportProofs([deps])
  page._changed()
  page._kind = 'production'
  let text = drawn(page)
  assert.doesNotMatch(text, /risk-reports/u, 'nothing said once read')
  assert.match(rowOf(text, 'qs'), /<span class="risk-used-line"><span class="risk-used">[^]*?<\/a><\/span><span class="risk-proofs"><button type="button" class="risk-proof" data-finding-preview aria-haspopup="dialog" aria-label=Finding: Finding 32c09665, in deps\.json\s+data-tooltip=32c09665 · High\nFinding 32c09665\nReport: deps\.json\nFile: node_modules\/qs\/lib\/parse\.js \.tooltipContent=[^]*?<span class=advisory-tip-chip is-high>High<\/span>[^]*?<span class="advisory-tip-source-icon" aria-hidden="true">[^]*?<\/span>deps\.json<\/span>[^]*?<code>node_modules\/qs\/lib\/parse\.js<\/code>[^]*? \.findingPreview=[^]*?<span class="risk-icon" aria-hidden="true">\[object Object\]<\/span><\/button><\/span><\/span>/u,
    'its finding after its place, on one line with it, its id, severity, title, report and file in its tooltip')
  assert.doesNotMatch(text, /is-dismissed/u, 'no verdict but on Stasis\'s kinds')
  page._kind = 'stasis'
  text = drawn(page)
  assert.match(rowOf(text, 'qs'), /class="risk-proof"/u, 'on Stasis\'s too')
  assert.doesNotMatch(rowOf(text, 'qs'), /is-dismissed/u)
  assert.match(rowOf(text, 'lodash'), /<span class="risk-used is-dismissed"><button [^]*?data-tooltip=org\/one\/package-lock\.json\nInsignificant, as deps\.json tells\nReDoS with no server to stall\nSeverity: none\nonly ever the app's own strings\nnothing the server runs reaches it [^]*?<span class="sr-only"> \(insignificant\)<\/span><\/button>/u,
    'by an alias, crossed out, its verdict, title, severity and description said')
  assert.match(rowOf(text, 'lodash'), /<span class="risk-alert-dismissed"><strong>Insignificant<\/strong><span>deps\.json<\/span><span>Severity: none<\/span><\/span>\s*<strong>ReDoS with no server to stall<\/strong><span>only ever the app's own strings<\/span><span class="risk-alert-comment">nothing the server runs reaches it<\/span>/u)
  assert.doesNotMatch(text, /Regular Expression Denial of Service in debug/u, 'debug\'s no Stasis build installs')
  page._kind = 'all'
  assert.doesNotMatch(drawn(page), /is-dismissed/u)
  page._kind = 'production'
  assert.doesNotMatch(rowOf(drawn(page), 'debug'), /is-dismissed|risk-proof/u, 'unreachable told of the Stasis build alone')
  // What a chip hands openFindingPreview (ui/view/links-preview.js).
  const qs = page._advisoryKinds().production.find(each => each.name === 'qs')
  const shown = bound(page._advisoryRow(qs, page._lockfileLinks(), null, proofsOf(page._proofs(), qs, false)), 'findingPreview')
  assert.deepEqual(shown, { report: deps, id: '32c09665' })
  assert.deepEqual(managedReportRows(shown.report).map(({ managedReportId, members }) => [managedReportId, members.map(f => [f.id, f._reportName, f._repoFallback])]),
    [['deps', [['32c09665', 'deps.json', 'org/one']]]])
  page._reports.error = 'The reports couldn’t be had.'
  page._reports.proofs = null
  page._changed()
  assert.match(drawn(page), /<span class="risk-dependabot-failed" data-tooltip=The reports couldn’t be had\.>Reports couldn’t be read<\/span>/u)
})

test('a finding told of no severity has no chip', () => {
  const { text, tip } = findingTip({ label: 'f1', about: 'Its title' })
  assert.equal(text, 'f1\nIts title')
  assert.doesNotMatch(templateText(tip), /advisory-tip-chip /u)
})

// A Dependabot alert in org/one's lockfile, dismissed.
const dismissedAlert = (name, ghsa, version, manifest = LOCK) => ({ ...advisoryOf(name, [version]), id: undefined, ghsa, number: 1, url: 'https://github.com/org/one/security/dependabot/1',
  manifest, aliases: [], cwe: [], dismissed: { reason: 'tolerable_risk' } })

test('of several places, those a verdict rules out are left out while dismissed ones are hidden, else said with how many a report found it in; one an open finding is at, not dismissed', () => {
  const [repos, , lockfile, stasis, advisories] = scan, paths = [LOCK, `a/${LOCK}`, `b/${LOCK}`]
  const page = riskPage({ _tab: 'advisories', _kind: 'stasis' }, [repos, repoLine(paths),
    ...paths.map(path => ({ ...lockfile, path })), stasisLine(...['', 'a/', 'b/'].map(dir => ({ ...stasis.configs[0], path: `${dir}stasis.config.json` }))),
    ...paths.map(path => ({ ...advisories, path })), dependabotLine([dismissedAlert('lodash', LODASH.id, '4.17.20', `b/${LOCK}`)])])
  readReports(page,
    report('root', 1, { findings: [], dependencies: [row(LODASH, { reachable: false })] }),
    report('a', 1, { findings: [], dependencies: [row(LODASH, { triggerable: false })] }, { github: 'org/one', directory: 'a' }),
    report('b', 1, { findings: [finding('in-b', { advisory: { package: 'lodash', ghsa: LODASH.id } })] }, { github: 'org/one', directory: 'b' }))
  const lodash = () => rowOf(drawn(page), 'lodash')
  assert.doesNotMatch(lodash(), /<summary>|is-dismissed|>\/one\/package-lock\.json<|\/a\/package-lock\.json/u)
  assert.match(lodash(), /<span class="risk-used-line"><span class="risk-used"><button [^]*?\/b\/package-lock\.json[^]*?<span class="risk-proofs">/u, 'b\'s alone, its finding with it')
  page._showCrossed = true
  assert.match(lodash(), /<summary>3 lockfiles, 2 ruled out, 1 with findings<\/summary>/u)
})

test('a finding triaged Fixed, Invalid, Deleted or Ignored is resolved; In progress, none, or a triage not read leaves it open', async t => {
  t.mock.method(globalThis, 'fetch', url => Promise.resolve(String(url) === '/api/reports/read/triage'
    ? Response.json({ entries: { fixed: { triage: 'fixed' }, ignored: { triage: 'ignored' }, busy: { triage: 'inprogress' }, colored: { color: 'red' } } })
    : new Response('', { status: 500 })))
  const advised = id => finding(id, { advisory: QS })
  const proofs = reportProofs([report('read', 1, { findings: ['fixed', 'ignored', 'busy', 'colored', 'none'].map(advised) }), report('unread', 2, { findings: [advised('fixed')] })])
  await readFindingTriage(proofs)
  assert.deepEqual(proofs.findings.map(proof => `${proof.report.id}/${proof.finding.id}: ${proof.resolved}`),
    ['read/fixed: true', 'read/ignored: true', 'read/busy: false', 'read/colored: false', 'read/none: false', 'unread/fixed: false'])
})

test('a place Dependabot dismissed an advisory at is crossed out but where an open finding proves it reached; a dismissed alert of no advisory npm tells listed there alone', async t => {
  const found = report('found', 1, { findings: [finding('on-lodash', { advisory: { package: 'lodash', ghsa: LODASH.id } }),
    finding('on-minimist', { advisory: { package: 'minimist', ghsa: 'GHSA-xvch-5gv4-984h' }, package: { npm: { name: 'minimist', version: '1.2.5' } } })] })
  let entries = {}
  reportsServed(t, [listed('found')], found.data, () => entries)
  const page = riskPage({ _tab: 'advisories', _kind: 'all' }, [...oneLockfile(...scan[2].packages, locked('minimist', '1.2.5')), ...scan.slice(3),
    dependabotLine([dismissedAlert('lodash', LODASH.id, '4.17.20'), dismissedAlert('minimist', 'GHSA-xvch-5gv4-984h', '1.2.5')])])
  const ids = () => page._advisoryKinds().all.map(each => each.id)
  const crossed = () => [...page._crossedRows()].map(each => each.id)
  const read = async () => {
    page._forgetReports()
    page._readReports()
    await proofsRead(page)
  }
  assert.deepEqual([ids().includes('GHSA-xvch-5gv4-984h'), crossed()], [false, ['GHSA-35jh-r3h4-6jhm']], 'dismissed: crossed out, or not listed alone')
  await read()
  assert.deepEqual([ids().includes('GHSA-xvch-5gv4-984h'), crossed()], [true, []], 'open findings: neither crossed out, minimist listed')
  assert.doesNotMatch(drawn(page), /is-dismissed/u)
  entries = { 'on-lodash': { triage: 'fixed' }, 'on-minimist': { triage: 'invalid' } }
  await read()
  assert.deepEqual([ids().includes('GHSA-xvch-5gv4-984h'), crossed()], [false, ['GHSA-35jh-r3h4-6jhm']], 'resolved: as Dependabot says')
})

test('an advisory its verdicts cross out wherever it is used is hidden once the reports are read, and muted while shown', async t => {
  reportsServed(t, [listed('deps')], deps.data)
  const page = riskPage({ _tab: 'advisories', _kind: 'stasis' }, scan)
  page._readReports()
  let text = drawn(page)
  assert.match(rowOf(text, 'lodash'), /^class=>/u, 'shown till the reports are read')
  assert.doesNotMatch(text, /class="switch"/u)
  await proofsRead(page)
  text = drawn(page)
  assert.equal(rowOf(text, 'lodash'), '')
  assert.match(rowOf(text, 'qs'), /^class=>/u, 'reached: shown')
  assert.match(text, /<span class="result-count">1 of 2 advisories<\/span>/u)
  assert.match(text, /<label class="switch"><input type="checkbox" role="switch" \.checked=false\s+@change=[^]*?<\/span>Dismissed<span class="n">1<\/span><\/label>/u)
  page._showCrossed = true
  text = drawn(page)
  assert.match(rowOf(text, 'lodash'), /^class=is-muted>/u)
  assert.match(rowOf(text, 'qs'), /^class=>/u)
  page._kind = 'production'
  text = drawn(page)
  assert.match(rowOf(text, 'lodash'), /^class=>/u, 'verdicts on Stasis\'s kinds alone')
  assert.match(text, /<label class="switch"><input type="checkbox" role="switch" \.checked=true[^]*?Dismissed<span class="n">0<\/span>/u, 'kept while on')
})

test('an advisory is of denial of service alone where a finding or dependencies row on it where it is used says, any saying not overruling, else as the advisory says', () => {
  const repos = [repoOf(1, 'org/one', ['package-lock.json', 'web/package-lock.json'])]
  const index = proofsByPlace(reportProofs([
    report('first', 1, { findings: [finding('dos', { advisory: QS, dosOnly: true }), finding('named', { file: 'src/app.js', package: undefined, dosOnly: true })],
      dependencies: [row(QS, { dosOnly: false }), row(LODASH, { finding: 'named' }), row(DEBUG, { dosOnly: false, repo: { github: 'org/one', directory: 'web' } }),
        row({ ecosystem: 'npm', name: 'ms', id: 'GHSA-ms' }, { dosOnly: 'yes' })] }),
    report('second', 2, { findings: [], dependencies: [row(LODASH, { dosOnly: true }), row({ ...DEBUG, name: 'other' }, { dosOnly: false })] }),
  ]), repos)
  const at = (advisory, ...usedIn) => dosOnlyOf(index, { ...advisory, usedIn: new Set(usedIn) })
  assert.deepEqual(at(advisoryRow(QS.id, 'qs', { dosOnly: true }), 'org/one/package-lock.json'), { dosOnly: false, by: 'report' }, 'a row saying not, over a finding saying so and its advisory')
  assert.deepEqual(at(advisoryRow(LODASH.id, 'lodash', { dosOnly: false }), 'org/one/package-lock.json'), { dosOnly: true, by: 'report' },
    'the finding a row names, and a later report\'s row, over its advisory')
  assert.deepEqual(at(advisoryRow(DEBUG.id, 'debug', { dosOnly: true }), 'org/one/package-lock.json'), { dosOnly: true, by: 'advisory' },
    'its advisory\'s, where none says where it is used, nor of another package')
  assert.deepEqual(at(advisoryRow(DEBUG.id, 'debug', { dosOnly: true }), 'org/one/package-lock.json', 'org/one/web/package-lock.json'), { dosOnly: false, by: 'report' }, 'any place it is used')
  assert.equal(at(advisoryRow('GHSA-ms', 'ms'), 'org/one/package-lock.json'), null, 'none but a boolean')
  assert.deepEqual(dosOnlyOf(null, { ...advisoryRow(QS.id, 'qs', { dosOnly: true }), usedIn: new Set(['org/one/package-lock.json']) }), { dosOnly: true, by: 'advisory' },
    'its advisory\'s, with no reports read')
})

test('the DoS switch, on, shows advisories of denial of service alone, tagged by who says so; off, hides them; it shows only where it shows or hides some', () => {
  const page = riskPage({ _tab: 'advisories', _kind: 'production' }, scan)
  assert.doesNotMatch(drawn(page), />DoS</u, 'none of denial of service alone: no switch')
  const [qs, lodash, debug] = scan.at(-1).advisories, { findings, dependencies } = deps.data
  page._apply(advisoriesLine(LOCK, [qs, lodash, { ...debug, dosOnly: true }]))
  readReports(page, { ...deps, data: { ...deps.data, findings: [{ ...findings[0], dosOnly: true }],
    dependencies: [{ ...dependencies[0], dosOnly: false }, { ...dependencies[1], dosOnly: true }, dependencies[2]] } })
  let text = drawn(page)
  assert.match(text, /<label class="switch"><input type="checkbox"\s+role="switch" \.checked=true\s+@change=[^]*?<\/span>DoS<span\s+class="n">2<\/span><\/label>/u)
  assert.match(rowOf(text, 'lodash'), /<span class="risk-dos" data-tooltip=Its only impact is denial of service, as a report on it says>DoS<\/span><\/td>/u)
  assert.match(rowOf(text, 'debug'), /<span class="risk-dos" data-tooltip=Its only impact is denial of service, as the advisory says>DoS<\/span><\/td>/u)
  assert.doesNotMatch(rowOf(text, 'qs'), /risk-dos/u, 'a row saying not overrules its finding')
  page._showDos = false
  text = drawn(page)
  assert.deepEqual(['qs', 'lodash', 'debug'].map(name => rowOf(text, name) !== ''), [true, false, false])
  assert.match(text, /<span class="result-count">1 of 3 advisories<\/span>/u)
  page._query = 'lodash'
  assert.match(drawn(page), /<p class="msg">Each is of denial of service alone\.<\/p>/u)
  page._query = ''
  // On Stasis's kind, lodash is crossed out: hidden as dismissed, the switch has nothing to do.
  page._kind = 'stasis'
  assert.doesNotMatch(drawn(page), />DoS</u, 'what it would hide already hidden')
  page._showCrossed = true
  text = drawn(page)
  assert.match(text, /<\/span>DoS<span\s+class="n">1<\/span><\/label>/u, 'dismissed ones shown: it hides lodash')
  assert.equal(rowOf(text, 'lodash'), '')
  page._showDos = true
  assert.match(rowOf(drawn(page), 'lodash'), /^class=is-muted>[^]*?risk-dos/u)
})

