// A lockfile a scan's package or advisory is used in opens what depends on it
// there (ui/managed/repository-risk.js) in the bundles' dependency chains
// dialog, read at the commit scanned; its link on GitHub an arrow beside it.
import './_polyfills.js'
import assert from 'node:assert/strict'
import { mock, test } from 'node:test'
import { autorun } from '@rray/frontend/state-management'
import { sri } from './_managed-npm.js'

const dialogs = await import('../ui/view/lazy-dialogs.js')
const opened = []
mock.module('../ui/view/lazy-dialogs.js', { namedExports: { ...dialogs, openWhyDialog: props => { opened.push(props); return Promise.resolve(null) } } })
const { LOCK, advisoriesLine, advisoryOf, drawn, locked, lockfileLine, repoLine, riskPage } = await import('./_managed-repository-risk-ui.js')
const { ManagedPage } = await import('../ui/managed/page.js')

const COMMIT = 'c'.repeat(40)
// The text of an npm lockfile of an app of `dependencies`, which locks `packages`.
const lockfileText = (dependencies, packages) => `${JSON.stringify({ name: 'app', version: '1.0.0', lockfileVersion: 3, requires: true, packages: { '': { name: 'app', version: '1.0.0', ...dependencies },
  ...Object.fromEntries(packages.map(([name, version, more]) => [`node_modules/${name}`,
    { version, resolved: `https://registry.npmjs.org/${name}/-/${name}-${version}.tgz`, integrity: sri(name), license: 'MIT', ...more }])) } }, null, 2)}\n`

// The lines of a scan of a package-lock.json locking `packages`, and the page once told an advisory of ms 2.0.0 there.
const readLines = (...packages) => [{ type: 'repos', repos: [{ id: 7, fullName: 'org/one' }] }, repoLine([LOCK], 7, 'c'), lockfileLine(LOCK, packages, 7)]
const scanned = () => riskPage({ _filter: 'all', _tab: 'packages' }, [...readLines(locked('ms', '2.0.0')), advisoriesLine(LOCK, [advisoryOf('ms', ['2.0.0'])], 7)])

// The page alone connected, not what every page of Manage does then.
function connect(t, page) {
  t.mock.method(ManagedPage.prototype, 'connectedCallback', () => {})
  t.mock.method(ManagedPage.prototype, 'disconnectedCallback', () => {})
  page.connectedCallback()
}

// Whether the dialog `props` opened is current as it reads it, in a reaction,
// as well as outside one.
function currentOf(props) {
  let current = null
  autorun(() => { current = props.isCurrent() })()
  assert.equal(props.isCurrent(), current, 'in a reaction as outside one')
  return current
}

// Each Used in button's click in what `value` draws, `repeat`'s rows too.
function clicksOf(value) {
  if (Array.isArray(value)) return value.flatMap(clicksOf)
  const [items, , template] = value?.['_$litDirective$'] ? value.values : []
  if (typeof template === 'function') return clicksOf([...items].map(item => template(item)))
  if (!value?.strings) return []
  const at = value.strings.join('').includes('risk-used-why') ? value.strings.findIndex(part => part.endsWith('@click=')) : -1
  return at === -1 ? value.values.flatMap(clicksOf) : [value.values[at]]
}

test('a package\'s or advisory\'s lockfile opens what depends on it there, its link on GitHub an arrow beside it', () => {
  const page = scanned()
  for (const tab of ['packages', 'advisories']) {
    page._tab = tab
    assert.match(drawn(page), new RegExp(String.raw`<button type="button" class="risk-name risk-used-why" aria-haspopup="dialog" aria-label=What depends on ms in ` +
      String.raw`org/one/package-lock\.json[^]*?</button><a class="risk-used-external" href=https://github\.com/org/one/blob/${COMMIT}/package-lock\.json target="_blank"\s+` +
      String.raw`rel="noopener noreferrer" aria-label=org/one/package-lock\.json on GitHub><svg class="external-link-icon"`, 'u'), tab)
  }
})

test('what depends on it is read at the commit scanned, in a dialog that closes once the page isn\'t shown, or says why it couldn\'t be read', async t => {
  const text = lockfileText({ dependencies: { debug: '2.6.9' } }, [['debug', '2.6.9', { dependencies: { ms: '2.0.0' } }], ['ms', '2.0.0']])
  const answers = [Response.json({ text, manifest: null }), Response.json({ error: 'github-not-found' }, { status: 404 })], asked = []
  t.mock.method(globalThis, 'fetch', url => { asked.push(url); return Promise.resolve(answers.shift()) })
  const page = scanned()
  connect(t, page)
  const click = () => clicksOf(page._packageRow([...page._packages.values()][0], page._lockfileLinks(), false))[0]()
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

test('Prod\'s lockfiles open what depends on a package there beyond devDependencies; a Stasis kind\'s, what its builds install from its configs\' directories', async t => {
  // ms as debug, a dependency, and jest, a devDependency, ask for it; Stasis's run time installs debug and ms, its build steps jest.
  const text = lockfileText({ dependencies: { debug: '2.6.9' }, devDependencies: { jest: '1.0.0' } }, [['debug', '2.6.9', { dependencies: { ms: '2.0.0' } }],
    ['jest', '1.0.0', { dependencies: { ms: '2.0.0' }, dev: true }], ['ms', '2.0.0']])
  t.mock.method(globalThis, 'fetch', () => Promise.resolve(Response.json({ text, manifest: null })))
  const reached = (path, more = {}) => ({ type: 'stasis', repo: 7, configs: [{ path, ...more, dependencies: [{ name: 'debug', version: '2.6.9', reason: { bundle: 1 } },
    { name: 'ms', version: '2.0.0', reason: { bundle: 1 } }, { name: 'jest', version: '1.0.0', reason: { 'bundle:metro:build': 1 } }] }] })
  const page = riskPage({ _filter: 'all', _tab: 'packages', _query: 'ms' }, [
    ...readLines(locked('debug', '2.6.9'), locked('jest', '1.0.0', { dev: true }), locked('ms', '2.0.0')), reached('stasis.config.json')])
  connect(t, page)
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
