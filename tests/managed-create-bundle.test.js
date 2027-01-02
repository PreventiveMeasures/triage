import assert from 'node:assert/strict'
import { setImmediate } from 'node:timers/promises'
import { test } from 'node:test'
import './_polyfills.js'
import { ManagedCreateBundle } from '../ui/managed/create-bundle.js'
import { RevisionSelect } from '../ui/view/revision-select.js'
import { answerFetch } from './_fetch.js'
import { templateText, templates } from './_lit.js'

const commit = 'a'.repeat(40)
const entries = [{ name: 'entry.ts', path: 'src/entry.ts', type: 'file' }]

// The URLs asked of the server, answered by `route`: a listing's, say, with
// what `more` has of its path besides its entries.
function serve(t, route) {
  const calls = []
  answerFetch(t, (path, init) => {
    const url = new URL(path, 'https://test.invalid')
    calls.push(url)
    return route(url, init)
  })
  return calls
}
const listing = more => ({ searchParams }) => ({ commit, entries, ...more?.(searchParams.get('path')) })
// The requests made, each answered once it is resolved or rejected.
function waiting(t) {
  const pending = []
  serve(t, (_url, { signal }) => new Promise((resolve, reject) => { pending.push({ resolve, reject, signal }) }))
  return pending
}
const refsOf = calls => calls.map(url => url.searchParams.get('ref'))
// A picker of repository 1's files at a revision.
function picker(kind = 'branch', name = 'main') {
  const page = new ManagedCreateBundle()
  page._repoId = 1
  page.changeRevision(kind, name)
  return page
}
// What a template binds after the `part` of its markup.
const bound = (view, part) => view.values[view.strings.findIndex(string => string.includes(part))]
const suggestionsOf = page => templates(page.render()).filter(template => template.strings[0].includes('class="package-suggestions"'))
const markupHas = (view, part) => templates(view).some(template => template.strings.join('').includes(part))
const suggestsConfigured = page => templates(page.render()).some(template => template.values.includes('Configured entry points'))
// The builds a page asks for, each stored at once.
const submitted = page => {
  const calls = []
  page.createBundle = input => { calls.push(input); return Promise.resolve({ id: 'stored' }) }
  page.dispatchEvent = () => true
  return calls
}

test('repository selection loads refs and default contents in one request and seeds immutable navigation', async t => {
  const files = [{ name: 'z.ts', path: 'z.ts', type: 'file' }, { name: 'src', path: 'src', type: 'dir' }]
  const calls = serve(t, (url, { signal }) => {
    assert.equal(url.pathname, '/api/admin/repositories/refs')
    assert.equal(url.searchParams.get('withDefault'), 'true')
    assert.equal(signal.aborted, false)
    return { defaultBranch: 'release', branches: ['develop'], tags: ['v1'],
      defaultContents: { path: '', commit, entries: files, limited: true, packageEntryPoints: ['z.ts'], solidityEntryPoints: ['Root.sol'], soliditySuggestionsLimited: true } }
  })
  const page = new ManagedCreateBundle()
  await page.selectRepository(1)
  assert.equal(calls.length, 1)
  assert.deepEqual(page._refs, { defaultBranch: 'release', branches: ['develop'], tags: ['v1'] })
  assert.equal(page._refName, 'release')
  assert.equal(page._commit, commit)
  assert.deepEqual(page._directory.entries, [files[1], files[0]])
  assert.deepEqual([...page._selected], ['z.ts', 'Root.sol'])
  assert.equal(page._directory.limited, true)
  assert.equal(page._directory.soliditySuggestionsLimited, true)
  await page.loadDirectory('')
  assert.equal(calls.length, 1, 'initial contents seeds the same commit-pinned cache as normal navigation')
})

test('a repository opens at the directory refs name in the root’s place, as if browsed to from the root', async t => {
  const root = [{ name: 'packages', path: 'packages', type: 'dir' }, { name: 'package.json', path: 'package.json', type: 'file' }]
  const app = [{ name: 'index.ts', path: 'packages/app/index.ts', type: 'file' }, { name: 'stasis.config.json', path: 'packages/app/stasis.config.json', type: 'file' }]
  let configContents = { path: 'packages/app', commit, entries: app, limited: false, configEntryPoints: ['packages/app/index.ts'] }
  const calls = serve(t, () => ({ defaultBranch: 'main', branches: ['main'], tags: [],
    defaultContents: { path: '', commit, entries: root, limited: false, packageEntryPoints: ['src/index.ts'] }, configContents }))
  const page = new ManagedCreateBundle()
  await page.selectRepository(1)
  assert.equal(page._path, 'packages/app')
  assert.equal(page._commit, commit)
  assert.deepEqual(page._directory.entries, app)
  assert.deepEqual([...page._selected], ['packages/app/index.ts'], 'its entries in place of the root’s suggestions, as browsing there selects them')
  assert.equal(page.configOf(), 'packages/app')
  assert.match(templateText(page.renderBrowser()), /aria-label="Repository directory">.*>Repository<\/button>.*>packages<\/button>.*aria-current=location.*>app<\/button><\/nav>/su,
    'its path from the root, each part to browse back to')
  await page.loadDirectory('')
  assert.equal(page._path, '')
  assert.deepEqual(page._directory.entries, [root[0], root[1]])
  assert.deepEqual([...page._selected], ['packages/app/index.ts'])
  await page.loadDirectory('packages/app')
  assert.deepEqual(page._directory.entries, app)
  assert.equal(calls.length, 1, 'both directories are kept, to browse between without reading either again')

  configContents = { ...configContents, commit: 'b'.repeat(40) }
  await page.selectRepository(2)
  assert.equal(page._path, '', 'none of another commit than the root’s')
  assert.deepEqual([...page._selected], ['src/index.ts'])
})

