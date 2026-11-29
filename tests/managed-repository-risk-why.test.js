// A lockfile a scan's package or advisory is used in opens what depends on it
// there (ui/managed/repository-risk.js), in the bundles' dependency chains
// dialog, the lockfile read at the commit scanned
// (GET /api/admin/repositories/risk/lockfile); the lockfile on GitHub beside
// it, by an arrow.
import './_polyfills.js'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mock, test } from 'node:test'

const dialogs = await import('../ui/view/lazy-dialogs.js')
const opened = []
mock.module('../ui/view/lazy-dialogs.js', { namedExports: { ...dialogs, openWhyDialog: props => { opened.push(props); return Promise.resolve(null) } } })
await import('../ui/managed/repository-risk.js')
const { ManagedPage } = await import('../ui/managed/page.js')
const { templateText } = await import('./_lit.js')

const COMMIT = 'c'.repeat(40)
const sri = text => `sha512-${createHash('sha512').update(text).digest('base64')}`
const locked = (name, version, dependencies) => ({ version, resolved: `https://registry.npmjs.org/${name}/-/${name}-${version}.tgz`, integrity: sri(`${name}@${version}`),
  license: 'MIT', ...dependencies ? { dependencies } : {} })
const LOCKFILE = `${JSON.stringify({ name: 'app', version: '1.0.0', lockfileVersion: 3, requires: true, packages: {
  '': { name: 'app', version: '1.0.0', dependencies: { debug: '2.6.9' } },
  'node_modules/debug': locked('debug', '2.6.9', { ms: '2.0.0' }),
  'node_modules/ms': locked('ms', '2.0.0'),
} }, null, 2)}\n`

// A page of one repository's scan: ms 2.0.0 in its package-lock.json, an
// advisory of it, and an alert of its bun.lock, a lockfile not read.
function scanned() {
  const page = new (customElements.get('managed-admin-repo-risk'))()
  Object.assign(page, { _state: 'done', _filter: 'all' })
  for (const line of [
    { type: 'repos', repos: [{ id: 7, fullName: 'org/one' }] },
    { type: 'repo', id: 7, commit: COMMIT, lockfiles: [{ path: 'package-lock.json', format: 'npm' }, { path: 'bun.lock', format: 'bun' }] },
    { type: 'lockfile', repo: 7, path: 'package-lock.json', format: 'npm', packages: [{ name: 'ms', version: '2.0.0', source: 'registry' }] },
    { type: 'advisories', repo: 7, path: 'package-lock.json', advisories: [{ id: 'GHSA-ms', name: 'ms', title: 'ReDoS', severity: 'low', url: null, versions: ['2.0.0'], malware: false }] },
  ]) page._apply(line)
  return page
}

test('a package\'s or advisory\'s lockfile opens what depends on it there; the lockfile on GitHub by an arrow beside it', () => {
  const page = scanned()
  for (const tab of ['packages', 'advisories']) {
    page._tab = tab
    const text = templateText(page.render())
    assert.match(text, /<button type="button" class="risk-name risk-used-why" aria-haspopup="dialog" aria-label=What depends on ms@2\.0\.0 in org\/one\/package-lock\.json/u, tab)
    assert.match(text, new RegExp(String.raw`<a class="risk-used-external" href=https://github\.com/org/one/blob/${COMMIT}/package-lock\.json target="_blank"\s+` +
      String.raw`rel="noopener noreferrer" aria-label=org/one/package-lock\.json on GitHub data-tooltip="On GitHub"><svg class="external-link-icon"`, 'u'), tab)
  }
  const refs = page._lockfileRefs()
  assert.deepEqual([...refs], [['org/one/package-lock.json', { repoId: 7, commit: COMMIT, path: 'package-lock.json' }]], 'a lockfile not read so has none')
  assert.equal(page._whyOf(refs, 'ms', ['2.0.0'])('org/one/bun.lock'), null)
})

test('what depends on it is read at the commit scanned, while the dialog is open, which closes once the page isn\'t shown', async t => {
  const asked = []
  t.mock.method(globalThis, 'fetch', url => {
    asked.push(url)
    return Promise.resolve(Response.json({ text: LOCKFILE, manifest: null }))
  })
  const page = scanned()
  opened.length = 0
  page._whyOf(page._lockfileRefs(), 'ms', ['2.0.0'])('org/one/package-lock.json').open()
  assert.equal(opened.length, 1)
  const [props] = opened
  assert.deepEqual([props.lockfile, props.packageKey, props.version], ['org/one/package-lock.json', 'ms', '2.0.0'])
  const graph = await props.load
  assert.deepEqual(asked, [`/api/admin/repositories/risk/lockfile?repoId=7&commit=${COMMIT}&path=package-lock.json`])
  assert.deepEqual(graph.targets, ['node_modules/ms'])
  assert.deepEqual([...graph.nodes.keys()].toSorted(), ['link:.', 'node_modules/debug', 'node_modules/ms'], 'the project, through debug')
  assert.equal(props.isCurrent(), false, 'not while the page isn\'t shown')
  // The page's own part of being shown, a DOM's aside.
  t.mock.method(ManagedPage.prototype, 'connectedCallback', () => {})
  t.mock.method(ManagedPage.prototype, 'disconnectedCallback', () => {})
  page.connectedCallback()
  assert.equal(props.isCurrent(), true)
  page.disconnectedCallback()
  assert.equal(props.isCurrent(), false)
})

test('one that couldn\'t be read rejects with why, for the dialog to say', async t => {
  t.mock.method(globalThis, 'fetch', () => Promise.resolve(Response.json({ error: 'github-not-found' }, { status: 404 })))
  const page = scanned()
  opened.length = 0
  page._whyOf(page._lockfileRefs(), 'ms', [])('org/one/package-lock.json').open()
  await assert.rejects(opened[0].load, { message: 'GitHub has it no longer, or not to you.' })
  assert.equal(opened[0].version, undefined, 'every version, where it has more than one')
})
