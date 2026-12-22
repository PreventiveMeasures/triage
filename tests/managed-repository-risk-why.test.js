// A lockfile a scan's package or advisory is used in opens what depends on it
// there (ui/managed/repository-risk.js) in the bundles' dependency chains
// dialog, read at the commit scanned; its link on GitHub an arrow beside it.
import './_polyfills.js'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mock, test } from 'node:test'
import { autorun } from '@rray/frontend/state-management'

const dialogs = await import('../ui/view/lazy-dialogs.js')
const opened = []
mock.module('../ui/view/lazy-dialogs.js', { namedExports: { ...dialogs, openWhyDialog: props => { opened.push(props); return Promise.resolve(null) } } })
await import('../ui/managed/repository-risk.js')
const { ManagedPage } = await import('../ui/managed/page.js')
const { templateText } = await import('./_lit.js')

const COMMIT = 'c'.repeat(40)
const sri = text => `sha512-${createHash('sha512').update(text).digest('base64')}`
const locked = (name, version, dependencies) => ({ version, resolved: `https://registry.npmjs.org/${name}/-/${name}-${version}.tgz`, integrity: sri(name),
  license: 'MIT', ...dependencies && { dependencies } })
const LOCKFILE = `${JSON.stringify({ name: 'app', version: '1.0.0', lockfileVersion: 3, requires: true, packages: {
  '': { name: 'app', version: '1.0.0', dependencies: { debug: '2.6.9' } }, 'node_modules/debug': locked('debug', '2.6.9', { ms: '2.0.0' }), 'node_modules/ms': locked('ms', '2.0.0'),
} }, null, 2)}\n`

// A scan of ms 2.0.0 in a package-lock.json, and an advisory of it.
function scanned() {
  const page = new (customElements.get('managed-admin-repo-risk'))()
  Object.assign(page, { _state: 'done', _filter: 'all', _tab: 'packages' })
  for (const line of [
    { type: 'repos', repos: [{ id: 7, fullName: 'org/one' }] },
    { type: 'repo', id: 7, commit: COMMIT, lockfiles: [{ path: 'package-lock.json', format: 'npm' }] },
    { type: 'lockfile', repo: 7, path: 'package-lock.json', format: 'npm', packages: [{ name: 'ms', version: '2.0.0', source: 'registry' }] },
    { type: 'advisories', repo: 7, path: 'package-lock.json', advisories: [{ id: 'GHSA-ms', name: 'ms', title: 'ReDoS', severity: 'low', url: null, versions: ['2.0.0'], malware: false }] },
  ]) page._apply(line)
  return page
}

// Whether the dialog `props` opened is current as it reads it, in a reaction,
// as well as outside one.
function currentOf(props) {
  let current = null
  autorun(() => { current = props.isCurrent() })()
  assert.equal(props.isCurrent(), current, 'in a reaction as outside one')
  return current
}

// The click the Used in button binds, in a row.
function clickOf(value) {
  if (Array.isArray(value)) return value.map(clickOf).find(Boolean)
  if (!value?.strings) return null
  const at = value.strings.join('').includes('risk-used-why') ? value.strings.findIndex(part => part.endsWith('@click=')) : -1
  return at === -1 ? value.values.map(clickOf).find(Boolean) : value.values[at]
}

test('a package\'s or advisory\'s lockfile opens what depends on it there, its link on GitHub an arrow beside it', () => {
  const page = scanned()
  for (const tab of ['packages', 'advisories']) {
    page._tab = tab
    assert.match(templateText(page.render()), new RegExp(String.raw`<button type="button" class="risk-name risk-used-why" aria-haspopup="dialog" aria-label=What depends on ms in ` +
      String.raw`org/one/package-lock\.json[^]*?</button><a class="risk-used-external" href=https://github\.com/org/one/blob/${COMMIT}/package-lock\.json target="_blank"\s+` +
      String.raw`rel="noopener noreferrer" aria-label=org/one/package-lock\.json on GitHub><svg class="external-link-icon"`, 'u'), tab)
  }
})

test('what depends on it is read at the commit scanned, in a dialog that closes once the page isn\'t shown, or says why it couldn\'t be read', async t => {
  t.mock.method(ManagedPage.prototype, 'connectedCallback', () => {})
  t.mock.method(ManagedPage.prototype, 'disconnectedCallback', () => {})
  const answers = [Response.json({ text: LOCKFILE, manifest: null }), Response.json({ error: 'github-not-found' }, { status: 404 })], asked = []
  t.mock.method(globalThis, 'fetch', url => { asked.push(url); return Promise.resolve(answers.shift()) })
  const page = scanned()
  page.connectedCallback()
  const click = () => clickOf(page._packageRow([...page._packages.values()][0], page._lockfileLinks(), false))()
  click()
  const [props] = opened
  assert.deepEqual([props.lockfile, props.packageKey, props.version], ['org/one/package-lock.json', 'ms', '2.0.0'])
  const graph = await props.load
  assert.deepEqual(asked, [`/api/admin/repositories/risk/lockfile?repoId=7&commit=${COMMIT}&path=package-lock.json`])
  assert.deepEqual([graph.targets, [...graph.nodes.keys()].toSorted()], [['node_modules/ms'], ['link:.', 'node_modules/debug', 'node_modules/ms']], 'through debug')
  assert.equal(currentOf(props), true, 'the first opened, too, as a reaction tells it')
  page.disconnectedCallback()
  assert.equal(currentOf(props), false, 'once a reaction has read the page, too')
  click()
  await assert.rejects(opened[1].load, { message: 'GitHub has it no longer.' })
})