test('late combined refs cannot overwrite a newer repository, revision, or detached view', async t => {
  const pending = waiting(t)
  const data = { defaultBranch: 'main', branches: ['main'], tags: [], defaultContents: { commit, entries, limited: false, packageEntryPoints: ['old.ts'] } }
  const page = new ManagedCreateBundle()
  const first = page.selectRepository(1)
  const second = page.selectRepository(2)
  assert.equal(pending[0].signal.aborted, true)
  pending[0].resolve(data)
  await first
  assert.equal(page._repoId, 2)
  assert.equal(page._directory.entries, null)
  pending[1].resolve({ ...data, defaultBranch: 'release' })
  await second
  assert.equal(page._refName, 'release')
  assert.equal(page._commit, commit)
  const third = page.selectRepository(3)
  page.changeRevision('commit', 'b'.repeat(40))
  assert.equal(pending[2].signal.aborted, true)
  pending[2].resolve(data)
  await third
  assert.equal(page._refName, 'b'.repeat(40))
  assert.equal(page._directory.entries, null)
  assert.equal(page._selected.size, 0)
  const fourth = page.selectRepository(4)
  page.disconnectedCallback()
  pending[3].resolve(data)
  await fourth
  assert.equal(page._directory.entries, null)
  assert.equal(page._commit, '')
})

test('a combined response with no default or branches leaves the picker ready for a typed revision', async t => {
  const calls = serve(t, () => ({ defaultBranch: '', branches: [], tags: [], defaultContents: null }))
  const page = new ManagedCreateBundle()
  await page.selectRepository(1)
  assert.equal(calls.length, 1)
  assert.equal(page._refName, '')
  assert.equal(page._directory.entries, null)
  assert.equal(page._refsError, '')
  assert.equal(page._loadingRefs, false)
})

test('bundle conditions default to Node.js and changes preserve selected files and cached directories', async t => {
  const calls = serve(t, listing())
  const page = picker()
  assert.deepEqual(page._bundleConditions, { preset: 'node', conditions: ['node'], platforms: [] })
  await page.loadDirectory('src')
  page.toggleFile('src/entry.ts')
  const detail = { preset: 'metro', conditions: ['react-native', 'development'], platforms: ['ios'] }
  bound(page.render(), '@conditions-change=')({ detail })
  assert.deepEqual(page._bundleConditions, detail)
  await page.loadDirectory('src')
  assert.equal(calls.length, 1, 'condition changes do not invalidate the immutable directory cache')
  assert.deepEqual([...page._selected], ['src/entry.ts'])
  assert.equal(page._commit, commit)
})

test('creation submits pinned entries and conditions once, and stays busy while opening the stored bundle', async () => {
  const page = new ManagedCreateBundle()
  page._repoId = 1
  page._commit = commit
  page._selected = new Set(['src/entry.ts'])
  const calls = [], created = Promise.withResolvers(), events = []
  page.createBundle = input => { calls.push(input); return created.promise }
  page.dispatchEvent = event => events.push(event)
  const pending = page.buildBundle()
  assert.equal(page._building, true)
  await page.buildBundle()
  assert.equal(calls.length, 1)
  assert.deepEqual(calls[0], { repoId: 1, commit, entries: ['src/entry.ts'], conditions: page._bundleConditions })
  const result = { id: 'stored-bundle', filename: 'org-repo.src.aaaaaaa.stasis.code.br' }
  created.resolve(result)
  await pending
  assert.equal(page._building, false)
  assert.equal(events[0].type, 'bundle-created')
  assert.deepEqual(events[0].detail, result)
  await setImmediate()
  const view = page.render()
  assert.equal(bound(view, '?inert='), true, 'the form stays inert after creation succeeds')
  assert.equal(bound(view, 'slot="actions"'), true, 'the create button stays disabled while the bundle loads')
  assert.ok(view.values.includes('Opening…'))
  const status = templates(view).find(template => template.strings.some(string => string.includes('class="message" role="status">')))
  assert.ok(status.values.includes('Opening bundle…'))
  await page.buildBundle()
  assert.equal(calls.length, 1, 'a second activation during navigation cannot recreate the bundle')
  page.disconnectedCallback()
  assert.equal(bound(page.render(), '?inert='), false)
})

