import assert from 'node:assert/strict'
import { test } from 'node:test'
import { packTeamReports, unpackTeamReport } from '../common/managed/finding-values.js'

const read = (packed, at = 0) => unpackTeamReport(JSON.parse(JSON.stringify(packed.reports[at])), JSON.parse(JSON.stringify(packed)))

test('a team\'s repeated values are sent once each by field, the most told first, and its findings as their shape and values, read back as they were', () => {
  const npm = { npm: { name: 'x' } }, repo = { github: 'own/repo', directory: 'app' }
  const bundle = `sha512-${'b'.repeat(86)}==`, run = { model: 'claude', type: 'security', effort: 'high' }
  const many = (prefix, count) => Array.from({ length: count }, (_, i) => ({ id: `${prefix}${i}`, file: i % 3 ? 'src/a.js' : 'src/b.js', line: i, severity: i % 4 ? 'high' : 'low', package: npm, ...run }))
  const reports = [
    { id: 'a', filename: 'a.json', repo, data: { source: 'deepview', ...run, bundleHashes: [bundle], findings: [
      { id: 'f1', file: 'src/a.js', severity: 'low', package: npm, repo: { github: 'own/repo' }, ...run },
      [{ id: 'f2', file: 'src/a.js', severity: 'high', package: { npm: { name: 'x' } }, ...run }, { id: 'f3', file: 'src/b.js', severity: 'high', line: 7, ...run }],
      { id: 'f4', file: 'src/a.js', severity: 'high', package: null, ...run },
      ...many('a', 12),
    ] } },
    { id: 'b', filename: 'b.json', repo, opensAsApp: true, data: { ...run, bundleHashes: [bundle], groups: [[{ id: 'f5', file: 'src/a.js', severity: 'high', package: 7, ...run }], many('b', 12)] } },
    { id: 'links', filename: 'links.json', repo, data: { source: 'links', findings: [], links: [['f1', 'f5']] } },
  ]
  const before = structuredClone(reports)
  const packed = packTeamReports(reports)
  assert.deepEqual(reports, before, 'the reports themselves left as they are')
  assert.deepEqual(packed.values.severity, ['high', 'low'], 'the most told first')
  assert.deepEqual(packed.values.file, ['src/a.js', 'src/b.js'])
  for (const field of ['model', 'type', 'effort']) assert.equal(packed.values[field].length, 1, `${field}: one value, told as 0`)
  assert.deepEqual(packed.values.repo, [repo, { github: 'own/repo' }], 'a report\'s own repository pooled with its findings\'')
  assert.deepEqual(packed.values.bundleHashes, [[bundle]], 'a bundle\'s long integrity sent once')
  assert.ok(packed.values.package.some(value => value === 7), 'a number among a pooled field\'s values pooled as well, so that every one sent is an index')
  assert.equal(packed.values.id, undefined, 'values told once each are left in place')
  assert.equal(packed.values.line, undefined)
  assert.deepEqual([packed.reports[0].repo, packed.reports[1].repo], [0, 0])
  assert.deepEqual([packed.reports[0].data.model, packed.reports[0].data.bundleHashes], [0, 0], 'a report\'s data\'s own values pooled')
  assert.equal(packed.reports[0].data.source, 'deepview')
  const [first] = packed.reports[0].data.findings
  assert.ok(Array.isArray(first) && Number.isInteger(first[0]), 'a finding sent as its shape\'s index and its values')
  assert.deepEqual(packed.keys[first[0]], Object.keys(reports[0].data.findings[0]))
  assert.equal(packed.keys.length, new Set(reports.flatMap(r => (r.data.findings ?? r.data.groups).flat().map(f => JSON.stringify(Object.keys(f))))).size, 'each shape once')
  assert.deepEqual(packed.reports.map((_, index) => read(packed, index)), reports)
})

test('a team response\'s findings are read back exactly, whatever their entries hold', () => {
  const reports = [{ id: 'a', filename: 'a.json', repo: { github: null, directory: '' }, data: { findings: [
    [], [null, { id: 'x', file: 'f' }, 5, [{ id: 'nested' }]], 'loose', null,
    JSON.parse('{"id":"p","__proto__":{"polluted":true},"file":"f"}'), { id: 'skipped', file: 'f', unset: undefined },
  ] } }]
  const packed = packTeamReports(reports)
  const back = read(packed)
  assert.deepEqual(back.data.findings.slice(0, 4), reports[0].data.findings.slice(0, 4), 'empty groups, and what in one is not a finding, kept')
  assert.ok(Object.hasOwn(back.data.findings[4], '__proto__'), 'a field named `__proto__` read as an own field')
  assert.equal(Object.getPrototypeOf(back.data.findings[4]), Object.prototype)
  assert.equal(({}).polluted, undefined)
  assert.deepEqual(back.data.findings[5], { id: 'skipped', file: 'f' }, 'a field holding nothing sent as JSON sends it: not at all')
  assert.equal(unpackTeamReport(structuredClone(packed.reports[0]), { values: packed.values, keys: [] }), null, 'a finding of no shape sent unreadable')
})

test('a team response sent without values or keys is read as it is', () => {
  const report = { id: 'a', filename: 'a.json', repo: { github: 'own/repo', directory: '' }, data: { findings: [{ id: 'a', package: 0 }] } }
  assert.deepEqual(unpackTeamReport(structuredClone(report), {}), report)
  assert.deepEqual(packTeamReports([]), { reports: [], values: null, keys: null })
})
