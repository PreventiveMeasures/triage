import assert from 'node:assert/strict'
import { test } from 'node:test'
import { filterReportContent, filterReportData } from '../common/managed/report-filter.ts'

const perms = (dependencies = false, security = false) => ({ dependencies, security })
const ids = data => (data.findings ?? data.groups).map(entry => Array.isArray(entry) ? entry.map(f => f.id) : entry.id)
const npm = name => ({ npm: { name } })

test('security permission uses analyzer defaults and allows classifier downgrades in security reports', () => {
  for (const type of ['security', 'dependencies']) {
    const report = { type, findings: [
      { id: 'default', file: 'src/a.js' },
      { id: 'downgraded', security: false, severity: 'critical' },
      { id: 'correctness', type: 'correctness' },
      { id: 'flag', type: 'correctness', security: true },
    ] }
    assert.deepEqual(ids(filterReportData(report, perms(true))), ['downgraded', 'correctness'])
  }
})

test('external reports use original security severity, independently of an App stamp or corrected severity', () => {
  const report = { source: 'codex-security', type: 'security', findings: [
    { id: 'high', severity: 'high', security: false, correctedSeverity: 'bug', isApp: true },
    { id: 'bug', severity: 'bug', correctedSeverity: 'high' },
    { id: 'info', severity: 'informational' },
    { id: 'native', source: 'deepview', type: 'security', security: false, severity: 'high' },
  ] }
  assert.deepEqual(ids(filterReportData(report, perms())), ['bug', 'info', 'native'])
})

test('security removes complete original rows before dependency filtering, and shared identities propagate', () => {
  const report = { groups: [
    [{ id: 'app', isApp: true, security: false }, { id: 'hidden', file: 'node_modules/dep/a.js', security: true }],
    [{ id: 'app', security: false }, { id: 'other', file: 'src/a.js' }],
    [{ id: 'allowed-app', isApp: true, file: 'node_modules/dep/a.js' }, { id: 'denied', file: 'node_modules/dep/b.js' }],
    [{ id: 'own', file: 'src/b.js' }],
  ] }
  assert.deepEqual(ids(filterReportData(report, perms())), [['allowed-app'], ['own']])
  assert.deepEqual(ids(filterReportData(report, perms(true))), [['allowed-app', 'denied'], ['own']])
  assert.deepEqual(ids(filterReportData(report, perms(false, true))), [['app'], ['app', 'other'], ['allowed-app'], ['own']])
})

test('revalidation inputs share security with the App finding that cites them, in either direction', () => {
  const report = { groups: [
    [{ id: 'secure-pass', revalidate: 'revalidation', type: 'security', revalidateInputs: ['cited'] }],
    [{ id: 'cited', type: 'correctness' }],
    [{ id: 'pass', revalidate: 'revalidation', type: 'correctness', revalidateInputs: ['secret', 7] }],
    [{ id: 'secret', type: 'security' }],
    [{ id: 'own', type: 'correctness' }],
    [{ id: 'not-app', revalidate: 'revalidation', isApp: false, type: 'correctness', revalidateInputs: ['ignored'] }],
    [{ id: 'ignored', type: 'security' }],
  ] }
  assert.deepEqual(ids(filterReportData(report, perms(true))), [['own'], ['not-app']], 'inputs on a non-App finding link nothing, as in the App view')
})

test('known positive security stamps are honored, while false stamps cannot bypass classification', () => {
  const report = { findings: [
    { id: 'linked', security: false, isSecurity: true },
    { id: 'intrinsic', type: 'security', isSecurity: false },
    { id: 'ordinary', isSecurity: false },
  ] }
  assert.deepEqual(ids(filterReportData(report, perms())), ['ordinary'])
})

