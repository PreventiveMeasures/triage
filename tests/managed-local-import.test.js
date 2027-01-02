import assert from 'node:assert/strict'
import { setImmediate } from 'node:timers/promises'
import { test } from 'node:test'
import './_polyfills.js'
import { createManagedLocalImportSource } from '../client/managed/local-import.js'
import { LINKS_KIND } from '../client/linked-findings.js'
import { ManagedLocalImport } from '../ui/managed/local-import.js'
import { ManagedAppState } from '../ui/managed/state.js'
import '../ui/client-managed.js'
import { answerFetch } from './_fetch.js'

// What is stored of each kind: its identifier and name, and what lists and reads it.
const KINDS = {
  report: { id: 'report.md', name: 'report.md', list: 'listFiles', read: 'readFile' },
  bundle: { id: 'sha512-test', name: 'source.map', list: 'listBundles', read: 'readBundle' },
}
const otherKind = kind => kind === 'report' ? 'bundle' : 'report'

function fixture({ encrypted = false, unlocked = false } = {}) {
  const listeners = { vault: new Set(), report: new Set(), bundle: new Set() }
  const on = name => callback => { listeners[name].add(callback); return () => listeners[name].delete(callback) }
  const calls = []
  const deps = {
    withStoredItem: (_kind, _value, work) => work(),
    isEncryptionEnabled: () => encrypted,
    isUnlocked: () => unlocked,
    onVaultStateChange: on('vault'),
    onFileMutated: on('report'),
    onBundleMutated: on('bundle'),
    unlockEncryption: () => { calls.push('unlock'); return false },
    listFiles: () => { calls.push('listFiles'); return ['report.md'] },
    getKind: () => undefined,
    hasStoredBundleBytes: () => { calls.push('hasStoredBundleBytes'); return true },
    listBundles: () => { calls.push('listBundles'); return [{ name: 'source.map', integrity: 'sha512-test' }] },
    readFile: () => { calls.push('readFile'); return '# Report\nOriginal contents 🐈\n' },
    readBundle: () => { calls.push('readBundle'); return new Uint8Array([0, 128, 255, 7]) },
  }
  return {
    deps, calls, source: createManagedLocalImportSource(deps),
    change(next) { unlocked = next; for (const callback of listeners.vault) callback() },
    mutate(kind, id, how) { for (const callback of listeners[kind]) callback(id, how) },
    listening: () => Object.values(listeners).map(({ size }) => size),
    // The stored item's contents, read only as `resolve` gives them.
    holdRead(kind) {
      const read = Promise.withResolvers()
      deps[KINDS[kind].read] = () => read.promise
      return read
    },
  }
}
const assertDetached = f => assert.deepEqual(f.listening(), [0, 0, 0], 'no vault, report or bundle listener is left')

test('locked local data is discoverable without decrypting metadata or reading content', async () => {
  const f = fixture({ encrypted: true })
  assert.equal(f.source.locked, true)
  assert.equal(await f.source.hasData('report'), true)
  assert.equal(await f.source.hasData('bundle'), true)
  for (const kind of ['report', 'bundle']) {
    await assert.rejects(f.source.list(kind), /locked/u)
    await assert.rejects(f.source.importItem(kind, 'anything', () => assert.fail('must not upload')), /locked/u)
  }
  assert.deepEqual(f.calls, ['listFiles', 'hasStoredBundleBytes'])
  assertDetached(f)
})

test('passkeys are optional: plaintext reports and original bundle bytes import without an unlock', async () => {
  const f = fixture()
  assert.equal(f.source.locked, false, 'an absent session key does not gate unencrypted storage')
  for (const [kind, expected] of [['report', new TextEncoder().encode('# Report\nOriginal contents 🐈\n')], ['bundle', new Uint8Array([0, 128, 255, 7])]]) {
    const { id, name } = KINDS[kind]
    assert.equal((await f.source.list(kind))[0].value, id)
    const result = await f.source.importItem(kind, id, async file => {
      assert.equal(file.name, name)
      assert.deepEqual(new Uint8Array(await file.arrayBuffer()), expected)
      return { ok: true }
    })
    assert.deepEqual(result, { ok: true })
  }
  assert.equal(f.calls.includes('unlock'), false)
  assertDetached(f)
})