test('creation preserves selections after failures and cancels when the page detaches', async () => {
  const page = new ManagedCreateBundle()
  page._repoId = 1
  page._commit = commit
  page._selected = new Set(['entry.js'])
  page.createBundle = () => Promise.reject(new Error('Build failed'))
  await page.buildBundle()
  assert.equal(page._buildError, 'Build failed')
  assert.deepEqual([...page._selected], ['entry.js'])
  const view = page.render()
  assert.equal(bound(view, '?inert='), false)
  assert.equal(bound(view, 'slot="actions"'), false, 'failed creation remains retryable')
  const created = Promise.withResolvers()
  let signal
  page.createBundle = (_input, value) => { signal = value; return created.promise }
  page.dispatchEvent = () => assert.fail('detached creation must not navigate')
  const pending = page.buildBundle()
  page.disconnectedCallback()
  assert.equal(signal.aborted, true)
  created.resolve({ id: 'stale' })
  await pending
  assert.equal(page._building, false)
})

test('conditions depend on selected JS/TS entry-file extensions, including mixed selections', () => {
  const page = new ManagedCreateBundle()
  const shown = () => bound(page.render(), '.showConditions=')
  assert.equal(shown(), false)
  for (const path of ['Contract.sol', 'src/main.rs', 'package.json', 'dir.js/source.sol', 'app.js.map', 'app.tsx.map', 'source.json']) {
    page.toggleFile(path)
    assert.equal(shown(), false, path)
  }
  for (const path of ['index.js', 'index.mjs', 'index.cjs', 'index.ts', 'index.mts', 'index.cts', 'src/INDEX.JS',
    'component.jsx', 'component.tsx', 'component.mjsx', 'component.cjsx', 'component.mtsx', 'component.ctsx', 'src/COMPONENT.TSX']) {
    page.toggleFile(path)
    assert.equal(shown(), true, path)
    page.toggleFile(path)
    assert.equal(shown(), false, `last script removed: ${path}`)
  }
  page.toggleFile('one.js')
  page.toggleFile('two.ts')
  page.toggleFile('one.js')
  assert.equal(shown(), true)
  page.clearFiles()
  assert.equal(shown(), false)
})

test('the picker and its revisions install the shared tooltip listener on their own roots', () => {
  for (const element of [Object.assign(new ManagedCreateBundle(), { loadRepositories() {} }), new RevisionSelect()]) {
    const heard = []
    element.renderRoot = { addEventListener: type => heard.push(type) }
    element.firstUpdated()
    assert.deepEqual(heard, ['mouseover', 'mouseout', 'scroll'])
    element.firstUpdated()
    assert.equal(heard.length, 3, 'once')
  }
})

test('the commit link opens the current directory at the pinned commit on GitHub', () => {
  const page = new ManagedCreateBundle()
  page._repos = [{ repoId: 1, fullName: 'org/repo' }]
  page._repoId = 1
  page._refName = 'main'
  const link = () => templates(page.render()).find(template => template.strings[0].includes('class="commit-link"'))
  assert.equal(link(), undefined, 'do not link before resolving the revision')
  page._commit = commit
  assert.equal(link().values[0], `https://github.com/org/repo/tree/${commit}`)
  assert.match(link().strings.join(''), /target="_blank" rel="noopener noreferrer"/u)
  assert.match(link().strings.join(''), /data-tooltip-icon="commit"/u, 'its full hash tooltip leads with the commit icon')
  page._path = 'src/a #?%/nested'
  assert.equal(link().values[0], `https://github.com/org/repo/tree/${commit}/src/a%20%23%3F%25/nested`)
  page.changeRevision('tag', 'v1')
  assert.equal(link(), undefined, 'do not retain a link to the previous commit while loading a revision')
})

test('the revision field rings where the keyboard moved focus into it, as the repository picker does, not where a pointer did', () => {
  const select = new RevisionSelect()
  const form = () => select.render()
  const [, pointerDown, focusIn, focusOut] = form().values
  pointerDown()
  focusIn()
  assert.equal(form().values[0], 'revision', 'a click focuses it ringless, as the name it then focuses')
  select._onKey()
  focusIn()
  assert.equal(form().values[0], 'revision keyboard', 'Tab into it rings')
  pointerDown()
  assert.equal(form().values[0], 'revision', 'a click in it, focused already, clears the ring')
  select._onKey()
  focusIn()
  focusOut({ currentTarget: { contains: () => false }, relatedTarget: null })
  assert.equal(form().values[0], 'revision', 'leaving it clears the ring')
})

test('branch suggestions put the default first, retain filtering, and leave tag order unchanged', () => {
  const select = new RevisionSelect()
  select.refs = { defaultBranch: 'main', branches: ['develop', 'main', 'release'], tags: ['v1', 'v2'] }
  assert.deepEqual(select.suggestions(), ['main', 'develop', 'release'])
  select._query = 're'
  assert.deepEqual(select.suggestions(), ['release'])
  select._query = ''
  select.refs.branches = ['develop']
  assert.deepEqual(select.suggestions(), ['main', 'develop'], 'default remains available when outside the first page of branch suggestions')
  select.kind = 'tag'
  assert.deepEqual(select.suggestions(), ['v1', 'v2'])
})