test('App findings survive dependency filtering independent of their declared file', () => {
  const report = { findings: [
    { id: 'explicit', file: 'vendor/third/a.js', isApp: true },
    { id: 'pass', file: 'dependencies/third/a.js', revalidate: 'revalidation' },
    { id: 'external', file: 'node_modules/third/a.js', source: 'deepsec' },
    { id: 'explicit-source', file: 'node_modules/third/a.js', source: 'deepsec', isApp: false },
    { id: 'own', file: 'src/a.js' },
  ] }
  assert.deepEqual(ids(filterReportData(report, perms(false, true))), ['explicit', 'pass', 'external', 'own'])
})

test('dependency filtering keeps exact GitHub and npm organizations from own source and the report', () => {
  const report = { repo: { github: 'https://github.com/ReportOrg/app.git' }, package: npm('@report/app'), findings: [
    { id: 'own', file: 'src/a.js', repo: { github: 'OwnOrg/app' }, package: npm('@own/app') },
    { id: 'report-github', file: 'node_modules/lib/a.js', repo: { github: 'reportorg/lib' } },
    { id: 'own-github', file: 'vendor/lib/a.js', repo: { github: 'https://github.com/OWNORG/lib/tree/main' } },
    { id: 'report-npm', file: 'dependencies/lib/a.js', package: npm('@report/lib') },
    { id: 'own-npm', file: 'node_modules/lib/a.js', package: npm('@own/lib') },
    { id: 'path-npm', file: 'node_modules/.pnpm/x/node_modules/@own/lib/a.js' },
    { id: 'near-github', file: 'node_modules/lib/a.js', repo: { github: 'reportorg-other/lib' } },
    { id: 'near-npm', file: 'vendor/lib/a.js', package: npm('@own-other/lib') },
    { id: 'foreign', file: 'dependencies/lib/a.js', repo: { github: 'third/lib' }, package: npm('@third/lib') },
    { id: 'unscoped', file: 'node_modules/lib/a.js', package: npm('lib') },
  ] }
  assert.deepEqual(ids(filterReportData(report, perms(false, true))), ['own', 'report-github', 'own-github', 'report-npm', 'own-npm', 'path-npm'])
})

test('only own-source anchors grant organization exceptions, not App or dependency findings', () => {
  const report = { findings: [
    { id: 'app', isApp: true, file: 'src/a.js', repo: { github: 'external/app' }, package: npm('@external/app') },
    { id: 'dep', file: 'node_modules/a/index.js', repo: { github: 'third/a' }, package: npm('@third/a') },
    { id: 'sibling-dep', file: 'node_modules/b/index.js', repo: { github: 'third/b' }, package: npm('@third/b') },
    { id: 'app-org-dep', file: 'node_modules/b/index.js', repo: { github: 'external/b' }, package: npm('@external/b') },
  ] }
  assert.deepEqual(ids(filterReportData(report, perms(false, true))), ['app'])
})

test('server repository assignments override embedded report organizations, including unassigned', () => {
  const report = { repo: { github: 'old/app' }, findings: [
    { id: 'old', file: 'node_modules/lib/a.js', repo: { github: 'old/lib' } },
    { id: 'new', file: 'node_modules/lib/a.js', repo: { github: 'new/lib' } },
  ] }
  assert.deepEqual(ids(filterReportData(report, perms(false, true), { github: 'new/app' })), ['new'])
  assert.deepEqual(ids(filterReportData(report, perms(false, true), { github: null })), [])
})

test('all dependency path markers are checked without matching partial directory names', () => {
  const report = { findings: [
    { id: 'node', file: 'node_modules/dep/a.js' }, { id: 'vendor', file: 'vendor/dep/a.js' },
    { id: 'deps', file: 'dependencies/dep/a.js' }, { id: 'windows', file: 'x\\node_modules\\dep\\a.js' },
    { id: 'own', file: 'my-node_modules-src/a.js' },
  ] }
  assert.deepEqual(ids(filterReportData(report, perms(false, true))), ['own'])
})