test('encrypted data only imports after successful unlock; cancellation stays locked', async () => {
  const f = fixture({ encrypted: true })
  assert.equal(await f.source.unlock(), false)
  await assert.rejects(f.source.list('bundle'), /locked/u)
  f.deps.unlockEncryption = () => { f.change(true); return true }
  assert.equal(await f.source.unlock(), true)
  let uploaded = false
  await f.source.importItem('bundle', 'sha512-test', () => { uploaded = true })
  assert.equal(uploaded, true)
})

test('empty local collections do not offer Import, including an empty bundle metadata file', async () => {
  const f = fixture()
  f.deps.listFiles = () => []
  f.deps.listBundles = () => []
  assert.equal(await f.source.hasData('report'), false)
  assert.equal(await f.source.hasData('bundle'), false)
})

test('links files are listed and imported as managed reports, regardless of cached kind', async () => {
  for (const cachedKind of [undefined, 'deepsec', LINKS_KIND]) {
    const f = fixture()
    f.deps.listFiles = () => ['links.json']
    f.deps.getKind = () => cachedKind
    f.deps.readFile = () => '[[{"id":"one"},{"id":"two"}]]'
    assert.equal(await f.source.hasData('report'), true)
    assert.deepEqual((await f.source.list('report')).map(option => option.value), ['links.json'])
    await f.source.importItem('report', 'links.json', async file => {
      assert.equal(file.name, 'links.json')
      assert.deepEqual(JSON.parse(await file.text()), [[{ id: 'one' }, { id: 'two' }]])
    })
  }
})

test('removal, read failure and upload failure propagate without uploading a missing file', async () => {
  const f = fixture()
  await assert.rejects(f.source.importItem('report', 'removed.md', () => assert.fail('missing')), /no longer/u)
  f.deps.readFile = () => { throw new Error('read failed') }
  await assert.rejects(f.source.importItem('report', 'report.md', () => assert.fail('read failed')), /read failed/u)
  await assert.rejects(f.source.importItem('bundle', 'sha512-test', () => Promise.reject(new Error('HTTP 403'))), /HTTP 403/u)
  assertDetached(f)
})

for (const kind of ['report', 'bundle']) {
  for (const relock of [false, true]) {
    test(`lock and vault identity changes during async reads prevent plaintext upload (${kind}, ${relock ? 'unlocked again' : 'locked'})`, async () => {
      const f = fixture({ encrypted: true, unlocked: true })
      const read = f.holdRead(kind)
      const pending = f.source.importItem(kind, KINDS[kind].id, () => assert.fail('must not upload'))
      await setImmediate()
      f.change(false)
      if (relock) f.change(true)
      read.resolve(new Uint8Array([1]))
      await assert.rejects(pending, /locked or has changed/u)
      assertDetached(f)
    })
  }
}

test('a vault transition during listing discards the result; aborting a read prevents upload', async () => {
  const f = fixture({ encrypted: true, unlocked: true })
  f.deps.listBundles = () => { f.change(false); return [{ name: 'private.map', integrity: 'private' }] }
  await assert.rejects(f.source.list('bundle'), /locked or has changed/u)
  f.change(true)
  const abort = new AbortController()
  f.deps.readFile = () => { abort.abort(); return 'report' }
  await assert.rejects(f.source.importItem('report', 'report.md', () => assert.fail('must not upload'), { signal: abort.signal }), { name: 'AbortError' })
})

for (const [name, kind, mutation] of [
  ['selected report changes during the choices check prevent reading and uploading it', 'report', 'save'],
  ['bundle deletion during the choices check prevents reading and uploading its old entry', 'bundle', 'delete'],
]) {
  test(name, async () => {
    const f = fixture(), listing = Promise.withResolvers()
    const { id, list, read } = KINDS[kind], choices = f.deps[list]()
    f.deps[list] = () => listing.promise
    const pending = f.source.importItem(kind, id, () => assert.fail(`must not upload a changed ${kind}`))
    f.mutate(kind, id, mutation)
    listing.resolve(choices)
    await assert.rejects(pending, new RegExp(`${kind} changed`, 'u'))
    assert.equal(f.calls.includes(read), false)
    assertDetached(f)
  })
}