test('branch suggestions collapse prefixes with more than two branches until a query filters them', () => {
  const select = new RevisionSelect()
  select.refs = { defaultBranch: 'claude/main', branches: ['claude/a', 'dev', 'claude/b', 'fix/x', 'claude/c', 'fix/y', 'claude/main'], tags: [] }
  assert.deepEqual(select.entries(), [{ name: 'claude/main' }, { name: 'dev' }, { name: 'fix/x' }, { name: 'fix/y' },
    { prefix: 'claude', count: 3, expanded: false }], 'the default branch stays first and outside its prefix')
  select.toggleGroup('claude')
  assert.deepEqual(select.entries().slice(4), [{ prefix: 'claude', count: 3, expanded: true },
    { name: 'claude/a', label: 'a', group: 'claude' }, { name: 'claude/b', label: 'b', group: 'claude' }, { name: 'claude/c', label: 'c', group: 'claude' }])
  select.toggleGroup('claude')
  assert.equal(select.entries().length, 5)
  select._query = 'b'
  assert.deepEqual(select.entries(), [{ name: 'claude/b' }], 'a query lists matching branches in full')
  select._query = ''
  select.kind = 'tag'
  select.refs.tags = ['a/1', 'a/2', 'a/3']
  assert.deepEqual(select.entries(), [{ name: 'a/1' }, { name: 'a/2' }, { name: 'a/3' }], 'tags never group')
})

test('version branches lead newest first, plain lines before suffixed ones, in groups too', () => {
  const select = new RevisionSelect()
  select.refs = { defaultBranch: 'main', tags: [], branches: ['canary-base', 'main', 'v0.10', 'v0.12', 'v0.7.4-release', 'v1.x', 'v10.x',
    'v18.x-staging', 'v20.x', 'v20.x-staging', 'v22.23.2-proposal', 'v22.x', 'v22.x-staging', 'v9.x', 'release/1.2', 'release/1.10', 'release/next'] }
  assert.deepEqual(select.suggestions(), ['main', 'v22.x', 'v20.x', 'v10.x', 'v9.x', 'v1.x', 'v0.12', 'v0.10',
    'v22.x-staging', 'v22.23.2-proposal', 'v20.x-staging', 'v18.x-staging', 'v0.7.4-release', 'canary-base', 'release/1.2', 'release/1.10', 'release/next'])
  select.toggleGroup('release')
  assert.deepEqual(select.entries().slice(-3).map(entry => entry.name), ['release/1.10', 'release/1.2', 'release/next'])
})

test('a revision picked, typed, switched or submitted reaches the picker as what made it', () => {
  const page = new ManagedCreateBundle()
  const browsed = []
  page.loadDirectory = (path, fresh) => { browsed.push([path, fresh ?? false, page._refKind, page._refName]); return Promise.resolve() }
  page._repoId = 1
  page._refs = { defaultBranch: 'main', branches: ['main', 'develop'], tags: ['v1'] }
  page.revisionChanged({ detail: { how: 'pick', kind: 'branch', name: 'develop' } })
  page.revisionChanged({ detail: { how: 'kind', kind: 'tag', name: '' } })
  page.revisionChanged({ detail: { how: 'input', kind: 'tag', name: 'v1' } })
  page.revisionChanged({ detail: { how: 'submit', kind: 'tag', name: 'v1' } })
  assert.deepEqual(browsed, [['', false, 'branch', 'develop'], ['', false, 'tag', 'v1'], ['', true, 'tag', 'v1']])
  const select = new RevisionSelect()
  const events = []
  select.dispatchEvent = event => { events.push(event.detail); return true }
  select.refs = page._refs
  select.pick('develop')
  select.pickKind('branch')
  select.pickKind('commit')
  assert.deepEqual(events, [{ how: 'pick', kind: 'branch', name: 'develop' }, { how: 'kind', kind: 'commit', name: '' }], 'the kind shown is no change')
})

test('the creation picker loads managed repositories and never selects a filtered-out initial repository', async t => {
  const allowed = { repoId: 2, fullName: 'org/allowed' }
  const calls = serve(t, ({ pathname }) => pathname.endsWith('/browsable') ? { repos: [allowed] }
    : pathname.endsWith('/refs') ? { defaultBranch: 'main', branches: ['main'], tags: [] } : { commit, entries })
  const page = new ManagedCreateBundle()
  page.initialRepoId = 1
  assert.deepEqual(page._repos, [])
  await page.loadRepositories()
  assert.deepEqual(page._repos, [allowed])
  assert.equal(page._repoId, null)
  assert.deepEqual(calls.map(url => url.pathname), ['/api/admin/repositories/browsable'])
  page.initialRepoId = 2
  await page.loadRepositories()
  await setImmediate()
  assert.equal(page._repoId, 2)
  assert.deepEqual(page._directory.entries, entries)
})

