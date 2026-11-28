import assert from 'node:assert/strict'
import { setImmediate } from 'node:timers/promises'
import { test } from 'node:test'
import './_polyfills.js'
import { ManagedCreateBundle } from '../ui/managed/create-bundle.js'
import { RevisionSelect } from '../ui/view/revision-select.js'
import { templateText, templates } from './_lit.js'

const commit = 'a'.repeat(40)
const entries = [{ name: 'entry.ts', path: 'src/entry.ts', type: 'file' }]

test('repository selection loads refs and default contents in one request and seeds immutable navigation', async t => {
  const calls = []
  const files = [{ name: 'z.ts', path: 'z.ts', type: 'file' }, { name: 'src', path: 'src', type: 'dir' }]
  t.mock.method(globalThis, 'fetch', (url, options) => {
    const request = new URL(url, 'https://test.invalid')
    calls.push(request)
    assert.equal(request.pathname, '/api/admin/repositories/refs')
    assert.equal(request.searchParams.get('withDefault'), 'true')
    assert.equal(options.signal.aborted, false)
    return Promise.resolve(Response.json({ defaultBranch: 'release', branches: ['develop'], tags: ['v1'],
      defaultContents: { path: '', commit, entries: files, limited: true, packageEntryPoints: ['z.ts'], solidityEntryPoints: ['Root.sol'], soliditySuggestionsLimited: true } }))
  })
  const page = new ManagedCreateBundle()
  await page.selectRepository(1)
  assert.equal(calls.length, 1)
  assert.deepEqual(page._refs, { defaultBranch: 'release', branches: ['develop'], tags: ['v1'] })
  assert.equal(page._refName, 'release')
  assert.equal(page._commit, commit)
  assert.deepEqual(page._entries, [files[1], files[0]])
  assert.deepEqual([...page._selected], ['z.ts', 'Root.sol'])
  assert.equal(page._limited, true)
  assert.equal(page._soliditySuggestionsLimited, true)
  await page.loadDirectory('')
  assert.equal(calls.length, 1, 'initial contents seeds the same commit-pinned cache as normal navigation')
})

test('a repository opens at the directory refs name in the root’s place, as if browsed to from the root', async t => {
  const calls = []
  const root = [{ name: 'packages', path: 'packages', type: 'dir' }, { name: 'package.json', path: 'package.json', type: 'file' }]
  const app = [{ name: 'index.ts', path: 'packages/app/index.ts', type: 'file' }, { name: 'stasis.config.json', path: 'packages/app/stasis.config.json', type: 'file' }]
  let configContents = { path: 'packages/app', commit, entries: app, limited: false, configEntryPoints: ['packages/app/index.ts'] }
  t.mock.method(globalThis, 'fetch', url => {
    calls.push(new URL(url, 'https://test.invalid'))
    return Promise.resolve(Response.json({ defaultBranch: 'main', branches: ['main'], tags: [],
      defaultContents: { path: '', commit, entries: root, limited: false, packageEntryPoints: ['src/index.ts'] }, configContents }))
  })
  const page = new ManagedCreateBundle()
  await page.selectRepository(1)
  assert.equal(page._path, 'packages/app')
  assert.equal(page._commit, commit)
  assert.deepEqual(page._entries, app)
  assert.deepEqual([...page._selected], ['packages/app/index.ts'], 'its entries in place of the root’s suggestions, as browsing there selects them')
  assert.equal(page.configOf(), 'packages/app')
  assert.match(templateText(page.renderBrowser()), /aria-label="Repository directory">.*>Repository<\/button>.*>packages<\/button>.*aria-current=location.*>app<\/button><\/nav>/su,
    'its path from the root, each part to browse back to')
  await page.loadDirectory('')
  assert.equal(page._path, '')
  assert.deepEqual(page._entries, [root[0], root[1]])
  assert.deepEqual([...page._selected], ['packages/app/index.ts'])
  await page.loadDirectory('packages/app')
  assert.deepEqual(page._entries, app)
  assert.equal(calls.length, 1, 'both directories are kept, to browse between without reading either again')

  configContents = { ...configContents, commit: 'b'.repeat(40) }
  await page.selectRepository(2)
  assert.equal(page._path, '', 'none of another commit than the root’s')
  assert.deepEqual([...page._selected], ['src/index.ts'])
})

