import assert from 'node:assert/strict'
import { mock, test } from 'node:test'
import { Bundle } from '@exodus/stasis-core/bundle'
import { createBundleMetadata, parseBundleMetadata } from '../common/bundle-metadata.js'
import { bundleWhy, layoutWhy } from '../ui/view/bundle-why.js'

mock.module('../ui/view/dom.js', { namedExports: { makeStackedModalError: cause => new Error('Modal conflict', { cause }) } })
mock.module('../ui/view/tooltip.js', { namedExports: { installShadowTooltipListener() {} } })
await import('../ui/view/dialogs/why-dialog.js')

function text(value) {
  if (Array.isArray(value)) return value.map(text).join('')
  if (value?.strings) return value.strings.reduce((out, part, i) => out + part + text(value.values[i]), '')
  return typeof value === 'string' || typeof value === 'number' ? String(value) : ''
}

test('why titles and captions distinguish all-version queries from exact-version queries', () => {
  const Dialog = customElements.get('why-dialog'), dialog = new Dialog()
  dialog._current = true
  dialog.packageKey = 'dep'
  const nodes = new Map(['1.0.0', '2.0.0', '1.0.0'].map((version, i) => [String(i), { id: String(i), name: 'dep', version, target: true, root: true }]))
  const links = () => new Map([...nodes.keys()].map(id => [id, new Set()]))
  dialog.graph = { nodes, targets: [...nodes.keys()], imports: links(), importedBy: links() }
  dialog.layout = layoutWhy(dialog.graph)
  let markup = text(dialog.render())
  assert.match(markup, /<h3 id="why-title">dep<\/h3>/u)
  assert.match(markup, /3 packages · 3 installations/u)
  assert.doesNotMatch(markup, /of this version|heading-version/u)
  dialog.version = '1.0.0'
  markup = text(dialog.render())
  assert.match(markup, /<span class="heading-version">1\.0\.0<\/span>/u)
  assert.match(markup, /installations of this version/u)
  dialog.graph.targets = []
  assert.match(text(dialog.render()), /metadata for this version/u)
  dialog.version = undefined
  assert.match(text(dialog.render()), /metadata for this package/u)
})

test('intentional trace boundaries do not claim their importer metadata is missing', () => {
  const Dialog = customElements.get('why-dialog'), dialog = new Dialog()
  const node = { id: 'node_modules/@babel/core', name: '@babel/core', ecosystem: 'npm', version: '1.0.0', target: true }
  dialog.graph = { nodes: new Map([[node.id, node]]), imports: new Map([[node.id, new Set()]]), importedBy: new Map([[node.id, new Set()]]) }
  dialog.layout = layoutWhy(dialog.graph)
  for (const boundary of [false, true]) {
    node.traceBoundary = boundary
    assert.equal(text(dialog.renderGraph()).includes('Some chains have no recorded app or entry point.'), !boundary)
    const card = text(dialog.renderNode({ id: node.id, x: 0, y: 0 }, null))
    assert.equal(card.includes('Dependency tracing stops here.'), boundary)
    assert.equal(card.includes('No importer is recorded in this scope.'), !boundary)
  }
})

test('excluded discovery imports do not create false missing-origin notices', async () => {
  const Dialog = customElements.get('why-dialog')
  const executor = 'node_modules/react-native/scripts/codegen/generate-artifacts-executor.js'
  for (const [cut, cycleSize, unknown] of [[true, 0, false], [false, 0, false], [true, 2, false], [true, 12, false], [true, 0, true]]) {
    const cycle = ['node_modules/loader/index.js', ...Array.from({ length: Math.max(0, cycleSize - 2) }, (_, i) => `node_modules/helper-${i}/index.js`), executor]
    const files = [...cycle, 'node_modules/dep/index.js', ...(unknown ? ['node_modules/unknown/index.js'] : [])]
    const modules = new Map(files.map(file => {
      const dir = file === executor ? 'node_modules/react-native' : file.slice(0, -'/index.js'.length)
      return [dir, { name: dir.slice('node_modules/'.length), version: '1.0.0', files: { [file.slice(dir.length + 1)]: 'source' } }]
    }))
    modules.get('node_modules/loader').files['package.json'] = '{}'
    const imports = new Map(files.map(file => [file, new Map()]))
    imports.get(cycle[0]).set('dep', 'node_modules/dep/index.js')
    if (cut) imports.get(executor).set('discovery', 'node_modules/loader/package.json')
    if (cycleSize) for (const [i, file] of cycle.entries()) imports.get(file).set('next', cycle[(i + 1) % cycle.length])
    if (unknown) imports.get('node_modules/unknown/index.js').set('dep', 'node_modules/dep/index.js')
    const details = { kind: 'stasis', integrity: 'discovery-note', size: 1, bundle: new Bundle({ modules, imports: new Map([['node,import', imports]]) }) }
    const metadata = parseBundleMetadata(await createBundleMetadata(details), details.integrity)
    for (const input of [details, metadata]) {
      const originalImports = structuredClone(input.bundle.imports)
      const dialog = new Dialog()
      dialog.graph = bundleWhy(input, { packageKey: 'dep', version: '1.0.0' })
      dialog.layout = layoutWhy(dialog.graph)
      const expectedNotice = !cut || cycleSize > 0 || unknown
      assert.equal(text(dialog.renderGraph()).includes('Some chains have no recorded app or entry point.'), expectedNotice,
        `cut=${cut}, cycleSize=${cycleSize}, unknown=${unknown}: internal exclusions and independent unknown branches do not explain a missing origin`)
      const card = text(dialog.renderNode({ id: 'node_modules/loader', x: 0, y: 0 }, null))
      assert.equal(card.includes('No importer is recorded in this scope.'), !cut)
      assert.equal(card.includes('Dependency tracing stops here.'), cut && cycleSize === 0)
      dialog.layout = layoutWhy(dialog.graph, { expandedCycles: new Set(dialog.layout.boxes.map(box => box.id)) })
      assert.equal(text(dialog.renderGraph()).includes('Some chains have no recorded app or entry point.'), expectedNotice, 'expansion does not change the notice')
      assert.deepEqual(input.bundle.imports, originalImports, 'notice handling does not change shared import data')
    }
  }
})