for (const kind of ['report', 'bundle']) {
  test(`unrelated item mutations do not cancel imports and the guard detaches when upload starts (${kind})`, async () => {
    const f = fixture(), { id } = KINDS[kind]
    const read = f.holdRead(kind), upload = Promise.withResolvers()
    let uploaded
    const pending = f.source.importItem(kind, id, file => { uploaded = file; return upload.promise })
    await setImmediate()
    f.mutate('report', 'unrelated.md', 'save')
    f.mutate('report', 'unrelated.md', 'delete')
    f.mutate('bundle', 'sha512-unrelated', 'save')
    f.mutate('bundle', 'sha512-unrelated', 'delete')
    f.mutate(otherKind(kind), id, 'delete')
    read.resolve('selected contents')
    await setImmediate()
    assert.equal(await uploaded.text(), 'selected contents')
    assertDetached(f)
    for (const each of ['report', 'bundle']) f.mutate(each, KINDS[each].id, 'delete')
    upload.resolve('uploaded')
    assert.equal(await pending, 'uploaded')
  })
}

// A page's Import of `kind`, over `source`, till the test ends.
function controller(t, source, upload = () => {}, kind = 'report') {
  const host = { localImportSource: source, addController() {}, requestUpdate() {} }
  const ui = new ManagedLocalImport(host, kind, upload)
  ui.hostConnected()
  t.after(() => ui.hostDisconnected())
  return ui
}
// The same, open and the stored item selected.
async function picker(t, source, upload, kind = 'report') {
  const ui = controller(t, source, upload, kind)
  ui.toggle()
  await ui.refresh()
  ui.value = KINDS[kind].id
  return ui
}

for (const kind of ['report', 'bundle']) {
  test(`unrelated mutations preserve the picker and pending imports through the UI subscription (${kind})`, async t => {
    const f = fixture(), { id, name } = KINDS[kind], read = f.holdRead(kind)
    let uploaded
    const ui = await picker(t, f.source, file => { uploaded = file }, kind)
    const pending = ui.importSelected()
    await setImmediate()
    for (const mutation of ['save', 'delete']) {
      f.mutate('report', 'unrelated.md', mutation)
      f.mutate('bundle', 'sha512-unrelated', mutation)
      // An identical identifier in the other collection is also unrelated.
      f.mutate(otherKind(kind), id, mutation)
      await setImmediate()
      assert.equal(ui.value, id)
      assert.equal(ui.error, '')
      assert.equal(ui.readAbort.signal.aborted, false)
    }
    read.resolve('selected contents')
    await pending
    assert.equal(await uploaded.text(), 'selected contents')
    assert.equal(ui.success, `Imported ${name}.`)
    assert.equal(ui.busy, false)
    ui.hostDisconnected()
    assertDetached(f)
  })
}

for (const [kind, added, item] of [['report', 'added.md', 'added.md'], ['bundle', 'sha512-added', { name: 'added.map', integrity: 'sha512-added' }]]) {
  test(`unrelated collection updates refresh choices without clearing the current selection (${kind})`, async t => {
    const f = fixture(), { id, list } = KINDS[kind], original = f.deps[list]
    const ui = await picker(t, f.source, undefined, kind)
    for (const [mutation, choices, values] of [['save', () => [...original(), item], [id, added]], ['delete', original, [id]]]) {
      f.deps[list] = choices
      f.mutate(kind, added, mutation)
      await setImmediate()
      assert.equal(ui.value, id)
      assert.deepEqual(ui.options.map(option => option.value), values)
    }
  })
}

for (const [kind, name] of [
  ['bundle', 'bundle mutations clear the picker and prevent an in-flight snapshot from being uploaded'],
  ['report', 'overwriting or deleting the selected report during a read cancels import when the UI clears selection'],
]) {
  for (const mutation of ['save', 'delete']) {
    test(`${name} (${mutation})`, async t => {
      const f = fixture(), read = f.holdRead(kind)
      let uploads = 0
      const ui = await picker(t, f.source, () => { uploads++ }, kind)
      const pending = ui.importSelected()
      await setImmediate()
      f.mutate(kind, KINDS[kind].id, mutation)
      assert.equal(ui.value, null)
      read.resolve('old snapshot')
      await pending
      await setImmediate() // Allow the mutation-triggered option refresh to finish.
      assert.equal(uploads, 0)
      assert.match(ui.error, new RegExp(`${kind} changed`, 'u'))
      assert.equal(ui.success, '')
      assert.equal(ui.busy, false)
      assert.deepEqual(f.listening(), [1, 1, 1], 'only the UI subscription remains')
      ui.hostDisconnected()
      assertDetached(f)
    })
  }
}