test('failed or cancelled repository listing does not expose stale picker options', async t => {
  const page = new ManagedCreateBundle()
  page._repos = [{ repoId: 1, fullName: 'org/stale' }]
  serve(t, () => Response.json({}, { status: 502 }))
  await page.loadRepositories()
  assert.deepEqual(page._repos, [])
  assert.match(page._reposError, /load repositories/u)
  const listed = Promise.withResolvers()
  serve(t, () => listed.promise)
  const loading = page.loadRepositories()
  page.disconnectedCallback()
  listed.resolve({ repos: [{ repoId: 1, fullName: 'org/stale' }] })
  await loading
  assert.deepEqual(page._repos, [])
})

test('selecting a repository browses its default branch and revision selections browse automatically', async t => {
  const calls = serve(t, ({ pathname }) => pathname.endsWith('/refs') ? { defaultBranch: 'release', branches: ['develop', 'main'], tags: ['v1'] } : { commit, entries })
  const page = new ManagedCreateBundle()
  await page.selectRepository(1)
  await setImmediate()
  assert.equal(page._refKind, 'branch')
  assert.equal(page._refName, 'release')
  assert.equal(refsOf(calls)[1], 'heads/release')
  assert.deepEqual(page._directory.entries, entries)

  page.toggleFile('src/entry.ts')
  page.editRevision('develop')
  await setImmediate()
  assert.equal(refsOf(calls)[2], 'heads/develop')
  assert.equal(page._selected.size, 0)
  page.selectRevisionType('tag')
  assert.equal(page._directory.entries, null)
  page.editRevision('v1')
  await setImmediate()
  assert.equal(refsOf(calls)[3], 'tags/v1')
  page.selectRevisionType('branch')
  await setImmediate()
  assert.equal(refsOf(calls)[4], 'heads/release')
  page.toggleFile('src/entry.ts')
  page.selectRevisionType('branch')
  assert.equal(calls.length, 5)
  assert.equal(page._selected.size, 1)
})

test('typed revisions browse after a pause and pending browsing is cancelled when context changes', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const calls = serve(t, listing())
  const page = new ManagedCreateBundle()
  page._repoId = 1
  page.editRevision('feature/o')
  t.mock.timers.tick(300)
  page.editRevision('feature/one')
  t.mock.timers.tick(349)
  assert.equal(calls.length, 0)
  t.mock.timers.tick(1)
  await setImmediate()
  assert.deepEqual(refsOf(calls), ['heads/feature/one'])

  page.selectRevisionType('commit')
  page.editRevision('abc')
  t.mock.timers.tick(350)
  assert.match(page._error, /commit SHA/u)
  assert.equal(calls.length, 1)
  page.editRevision(commit)
  t.mock.timers.tick(350)
  await setImmediate()
  assert.equal(refsOf(calls)[1], commit)

  page.editRevision('b'.repeat(40))
  await page.selectRepository(null)
  t.mock.timers.tick(350)
  assert.equal(calls.length, 2)
  page._repoId = 1
  page.editRevision('feature/two')
  page.selectRevisionType('tag')
  t.mock.timers.tick(350)
  assert.equal(calls.length, 2)
  page.editRevision('v2')
  page.disconnectedCallback()
  t.mock.timers.tick(350)
  assert.equal(calls.length, 2)
})

test('entry points persist across directories, requests use the pinned commit, and revision changes reset selection', async t => {
  const calls = serve(t, listing())
  const page = picker('branch', 'feature/one')
  await page.loadDirectory('src')
  page.toggleFile('src/entry.ts')
  await page.loadDirectory('')
  assert.deepEqual([...page._selected], ['src/entry.ts'])
  assert.deepEqual(refsOf(calls), ['heads/feature/one', commit])
  page.changeRevision('tag', 'v1')
  assert.equal(page._selected.size, 0)
  assert.equal(page._directory.entries, null)
  await page.loadDirectory('')
  assert.equal(refsOf(calls)[2], 'tags/v1')
  page.changeRevision('commit', 'not-a-sha')
  await page.loadDirectory('')
  assert.match(page._error, /commit SHA/u)
  assert.equal(calls.length, 3)
})

test('directory navigation reuses pinned listings with their sorting, limits, and selection', async t => {
  const calls = serve(t, listing(path => path === '' ? { limited: true, entries: [{ name: 'z.ts', path: 'z.ts', type: 'file' }, { name: 'src', path: 'src', type: 'dir' }] }
    : { limited: false }))
  const page = picker()
  await page.loadDirectory('')
  const root = page._directory.entries
  assert.deepEqual(root.map(entry => entry.name), ['src', 'z.ts'])
  await page.loadDirectory('src')
  page.toggleFile('src/entry.ts')
  await page.loadDirectory('')
  assert.deepEqual(page._directory.entries, root)
  assert.equal(page._directory.limited, true)
  assert.equal(page._loading, false)
  await page.loadDirectory('src')
  assert.deepEqual(page._directory.entries, entries)
  assert.equal(page._directory.limited, false)
  assert.deepEqual([...page._selected], ['src/entry.ts'])
  assert.deepEqual(refsOf(calls), ['heads/main', commit])
})