test('resizing preserves the scroll position of focused cycle toggles and packages on side branches', t => {
  const globals = ['document', 'getComputedStyle', 'ResizeObserver'].map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)])
  t.after(() => {
    for (const [key, descriptor] of globals) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor)
      else delete globalThis[key]
    }
  })
  let resize
  globalThis.document = { documentElement: { clientWidth: 1024 } }
  globalThis.getComputedStyle = () => ({ fontSize: '16px' })
  globalThis.ResizeObserver = class {
    constructor(callback) { resize = callback }
    observe() {}
  }
  const Dialog = customElements.get('why-dialog'), dialog = new Dialog()
  const scroller = { clientWidth: 600, scrollLeft: 0 }
  dialog.renderRoot = { activeElement: null, querySelector: selector => selector === '.graph-scroll' ? scroller : null }
  dialog.layout = { width: 2400 }
  dialog._maxWidth = Math.floor(1024 * .94)
  dialog.updated()
  for (const className of ['cycle-toggle', 'package']) {
    dialog.renderRoot.activeElement = { matches: selector => selector.split(', ').includes(`.${className}`) }
    for (const scrollLeft of [0, 1800]) {
      scroller.scrollLeft = scrollLeft
      resize()
      assert.equal(scroller.scrollLeft, scrollLeft, `${className} remains visible on either side after resize`)
    }
  }
  dialog.renderRoot.activeElement = null
  resize()
  assert.equal(scroller.scrollLeft, 900, 'unfocused graphs still center their chains')
})

test('a lockfile\'s chains: what depends on what from its project and workspaces, read while one <dialog> is open', async () => {
  const { lockfileWhy } = await import('../ui/view/lockfile-why.js')
  const graph = lockfileWhy({ importers: { '.': { dependencies: ['link:packages/cli', 'debug@2.6.9'] }, 'packages/cli': { dependencies: ['ms@2.0.0'] } },
    packages: { 'debug@2.6.9': { name: 'debug', version: '2.6.9', dependencies: ['ms@2.0.0', 'gone@1.0.0'] }, 'ms@2.0.0': { name: 'ms', version: '2.0.0' },
      'ms@2.1.3': { name: 'ms', version: '2.1.3' } } }, { name: 'ms', versions: ['2.0.0'] })
  assert.deepEqual(graph.targets, ['ms@2.0.0'], 'that version alone')
  assert.deepEqual([...graph.importedBy].map(([id, from]) => `${id} < ${[...from].join(', ')}`).toSorted(),
    ['debug@2.6.9 < link:.', 'link:. < ', 'link:packages/cli < link:.', 'ms@2.0.0 < link:packages/cli, debug@2.6.9'])
  assert.deepEqual(['link:.', 'link:packages/cli'].map(id => [graph.nodes.get(id).name, graph.nodes.get(id).root]), [['Project', true], ['packages/cli', true]])

  const Dialog = customElements.get('why-dialog'), dialog = new Dialog()
  Object.assign(dialog, { _current: true, packageKey: 'ms', version: '2.0.0', lockfile: 'org/one/package-lock.json', graph: null })
  const reading = dialog.render()
  assert.match(text(reading), /<p class="empty">Reading org\/one\/package-lock\.json…<\/p>/u)
  dialog._error = 'GitHub has it no longer.'
  const failed = dialog.render()
  assert.match(text(failed), /<p class="empty">org\/one\/package-lock\.json couldn’t be read: GitHub has it no longer\.<\/p>/u)
  Object.assign(dialog, { graph, layout: layoutWhy(graph) })
  const read = dialog.render()
  // Lit keeps the element of a template rendered again: the <dialog> opened.
  assert.ok(reading.strings === read.strings && failed.strings === read.strings, 'one <dialog> as it is read, fails and is read')
  assert.match(text(read), /4 packages · org\/one\/package-lock\.json<\/span>\s*<span>↓ depends on<\/span>/u)
  assert.match(text(dialog.renderNode({ id: 'ms@2.0.0', x: 0, y: 0 }, null)), /Depended on by packages\/cli, debug@2\.6\.9\./u)
  dialog.graph = lockfileWhy({}, { name: 'ms', versions: ['2.0.0'] })
  assert.match(text(dialog.render()), /<p class="empty">This lockfile locks no such version\.<\/p>/u)
})