// Each Used in button's click in what `value` draws, `repeat`'s rows too.
function clicksOf(value) {
  if (Array.isArray(value)) return value.flatMap(clicksOf)
  const [items, , template] = value?.['_$litDirective$'] ? value.values : []
  if (typeof template === 'function') return clicksOf([...items].map(item => template(item)))
  if (!value?.strings) return []
  const at = value.strings.join('').includes('risk-used-why') ? value.strings.findIndex(part => part.endsWith('@click=')) : -1
  return at === -1 ? value.values.flatMap(clicksOf) : [value.values[at]]
}

test('Prod\'s lockfiles open what depends on a package there beyond devDependencies; a Stasis kind\'s, what its builds install from its configs\' directories', async t => {
  t.mock.method(ManagedPage.prototype, 'connectedCallback', () => {})
  t.mock.method(ManagedPage.prototype, 'disconnectedCallback', () => {})
  // ms as debug, a dependency, and jest, a devDependency, ask for it; Stasis's run time installs debug and ms, its build steps jest.
  const text = `${JSON.stringify({ name: 'app', version: '1.0.0', lockfileVersion: 3, requires: true, packages: {
    '': { name: 'app', version: '1.0.0', dependencies: { debug: '2.6.9' }, devDependencies: { jest: '1.0.0' } }, 'node_modules/debug': locked('debug', '2.6.9', { ms: '2.0.0' }),
    'node_modules/jest': { ...locked('jest', '1.0.0', { ms: '2.0.0' }), dev: true }, 'node_modules/ms': locked('ms', '2.0.0'),
  } }, null, 2)}\n`
  t.mock.method(globalThis, 'fetch', () => Promise.resolve(Response.json({ text, manifest: null })))
  const page = new (customElements.get('managed-admin-repo-risk'))()
  Object.assign(page, { _state: 'done', _filter: 'all', _tab: 'packages', _query: 'ms' })
  const reached = (path, more = {}) => ({ type: 'stasis', repo: 7, configs: [{ path, ...more, dependencies: [{ name: 'debug', version: '2.6.9', reason: { bundle: 1 } },
    { name: 'ms', version: '2.0.0', reason: { bundle: 1 } }, { name: 'jest', version: '1.0.0', reason: { 'bundle:metro:build': 1 } }] }] })
  for (const line of [
    { type: 'repos', repos: [{ id: 7, fullName: 'org/one' }] },
    { type: 'repo', id: 7, commit: COMMIT, lockfiles: [{ path: 'package-lock.json', format: 'npm' }] },
    { type: 'lockfile', repo: 7, path: 'package-lock.json', format: 'npm', packages: [{ name: 'debug', version: '2.6.9', source: 'registry' },
      { name: 'jest', version: '1.0.0', source: 'registry', dev: true }, { name: 'ms', version: '2.0.0', source: 'registry' }] },
    reached('stasis.config.json'),
  ]) page._apply(line)
  page.connectedCallback()
  // What opens of ms on `kind`'s tab, and the chains it reads.
  const open = async kind => {
    page._kind = kind
    const clicks = clicksOf(page.render())
    assert.equal(clicks.length, 1, kind)
    clicks[0]()
    const props = opened.at(-1)
    const graph = await props.load
    return { only: props.only, partial: graph.partial, nodes: [...graph.nodes.keys()].toSorted() }
  }
  assert.deepEqual(await open('all'), { only: null, partial: false, nodes: ['link:.', 'node_modules/debug', 'node_modules/jest', 'node_modules/ms'] })
  const production = await open('production')
  assert.deepEqual([production.only.production, production.only.label, production.partial, production.nodes],
    [true, 'Prod', true, ['link:.', 'node_modules/debug', 'node_modules/ms']], 'not through jest')
  const runtime = await open('stasis-runtime')
  assert.deepEqual([[...runtime.only.installed].toSorted(), runtime.only.from, runtime.only.label, runtime.partial, runtime.nodes],
    [['debug@2.6.9', 'ms@2.0.0'], ['.'], 'Stasis runtime', true, ['link:.', 'node_modules/debug', 'node_modules/ms']], 'of the versions its run time installs')
  // Built in apps/web, which no importer of the lockfile it names is: from any.
  page._apply(reached('apps/web/stasis.config.json', { lockfiles: ['package-lock.json'] }))
  const named = await open('stasis-runtime')
  assert.deepEqual([named.only.from, named.partial, named.nodes], [['apps/web'], true, ['link:.', 'node_modules/debug', 'node_modules/ms']])
  page.disconnectedCallback()
})