test('package suggestions are auto-selected, additive, deduplicated, and stay cleared on cached navigation', async t => {
  const calls = serve(t, listing(path => path === '' && { packageEntryPoints: ['src/entry.ts', 'cli.js', 'cli.js'] }))
  const page = picker()
  page.toggleFile('manual.js')
  await page.loadDirectory('')
  assert.deepEqual([...page._selected], ['manual.js', 'src/entry.ts', 'cli.js'])
  const suggestion = () => suggestionsOf(page)[0]
  assert.equal(suggestion(), undefined, 'the prompt is unnecessary once suggestions are auto-selected')
  page.toggleFile('cli.js')
  assert.ok(suggestion(), 'removed suggestions can be added again')
  templates(suggestion()).find(template => template.strings.join('').includes('>Use suggestions</button>'))
    .values.find(value => typeof value === 'function')()
  assert.deepEqual([...page._selected], ['manual.js', 'src/entry.ts', 'cli.js'])
  assert.ok(markupHas(page.render(), '>Clear all</button>'))
  page.clearFiles()
  assert.equal(page._selected.size, 0)
  await page.loadDirectory('src')
  assert.deepEqual(page._directory.packageEntryPoints, [])
  await page.loadDirectory('')
  assert.equal(page._selected.size, 0, 'cached suggestions do not undo Clear all')
  assert.ok(suggestion())
  assert.equal(calls.length, 2, 'returning to the directory does not fetch its package again')
  page.changeRevision('tag', 'v1')
  assert.deepEqual(page._directory.packageEntryPoints, [])
  await page.loadDirectory('')
  assert.equal(calls.length, 3)
  assert.deepEqual([...page._selected], ['src/entry.ts', 'cli.js'], 'new revisions start with their suggestions')
  page.disconnectedCallback()
  assert.deepEqual(page._directory.packageEntryPoints, [])
})

test('Solidity and package suggestions auto-select together, retain limit warnings, and respect dismissed paths', async t => {
  const calls = serve(t, listing(path => path === ''
    ? { packageEntryPoints: ['cli.js'], solidityEntryPoints: ['contracts/Token.sol', 'contracts/Vault.sol'], soliditySuggestionsLimited: true }
    : { solidityEntryPoints: ['contracts/Token.sol', 'contracts/Extra.sol'] }))
  const page = picker()
  await page.loadDirectory('')
  assert.deepEqual([...page._selected], ['cli.js', 'contracts/Token.sol', 'contracts/Vault.sol'])
  const [solidity, ...more] = suggestionsOf(page)
  assert.deepEqual(more, [])
  assert.ok(solidity.values.includes('Suggested Solidity sources'))
  assert.ok(markupHas(solidity, 'Suggestions are limited'))
  assert.equal(markupHas(solidity, '>Use suggestions</button>'), false)
  page.clearFiles()
  await page.loadDirectory('contracts')
  assert.deepEqual([...page._selected], ['contracts/Extra.sol'], 'a new listing cannot re-select previously cleared paths')
  assert.equal(page._directory.soliditySuggestionsLimited, false)
  await page.loadDirectory('')
  assert.deepEqual(page._directory.solidityEntryPoints, ['contracts/Token.sol', 'contracts/Vault.sol'])
  assert.equal(page._directory.soliditySuggestionsLimited, true)
  assert.deepEqual([...page._selected], ['contracts/Extra.sol'])
  assert.equal(calls.length, 2)
  page.changeRevision('tag', 'v1')
  assert.deepEqual(page._directory.solidityEntryPoints, [])
  assert.equal(page._directory.soliditySuggestionsLimited, false)
  await page.loadDirectory('')
  assert.equal(calls.length, 3)
  assert.deepEqual([...page._selected], ['cli.js', 'contracts/Token.sol', 'contracts/Vault.sol'])
  page.disconnectedCallback()
  assert.deepEqual(page._directory.solidityEntryPoints, [])
})