test('late combined refs cannot overwrite a newer repository, revision, or detached view', async t => {
  const pending = []
  t.mock.method(globalThis, 'fetch', (_url, { signal }) => new Promise(resolve => { pending.push({ resolve, signal }) }))
  const data = { defaultBranch: 'main', branches: ['main'], tags: [], defaultContents: { commit, entries, limited: false, packageEntryPoints: ['old.ts'] } }
  const page = new ManagedCreateBundle()
  const first = page.selectRepository(1)
  const second = page.selectRepository(2)
  assert.equal(pending[0].signal.aborted, true)
  pending[0].resolve(Response.json(data))
  await first
  assert.equal(page._repoId, 2)
  assert.equal(page._entries, null)
  pending[1].resolve(Response.json({ ...data, defaultBranch: 'release' }))
  await second
  assert.equal(page._refName, 'release')
  assert.equal(page._commit, commit)
  const third = page.selectRepository(3)
  page.changeRevision('commit', 'b'.repeat(40))
  assert.equal(pending[2].signal.aborted, true)
  pending[2].resolve(Response.json(data))
  await third
  assert.equal(page._refName, 'b'.repeat(40))
  assert.equal(page._entries, null)
  assert.equal(page._selected.size, 0)
  const fourth = page.selectRepository(4)
  page.disconnectedCallback()
  pending[3].resolve(Response.json(data))
  await fourth
  assert.equal(page._entries, null)
  assert.equal(page._commit, '')
})

test('a combined response with no default or branches leaves the picker ready for a typed revision', async t => {
  const calls = []
  t.mock.method(globalThis, 'fetch', url => {
    calls.push(url)
    return Promise.resolve(Response.json({ defaultBranch: '', branches: [], tags: [], defaultContents: null }))
  })
  const page = new ManagedCreateBundle()
  await page.selectRepository(1)
  assert.equal(calls.length, 1)
  assert.equal(page._refName, '')
  assert.equal(page._entries, null)
  assert.equal(page._refsError, '')
  assert.equal(page._loadingRefs, false)
})

test('bundle conditions default to Node.js and changes preserve selected files and cached directories', async t => {
  let reads = 0
  t.mock.method(globalThis, 'fetch', () => {
    reads++
    return Promise.resolve(Response.json({ commit, entries }))
  })
  const page = new ManagedCreateBundle()
  assert.deepEqual(page._bundleConditions, { preset: 'node', conditions: ['node'], platforms: [] })
  page._repoId = 1
  page.changeRevision('branch', 'main')
  await page.loadDirectory('src')
  page.toggleFile('src/entry.ts')
  const view = page.render()
  const handler = view.values[view.strings.findIndex(string => string.includes('@conditions-change='))]
  const detail = { preset: 'metro', conditions: ['react-native', 'development'], platforms: ['ios'] }
  handler({ detail })
  assert.deepEqual(page._bundleConditions, detail)
  await page.loadDirectory('src')
  assert.equal(reads, 1, 'condition changes do not invalidate the immutable directory cache')
  assert.deepEqual([...page._selected], ['src/entry.ts'])
  assert.equal(page._commit, commit)
})