test('import UI refreshes after unlock and clears names immediately when local data locks', async t => {
  const f = fixture({ encrypted: true })
  const ui = controller(t, f.source)
  await ui.refresh()
  assert.equal(ui.hasData, true)
  ui.toggle()
  await ui.refresh()
  assert.deepEqual(ui.options, [])
  assert.equal(f.calls.includes('readFile'), false)
  await ui.unlock() // cancellation
  assert.equal(ui.busy, false)
  assert.equal(ui.error, '')
  f.deps.unlockEncryption = () => { f.change(true); return true }
  await ui.unlock()
  assert.equal(ui.options[0].label, 'report.md')
  ui.value = 'report.md'
  f.change(false)
  assert.deepEqual(ui.options, [])
  assert.equal(ui.value, null)
  ui.hostDisconnected()
  assertDetached(f)
})

test('import UI exposes upload errors, allows retry, and cannot upload twice while busy', async t => {
  const f = fixture(), uploads = []
  const ui = await picker(t, f.source, () => { uploads.push(Promise.withResolvers()); return uploads.at(-1).promise })
  const pending = ui.importSelected()
  await ui.importSelected()
  await setImmediate()
  assert.equal(uploads.length, 1)
  uploads[0].reject(new Error('Upload denied'))
  await pending
  assert.equal(ui.error, 'Upload denied')
  assert.equal(ui.busy, false)
  const retry = ui.importSelected()
  await setImmediate()
  uploads[1].resolve()
  await retry
  assert.equal(ui.error, '')
  assert.equal(ui.success, 'Imported report.md.')
  assert.equal(ui.value, null)
})

test('leaving the page while reading local data aborts import and detaches listeners', async t => {
  const f = fixture(), read = f.holdRead('report')
  const ui = await picker(t, f.source, () => assert.fail('must not upload after navigation'))
  const pending = ui.importSelected()
  await setImmediate()
  ui.hostDisconnected()
  read.resolve('report')
  await pending
  assert.equal(ui.success, '')
  assert.equal(ui.error, '')
  assertDetached(f)
})

for (const kind of ['report', 'bundle']) {
  for (const event of ['focus', 'storage']) {
    test(`cross-tab refresh signals cancel pending snapshot imports for reports and bundles (${kind}, ${event})`, async t => {
      const f = fixture(), read = f.holdRead(kind)
      let uploads = 0
      const ui = await picker(t, f.source, () => { uploads++ }, kind)
      const pending = ui.importSelected()
      await setImmediate()
      // A sibling document changes OPFS without firing this realm's registries.
      globalThis.dispatchEvent(new Event(event))
      assert.equal(ui.value, null)
      read.resolve('old snapshot')
      await pending
      await setImmediate()
      assert.equal(uploads, 0)
      assert.match(ui.error, /Select.*again/u)
      assert.equal(ui.success, '')
      assert.equal(ui.busy, false)
    })
  }
}

for (const kind of ['report', 'bundle']) {
  for (const event of ['blur', 'visibilitychange']) {
    test(`losing focus cancels pending reads before any refocus or storage event (${kind}, ${event})`, async t => {
      const doc = globalThis.document = Object.assign(new EventTarget(), { visibilityState: 'visible' })
      t.after(() => { delete globalThis.document })
      const f = fixture(), read = f.holdRead(kind)
      let uploads = 0
      const ui = await picker(t, f.source, () => { uploads++ }, kind)
      const pending = ui.importSelected()
      await setImmediate()
      doc.visibilityState = 'hidden'
      ;(event === 'blur' ? globalThis : doc).dispatchEvent(new Event(event))
      // The old snapshot finishes while this tab is still in the background.
      read.resolve('old snapshot')
      await pending
      assert.equal(uploads, 0)
      assert.equal(ui.value, null)
      assert.match(ui.error, /Select.*again/u)
    })
  }
}

test('focus, blur, and storage refreshes do not abort an upload already handed to the server', async t => {
  const f = fixture(), upload = Promise.withResolvers()
  let uploads = 0
  const ui = await picker(t, f.source, () => { uploads++; return upload.promise })
  const pending = ui.importSelected()
  await setImmediate()
  assert.equal(uploads, 1)
  for (const event of ['blur', 'focus', 'storage']) globalThis.dispatchEvent(new Event(event))
  upload.resolve()
  await pending
  await setImmediate()
  assert.equal(ui.error, '')
  assert.equal(ui.success, 'Imported report.md.')
})