test('refresh, revision/repository changes, and leaving the view discard directory caches', async t => {
  let currentCommit = commit
  const asked = serve(t, ({ pathname }) => pathname.endsWith('/refs') ? { defaultBranch: 'main', branches: [], tags: [] } : { commit: currentCommit, entries })
  const calls = () => asked.filter(url => !url.pathname.endsWith('/refs'))
  const page = new ManagedCreateBundle()
  await page.selectRepository(1)
  await setImmediate()
  await page.loadDirectory('')
  assert.equal(calls().length, 1)
  currentCommit = 'b'.repeat(40)
  await page.loadDirectory('', true)
  assert.equal(refsOf(calls())[1], 'heads/main', 'refresh resolves the branch again')
  assert.equal(page._commit, currentCommit)
  page.changeRevision('tag', 'v1')
  await page.loadDirectory('')
  assert.equal(refsOf(calls())[2], 'tags/v1')
  await page.selectRepository(2)
  await setImmediate()
  assert.equal(calls()[3].searchParams.get('repoId'), '2', 'same SHA/path in a different repository is not a cache hit')
  page.disconnectedCallback()
  await page.loadDirectory('')
  assert.equal(calls().length, 5, 'a detached view retains no reusable directory data')
  const other = new ManagedCreateBundle()
  await other.selectRepository(2)
  await setImmediate()
  assert.equal(calls().length, 6, 'new views and sessions never inherit directory caches')
})

test('cached navigation cancels in-flight reads, and failures invalidate cached directories', async t => {
  let fail = false, finish
  const calls = serve(t, ({ searchParams }) => {
    if (searchParams.get('path') === 'src') return new Promise(resolve => { finish = resolve })
    return fail ? Response.json({}, { status: 403 }) : { commit, entries: [], packageEntryPoints: ['root.js'], solidityEntryPoints: ['Root.sol'] }
  })
  const page = picker()
  await page.loadDirectory('')
  const pending = page.loadDirectory('src')
  assert.equal(page._loading, true)
  await page.loadDirectory('')
  assert.equal(page._loading, false)
  finish({ commit, entries, packageEntryPoints: ['src/late.js'], solidityEntryPoints: ['src/Late.sol'] })
  await pending
  assert.deepEqual(page._directory.entries, [])
  assert.deepEqual(page._directory.packageEntryPoints, ['root.js'])
  assert.deepEqual(page._directory.solidityEntryPoints, ['Root.sol'])
  assert.deepEqual([...page._selected], ['root.js', 'Root.sol'], 'cancelled responses cannot auto-select stale suggestions')
  const retry = page.loadDirectory('src')
  assert.equal(calls.length, 3, 'cancelled reads cannot populate the cache')
  finish({ commit, entries })
  await retry
  fail = true
  await page.loadDirectory('other')
  assert.match(page._error, /access is required/u)
  assert.deepEqual(page._directory.packageEntryPoints, [])
  assert.deepEqual(page._directory.solidityEntryPoints, [])
  await page.loadDirectory('')
  assert.equal(calls.length, 5, 'known access failure prevents redisplaying an old cached listing')
  assert.equal(page._directory.entries, null)
})

test('the directory cache is bounded and keeps recently visited paths', async t => {
  const calls = serve(t, listing())
  const page = picker('commit', commit)
  for (let i = 0; i < 100; i++) await page.loadDirectory(`dir-${i}`)
  await page.loadDirectory('dir-0')
  await page.loadDirectory('dir-100')
  await page.loadDirectory('dir-0')
  assert.equal(calls.length, 101)
  await page.loadDirectory('dir-1')
  assert.equal(calls.length, 102)
})

test('late directory results and failures cannot overwrite a newer repository or revision', async t => {
  const pending = waiting(t)
  const page = picker()
  const old = page.loadDirectory('src')
  page.changeRevision('tag', 'v1')
  pending[0].resolve({ commit, entries })
  await old
  assert.equal(page._directory.entries, null)
  assert.equal(page._commit, '')
  const newer = page.loadDirectory('')
  const repo = page.selectRepository(2)
  pending[1].reject(new Error('stale failure'))
  await newer
  pending[2].resolve({ defaultBranch: 'develop', branches: ['develop'], tags: [] })
  await repo
  await setImmediate()
  pending[3].resolve({ commit: 'b'.repeat(40), entries: [] })
  await setImmediate()
  assert.equal(page._repoId, 2)
  assert.equal(page._error, '')
  assert.equal(page._commit, 'b'.repeat(40))
  const detached = page.loadDirectory('src')
  page.disconnectedCallback()
  pending[4].resolve({ commit, entries })
  await detached
  assert.equal(page._directory.entries, null)
})

for (const [code, status, message] of [
  ['github-rate-limited', 429, /rate limit.*2 minute/u],
  ['github-status-403', 502, /GitHub denied.*read permissions/u],
  ['github-unauthorized', 502, /authentication.*expired/u],
  ['github-unreachable', 502, /connect to GitHub/u],
]) {
  test(`refs and directory errors explain ${code}`, async t => {
    serve(t, () => Response.json({ error: code }, { status, headers: { 'retry-after': '120' } }))
    const page = new ManagedCreateBundle()
    await page.selectRepository(1)
    assert.match(page._refsError, message)
    page.changeRevision('branch', 'main')
    await page.loadDirectory('')
    assert.match(page._error, message)
    assert.equal(page._directory.entries, null)
  })
}