// Each node by what depends on it, as a graph's importedBy tells.
const dependedOn = graph => [...graph.importedBy].map(([id, from]) => `${id} < ${[...from].toSorted().join(', ')}`).toSorted()

test('a lockfile\'s production chains: none through what only devDependencies need, an importer\'s or a package only they reach; all where none is left', async () => {
  const { lockfileWhy } = await import('../ui/view/lockfile-why.js')
  // jest only the project's devDependencies ask for; debug the tool's alone, though the project's dependencies too; old nothing does.
  const read = { importers: { '.': { dependencies: ['link:packages/tool', 'debug@1.0.0', 'jest@1.0.0'], devDependencies: ['jest@1.0.0'] },
    'packages/tool': { dependencies: ['debug@1.0.0', 'ms@2.0.0'], devDependencies: ['debug@1.0.0'] } },
  packages: { 'debug@1.0.0': { name: 'debug', version: '1.0.0', dependencies: ['ms@2.0.0'] }, 'jest@1.0.0': { name: 'jest', version: '1.0.0', dependencies: ['ms@2.0.0'], dev: true },
    'ms@2.0.0': { name: 'ms', version: '2.0.0' }, 'old@1.0.0': { name: 'old', version: '1.0.0', dependencies: ['ms@2.0.0'] } } }
  const all = lockfileWhy(read, { name: 'ms', versions: ['2.0.0'] })
  assert.deepEqual([dependedOn(all), all.partial], [['debug@1.0.0 < link:., link:packages/tool', 'jest@1.0.0 < link:.', 'link:. < ', 'link:packages/tool < link:.',
    'ms@2.0.0 < debug@1.0.0, jest@1.0.0, link:packages/tool, old@1.0.0', 'old@1.0.0 < '], false], 'all of it, unasked')
  const production = lockfileWhy(read, { name: 'ms', versions: ['2.0.0'], only: { production: true } })
  assert.deepEqual([dependedOn(production), production.targets, production.partial], [['debug@1.0.0 < link:.', 'link:. < ', 'link:packages/tool < link:.',
    'ms@2.0.0 < debug@1.0.0, link:packages/tool'], ['ms@2.0.0'], true])
  const jest = lockfileWhy(read, { name: 'jest', only: { production: true } })
  assert.deepEqual([dependedOn(jest), jest.partial], [['jest@1.0.0 < link:.', 'link:. < '], false], 'all of it where only devDependencies need it')
  // npm 6's project without its package.json: only its packages tell.
  const inferred = lockfileWhy({ importers: { '.': { dependencies: ['a', 'b'] } }, packages: { a: { name: 'a', version: '1.0.0', dependencies: ['ms'] },
    b: { name: 'b', version: '1.0.0', dependencies: ['ms'], dev: true }, ms: { name: 'ms', version: '2.0.0' } } }, { name: 'ms', only: { production: true } })
  assert.deepEqual(dependedOn(inferred), ['a < link:.', 'link:. < ', 'ms < a'])
})