test('filtering preserves the cached input and surviving member shapes without stamping it', () => {
  const own = Object.freeze({ id: 'own', file: 'src/a.js' })
  const dep = Object.freeze({ id: 'dep', file: 'node_modules/lib/a.js' })
  const report = Object.freeze({ type: 'correctness', groups: Object.freeze([Object.freeze([own, dep])]) })
  const filtered = filterReportData(report, perms())
  assert.deepEqual(filtered.groups, [[own]])
  assert.equal(filtered.groups[0][0], own)
  assert.deepEqual(report.groups, [[own, dep]])
  assert.equal(filterReportData(report, perms(true, true)), report)
})

test('raw Markdown responses cannot bypass security filtering', () => {
  const report = '# Security finding\n\n---\n**Severity:** high\n'
  const filtered = JSON.parse(filterReportContent(report, perms(), 'report.md'))
  assert.deepEqual(filtered.findings, [])
  assert.equal(filterReportContent(report, perms(false, true), 'report.md'), report)
})

// A finding on an advisory may name the advised package's repository as its
// own `repo` (common/finding-repo.js): that organization is no own one, and
// lets no dependency finding of it through, while the report's own stays.
test('a repository naming the advised package vouches for no organization', () => {
  const report = { repo: { github: 'owner/app' }, findings: [
    { id: 'advised', file: 'package.json', repo: { github: 'expressjs/body-parser' }, advisory: { package: 'body-parser' } },
    { id: 'dependency', file: 'node_modules/body-parser/a.js', repo: { github: 'expressjs/body-parser' } },
    { id: 'merged', file: 'package-lock.json', repo: { github: 'owner/app' }, advisory: { package: 'app' } },
  ] }
  assert.deepEqual(ids(filterReportData(report, perms(false, true))), ['advised', 'merged'])
  const trusted = { ...report, findings: [{ ...report.findings[0], advisory: { package: 'express' } }, report.findings[1]] }
  assert.deepEqual(ids(filterReportData(trusted, perms(false, true))), ['advised', 'dependency'], 'a repository by another name stays its own')
})


// A report's `dependencies` rows tell whether its dependencies' advisories
// are reached, perhaps by a finding: of its dependencies alike.
test('a report\'s dependencies rows are left out without dependency access, and name a finding only where it is kept', () => {
  const rows = [{ advisory: { ecosystem: 'npm', name: 'qs', id: 'GHSA-6rw7-vpxm-498p' }, finding: 'reached', reachable: true },
    { advisory: { ecosystem: 'npm', name: 'lodash', id: 'GHSA-35jh-r3h4-6jhm' }, finding: 'secret', reachable: true },
    { advisory: { ecosystem: 'npm', name: 'debug', id: 'GHSA-gxpj-cx7g-858c' }, reachable: false }]
  const report = { type: 'dependencies', findings: [{ id: 'reached', file: 'src/app.js', type: 'correctness' }, { id: 'secret', file: 'src/auth.js', type: 'security' }], dependencies: rows }
  const kept = filterReportData(report, perms(true))
  assert.deepEqual(ids(kept), ['reached'])
  assert.deepEqual(kept.dependencies, [rows[0], { advisory: rows[1].advisory, reachable: true }, rows[2]], 'a hidden finding\'s id never told')
  assert.equal(kept.dependencies[0], rows[0], 'the rest as they were')
  const none = filterReportData(report, perms(false, true))
  assert.equal('dependencies' in none, false)
  assert.deepEqual(ids(none), ['reached', 'secret'])
  assert.equal('dependencies' in filterReportData({ dependencies: rows }, perms(false, true)), false, 'of a report of no findings too')
  const whole = { type: 'correctness', findings: [{ id: 'reached', file: 'src/app.js' }], dependencies: rows }
  assert.equal(filterReportData(whole, perms(true)), whole, 'none left out: the same report')
  assert.equal(filterReportData(whole, perms(true, true)), whole)
})