test('creation submits pinned entries and conditions once, and stays busy while opening the stored bundle', async () => {
  const page = new ManagedCreateBundle()
  page._repoId = 1
  page._commit = commit
  page._selected = new Set(['src/entry.ts'])
  let finish
  const calls = [], events = []
  page.createBundle = (input, signal) => { calls.push({ input, signal }); return new Promise(resolve => { finish = resolve }) }
  page.dispatchEvent = event => events.push(event)
  const pending = page.buildBundle()
  assert.equal(page._building, true)
  await page.buildBundle()
  assert.equal(calls.length, 1)
  assert.deepEqual(calls[0].input, { repoId: 1, commit, entries: ['src/entry.ts'], conditions: page._bundleConditions })
  const result = { id: 'stored-bundle', filename: 'org-repo.src.aaaaaaa.stasis.code.br' }
  finish(result)
  await pending
  assert.equal(page._building, false)
  assert.equal(events[0].type, 'bundle-created')
  assert.deepEqual(events[0].detail, result)
  await setImmediate()
  const view = page.render()
  assert.equal(view.values[view.strings.findIndex(string => string.includes('?inert='))], true, 'the form stays inert after creation succeeds')
  assert.equal(view.values[view.strings.findIndex(string => string.includes('slot="actions"'))], true, 'the create button stays disabled while the bundle loads')
  assert.ok(view.values.includes('Opening…'))
  const status = templates(view).find(template => template.strings.some(string => string.includes('class="message" role="status">')))
  assert.ok(status.values.includes('Opening bundle…'))
  await page.buildBundle()
  assert.equal(calls.length, 1, 'a second activation during navigation cannot recreate the bundle')
  page.disconnectedCallback()
  const detached = page.render()
  assert.equal(detached.values[detached.strings.findIndex(string => string.includes('?inert='))], false)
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
  assert.equal(view.values[view.strings.findIndex(string => string.includes('?inert='))], false)
  assert.equal(view.values[view.strings.findIndex(string => string.includes('slot="actions"'))], false, 'failed creation remains retryable')
  let finish, signal
  page.createBundle = (_input, value) => { signal = value; return new Promise(resolve => { finish = resolve }) }
  page.dispatchEvent = () => assert.fail('detached creation must not navigate')
  const pending = page.buildBundle()
  page.disconnectedCallback()
  assert.equal(signal.aborted, true)
  finish({ id: 'stale' })
  await pending
  assert.equal(page._building, false)
})