test('passkey unlock survives blur, focus, storage, and vault notifications', async t => {
  const f = fixture({ encrypted: true }), unlock = Promise.withResolvers()
  let signal
  f.deps.unlockEncryption = options => { signal = options.signal; return unlock.promise }
  const ui = controller(t, f.source)
  ui.toggle()
  await ui.refresh()
  const pending = ui.unlock()
  for (const event of ['blur', 'focus', 'storage']) globalThis.dispatchEvent(new Event(event))
  f.change(true)
  assert.equal(signal.aborted, false)
  unlock.resolve(true)
  await pending
  assert.equal(ui.error, '')
  assert.equal(ui.options[0].value, 'report.md')
})

// The admin page of `kind` importing from `source`, its server answering each upload with `upload(url, options)`.
function adminPage(t, kind, source, upload) {
  const page = new (customElements.get(`managed-admin-${kind}s`))()
  page.session = { id: 1, role: 'admin', csrfToken: 'test-csrf' }
  page.appState = new ManagedAppState()
  page.localImportSource = source
  answerFetch(t, (url, options) => {
    // A server without sealed uploads receives the file itself.
    if (url === '/api/admin/uploads/key') return Response.json({ error: 'not-found' }, { status: 404 })
    if (options.method === 'POST') return upload(url, options)
    return url === '/api/auth/session' ? { user: { role: 'admin' }, csrfToken: 'test-csrf' } : { [`${kind}s`]: [], repos: [] }
  })
  return page
}
// Its Import, open and the first local file selected.
async function openImport(t, page) {
  const ui = page._localImport
  ui.connectSource()
  t.after(() => ui.hostDisconnected())
  ui.toggle()
  await ui.refresh()
  ui.value = ui.options[0].value
  return ui
}

for (const kind of ['report', 'bundle']) {
  test(`both managed pages send selected local files through their authenticated upload routes (${kind})`, async t => {
    const posts = []
    const page = adminPage(t, kind, fixture().source, (url, options) => { posts.push({ url, options }); return { ok: true } })
    const affected = ['history', 'scan-sources', 'repo-impact:101', ...(kind === 'bundle' ? ['reports'] : [])]
    for (const key of [...affected, 'users']) await page.appState.load(key, key, () => 'cached')
    const ui = await openImport(t, page)
    await ui.importSelected()
    assert.equal(ui.error, '')
    assert.equal(posts.length, 1)
    const { url, options } = posts[0]
    assert.equal(url, `/api/admin/${kind}s`)
    assert.equal(options.credentials, 'same-origin')
    assert.equal(options.headers['x-csrf-token'], 'test-csrf')
    assert.equal(options.headers['x-repo-id'], undefined)
    assert.equal(options.headers['x-repo-directory'], undefined)
    assert.equal(options.headers[`x-${kind}-filename`], KINDS[kind].name)
    assert.equal(options.body instanceof File, true)
    assert.equal(page._busy, false)
    for (const key of affected) assert.equal(page.appState.read(key), undefined, `local imports invalidate ${key}`)
    assert.equal(page.appState.read('users'), 'cached', 'unrelated managed state stays cached')
  })

  for (const success of [true, false]) {
    test(`a local import completes independently of a later dropped file (${kind} ${success ? 'uploaded' : 'refused'})`, async t => {
      const { id, name } = KINDS[kind]
      const dropped = Promise.withResolvers(), local = Promise.withResolvers()
      const requests = []
      const page = adminPage(t, kind, fixture().source, (_url, options) => {
        requests.push(options.body.name)
        return requests.length === 1 ? local.promise : dropped.promise
      })
      const ui = await openImport(t, page)
      const importing = ui.importSelected()
      await setImmediate()
      // This is the same upload path used by the page's active drop handler.
      await page._upload([new File(['later file'], 'later.json')])
      local.resolve(Response.json(success ? { ok: true } : { error: 'repo-forbidden' }, { status: success ? 200 : 403 }))
      await importing
      const expectedSuccess = success ? `Imported ${name}.` : ''
      const expectedError = success ? '' : 'choose a repository and directory within your team access'
      assert.equal(ui.error, expectedError)
      assert.equal(ui.success, expectedSuccess, 'the local result is available while the later upload is still pending')
      dropped.resolve(Response.json({ error: 'failed' }, { status: 500 }))
      await setImmediate()
      assert.equal(ui.error, expectedError)
      assert.equal(ui.success, expectedSuccess)
      assert.equal(ui.value, success ? null : id, 'only a failed local import should allow retry')
      assert.deepEqual(requests, [name, 'later.json'])
    })
  }
}