test('a lockfile\'s chains of what a Stasis build installs: of those versions alone, from its configs\' directories, else any importer; all where they reach no copy', async () => {
  const { lockfileWhy } = await import('../ui/view/lockfile-why.js')
  const read = { importers: { '.': { dependencies: ['link:apps/web', 'link:apps/server', 'jest@1.0.0'] }, 'apps/web': { dependencies: ['react@18.0.0'] },
    'apps/server': { dependencies: ['react@18.0.0', 'express@4.0.0'] } },
  packages: { 'react@18.0.0': { name: 'react', version: '18.0.0', dependencies: ['loose@1.0.0'] }, 'express@4.0.0': { name: 'express', version: '4.0.0', dependencies: ['loose@1.0.0'] },
    'jest@1.0.0': { name: 'jest', version: '1.0.0', dependencies: ['loose@1.0.0'] }, 'loose@1.0.0': { name: 'loose', version: '1.0.0' } } }
  const loose = (installed, from) => lockfileWhy(read, { name: 'loose', only: { installed: new Set(installed), from } })
  const web = loose(['react@18.0.0', 'loose@1.0.0'], ['apps/web'])
  assert.deepEqual([dependedOn(web), web.partial], [['link:apps/web < ', 'loose@1.0.0 < react@18.0.0', 'react@18.0.0 < link:apps/web'], true], 'apps/web\'s alone')
  assert.equal(web.nodes.get('link:apps/web').root, true)
  for (const from of [[], ['apps/gone']]) {
    assert.deepEqual(dependedOn(loose(['react@18.0.0', 'loose@1.0.0'], from)), ['link:. < ', 'link:apps/server < link:.', 'link:apps/web < link:.',
      'loose@1.0.0 < react@18.0.0', 'react@18.0.0 < link:apps/server, link:apps/web'], `from any importer: ${from}`)
  }
  assert.deepEqual(dependedOn(loose(['express@4.0.0', 'loose@1.0.0'], ['apps/web'])), ['link:. < ', 'link:apps/server < link:.', 'express@4.0.0 < link:apps/server',
    'loose@1.0.0 < express@4.0.0'].toSorted(), 'from any importer where its directories\' reach none')
  const none = loose(['loose@1.0.0'], ['apps/web'])
  assert.deepEqual([none.partial, none.targets, none.nodes.size], [false, ['loose@1.0.0'], 7], 'all where none of what it installs leads to it')
  // A yarn.lock of workspaces has no importers: what it installs, wherever from.
  const yarn = lockfileWhy({ packages: read.packages }, { name: 'loose', only: { installed: new Set(['react@18.0.0', 'loose@1.0.0']), from: ['.'] } })
  assert.deepEqual([dependedOn(yarn), yarn.partial], [['loose@1.0.0 < react@18.0.0', 'react@18.0.0 < '], true])
})

test('a lockfile\'s part is told after its installations, and why all is drawn where that part reaches no copy', async () => {
  const { lockfileWhy } = await import('../ui/view/lockfile-why.js')
  const read = { importers: { '.': { dependencies: ['debug@1.0.0', 'jest@1.0.0'], devDependencies: ['jest@1.0.0'] } },
    packages: { 'debug@1.0.0': { name: 'debug', version: '1.0.0', dependencies: ['ms@2.0.0'] }, 'jest@1.0.0': { name: 'jest', version: '1.0.0', dependencies: ['ms@2.1.3'], dev: true },
      'ms@2.0.0': { name: 'ms', version: '2.0.0' }, 'ms@2.1.3': { name: 'ms', version: '2.1.3' } } }
  const only = { production: true, label: 'Prod', whole: 'Only devDependencies need it in this lockfile, so all of its chains there are drawn.' }
  const Dialog = customElements.get('why-dialog'), dialog = new Dialog()
  const shown = (version, part = only) => {
    const graph = lockfileWhy(read, { name: 'ms', versions: [version], only: part })
    Object.assign(dialog, { _current: true, packageKey: 'ms', version, lockfile: 'org/one/package-lock.json', only: part, graph, layout: layoutWhy(graph) })
    return text(dialog.render())
  }
  assert.match(shown('2.0.0'), /3 packages · Prod · org\/one\/package-lock\.json<\/span>/u)
  assert.doesNotMatch(shown('2.0.0'), /class="note"/u)
  const whole = shown('2.1.3')
  assert.match(whole, /3 packages · org\/one\/package-lock\.json<\/span>/u, 'not told Prod\'s')
  assert.match(whole, /<p class="note">Only devDependencies need it in this lockfile, so all of its chains there are drawn\.<\/p>/u)
  assert.doesNotMatch(shown('2.1.3', null), /class="note"|Prod/u, 'nor any part unasked')
})

test('a lockfile read once its dialog closed is kept nowhere, as no observer of it would be let go', async t => {
  const Dialog = customElements.get('why-dialog'), dialog = new Dialog()
  t.mock.method(Object.getPrototypeOf(Dialog.prototype), 'connectedCallback', () => {})
  let read
  Object.assign(dialog, { lockfile: 'org/one/package-lock.json', load: new Promise(resolve => { read = resolve }), isCurrent: () => true })
  dialog.connectedCallback()
  dialog.disconnectedCallback()
  read({ nodes: new Map(), imports: new Map(), importedBy: new Map(), targets: [] })
  await new Promise(setImmediate)
  assert.deepEqual([dialog.graph, dialog.layout, dialog._resize], [null, undefined, undefined])
})