test('conditions depend on selected JS/TS entry-file extensions, including mixed selections', () => {
  const page = new ManagedCreateBundle()
  const shown = () => {
    const view = page.render()
    return view.values[view.strings.findIndex(string => string.includes('.showConditions='))]
  }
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

test('the picker installs the host-provided shared tooltip listener on its own root', () => {
  const page = new ManagedCreateBundle()
  const root = {}
  page.renderRoot = root
  const roots = []
  page.updated(new Map())
  page.installTooltips = target => roots.push(target)
  page.updated(new Map([['installTooltips', undefined]]))
  assert.deepEqual(roots, [root])
  page.updated(new Map([['_selected', new Set()]]))
  assert.deepEqual(roots, [root], 'ordinary selection renders do not reinstall listeners')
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
  const calls = []
  const allowed = { repoId: 2, fullName: 'org/allowed' }
  t.mock.method(globalThis, 'fetch', url => {
    const path = new URL(url, 'https://test.invalid').pathname
    calls.push(path)
    return Promise.resolve(Response.json(path.endsWith('/browsable') ? { repos: [allowed] }
      : path.endsWith('/refs') ? { defaultBranch: 'main', branches: ['main'], tags: [] } : { commit, entries }))
  })
  const page = new ManagedCreateBundle()
  page.initialRepoId = 1
  assert.deepEqual(page._repos, [])
  await page.loadRepositories()
  assert.deepEqual(page._repos, [allowed])
  assert.equal(page._repoId, null)
  assert.deepEqual(calls, ['/api/admin/repositories/browsable'])
  page.initialRepoId = 2
  await page.loadRepositories()
  await setImmediate()
  assert.equal(page._repoId, 2)
  assert.deepEqual(page._entries, entries)
})

test('failed or cancelled repository listing does not expose stale picker options', async t => {
  const page = new ManagedCreateBundle()
  page._repos = [{ repoId: 1, fullName: 'org/stale' }]
  t.mock.method(globalThis, 'fetch', () => Promise.resolve(Response.json({}, { status: 502 })))
  await page.loadRepositories()
  assert.deepEqual(page._repos, [])
  assert.match(page._reposError, /load repositories/u)
  let finish
  t.mock.method(globalThis, 'fetch', () => new Promise(resolve => { finish = resolve }))
  const loading = page.loadRepositories()
  page.disconnectedCallback()
  finish(Response.json({ repos: [{ repoId: 1, fullName: 'org/stale' }] }))
  await loading
  assert.deepEqual(page._repos, [])
})

test('selecting a repository browses its default branch and revision selections browse automatically', async t => {
  const calls = []
  t.mock.method(globalThis, 'fetch', url => {
    const request = new URL(url, 'https://test.invalid')
    calls.push(request)
    return Promise.resolve(Response.json(request.pathname.endsWith('/refs')
      ? { defaultBranch: 'release', branches: ['develop', 'main'], tags: ['v1'] }
      : { commit, entries }))
  })
  const page = new ManagedCreateBundle()
  await page.selectRepository(1)
  await setImmediate()
  assert.equal(page._refKind, 'branch')
  assert.equal(page._refName, 'release')
  assert.equal(calls[1].searchParams.get('ref'), 'heads/release')
  assert.deepEqual(page._entries, entries)

  page.toggleFile('src/entry.ts')
  page.editRevision('develop')
  await setImmediate()
  assert.equal(calls[2].searchParams.get('ref'), 'heads/develop')
  assert.equal(page._selected.size, 0)
  page.selectRevisionType('tag')
  assert.equal(page._entries, null)
  page.editRevision('v1')
  await setImmediate()
  assert.equal(calls[3].searchParams.get('ref'), 'tags/v1')
  page.selectRevisionType('branch')
  await setImmediate()
  assert.equal(calls[4].searchParams.get('ref'), 'heads/release')
  page.toggleFile('src/entry.ts')
  page.selectRevisionType('branch')
  assert.equal(calls.length, 5)
  assert.equal(page._selected.size, 1)
})

test('typed revisions browse after a pause and pending browsing is cancelled when context changes', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const calls = []
  t.mock.method(globalThis, 'fetch', url => {
    calls.push(new URL(url, 'https://test.invalid').searchParams.get('ref'))
    return Promise.resolve(Response.json({ commit, entries }))
  })
  const page = new ManagedCreateBundle()
  page._repoId = 1
  page.editRevision('feature/o')
  t.mock.timers.tick(300)
  page.editRevision('feature/one')
  t.mock.timers.tick(349)
  assert.equal(calls.length, 0)
  t.mock.timers.tick(1)
  await setImmediate()
  assert.deepEqual(calls, ['heads/feature/one'])

  page.selectRevisionType('commit')
  page.editRevision('abc')
  t.mock.timers.tick(350)
  assert.match(page._error, /commit SHA/u)
  assert.equal(calls.length, 1)
  page.editRevision(commit)
  t.mock.timers.tick(350)
  await setImmediate()
  assert.equal(calls[1], commit)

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
  const calls = []
  t.mock.method(globalThis, 'fetch', url => {
    const query = new URL(url, 'https://test.invalid').searchParams
    calls.push(query)
    return Promise.resolve(Response.json({ commit, entries }))
  })
  const page = new ManagedCreateBundle()
  page._repoId = 1
  page.changeRevision('branch', 'feature/one')
  await page.loadDirectory('src')
  page.toggleFile('src/entry.ts')
  await page.loadDirectory('')
  assert.deepEqual([...page._selected], ['src/entry.ts'])
  assert.equal(calls[0].get('ref'), 'heads/feature/one')
  assert.equal(calls[1].get('ref'), commit)
  page.changeRevision('tag', 'v1')
  assert.equal(page._selected.size, 0)
  assert.equal(page._entries, null)
  await page.loadDirectory('')
  assert.equal(calls[2].get('ref'), 'tags/v1')
  page.changeRevision('commit', 'not-a-sha')
  await page.loadDirectory('')
  assert.match(page._error, /commit SHA/u)
  assert.equal(calls.length, 3)
})

test('directory navigation reuses pinned listings with their sorting, limits, and selection', async t => {
  const calls = []
  t.mock.method(globalThis, 'fetch', url => {
    const query = new URL(url, 'https://test.invalid').searchParams
    calls.push(query)
    return Promise.resolve(Response.json({ commit, limited: query.get('path') === '', entries: query.get('path') ? entries : [
      { name: 'z.ts', path: 'z.ts', type: 'file' }, { name: 'src', path: 'src', type: 'dir' },
    ] }))
  })
  const page = new ManagedCreateBundle()
  page._repoId = 1
  page.changeRevision('branch', 'main')
  await page.loadDirectory('')
  const root = page._entries
  assert.deepEqual(root.map(entry => entry.name), ['src', 'z.ts'])
  await page.loadDirectory('src')
  page.toggleFile('src/entry.ts')
  await page.loadDirectory('')
  assert.deepEqual(page._entries, root)
  assert.equal(page._limited, true)
  assert.equal(page._loading, false)
  await page.loadDirectory('src')
  assert.deepEqual(page._entries, entries)
  assert.equal(page._limited, false)
  assert.deepEqual([...page._selected], ['src/entry.ts'])
  assert.equal(calls.length, 2)
  assert.equal(calls[0].get('ref'), 'heads/main')
  assert.equal(calls[1].get('ref'), commit)
})

test('package suggestions are auto-selected, additive, deduplicated, and stay cleared on cached navigation', async t => {
  let calls = 0
  t.mock.method(globalThis, 'fetch', url => {
    calls++
    const path = new URL(url, 'https://test.invalid').searchParams.get('path')
    return Promise.resolve(Response.json({ commit, entries, ...(path === '' ? { packageEntryPoints: ['src/entry.ts', 'cli.js', 'cli.js'] } : {}) }))
  })
  const page = new ManagedCreateBundle()
  page._repoId = 1
  page.changeRevision('branch', 'main')
  page.toggleFile('manual.js')
  await page.loadDirectory('')
  assert.deepEqual([...page._selected], ['manual.js', 'src/entry.ts', 'cli.js'])
  const suggestion = () => templates(page.render()).find(template => template.strings[0].includes('class="package-suggestions"'))
  assert.equal(suggestion(), undefined, 'the prompt is unnecessary once suggestions are auto-selected')
  page.toggleFile('cli.js')
  assert.ok(suggestion(), 'removed suggestions can be added again')
  templates(suggestion()).find(template => template.strings.join('').includes('>Use suggestions</button>'))
    .values.find(value => typeof value === 'function')()
  assert.deepEqual([...page._selected], ['manual.js', 'src/entry.ts', 'cli.js'])
  assert.ok(templates(page.render()).some(template => template.strings.join('').includes('>Clear all</button>')))
  page.clearFiles()
  assert.equal(page._selected.size, 0)
  await page.loadDirectory('src')
  assert.deepEqual(page._packageEntryPoints, [])
  await page.loadDirectory('')
  assert.equal(page._selected.size, 0, 'cached suggestions do not undo Clear all')
  assert.ok(suggestion())
  assert.equal(calls, 2, 'returning to the directory does not fetch its package again')
  page.changeRevision('tag', 'v1')
  assert.deepEqual(page._packageEntryPoints, [])
  await page.loadDirectory('')
  assert.equal(calls, 3)
  assert.deepEqual([...page._selected], ['src/entry.ts', 'cli.js'], 'new revisions start with their suggestions')
  page.disconnectedCallback()
  assert.deepEqual(page._packageEntryPoints, [])
})

test('Solidity and package suggestions auto-select together, retain limit warnings, and respect dismissed paths', async t => {
  let reads = 0
  t.mock.method(globalThis, 'fetch', url => {
    reads++
    const path = new URL(url, 'https://test.invalid').searchParams.get('path')
    return Promise.resolve(Response.json({ commit, entries, ...(path === '' ? {
      packageEntryPoints: ['cli.js'], solidityEntryPoints: ['contracts/Token.sol', 'contracts/Vault.sol'], soliditySuggestionsLimited: true,
    } : { solidityEntryPoints: ['contracts/Token.sol', 'contracts/Extra.sol'] }) }))
  })
  const page = new ManagedCreateBundle()
  page._repoId = 1
  page.changeRevision('branch', 'main')
  await page.loadDirectory('')
  assert.deepEqual([...page._selected], ['cli.js', 'contracts/Token.sol', 'contracts/Vault.sol'])
  const suggestions = () => templates(page.render()).filter(template => template.strings[0].includes('class="package-suggestions"'))
  assert.equal(suggestions().length, 1)
  const solidity = suggestions()[0]
  assert.ok(solidity.values.includes('Suggested Solidity sources'))
  assert.ok(templates(solidity).some(template => template.strings.join('').includes('Suggestions are limited')))
  assert.equal(templates(solidity).some(template => template.strings.join('').includes('>Use suggestions</button>')), false)
  page.clearFiles()
  await page.loadDirectory('contracts')
  assert.deepEqual([...page._selected], ['contracts/Extra.sol'], 'a new listing cannot re-select previously cleared paths')
  assert.equal(page._soliditySuggestionsLimited, false)
  await page.loadDirectory('')
  assert.deepEqual(page._solidityEntryPoints, ['contracts/Token.sol', 'contracts/Vault.sol'])
  assert.equal(page._soliditySuggestionsLimited, true)
  assert.deepEqual([...page._selected], ['contracts/Extra.sol'])
  assert.equal(reads, 2)
  page.changeRevision('tag', 'v1')
  assert.deepEqual(page._solidityEntryPoints, [])
  assert.equal(page._soliditySuggestionsLimited, false)
  await page.loadDirectory('')
  assert.equal(reads, 3)
  assert.deepEqual([...page._selected], ['cli.js', 'contracts/Token.sol', 'contracts/Vault.sol'])
  page.disconnectedCallback()
  assert.deepEqual(page._solidityEntryPoints, [])
})

test('refresh, revision/repository changes, and leaving the view discard directory caches', async t => {
  const calls = []
  let currentCommit = commit
  t.mock.method(globalThis, 'fetch', url => {
    const request = new URL(url, 'https://test.invalid')
    if (request.pathname.endsWith('/refs')) return Promise.resolve(Response.json({ defaultBranch: 'main', branches: [], tags: [] }))
    calls.push(request.searchParams)
    return Promise.resolve(Response.json({ commit: currentCommit, entries }))
  })
  const page = new ManagedCreateBundle()
  await page.selectRepository(1)
  await setImmediate()
  await page.loadDirectory('')
  assert.equal(calls.length, 1)
  currentCommit = 'b'.repeat(40)
  await page.loadDirectory('', true)
  assert.equal(calls[1].get('ref'), 'heads/main', 'refresh resolves the branch again')
  assert.equal(page._commit, currentCommit)
  page.changeRevision('tag', 'v1')
  await page.loadDirectory('')
  assert.equal(calls[2].get('ref'), 'tags/v1')
  await page.selectRepository(2)
  await setImmediate()
  assert.equal(calls[3].get('repoId'), '2', 'same SHA/path in a different repository is not a cache hit')
  page.disconnectedCallback()
  await page.loadDirectory('')
  assert.equal(calls.length, 5, 'a detached view retains no reusable directory data')
  const other = new ManagedCreateBundle()
  await other.selectRepository(2)
  await setImmediate()
  assert.equal(calls.length, 6, 'new views and sessions never inherit directory caches')
})

test('cached navigation cancels in-flight reads, and failures invalidate cached directories', async t => {
  let directoryReads = 0, fail = false, finish
  t.mock.method(globalThis, 'fetch', url => {
    const path = new URL(url, 'https://test.invalid').searchParams.get('path')
    directoryReads++
    if (path === 'src') return new Promise(resolve => { finish = resolve })
    return Promise.resolve(fail ? Response.json({}, { status: 403 }) : Response.json({ commit, entries: [], packageEntryPoints: ['root.js'], solidityEntryPoints: ['Root.sol'] }))
  })
  const page = new ManagedCreateBundle()
  page._repoId = 1
  page.changeRevision('branch', 'main')
  await page.loadDirectory('')
  const pending = page.loadDirectory('src')
  assert.equal(page._loading, true)
  await page.loadDirectory('')
  assert.equal(page._loading, false)
  finish(Response.json({ commit, entries, packageEntryPoints: ['src/late.js'], solidityEntryPoints: ['src/Late.sol'] }))
  await pending
  assert.deepEqual(page._entries, [])
  assert.deepEqual(page._packageEntryPoints, ['root.js'])
  assert.deepEqual(page._solidityEntryPoints, ['Root.sol'])
  assert.deepEqual([...page._selected], ['root.js', 'Root.sol'], 'cancelled responses cannot auto-select stale suggestions')
  const retry = page.loadDirectory('src')
  assert.equal(directoryReads, 3, 'cancelled reads cannot populate the cache')
  finish(Response.json({ commit, entries }))
  await retry
  fail = true
  await page.loadDirectory('other')
  assert.match(page._error, /access is required/u)
  assert.deepEqual(page._packageEntryPoints, [])
  assert.deepEqual(page._solidityEntryPoints, [])
  await page.loadDirectory('')
  assert.equal(directoryReads, 5, 'known access failure prevents redisplaying an old cached listing')
  assert.equal(page._entries, null)
})

test('the directory cache is bounded and keeps recently visited paths', async t => {
  const calls = []
  t.mock.method(globalThis, 'fetch', url => {
    calls.push(new URL(url, 'https://test.invalid').searchParams.get('path'))
    return Promise.resolve(Response.json({ commit, entries: [] }))
  })
  const page = new ManagedCreateBundle()
  page._repoId = 1
  page.changeRevision('commit', commit)
  for (let i = 0; i < 100; i++) await page.loadDirectory(`dir-${i}`)
  await page.loadDirectory('dir-0')
  await page.loadDirectory('dir-100')
  await page.loadDirectory('dir-0')
  assert.equal(calls.length, 101)
  await page.loadDirectory('dir-1')
  assert.equal(calls.length, 102)
})

test('late directory results and failures cannot overwrite a newer repository or revision', async t => {
  const pending = []
  t.mock.method(globalThis, 'fetch', (_url, { signal }) => new Promise((resolve, reject) => { pending.push({ resolve, reject, signal }) }))
  const page = new ManagedCreateBundle()
  page._repoId = 1
  page.changeRevision('branch', 'main')
  const old = page.loadDirectory('src')
  page.changeRevision('tag', 'v1')
  pending[0].resolve(Response.json({ commit, entries }))
  await old
  assert.equal(page._entries, null)
  assert.equal(page._commit, '')
  const newer = page.loadDirectory('')
  const repo = page.selectRepository(2)
  pending[1].reject(new Error('stale failure'))
  await newer
  pending[2].resolve(Response.json({ defaultBranch: 'develop', branches: ['develop'], tags: [] }))
  await repo
  await setImmediate()
  pending[3].resolve(Response.json({ commit: 'b'.repeat(40), entries: [] }))
  await setImmediate()
  assert.equal(page._repoId, 2)
  assert.equal(page._error, '')
  assert.equal(page._commit, 'b'.repeat(40))
  const detached = page.loadDirectory('src')
  page.disconnectedCallback()
  pending[4].resolve(Response.json({ commit, entries }))
  await detached
  assert.equal(page._entries, null)
})

for (const [code, status, message] of [
  ['github-rate-limited', 429, /rate limit.*2 minute/u],
  ['github-status-403', 502, /GitHub denied.*read permissions/u],
  ['github-unauthorized', 502, /authentication.*expired/u],
  ['github-unreachable', 502, /connect to GitHub/u],
]) {
  test(`refs and directory errors explain ${code}`, async t => {
    t.mock.method(globalThis, 'fetch', () => Promise.resolve(Response.json({ error: code }, { status, headers: { 'retry-after': '120' } })))
    const page = new ManagedCreateBundle()
    await page.selectRepository(1)
    assert.match(page._refsError, message)
    page.changeRevision('branch', 'main')
    await page.loadDirectory('')
    assert.match(page._error, message)
    assert.equal(page._entries, null)
  })
}

test('entries stasis.config.json lists are selected alone, take no conditions, and never mix with others', async t => {
  t.mock.method(globalThis, 'fetch', url => {
    const path = new URL(url, 'https://test.invalid').searchParams.get('path')
    return Promise.resolve(Response.json({ commit, entries, ...(path === '' ? { configEntryPoints: ['src/main.ts', 'bin/cli.js'] }
      : path === 'other' ? { packageEntryPoints: ['other/index.js'] } : { configEntryPoints: ['app/main.ts'] }) }))
  })
  const page = new ManagedCreateBundle()
  const calls = []
  page.createBundle = input => { calls.push(input); return Promise.resolve({ id: 'stored' }) }
  page.dispatchEvent = () => true
  page._repoId = 1
  page.changeRevision('branch', 'main')
  await page.loadDirectory('')
  assert.deepEqual([...page._selected], ['src/main.ts', 'bin/cli.js'])
  assert.equal(page.configOf(), '')
  const value = (view, part) => view.values[view.strings.findIndex(string => string.includes(part))]
  const text = view => templates(view).map(template => template.strings.join('')).join('')
  let view = page.render()
  assert.equal(value(view, '.showConditions='), false, 'the conditions chooser is hidden for them alone')
  assert.equal(value(view, 'slot="actions"'), false)
  assert.equal(templates(view).some(template => template.values.includes('Configured entry points')), false, 'nothing left to suggest once they are selected')
  page.toggleFile('bin/cli.js')
  assert.ok(templates(page.render()).some(template => template.values.includes('Configured entry points')), 'one removed is suggested again')
  page.toggleFile('bin/cli.js')
  await page.loadDirectory('other')
  assert.deepEqual([...page._selected], ['src/main.ts', 'bin/cli.js'], 'guesses are not selected beside them')
  page._selected = new Set([...page._selected, 'other/index.js'])
  assert.equal(page.configOf(), undefined)
  view = page.render()
  assert.match(text(view), /class="note error" role="alert">Entry points listed in a <code>stasis\.config\.json<\/code> are built with its options, alone/u)
  assert.equal(value(view, 'slot="actions"'), true, 'a mixed selection can’t be created')
  assert.equal(value(view, '.showConditions='), true)
  await page.buildBundle()
  assert.equal(calls.length, 0)
  page.toggleFile('other/index.js')
  await page.buildBundle()
  assert.deepEqual(calls, [{ repoId: 1, commit, branch: 'main', entries: ['src/main.ts', 'bin/cli.js'] }], 'no conditions for them')
})

test('a commit picked by its branch names the branch to the build; one picked by a tag or a sha names none', async t => {
  t.mock.method(globalThis, 'fetch', () => Promise.resolve(Response.json({ commit, entries: [{ name: 'entry.ts', type: 'file' }] })))
  const page = new ManagedCreateBundle()
  const calls = []
  page.createBundle = input => { calls.push(input); return Promise.resolve({ id: 'stored' }) }
  page.dispatchEvent = () => true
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
  t.mock.method(globalThis, 'fetch', url => {
    const path = new URL(url, 'https://test.invalid').searchParams.get('path')
    return Promise.resolve(Response.json({ commit, entries,
      configEntryPoints: path === '' ? ['app/main.ts', 'tool.ts'] : ['app/main.ts', 'app/worker.ts'] }))
  })
  const page = new ManagedCreateBundle()
  page._repoId = 1
  page.changeRevision('branch', 'main')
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
  t.mock.method(globalThis, 'fetch', url => {
    const path = new URL(url, 'https://test.invalid').searchParams.get('path')
    return Promise.resolve(Response.json({ commit, entries, ...(path === '' ? { packageEntryPoints: ['src/index.ts'], solidityEntryPoints: ['contracts/Token.sol'] }
      : path === 'app' ? { configEntryPoints: ['app/index.js', 'app/cli.js'] } : { packageEntryPoints: [`${path}/main.js`] }) }))
  })
  const page = new ManagedCreateBundle()
  page._repoId = 1
  page.changeRevision('branch', 'main')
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
  assert.ok(templates(page.render()).some(template => template.values.includes('Configured entry points')))
})
