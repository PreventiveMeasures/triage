import assert from 'node:assert/strict'
import { test } from 'node:test'
import { riskLinePacker, riskLineReader } from '../common/managed/risk-lines.js'

const pkg = (name, more = {}) => ({ name, version: '1.0.0', source: 'registry', ...more })
const lockfile = (repo, packages, more = {}) => ({ type: 'lockfile', repo, path: 'package-lock.json', format: 'npm', packages, ...more })
// As sent and read back, a line at a time.
const copy = value => JSON.parse(JSON.stringify(value))
function sent(lines) {
  const pack = riskLinePacker(), read = riskLineReader()
  const packed = lines.map(line => copy(pack(line)))
  return { packed, read: packed.map(line => read(line)) }
}

test('a scan\'s lines are read as they were told, a row several hold sent once', () => {
  const advisory = { id: 'GHSA-a', name: 'debug', versions: ['1.0.0'], cwe: ['CWE-1'] }
  const lines = [
    { type: 'repos', repos: [{ id: 1, fullName: 'org/one' }] },
    { type: 'repo', id: 1, commit: 'a', lockfiles: [{ path: 'package-lock.json', format: 'npm' }] },
    lockfile(1, [pkg('debug'), pkg('ms', { dev: true })]),
    lockfile(2, [pkg('ms'), pkg('debug'), pkg('debug')]),
    lockfile(3, []),
    { type: 'lockfile', repo: 4, path: 'bun.lock', format: 'bun', error: 'unsupported-format' },
    { type: 'advisories', repo: 1, path: 'package-lock.json', advisories: [advisory] },
    { type: 'advisories', repo: 2, path: 'package-lock.json', advisories: [advisory, { ...advisory, versions: ['2.0.0'] }] },
    { type: 'advisories', repo: 3, path: 'package-lock.json', error: 'upstream-busy' },
    { type: 'stasis', repo: 1, configs: [{ path: 'stasis.config.json', dependencies: [pkg('debug')], advised: [{ ecosystem: 'cargo', name: 'serde' }] }, { path: 'web/stasis.config.json', pending: true }] },
    { type: 'stasis', repo: 2, error: 'github-unreachable' },
    { type: 'risk', name: 'debug', version: '1.0.0', findings: [] },
    { type: 'done' },
  ]
  const { packed, read } = sent(copy(lines))
  assert.deepEqual(read, lines)
  assert.deepEqual(packed[2], { ...lines[2], packages: [0, 1], rows: lines[2].packages })
  assert.deepEqual(packed[3], { ...lines[3], packages: [2, 0, 0], rows: [pkg('ms')] }, 'one differing at all sent apart')
  assert.deepEqual(packed[7].advisories, [3, 4])
  assert.equal(packed[9].configs[0].dependencies[0], 0, 'of whatever kind of line')
  assert.equal(read[2].packages[0], read[3].packages[1], 'one object for all')
})

test('a line told anew just as it was kept is sent by its number, read as the very lists kept; one changed is sent whole', () => {
  const at = 1000
  const kept = [{ type: 'repo', id: 1, commit: 'a', lockfiles: [] }, lockfile(1, [pkg('debug')]), lockfile(2, [pkg('debug')]), { type: 'advisories', repo: 1, path: 'package-lock.json', advisories: [] },
    { type: 'workflow', repo: 1, path: '.github/workflows/ci.yml', uses: [] }]
  const anew = [kept[0], kept[1], lockfile(2, [pkg('debug'), pkg('ms')]), kept[3], kept[4]]
  const lines = [...kept.map(line => ({ ...line, kept: at })), ...copy(anew)]
  const { packed, read } = sent(lines)
  assert.deepEqual(read, lines)
  assert.deepEqual(packed.slice(5), [{ again: 0 }, { again: 1 }, { ...lines[7], packages: [0, 1], rows: [pkg('ms')] }, { again: 3 }, { again: 4 }])
  assert.equal(read[6].packages, read[1].packages)
  assert.equal(read[8].advisories, read[3].advisories)
  assert.ok(!('kept' in read[6]), 'no longer as kept')
  // Of another place, or of none kept, never taken for it.
  assert.deepEqual(sent([{ ...kept[1], kept: at }, { ...kept[1], path: 'web/package-lock.json' }, kept[0]]).packed.map(line => 'again' in line), [false, false, false])
})

test('lines not packed, as an earlier server sends them, are read as they are', () => {
  const read = riskLineReader()
  for (const line of [lockfile(1, [pkg('debug')], { kept: 1 }), lockfile(1, [pkg('debug')]), { type: 'risk', name: 'debug' }, { type: 'done' }]) assert.deepEqual(read(copy(line)), line)
})