test('entries stasis.config.json lists are selected alone, take no conditions, and never mix with others', async t => {
  serve(t, listing(path => path === '' ? { configEntryPoints: ['src/main.ts', 'bin/cli.js'] } : { packageEntryPoints: ['other/index.js'] }))
  const page = picker()
  const calls = submitted(page)
  await page.loadDirectory('')
  assert.deepEqual([...page._selected], ['src/main.ts', 'bin/cli.js'])
  assert.equal(page.configOf(), '')
  let view = page.render()
  assert.equal(bound(view, '.showConditions='), false, 'the conditions chooser is hidden for them alone')
  assert.equal(bound(view, 'slot="actions"'), false)
  assert.equal(suggestsConfigured(page), false, 'nothing left to suggest once they are selected')
  page.toggleFile('bin/cli.js')
  assert.ok(suggestsConfigured(page), 'one removed is suggested again')
  page.toggleFile('bin/cli.js')
  await page.loadDirectory('other')
  assert.deepEqual([...page._selected], ['src/main.ts', 'bin/cli.js'], 'guesses are not selected beside them')
  page._selected = new Set([...page._selected, 'other/index.js'])
  assert.equal(page.configOf(), undefined)
  view = page.render()
  assert.match(templates(view).map(template => template.strings.join('')).join(''), /class="note error" role="alert">Entry points listed in a <code>stasis\.config\.json<\/code> are built with its options, alone/u)
  assert.equal(bound(view, 'slot="actions"'), true, 'a mixed selection can’t be created')
  assert.equal(bound(view, '.showConditions='), true)
  await page.buildBundle()
  assert.equal(calls.length, 0)
  page.toggleFile('other/index.js')
  await page.buildBundle()
  assert.deepEqual(calls, [{ repoId: 1, commit, branch: 'main', entries: ['src/main.ts', 'bin/cli.js'] }], 'no conditions for them')
})

test('a commit picked by its branch names the branch to the build; one picked by a tag or a sha names none', async t => {
  serve(t, listing())
  const page = new ManagedCreateBundle()
  const calls = submitted(page)
  page._repoId = 1
  for (const [kind, name] of [['branch', ' feature/x '], ['tag', 'v1.0.0'], ['commit', commit]]) {
    page.changeRevision(kind, name)
    await page.loadDirectory('')
    page.toggleFile('entry.ts')
    page._opening = false
    await page.buildBundle()
  }
  assert.deepEqual(calls.map(call => [call.commit, Object.hasOwn(call, 'branch') ? call.branch : null]), [[commit, 'feature/x'], [commit, null], [commit, null]],
    'the branch as typed, trimmed; none named for a tag or a sha')
})

test('an entry is the nearest listing stasis.config.json’s, and two files’ entries mix', async t => {
  serve(t, listing(path => ({ configEntryPoints: path === '' ? ['app/main.ts', 'tool.ts'] : ['app/main.ts', 'app/worker.ts'] })))
  const page = picker()
  await page.loadDirectory('')
  assert.deepEqual([...page._selected], ['app/main.ts', 'tool.ts'])
  await page.loadDirectory('app')
  assert.deepEqual([...page._selected], ['app/main.ts', 'app/worker.ts'], 'the nearer file’s take the place of those selected for the user')
  assert.equal(page._configs.get('app/main.ts'), 'app')
  assert.equal(page._configs.get('tool.ts'), '')
  assert.equal(page.configOf(), 'app')
  page.toggleFile('tool.ts')
  assert.equal(page.configOf(), undefined, 'two files’ entries mix')
  page.toggleFile('tool.ts')
  await page.loadDirectory('')
  assert.equal(page._configs.get('app/main.ts'), 'app', 'a cached listing above keeps the nearer one')
  page.changeRevision('tag', 'v1')
  assert.equal(page._configs.size, 0, 'a new revision forgets them')
})

test('entries stasis.config.json lists take the place of guesses selected for the user, never of files picked', async t => {
  serve(t, listing(path => path === '' ? { packageEntryPoints: ['src/index.ts'], solidityEntryPoints: ['contracts/Token.sol'] }
    : path === 'app' ? { configEntryPoints: ['app/index.js', 'app/cli.js'] } : { packageEntryPoints: [`${path}/main.js`] }))
  const page = picker()
  await page.loadDirectory('')
  assert.deepEqual([...page._selected], ['src/index.ts', 'contracts/Token.sol'])
  await page.loadDirectory('app')
  assert.deepEqual([...page._selected], ['app/index.js', 'app/cli.js'], 'the guesses give way')
  assert.equal(page.configOf(), 'app')
  await page.loadDirectory('lib')
  assert.deepEqual([...page._selected], ['app/index.js', 'app/cli.js'], 'and none is selected beside them')
  page.changeRevision('tag', 'v1')
  await page.loadDirectory('')
  page.toggleFile('manual.ts')
  page.toggleFile('contracts/Token.sol')
  page.toggleFile('contracts/Token.sol')
  await page.loadDirectory('app')
  assert.deepEqual([...page._selected], ['src/index.ts', 'manual.ts', 'contracts/Token.sol'], 'files the user picked stay, and the config’s wait as suggestions')
  assert.ok(suggestsConfigured(page))
})
