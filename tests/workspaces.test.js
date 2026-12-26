// `client/workspaces.js` — workspace registry + listener wiring.
// All persistence is `localStorage['deepview.workspaces']`, so the
// LS shim used by the other tests is enough.
//
// Coverage:
//   - createWorkspace: trim + reject empty, generates id + privateKey
//   - upsertWorkspace: insert vs update; fires create/privateKey/
//     reports/bundles listeners under the right conditions only
//   - filesSetEqual: reordering doesn't fire the membership listener
//     (covers both reports and bundles)
//   - deleteWorkspace: fires delete listener + removes entry
//   - renameWorkspace: trim, reject empty, no-op on same value
//   - setReportWorkspace / setBundleWorkspace: cross-workspace move
//     emits two listener fires (old detach + new attach)
//   - propagateWorkspaceChangesFromStorage: cross-tab diff path —
//     create / delete / privateKey-change / reports-change /
//     bundles-change listeners
//   - listener errors swallowed (one bad subscriber doesn't strand
//     the rest)

import assert from 'node:assert/strict'
import { beforeEach, describe, it } from 'node:test'
import { createLocalStorage } from './_local-storage.js'

if (globalThis.localStorage === undefined) {
  globalThis.localStorage = createLocalStorage()
}

const { __test__: secureStorageTest, hydrate: hydrateSecureStorage } = await import('../client/secure-storage.js')

const {
  addBundleToWorkspace,
  addReportToWorkspace,
  attachSharedWorkspace,
  createWorkspace,
  deleteWorkspace,
  listWorkspaces,
  onBundleMembershipChanged,
  onReportMembershipChanged,
  onWorkspaceCreated,
  onWorkspaceDeleted,
  onWorkspacePrivateKeyChanged,
  propagateWorkspaceChangesFromStorage,
  removeBundleFromWorkspace,
  removeReportFromWorkspace,
  renameWorkspace,
  sanitizeWorkspaceName,
  setBundleWorkspace,
  setReportWorkspace,
  syncObservedAfterHydrate,
  upsertWorkspace,
} = await import('../client/workspaces.js')

const {
  deriveWorkspaceIdFromPrivateKey,
} = await import('../client/workspace-id.js')

const STORAGE_KEY = 'deepview.workspaces'

let counter = 0
function uniqueId(stem = 'ws') {
  counter += 1
  return `${stem}-${Date.now()}-${counter}`
}

// Test helper: simulate another tab writing the workspaces blob.
// In production, the storage event fires in this tab, secure-storage
// re-hydrates its cache from localStorage, and then
// `propagateWorkspaceChangesFromStorage` (called from the workspaces.js
// listener) sees the updated cache. node:test has no `window` /
// `StorageEvent` plumbing, so each direct localStorage write needs an
// explicit hydrate to bring the cache forward.
async function simulateSiblingWriteStorageKey(value) {
  globalThis.localStorage.setItem(STORAGE_KEY, value)
  await hydrateSecureStorage()
}

async function clearAll() {
  globalThis.localStorage.clear()
  // workspaces.js now reads through the secure-storage cache instead
  // of localStorage directly. Clearing the underlying storage isn't
  // enough — we also have to drop the cache (`secureStorageTest.reset`)
  // and re-hydrate (now empty) so the next read returns null.
  secureStorageTest.reset()
  await hydrateSecureStorage()
  syncObservedAfterHydrate()
  // workspaces.js's `lastSeen` is also still stale from the previous
  // test — same readjustment as before, via the propagate handler.
  propagateWorkspaceChangesFromStorage()
}

describe('createWorkspace', () => {
  beforeEach(clearAll)

  it('returns null for empty / whitespace name', async () => {
    assert.equal(await createWorkspace(''), null)
    assert.equal(await createWorkspace('   '), null)
    assert.equal(await createWorkspace(null), null)
    assert.equal(await createWorkspace(undefined), null)
  })

  it('strips C0 control chars and DEL from the name (audit round-8 L3)', async () => {
    const ws = await createWorkspace('hel\u0000lo\u0007 wor\u007Fld')
    assert.equal(ws.name, 'hello world')
  })

  it('returns null when the name is only control chars', async () => {
    assert.equal(await createWorkspace('\u0000\u0001\u007F'), null)
  })

  it('caps the name at 200 chars (audit round-8 L3)', async () => {
    const long = 'x'.repeat(500)
    const ws = await createWorkspace(long)
    assert.equal(ws.name.length, 200)
  })

  it('trims surrounding whitespace from the name', async () => {
    const ws = await createWorkspace('  hello  ')
    assert.equal(ws.name, 'hello')
  })

  it('generates a uuid id and a 32-byte base64-encoded privateKey', async () => {
    const ws = await createWorkspace('test')
    assert.match(ws.id, /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u)
    // 32 raw bytes → 44 base64 chars (with `=` padding from .toBase64()).
    assert.match(ws.privateKey, /^[A-Za-z0-9+/]{43}=$/u)
  })

  it('derives the id deterministically from the privateKey (share-link size optimization)', async () => {
    const ws = await createWorkspace('derived')
    const derived = await deriveWorkspaceIdFromPrivateKey(ws.privateKey)
    assert.equal(ws.id, derived, 'createWorkspace stamps id = derive(privateKey)')
  })

  it('persists the new workspace and listWorkspaces returns it', async () => {
    const ws = await createWorkspace('persist')
    const list = listWorkspaces()
    assert.equal(list.length, 1)
    assert.equal(list[0].id, ws.id)
    assert.deepEqual(list[0].reports, [])
    assert.deepEqual(list[0].bundles, [])
  })

  it('listWorkspaces backfills `bundles: []` for legacy entries persisted before the field existed', async () => {
    // Simulate a pre-bundles persisted blob — `bundles` field absent.
    // listWorkspaces() must defensively coerce so the rest of the
    // renderer (which iterates w.bundles without `?? []`) doesn't
    // walk into undefined.
    await simulateSiblingWriteStorageKey(JSON.stringify({
      version: 1,
      workspaces: [{ id: 'legacy', name: 'old', privateKey: 'K', reports: ['r.json'], createdAt: 1 }],
    }))
    propagateWorkspaceChangesFromStorage()
    const ws = listWorkspaces().find((w) => w.id === 'legacy')
    assert.deepEqual(ws.bundles, [], 'missing bundles field backfilled to []')
    assert.deepEqual(ws.reports, ['r.json'], 'reports preserved')
  })
})

describe('deriveWorkspaceIdFromPrivateKey', () => {
  it('produces a stable, well-formed UUIDv8 for the same input', async () => {
    const k = new Uint8Array(32)
    crypto.getRandomValues(k)
    const key = k.toBase64()
    const a = await deriveWorkspaceIdFromPrivateKey(key)
    const b = await deriveWorkspaceIdFromPrivateKey(key)
    assert.equal(a, b)
    // UUIDv8 shape: version nibble '8', variant high two bits '10'
    // (so the 17th hex char is one of 8/9/a/b).
    assert.match(a, /^[0-9a-f]{8}-[0-9a-f]{4}-8[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u)
  })

  it('produces distinct ids for distinct keys', async () => {
    const k1 = new Uint8Array(32); crypto.getRandomValues(k1)
    const k2 = new Uint8Array(32); crypto.getRandomValues(k2)
    const a = await deriveWorkspaceIdFromPrivateKey(k1.toBase64())
    const b = await deriveWorkspaceIdFromPrivateKey(k2.toBase64())
    assert.notEqual(a, b)
  })
})

describe('upsertWorkspace', () => {
  beforeEach(clearAll)

  it('fires onWorkspaceCreated on first insert', async () => {
    let createdId = null
    const unsub = onWorkspaceCreated((id) => { createdId = id })
    const id = uniqueId()
    await upsertWorkspace({ id, name: 'fresh', privateKey: 'AA', reports: [] })
    assert.equal(createdId, id)
    unsub()
  })

  it('does not fire create listener on update of existing id', async () => {
    const id = uniqueId()
    await upsertWorkspace({ id, name: 'fresh', privateKey: 'AA', reports: [] })
    let createdAgain = null
    const unsub = onWorkspaceCreated((wid) => { createdAgain = wid })
    await upsertWorkspace({ id, name: 'fresh-renamed', privateKey: 'AA', reports: [] })
    assert.equal(createdAgain, null, 'update did not refire create')
    unsub()
  })

  it('fires onWorkspacePrivateKeyChanged when an existing id\'s privateKey changes', async () => {
    const id = uniqueId()
    await upsertWorkspace({ id, name: 'rot', privateKey: 'OLD', reports: [] })
    let rotated = null
    const unsub = onWorkspacePrivateKeyChanged((wid) => { rotated = wid })
    await upsertWorkspace({ id, name: 'rot', privateKey: 'NEW', reports: [] })
    assert.equal(rotated, id)
    unsub()
  })

  it('does NOT fire privateKey listener when the key is unchanged', async () => {
    const id = uniqueId()
    await upsertWorkspace({ id, name: 'rot', privateKey: 'KEY', reports: [] })
    let rotated = null
    const unsub = onWorkspacePrivateKeyChanged((wid) => { rotated = wid })
    await upsertWorkspace({ id, name: 'rot', privateKey: 'KEY', reports: ['x.json'] })
    assert.equal(rotated, null, 'privateKey listener silent on no-change')
    unsub()
  })

  it('fires onReportMembershipChanged when reports[] changes', async () => {
    const id = uniqueId()
    await upsertWorkspace({ id, name: 'rep', privateKey: 'K', reports: ['a.json'] })
    let memberFired = null
    const unsub = onReportMembershipChanged((wid) => { memberFired = wid })
    await upsertWorkspace({ id, name: 'rep', privateKey: 'K', reports: ['a.json', 'b.json'] })
    assert.equal(memberFired, id)
    unsub()
  })

  it('does NOT fire membership listener on report list reorder (set-equal compare)', async () => {
    const id = uniqueId()
    await upsertWorkspace({ id, name: 'rep', privateKey: 'K', reports: ['a.json', 'b.json', 'c.json'] })
    let memberFired = null
    const unsub = onReportMembershipChanged((wid) => { memberFired = wid })
    await upsertWorkspace({ id, name: 'rep', privateKey: 'K', reports: ['c.json', 'a.json', 'b.json'] })
    assert.equal(memberFired, null, 'reorder is set-equal so no membership change')
    unsub()
  })

  it('fires onBundleMembershipChanged when bundles[] changes', async () => {
    const id = uniqueId()
    await upsertWorkspace({ id, name: 'b', privateKey: 'K', reports: [], bundles: ['sha512-A'] })
    let memberFired = null
    const unsub = onBundleMembershipChanged((wid) => { memberFired = wid })
    await upsertWorkspace({ id, name: 'b', privateKey: 'K', reports: [], bundles: ['sha512-A', 'sha512-B'] })
    assert.equal(memberFired, id)
    unsub()
  })

  it('does NOT fire bundle-membership listener on bundles reorder (set-equal compare)', async () => {
    const id = uniqueId()
    await upsertWorkspace({ id, name: 'b', privateKey: 'K', reports: [], bundles: ['sha512-A', 'sha512-B', 'sha512-C'] })
    let memberFired = null
    const unsub = onBundleMembershipChanged((wid) => { memberFired = wid })
    await upsertWorkspace({ id, name: 'b', privateKey: 'K', reports: [], bundles: ['sha512-C', 'sha512-A', 'sha512-B'] })
    assert.equal(memberFired, null, 'reorder is set-equal so no bundle membership change')
    unsub()
  })

  it('dedupes both reports and bundles at the upsert boundary', async () => {
    // A malformed (or imported) workspace payload with repeats must
    // not seed the persisted blob with duplicate rows — the sidebar
    // would render the same item twice, and single-owner reasoning
    // gets harder when one identifier hits the includes-check twice
    // in one list.
    const id = uniqueId()
    const ws = await upsertWorkspace({
      id,
      name: 'dedup',
      privateKey: 'K',
      reports: ['a.json', 'a.json', 'b.json'],
      bundles: ['sha512-X', 'sha512-X', 'sha512-Y'],
    })
    assert.deepEqual(ws.reports, ['a.json', 'b.json'], 'reports deduped, order preserved')
    assert.deepEqual(ws.bundles, ['sha512-X', 'sha512-Y'], 'bundles deduped, order preserved')
  })

  it('createdAt defaults to Date.now() when not provided', async () => {
    const before = Date.now()
    const ws = await upsertWorkspace({ id: uniqueId(), name: 'now', privateKey: 'K', reports: [] })
    const after = Date.now()
    assert.ok(ws.createdAt >= before && ws.createdAt <= after)
  })

  it('createdAt round-trips when provided', async () => {
    const ws = await upsertWorkspace({ id: uniqueId(), name: 'fixed', privateKey: 'K', reports: [], createdAt: 12345 })
    assert.equal(ws.createdAt, 12345)
  })

  it('listener errors are swallowed', async () => {
    let goodFired = false
    const unsubBad = onWorkspaceCreated(() => { throw new Error('boom') })
    const unsubGood = onWorkspaceCreated(() => { goodFired = true })
    await upsertWorkspace({ id: uniqueId(), name: 'swallow', privateKey: 'K', reports: [] })
    assert.equal(goodFired, true, 'good listener fires despite bad one throwing')
    unsubBad()
    unsubGood()
  })

  it('fires privateKey listener when sibling pre-applied the same change racing local upsert (audit round-13 W-6)', async () => {
    // Pre-fix `upsertWorkspace` compared `next.privateKey` against
    // `previous` (read from storage inside the lock), so a sibling
    // tab's privateKey rotation that landed BEFORE our local upsert's
    // readRaw would already be in `previous` — the local upsert with
    // the same NEW key would compute `previous === next` and skip
    // the privateKey-change fire. `markObservedFor(next)` would then
    // pin the change as observed, suppressing the queued storage
    // event's fire too. Net: privateKey rotation never reached
    // local listeners. Fix: compare against `lastSeen` (what the
    // listeners have actually observed) instead of `previous`.
    const id = uniqueId('race')
    await upsertWorkspace({ id, name: 'racer', privateKey: 'OLD', reports: [] })

    // Register listener BEFORE simulating the sibling write. Since
    // workspaces.js now subscribes to secure-storage's
    // `onAfterHydrate`, the sibling-write hydrate fires the
    // rotation listener directly — no longer deferred until a
    // local upsert. The post-round-5 cross-tab propagation fix:
    // listeners fire AT the moment the encrypted-cache refreshes,
    // matching real-browser cross-tab semantics.
    const rotated = []
    const unsub = onWorkspacePrivateKeyChanged((wid) => { rotated.push(wid) })

    await simulateSiblingWriteStorageKey(JSON.stringify({
      version: 1,
      workspaces: [
        { id, name: 'racer', privateKey: 'NEW', reports: [], createdAt: 1 },
      ],
    }))

    // Local upsert with the SAME NEW key (re-import of the same
    // re-keyed bundle). Should be a no-op listener-wise: the
    // rotation already fired from the sibling-write hydrate; the
    // local upsert sees lastSeen === NEW and doesn't double-fire.
    await upsertWorkspace({ id, name: 'racer', privateKey: 'NEW', reports: [] })

    assert.deepEqual(rotated, [id], 'privateKey rotation surfaces locally via after-hydrate')
    unsub()
  })
})

describe('deleteWorkspace', () => {
  beforeEach(clearAll)

  it('fires onWorkspaceDeleted and removes the entry', async () => {
    const id = uniqueId()
    await upsertWorkspace({ id, name: 'doomed', privateKey: 'K', reports: [] })
    let deletedId = null
    const unsub = onWorkspaceDeleted((wid) => { deletedId = wid })
    await deleteWorkspace(id)
    assert.equal(deletedId, id)
    assert.equal(listWorkspaces().find((w) => w.id === id), undefined)
    unsub()
  })

  it('is a no-op for an unknown id (no listener fire, no throw)', async () => {
    let fired = false
    const unsub = onWorkspaceDeleted(() => { fired = true })
    await deleteWorkspace('not-a-real-id')
    assert.equal(fired, false)
    unsub()
  })
})

describe('renameWorkspace', () => {
  beforeEach(clearAll)

  it('returns true on rename, false on empty / whitespace input', async () => {
    const id = uniqueId()
    await upsertWorkspace({ id, name: 'before', privateKey: 'K', reports: [] })
    assert.equal(await renameWorkspace(id, '  after  '), true)
    assert.equal(listWorkspaces().find((w) => w.id === id).name, 'after')
    assert.equal(await renameWorkspace(id, ''), false)
    assert.equal(await renameWorkspace(id, '   '), false)
  })

  it('returns false when the new value matches the current name', async () => {
    const id = uniqueId()
    await upsertWorkspace({ id, name: 'same', privateKey: 'K', reports: [] })
    assert.equal(await renameWorkspace(id, 'same'), false)
  })

  it('returns false for an unknown id', async () => {
    assert.equal(await renameWorkspace('not-real', 'whatever'), false)
  })
})

describe('setReportWorkspace', () => {
  beforeEach(clearAll)

  it('attaches a report and fires the membership listener', async () => {
    const id = uniqueId()
    await upsertWorkspace({ id, name: 'attach', privateKey: 'K', reports: [] })
    let fired = null
    const unsub = onReportMembershipChanged((wid) => { fired = wid })
    await setReportWorkspace('foo.json', id)
    assert.equal(fired, id)
    assert.deepEqual(listWorkspaces().find((w) => w.id === id).reports, ['foo.json'])
    unsub()
  })

  it('moving a report between workspaces fires both old + new listeners', async () => {
    const a = uniqueId('a')
    const b = uniqueId('b')
    await upsertWorkspace({ id: a, name: 'A', privateKey: 'K', reports: ['x.json'] })
    await upsertWorkspace({ id: b, name: 'B', privateKey: 'K', reports: [] })
    const fired = []
    const unsub = onReportMembershipChanged((wid) => { fired.push(wid) })
    await setReportWorkspace('x.json', b)
    assert.deepEqual(fired.toSorted(), [a, b].toSorted(), 'detach + attach both fired')
    unsub()
  })

  it('detach (workspaceId = null) removes the report from any workspace it was in', async () => {
    const id = uniqueId()
    await upsertWorkspace({ id, name: 'detach', privateKey: 'K', reports: ['gone.json', 'kept.json'] })
    await setReportWorkspace('gone.json', null)
    assert.deepEqual(listWorkspaces().find((w) => w.id === id).reports, ['kept.json'])
  })

  it('attach to current owner is a no-op — state unchanged AND listener does NOT fire (audit round-13 W-4)', async () => {
    // Pre-fix the source-loop unconditionally detached the report,
    // then the target push re-added it — same final state, but the
    // affected-set carried the workspace id, so the membership
    // listener fired for an effective no-op. The doc-block claim
    // "a no-op call (filename is already where it should be) fires
    // nothing" is now true at runtime.
    const id = uniqueId()
    await upsertWorkspace({ id, name: 'noop', privateKey: 'K', reports: ['stay.json'] })
    let fired = 0
    const unsub = onReportMembershipChanged(() => { fired += 1 })
    await setReportWorkspace('stay.json', id)
    assert.deepEqual(listWorkspaces().find((w) => w.id === id).reports, ['stay.json'])
    assert.equal(fired, 0, 'no listener fire on no-op call')
    unsub()
  })

  it('no-op detach (filename already unfiled) fires nothing (audit round-13 W-4)', async () => {
    const id = uniqueId()
    await upsertWorkspace({ id, name: 'detach-noop', privateKey: 'K', reports: ['only.json'] })
    let fired = 0
    const unsub = onReportMembershipChanged(() => { fired += 1 })
    // Filename not in any workspace.
    await setReportWorkspace('not-attached.json', null)
    assert.equal(fired, 0, 'detaching an already-unfiled filename fires nothing')
    unsub()
  })

  it('unknown target workspaceId is a no-op — does not orphan the source (audit round-13 W-5)', async () => {
    // Pre-fix the source-loop ran first, detaching `f.json` from
    // workspace A; then the target lookup for the unknown id failed
    // silently and `f.json` was orphaned (detached without being
    // re-attached). Doc-block "No-ops cleanly when the target
    // workspace doesn't exist" is now true at runtime.
    const a = uniqueId('a')
    await upsertWorkspace({ id: a, name: 'A', privateKey: 'K', reports: ['f.json'] })
    let fired = 0
    const unsub = onReportMembershipChanged(() => { fired += 1 })
    await setReportWorkspace('f.json', 'never-existed-workspace')
    assert.deepEqual(
      listWorkspaces().find((w) => w.id === a).reports,
      ['f.json'],
      'source workspace still has the report (no orphan)',
    )
    assert.equal(fired, 0, 'no listener fire on unknown-target call')
    unsub()
  })

  it('no-op setReportWorkspace skips writeRaw entirely (no storage event in sibling tabs)', async () => {
    // The W-4 / W-5 short-circuits return `false` from the mutator so
    // mutateWorkspaces skips writeRaw. Pre-fix the no-op branches
    // returned a truthy empty-affected object and writeRaw still ran,
    // firing a `storage` event in every sibling tab that then re-parsed
    // the blob + ran the propagate diff for nothing.
    const id = uniqueId()
    await upsertWorkspace({ id, name: 'no-op-write', privateKey: 'K', reports: ['stay.json'] })
    let setItemCalls = 0
    const real = globalThis.localStorage.setItem
    globalThis.localStorage.setItem = function setItemSpy(k, v) {
      if (k === STORAGE_KEY) setItemCalls += 1
      return real.call(this, k, v)
    }
    try {
      // W-4: attach to current owner (no-op).
      await setReportWorkspace('stay.json', id)
      // W-4: detach an already-unfiled identifier.
      await setReportWorkspace('not-attached.json', null)
      // W-5: unknown target workspace.
      await setReportWorkspace('stay.json', 'no-such-workspace')
      assert.equal(setItemCalls, 0, 'no localStorage write on three no-op setReportWorkspace calls')
    } finally {
      globalThis.localStorage.setItem = real
    }
  })
})
describe('addReportToWorkspace', () => {
  beforeEach(clearAll)

  it('adds a fileName to the target workspace and fires the membership listener', async () => {
    const id = uniqueId()
    await upsertWorkspace({ id, name: 'add', privateKey: 'K', reports: [] })
    let fired = null
    const unsub = onReportMembershipChanged((wid) => { fired = wid })
    await addReportToWorkspace('foo.json', id)
    assert.equal(fired, id)
    assert.deepEqual(listWorkspaces().find((w) => w.id === id).reports, ['foo.json'])
    unsub()
  })

  it('multi-workspace membership: adding to wsA does NOT detach from wsB', async () => {
    // Core semantic the objstore auto-attach path leans on: reports
    // can be listed in multiple workspaces simultaneously. The
    // additive helper grows the target's `reports` row without
    // touching any other workspace that already lists the file.
    const a = uniqueId('a')
    const b = uniqueId('b')
    await upsertWorkspace({ id: a, name: 'A', privateKey: 'K', reports: [] })
    await upsertWorkspace({ id: b, name: 'B', privateKey: 'K', reports: ['x.json'] })
    const fired = []
    const unsub = onReportMembershipChanged((wid) => { fired.push(wid) })
    await addReportToWorkspace('x.json', a)
    const list = listWorkspaces()
    assert.deepEqual(list.find((w) => w.id === a).reports, ['x.json'], 'A gains x.json')
    assert.deepEqual(list.find((w) => w.id === b).reports, ['x.json'], 'B keeps x.json')
    assert.deepEqual(fired, [a], 'only the target workspace fires (B was unchanged)')
    unsub()
  })

  it('already-present is a no-op: no listener fire, no writeRaw', async () => {
    const id = uniqueId()
    await upsertWorkspace({ id, name: 'noop', privateKey: 'K', reports: ['stay.json'] })
    let fired = 0
    const unsub = onReportMembershipChanged(() => { fired += 1 })
    let setItemCalls = 0
    const real = globalThis.localStorage.setItem
    globalThis.localStorage.setItem = function setItemSpy(k, v) {
      if (k === STORAGE_KEY) setItemCalls += 1
      return real.call(this, k, v)
    }
    try {
      await addReportToWorkspace('stay.json', id)
      assert.equal(fired, 0, 'no listener fire on no-op add')
      assert.equal(setItemCalls, 0, 'no localStorage write on no-op add')
      assert.deepEqual(listWorkspaces().find((w) => w.id === id).reports, ['stay.json'])
    } finally {
      globalThis.localStorage.setItem = real
      unsub()
    }
  })

  it('unknown target workspaceId is a no-op (no orphan write, no listener fire)', async () => {
    let fired = 0
    const unsub = onReportMembershipChanged(() => { fired += 1 })
    let setItemCalls = 0
    const real = globalThis.localStorage.setItem
    globalThis.localStorage.setItem = function setItemSpy(k, v) {
      if (k === STORAGE_KEY) setItemCalls += 1
      return real.call(this, k, v)
    }
    try {
      await addReportToWorkspace('orphan.json', 'never-existed-workspace')
      assert.equal(fired, 0)
      assert.equal(setItemCalls, 0)
    } finally {
      globalThis.localStorage.setItem = real
      unsub()
    }
  })

  it('null / undefined workspaceId resolves cleanly without firing', async () => {
    let fired = 0
    const unsub = onReportMembershipChanged(() => { fired += 1 })
    try {
      await addReportToWorkspace('x.json', null)
      await addReportToWorkspace('x.json', undefined)
      assert.equal(fired, 0, 'add to null/undefined target is a clean no-op')
    } finally {
      unsub()
    }
  })

  it('no-op write: identifier already in [target + other] skips writeRaw (W-4 regression guard for additive)', async () => {
    // Multi-workspace state: `f.json` lives in both wsA and wsB.
    // `addReportToWorkspace(f.json, wsB)` should be a no-op (wsB
    // already lists it) AND skip the writeRaw — pre-fix the
    // additive branch surfaced empty `aff` but a truthy result
    // object, so mutateWorkspaces re-serialised the unchanged
    // blob and rippled a `storage` event to every sibling tab.
    // The early `currentOwnerId === workspaceId` short-circuit
    // doesn't fire here because `find()` returns wsA first and
    // currentOwnerId !== workspaceId.
    const a = uniqueId('a')
    const b = uniqueId('b')
    await upsertWorkspace({ id: a, name: 'A', privateKey: 'K', reports: ['f.json'] })
    await upsertWorkspace({ id: b, name: 'B', privateKey: 'K', reports: ['f.json'] })
    let fired = 0
    const unsub = onReportMembershipChanged(() => { fired += 1 })
    let setItemCalls = 0
    const real = globalThis.localStorage.setItem
    globalThis.localStorage.setItem = function setItemSpy(k, v) {
      if (k === STORAGE_KEY) setItemCalls += 1
      return real.call(this, k, v)
    }
    try {
      await addReportToWorkspace('f.json', b)
      assert.equal(fired, 0, 'no listener fire on multi-workspace already-present add')
      assert.equal(setItemCalls, 0, 'no localStorage write on multi-workspace already-present add')
      const list = listWorkspaces()
      assert.deepEqual(list.find((w) => w.id === a).reports, ['f.json'], 'wsA unchanged')
      assert.deepEqual(list.find((w) => w.id === b).reports, ['f.json'], 'wsB unchanged')
    } finally {
      globalThis.localStorage.setItem = real
      unsub()
    }
  })

  it('adds to target when a THIRD workspace owns the file (currentOwnerId cross-product)', async () => {
    // wsA empty, wsB empty, wsC owns `f.json`. addReportToWorkspace
    // adds to wsA — `currentOwnerId` resolves to wsC (find-first-
    // match), which doesn't equal the target wsA, so the early
    // short-circuit doesn't fire and the additive branch should
    // grow wsA.reports without touching wsB or wsC.
    const a = uniqueId('a')
    const b = uniqueId('b')
    const c = uniqueId('c')
    await upsertWorkspace({ id: a, name: 'A', privateKey: 'K', reports: [] })
    await upsertWorkspace({ id: b, name: 'B', privateKey: 'K', reports: [] })
    await upsertWorkspace({ id: c, name: 'C', privateKey: 'K', reports: ['f.json'] })
    const fired = []
    const unsub = onReportMembershipChanged((wid) => { fired.push(wid) })
    try {
      await addReportToWorkspace('f.json', a)
      const list = listWorkspaces()
      assert.deepEqual(list.find((w) => w.id === a).reports, ['f.json'], 'A gains f.json')
      assert.deepEqual(list.find((w) => w.id === b).reports, [], 'B untouched')
      assert.deepEqual(list.find((w) => w.id === c).reports, ['f.json'], 'C retains f.json')
      assert.deepEqual(fired, [a], 'only A fires (B and C unchanged)')
    } finally {
      unsub()
    }
  })

  it('adds to a legacy workspace blob whose `reports` field is undefined', async () => {
    // `readRaw` does NOT backfill missing `reports` arrays — only
    // `listWorkspaces()` does. So a pre-v1 blob planted directly into
    // localStorage can have `workspace.reports === undefined`, and the
    // `setWorkspaceMembership` target-attach branch must coerce to []
    // before push. Without the `if (!Array.isArray(target.reports))`
    // defense the call would throw on `target.reports.includes(...)`.
    const id = uniqueId('legacy')
    // Plant the legacy shape directly: pre-version blob (bare array)
    // with `reports` field omitted — exercises both the readRaw
    // legacy-shape branch and the missing-field coercion. Routed
    // through `simulateSiblingWriteStorageKey` so the secure-storage
    // cache hydrates the planted value into the layer `readRaw` reads
    // from (a bare `localStorage.setItem` here would miss the cache).
    await simulateSiblingWriteStorageKey(JSON.stringify([
      { id, name: 'Legacy', privateKey: 'K', createdAt: 1 },
    ]))
    let fired = null
    const unsub = onReportMembershipChanged((wid) => { fired = wid })
    try {
      await addReportToWorkspace('f.json', id)
      assert.equal(fired, id, 'membership listener fires on additive into legacy blob')
      assert.deepEqual(
        listWorkspaces().find((w) => w.id === id).reports, ['f.json'],
        'legacy blob gains a valid reports array containing f.json',
      )
    } finally {
      unsub()
    }
  })
})

describe('removeReportFromWorkspace', () => {
  beforeEach(clearAll)

  it('removes from one workspace only, leaves other workspaces alone', async () => {
    // The drag-out scenario: `f.json` lives in both wsA and wsB.
    // Removing from wsB must leave wsA's claim intact — file is
    // NOT detached, just no longer in wsB.
    const a = uniqueId('a')
    const b = uniqueId('b')
    await upsertWorkspace({ id: a, name: 'A', privateKey: 'K', reports: ['f.json'] })
    await upsertWorkspace({ id: b, name: 'B', privateKey: 'K', reports: ['f.json'] })
    const fired = []
    const unsub = onReportMembershipChanged((wid) => { fired.push(wid) })
    await removeReportFromWorkspace('f.json', b)
    const list = listWorkspaces()
    assert.deepEqual(list.find((w) => w.id === a).reports, ['f.json'], 'wsA retains f.json')
    assert.deepEqual(list.find((w) => w.id === b).reports, [], 'wsB no longer lists f.json')
    assert.deepEqual(fired, [b], 'only the source workspace fires (wsA unchanged)')
    unsub()
  })

  it('detaches a single-owner file completely when called against its only workspace', async () => {
    // Single-owner state: file only in wsA. Remove from wsA →
    // file is now truly detached (in zero workspaces).
    const a = uniqueId()
    await upsertWorkspace({ id: a, name: 'A', privateKey: 'K', reports: ['f.json'] })
    await removeReportFromWorkspace('f.json', a)
    assert.deepEqual(listWorkspaces().find((w) => w.id === a).reports, [])
  })

  it('no-op when the target workspace does not list the file (no listener fire, no write)', async () => {
    // wsA has `f.json`; we call removeReportFromWorkspace against
    // wsB which doesn't list it. Must skip writeRaw entirely so
    // the cross-tab `storage` event doesn't ripple for nothing.
    const a = uniqueId('a')
    const b = uniqueId('b')
    await upsertWorkspace({ id: a, name: 'A', privateKey: 'K', reports: ['f.json'] })
    await upsertWorkspace({ id: b, name: 'B', privateKey: 'K', reports: [] })
    let fired = 0
    const unsub = onReportMembershipChanged(() => { fired += 1 })
    let setItemCalls = 0
    const real = globalThis.localStorage.setItem
    globalThis.localStorage.setItem = function setItemSpy(k, v) {
      if (k === STORAGE_KEY) setItemCalls += 1
      return real.call(this, k, v)
    }
    try {
      await removeReportFromWorkspace('f.json', b)
      assert.equal(fired, 0, 'no membership listener fires on no-op remove')
      assert.equal(setItemCalls, 0, 'no localStorage write on no-op remove')
      assert.deepEqual(listWorkspaces().find((w) => w.id === a).reports, ['f.json'], 'wsA unchanged')
    } finally {
      globalThis.localStorage.setItem = real
      unsub()
    }
  })

  it('no-op when the workspace does not exist', async () => {
    const a = uniqueId()
    await upsertWorkspace({ id: a, name: 'A', privateKey: 'K', reports: ['f.json'] })
    let fired = 0
    const unsub = onReportMembershipChanged(() => { fired += 1 })
    try {
      await removeReportFromWorkspace('f.json', 'never-existed')
      assert.equal(fired, 0)
      assert.deepEqual(listWorkspaces().find((w) => w.id === a).reports, ['f.json'])
    } finally {
      unsub()
    }
  })

  it('does not touch any other workspace via cross-tab propagate diff', async () => {
    // Three workspaces all listing the same identifier (multi-
    // workspace state with N > 2). Removing from one must fire
    // membership for that one only — wsA and wsC's `lastSeen`
    // snapshots stay identical, so a follow-up propagate diff
    // doesn't spuriously fire for them.
    const a = uniqueId('a')
    const b = uniqueId('b')
    const c = uniqueId('c')
    await upsertWorkspace({ id: a, name: 'A', privateKey: 'K', reports: ['f.json'] })
    await upsertWorkspace({ id: b, name: 'B', privateKey: 'K', reports: ['f.json'] })
    await upsertWorkspace({ id: c, name: 'C', privateKey: 'K', reports: ['f.json'] })
    const fired = []
    const unsub = onReportMembershipChanged((wid) => { fired.push(wid) })
    await removeReportFromWorkspace('f.json', b)
    const list = listWorkspaces()
    assert.deepEqual(list.find((w) => w.id === a).reports, ['f.json'])
    assert.deepEqual(list.find((w) => w.id === b).reports, [])
    assert.deepEqual(list.find((w) => w.id === c).reports, ['f.json'])
    assert.deepEqual(fired, [b])
    unsub()
    // Drive the propagate handler to verify nothing extra fires.
    fired.length = 0
    const unsub2 = onReportMembershipChanged((wid) => { fired.push(wid) })
    propagateWorkspaceChangesFromStorage()
    assert.deepEqual(fired, [], 'no spurious fires from propagate diff after scoped remove')
    unsub2()
  })
})

describe('addBundleToWorkspace + removeBundleFromWorkspace (bundle twins)', () => {
  beforeEach(clearAll)

  const INTEG_X = 'sha512-XXXX'

  it('addBundleToWorkspace is additive — multi-workspace claim allowed', async () => {
    const a = uniqueId('a')
    const b = uniqueId('b')
    await upsertWorkspace({ id: a, name: 'A', privateKey: 'K', reports: [], bundles: [] })
    await upsertWorkspace({ id: b, name: 'B', privateKey: 'K', reports: [], bundles: [INTEG_X] })
    const fired = []
    const unsub = onBundleMembershipChanged((wid) => { fired.push(wid) })
    await addBundleToWorkspace(INTEG_X, a)
    const list = listWorkspaces()
    assert.deepEqual(list.find((w) => w.id === a).bundles, [INTEG_X], 'A gains')
    assert.deepEqual(list.find((w) => w.id === b).bundles, [INTEG_X], 'B retains')
    assert.deepEqual(fired, [a], 'only A fires')
    unsub()
  })

  it('removeBundleFromWorkspace is scoped — leaves other workspaces alone', async () => {
    const a = uniqueId('a')
    const b = uniqueId('b')
    await upsertWorkspace({ id: a, name: 'A', privateKey: 'K', reports: [], bundles: [INTEG_X] })
    await upsertWorkspace({ id: b, name: 'B', privateKey: 'K', reports: [], bundles: [INTEG_X] })
    const fired = []
    const unsub = onBundleMembershipChanged((wid) => { fired.push(wid) })
    await removeBundleFromWorkspace(INTEG_X, b)
    const list = listWorkspaces()
    assert.deepEqual(list.find((w) => w.id === a).bundles, [INTEG_X], 'A retains')
    assert.deepEqual(list.find((w) => w.id === b).bundles, [], 'B drops it')
    assert.deepEqual(fired, [b])
    unsub()
  })
})


describe('setBundleWorkspace', () => {
  beforeEach(clearAll)

  const INTEGRITY_A = 'sha512-AAAA'
  const INTEGRITY_B = 'sha512-BBBB'

  it('attaches a bundle and fires the bundle-membership listener', async () => {
    const id = uniqueId()
    await upsertWorkspace({ id, name: 'attach', privateKey: 'K', reports: [], bundles: [] })
    let fired = null
    const unsub = onBundleMembershipChanged((wid) => { fired = wid })
    await setBundleWorkspace(INTEGRITY_A, id)
    assert.equal(fired, id)
    assert.deepEqual(listWorkspaces().find((w) => w.id === id).bundles, [INTEGRITY_A])
    unsub()
  })

  it('moving a bundle between workspaces fires both old + new listeners', async () => {
    const a = uniqueId('a')
    const b = uniqueId('b')
    await upsertWorkspace({ id: a, name: 'A', privateKey: 'K', reports: [], bundles: [INTEGRITY_A] })
    await upsertWorkspace({ id: b, name: 'B', privateKey: 'K', reports: [], bundles: [] })
    const fired = []
    const unsub = onBundleMembershipChanged((wid) => { fired.push(wid) })
    await setBundleWorkspace(INTEGRITY_A, b)
    assert.deepEqual(fired.toSorted(), [a, b].toSorted(), 'detach + attach both fired')
    assert.deepEqual(listWorkspaces().find((w) => w.id === a).bundles, [])
    assert.deepEqual(listWorkspaces().find((w) => w.id === b).bundles, [INTEGRITY_A])
    unsub()
  })

  it('detach (workspaceId = null) removes the bundle from any workspace it was in', async () => {
    const id = uniqueId()
    await upsertWorkspace({ id, name: 'detach', privateKey: 'K', reports: [], bundles: [INTEGRITY_A, INTEGRITY_B] })
    await setBundleWorkspace(INTEGRITY_A, null)
    assert.deepEqual(listWorkspaces().find((w) => w.id === id).bundles, [INTEGRITY_B])
  })

  it('attach to current owner is a no-op — state unchanged AND listener does NOT fire', async () => {
    const id = uniqueId()
    await upsertWorkspace({ id, name: 'noop', privateKey: 'K', reports: [], bundles: [INTEGRITY_A] })
    let fired = 0
    const unsub = onBundleMembershipChanged(() => { fired += 1 })
    await setBundleWorkspace(INTEGRITY_A, id)
    assert.deepEqual(listWorkspaces().find((w) => w.id === id).bundles, [INTEGRITY_A])
    assert.equal(fired, 0, 'no listener fire on no-op call')
    unsub()
  })

  it('no-op detach (integrity already unfiled) fires nothing', async () => {
    const id = uniqueId()
    await upsertWorkspace({ id, name: 'detach-noop', privateKey: 'K', reports: [], bundles: [INTEGRITY_A] })
    let fired = 0
    const unsub = onBundleMembershipChanged(() => { fired += 1 })
    await setBundleWorkspace('sha512-NOWHERE', null)
    assert.equal(fired, 0, 'detaching an already-unfiled integrity fires nothing')
    unsub()
  })

  it('unknown target workspaceId is a no-op — does not orphan the source', async () => {
    const a = uniqueId('a')
    await upsertWorkspace({ id: a, name: 'A', privateKey: 'K', reports: [], bundles: [INTEGRITY_A] })
    let fired = 0
    const unsub = onBundleMembershipChanged(() => { fired += 1 })
    await setBundleWorkspace(INTEGRITY_A, 'never-existed-workspace')
    assert.deepEqual(
      listWorkspaces().find((w) => w.id === a).bundles,
      [INTEGRITY_A],
      'source workspace still has the bundle (no orphan)',
    )
    assert.equal(fired, 0, 'no listener fire on unknown-target call')
    unsub()
  })

  it('bundle membership is independent of report membership', async () => {
    const id = uniqueId()
    await upsertWorkspace({ id, name: 'mixed', privateKey: 'K', reports: ['r.json'], bundles: [] })
    let reportFired = 0
    let bundleFired = 0
    const unsubR = onReportMembershipChanged(() => { reportFired += 1 })
    const unsubB = onBundleMembershipChanged(() => { bundleFired += 1 })
    await setBundleWorkspace(INTEGRITY_A, id)
    assert.equal(reportFired, 0, 'bundle attach does not fire report listener')
    assert.equal(bundleFired, 1, 'bundle attach fires bundle listener')
    const ws = listWorkspaces().find((w) => w.id === id)
    assert.deepEqual(ws.reports, ['r.json'], 'reports list untouched')
    assert.deepEqual(ws.bundles, [INTEGRITY_A], 'bundles list updated')
    unsubR()
    unsubB()
  })

  it('no-op setBundleWorkspace skips writeRaw entirely (no storage event in sibling tabs)', async () => {
    // Bundle-side twin of the setReportWorkspace no-op write test. The
    // shared setWorkspaceMembership core covers both, but pin the
    // bundle entry point separately in case a future regression flips
    // ONE branch's no-op return.
    const id = uniqueId()
    await upsertWorkspace({ id, name: 'b-no-op-write', privateKey: 'K', reports: [], bundles: [INTEGRITY_A] })
    let setItemCalls = 0
    const real = globalThis.localStorage.setItem
    globalThis.localStorage.setItem = function setItemSpy(k, v) {
      if (k === STORAGE_KEY) setItemCalls += 1
      return real.call(this, k, v)
    }
    try {
      await setBundleWorkspace(INTEGRITY_A, id)
      await setBundleWorkspace('sha512-NEVER', null)
      await setBundleWorkspace(INTEGRITY_A, 'no-such-workspace')
      assert.equal(setItemCalls, 0, 'no localStorage write on three no-op setBundleWorkspace calls')
    } finally {
      globalThis.localStorage.setItem = real
    }
  })
})

describe('propagateWorkspaceChangesFromStorage (cross-tab)', () => {
  beforeEach(clearAll)

  it('fires onWorkspaceCreated when a sibling tab adds a new workspace', async () => {
    const id = uniqueId()
    let createdId = null
    const unsub = onWorkspaceCreated((wid) => { createdId = wid })
    // Simulate a sibling tab writing the blob directly.
    await simulateSiblingWriteStorageKey(JSON.stringify([
      { id, name: 'sibling-add', privateKey: 'K', reports: [], createdAt: Date.now() },
    ]))
    propagateWorkspaceChangesFromStorage()
    assert.equal(createdId, id)
    unsub()
  })

  it('fires onWorkspaceDeleted when a sibling tab removes a workspace', async () => {
    const id = uniqueId()
    await upsertWorkspace({ id, name: 'doomed-by-sibling', privateKey: 'K', reports: [] })
    let deletedId = null
    const unsub = onWorkspaceDeleted((wid) => { deletedId = wid })
    // Sibling writes an empty list.
    await simulateSiblingWriteStorageKey(JSON.stringify([]))
    propagateWorkspaceChangesFromStorage()
    assert.equal(deletedId, id)
    unsub()
  })

  it('fires onWorkspacePrivateKeyChanged when the sibling rotates the key', async () => {
    const id = uniqueId()
    await upsertWorkspace({ id, name: 'rot', privateKey: 'OLD', reports: [] })
    let rotated = null
    const unsub = onWorkspacePrivateKeyChanged((wid) => { rotated = wid })
    await simulateSiblingWriteStorageKey(JSON.stringify([
      { id, name: 'rot', privateKey: 'NEW', reports: [], createdAt: Date.now() },
    ]))
    propagateWorkspaceChangesFromStorage()
    assert.equal(rotated, id)
    unsub()
  })

  it('fires onReportMembershipChanged when the sibling changes reports[]', async () => {
    const id = uniqueId()
    await upsertWorkspace({ id, name: 'rep', privateKey: 'K', reports: ['a.json'] })
    let fired = null
    const unsub = onReportMembershipChanged((wid) => { fired = wid })
    await simulateSiblingWriteStorageKey(JSON.stringify([
      { id, name: 'rep', privateKey: 'K', reports: ['a.json', 'b.json'], createdAt: Date.now() },
    ]))
    propagateWorkspaceChangesFromStorage()
    assert.equal(fired, id)
    unsub()
  })

  it('does NOT fire membership listener when sibling reorders reports[]', async () => {
    const id = uniqueId()
    await upsertWorkspace({ id, name: 'rep', privateKey: 'K', reports: ['a.json', 'b.json', 'c.json'] })
    let fired = null
    const unsub = onReportMembershipChanged((wid) => { fired = wid })
    await simulateSiblingWriteStorageKey(JSON.stringify([
      { id, name: 'rep', privateKey: 'K', reports: ['c.json', 'b.json', 'a.json'], createdAt: Date.now() },
    ]))
    propagateWorkspaceChangesFromStorage()
    assert.equal(fired, null, 'set-equal compare suppresses the listener')
    unsub()
  })

  it('fires onBundleMembershipChanged when the sibling changes bundles[]', async () => {
    const id = uniqueId()
    await upsertWorkspace({ id, name: 'b', privateKey: 'K', reports: [], bundles: ['sha512-X'] })
    let fired = null
    const unsub = onBundleMembershipChanged((wid) => { fired = wid })
    await simulateSiblingWriteStorageKey(JSON.stringify([
      { id, name: 'b', privateKey: 'K', reports: [], bundles: ['sha512-X', 'sha512-Y'], createdAt: Date.now() },
    ]))
    propagateWorkspaceChangesFromStorage()
    assert.equal(fired, id)
    unsub()
  })

  it('does NOT fire bundle-membership listener when sibling reorders bundles[]', async () => {
    const id = uniqueId()
    await upsertWorkspace({ id, name: 'b', privateKey: 'K', reports: [], bundles: ['sha512-A', 'sha512-B', 'sha512-C'] })
    let fired = null
    const unsub = onBundleMembershipChanged((wid) => { fired = wid })
    await simulateSiblingWriteStorageKey(JSON.stringify([
      { id, name: 'b', privateKey: 'K', reports: [], bundles: ['sha512-C', 'sha512-B', 'sha512-A'], createdAt: Date.now() },
    ]))
    propagateWorkspaceChangesFromStorage()
    assert.equal(fired, null, 'set-equal compare suppresses the listener')
    unsub()
  })

  it('sibling create racing local write still fires the create listener (audit M4 round-8)', async () => {
    // Round-8 M4: previously `writeRaw` snapshotted the FULL blob to
    // `lastSeen` on every local mutation. A sibling-tab write that
    // landed BEFORE the local readRaw — but whose storage event was
    // still queued — got silently absorbed: local readRaw saw the
    // sibling's content, writeRaw stamped lastSeen with the merged
    // post-write state, then the queued storage event handler ran
    // with prev == next and dropped the create-listener fire for the
    // sibling's workspace.
    //
    // Fix: writeRaw doesn't touch lastSeen. Local mutations call
    // `markObservedFor(workspace)` only for the ids THEY mutated.
    // Sibling-only ids in the readRaw view stay unmarked, so the
    // queued handler still fires their listeners.
    const localId = uniqueId('local')
    const siblingId = uniqueId('sibling')
    const initialId = uniqueId('initial')
    await upsertWorkspace({ id: initialId, name: 'initial', privateKey: 'K', reports: [] })

    // Subscribe BEFORE simulating the sibling write. Since
    // workspaces.js now subscribes to secure-storage's
    // `onAfterHydrate` (instead of the raw storage event), the
    // sibling-write's hydrate fires the create listener
    // immediately. The invariant the test pins: BOTH the local
    // create AND the sibling create fire — order isn't part of
    // the contract.
    const fired = []
    const unsub = onWorkspaceCreated((id) => { fired.push(id) })

    await simulateSiblingWriteStorageKey(JSON.stringify([
      { id: initialId, name: 'initial', privateKey: 'K', reports: [], createdAt: 1 },
      { id: siblingId, name: 'sibling-create', privateKey: 'S', reports: [], createdAt: 2 },
    ]))

    // Local mutation: create localId. readRaw returns the
    // sibling-merged state; local writeRaw merges localId in.
    await upsertWorkspace({ id: localId, name: 'local-create', privateKey: 'L', reports: [] })

    // Defensive drain — should be a no-op since the storage event
    // path is replaced by onAfterHydrate, but mirrors what window's
    // storage listener used to do.
    propagateWorkspaceChangesFromStorage()

    assert.ok(fired.includes(localId), 'local create fired its listener')
    assert.ok(fired.includes(siblingId), 'sibling create fired its listener')
    unsub()
  })

  it('sibling privateKey rotation racing local write still fires the rotation listener (M4)', async () => {
    const localId = uniqueId('local')
    const rotateId = uniqueId('rotate')
    await upsertWorkspace({ id: rotateId, name: 'rotating', privateKey: 'OLD', reports: [] })

    // Register the listener BEFORE the sibling write. workspaces.js
    // now subscribes to `secureStorage.onAfterHydrate`, so the
    // hydrate inside `simulateSiblingWriteStorageKey` fires the
    // rotation listener directly.
    const rotated = []
    const unsub = onWorkspacePrivateKeyChanged((id) => { rotated.push(id) })

    // Sibling rotates the privateKey on `rotateId`.
    await simulateSiblingWriteStorageKey(JSON.stringify([
      { id: rotateId, name: 'rotating', privateKey: 'NEW', reports: [], createdAt: 1 },
    ]))

    // Local mutation: create a new workspace. Reads the sibling's
    // post-rotation blob (lastSeen already advanced by the
    // after-hydrate propagate). No re-fire expected.
    await upsertWorkspace({ id: localId, name: 'unrelated', privateKey: 'L', reports: [] })

    propagateWorkspaceChangesFromStorage()

    assert.deepEqual(rotated, [rotateId], 'rotation listener fires via after-hydrate')
    unsub()
  })

  it('sibling delete racing local write still fires the delete listener (M4)', async () => {
    const doomedId = uniqueId('doomed')
    const localId = uniqueId('local')
    await upsertWorkspace({ id: doomedId, name: 'will-be-deleted', privateKey: 'K', reports: [] })

    // Register listener BEFORE the sibling write — the
    // after-hydrate propagate fires the delete listener directly.
    const deleted = []
    const unsub = onWorkspaceDeleted((id) => { deleted.push(id) })

    // Sibling tab deletes `doomedId` (writes blob without it).
    await simulateSiblingWriteStorageKey(JSON.stringify([]))

    // Local mutation creates a new workspace. lastSeen is already
    // advanced past the sibling's deletion; the local create won't
    // re-surface `doomedId`.
    await upsertWorkspace({ id: localId, name: 'unrelated', privateKey: 'L', reports: [] })

    propagateWorkspaceChangesFromStorage()

    assert.deepEqual(deleted, [doomedId], 'sibling delete fires via after-hydrate')
    unsub()
  })

  it('sibling privateKey rotation racing local renameWorkspace still fires the rotation listener (round-12 H4)', async () => {
    // Round-12 H4: renameWorkspace used to call markObservedFor(renamed)
    // after its mutate. The renamed snapshot picked up the SIBLING's
    // privateKey from the readRaw inside the lock — pinning it as
    // "observed" — so the queued storage event computed
    // prev.privateKey === next.privateKey on diff and silently dropped
    // the rotation listener.
    //
    // Fix: renameWorkspace doesn't markObservedFor at all. `name`
    // isn't part of the diff, so there's nothing to advance.
    const id = uniqueId('renamed')
    await upsertWorkspace({ id, name: 'before', privateKey: 'OLD', reports: [] })

    // Register listener BEFORE the sibling write — the
    // after-hydrate propagate fires the rotation listener directly.
    const rotated = []
    const unsub = onWorkspacePrivateKeyChanged((wid) => { rotated.push(wid) })

    // Sibling rotates the privateKey.
    await simulateSiblingWriteStorageKey(JSON.stringify([
      { id, name: 'before', privateKey: 'NEW', reports: [], createdAt: 1 },
    ]))

    // Local rename. lastSeen is already advanced; the rename
    // touches `name` (not part of the rotation diff) so no
    // re-fire is expected.
    await renameWorkspace(id, 'after')

    propagateWorkspaceChangesFromStorage()

    assert.deepEqual(rotated, [id], 'sibling privateKey rotation surfaces via after-hydrate')
    unsub()
  })

  it('sibling privateKey rotation racing local setReportWorkspace still fires the rotation listener (round-12 H5)', async () => {
    // Round-12 H5: setReportWorkspace used to call markObservedFor(ws)
    // for each affected workspace. Same masking pattern as H4 — the
    // post-mutation snapshot pinned the sibling's privateKey, the
    // queued storage event saw prev == next, listener fire dropped.
    //
    // Fix: markObservedReportsFor(ws) — only updates the `reports`
    // field of the existing lastSeen entry, leaving privateKey at
    // its previously-observed value.
    const id = uniqueId('attached')
    await upsertWorkspace({ id, name: 'attach-target', privateKey: 'OLD', reports: [] })

    // Register listener BEFORE the sibling write — the
    // after-hydrate propagate fires the rotation listener directly.
    const rotated = []
    const unsub = onWorkspacePrivateKeyChanged((wid) => { rotated.push(wid) })

    // Sibling rotates the privateKey.
    await simulateSiblingWriteStorageKey(JSON.stringify([
      { id, name: 'attach-target', privateKey: 'NEW', reports: [], createdAt: 1 },
    ]))

    // Local setReportWorkspace. lastSeen is already advanced; the
    // mutation only touches `reports` (privateKey stays NEW), so no
    // re-fire is expected.
    await setReportWorkspace('attached.json', id)

    propagateWorkspaceChangesFromStorage()

    assert.deepEqual(rotated, [id], 'sibling privateKey rotation surfaces via after-hydrate')
    unsub()
  })

  it('local setReportWorkspace + propagate does not double-fire membership listener (round-12 H5)', async () => {
    // Confirm the `reports` field IS still pinned by
    // markObservedReportsFor — without it, the storage event would
    // double-fire the membership listener (once locally, once via
    // the post-write diff). The H5 fix preserves the privateKey
    // de-masking but keeps the reports advance.
    const id = uniqueId('no-double')
    await upsertWorkspace({ id, name: 'no-double', privateKey: 'K', reports: [] })

    const fired = []
    const unsub = onReportMembershipChanged((wid) => { fired.push(wid) })

    await setReportWorkspace('only.json', id)

    // No sibling change — propagate sees lastSeen.reports == next.reports
    // (the local mutation pinned the post-mutation reports list).
    propagateWorkspaceChangesFromStorage()

    assert.deepEqual(fired, [id], 'membership listener fires exactly once (no double-fire from propagate)')
    unsub()
  })

  it('filesSetEqual treats duplicates as a real change (audit round-13 W-8)', async () => {
    // Pre-fix `filesSetEqual(['F'], ['F','F'])` returned `true`
    // (length differed) — but `filesSetEqual(['F','G'], ['F','F'])`
    // returned `true` (lengths equal, all of b's items in a's set).
    // A malformed import bundle could plant duplicates that bypass
    // membership-change detection. Exercise via the propagate diff:
    // a sibling writes a duplicates-bearing reports list; we expect
    // the membership listener to fire because the deduped sets
    // differ.
    const id = uniqueId('dup')
    await upsertWorkspace({ id, name: 'dup', privateKey: 'K', reports: ['F', 'G'] })

    let fired = 0
    const unsub = onReportMembershipChanged(() => { fired += 1 })
    // Sibling writes a duplicate-bearing list (same length as
    // before, deduped set differs).
    await simulateSiblingWriteStorageKey(JSON.stringify({
      version: 1,
      workspaces: [{ id, name: 'dup', privateKey: 'K', reports: ['F', 'F'], createdAt: 1 }],
    }))
    propagateWorkspaceChangesFromStorage()
    assert.equal(fired, 1,
      'duplicate-bearing reports list ≠ unique-set ⇒ membership listener fires')
    unsub()
  })

  // === Bundle path: parallel coverage for the audit-round regressions
  // above. The refactored `setWorkspaceMembership` core serves both
  // setReportWorkspace and setBundleWorkspace, so a future change that
  // accidentally special-cases one field would only fail tests on the
  // OTHER. Mirroring W-6 / H5 / H5b / W-8 for bundles closes that gap.

  it('sibling privateKey rotation racing local setBundleWorkspace still fires the rotation listener (round-12 H5, bundle path)', async () => {
    const id = uniqueId('b-attached')
    await upsertWorkspace({ id, name: 'b-attach', privateKey: 'OLD', reports: [], bundles: [] })
    const rotated = []
    const unsub = onWorkspacePrivateKeyChanged((wid) => { rotated.push(wid) })
    await simulateSiblingWriteStorageKey(JSON.stringify([
      { id, name: 'b-attach', privateKey: 'NEW', reports: [], bundles: [], createdAt: 1 },
    ]))
    await setBundleWorkspace('sha512-XYZ', id)
    propagateWorkspaceChangesFromStorage()
    assert.deepEqual(rotated, [id], 'sibling privateKey rotation surfaces after setBundleWorkspace')
    unsub()
  })

  it('local setBundleWorkspace + propagate does not double-fire bundle-membership listener (round-12 H5b, bundle path)', async () => {
    const id = uniqueId('b-no-double')
    await upsertWorkspace({ id, name: 'b-no-double', privateKey: 'K', reports: [], bundles: [] })
    const fired = []
    const unsub = onBundleMembershipChanged((wid) => { fired.push(wid) })
    await setBundleWorkspace('sha512-ONLY', id)
    propagateWorkspaceChangesFromStorage()
    assert.deepEqual(fired, [id], 'bundle membership listener fires exactly once (no double-fire from propagate)')
    unsub()
  })

  it('local setReportWorkspace + propagate does not surface a sibling bundles mutation as a report-membership fire (cross-field H5)', async () => {
    // H5 generalization across fields: setReportWorkspace's
    // `markObservedFieldFor(ws, 'reports')` must NOT pin the bundles
    // field. A sibling tab that mutated `bundles` racing our local
    // setReportWorkspace should still surface as a bundle membership
    // listener fire on the next propagate run.
    const id = uniqueId('cross-h5')
    await upsertWorkspace({ id, name: 'cross', privateKey: 'K', reports: [], bundles: ['sha512-A'] })
    // Sibling mutates bundles.
    const bundleFired = []
    const unsubB = onBundleMembershipChanged((wid) => { bundleFired.push(wid) })
    await simulateSiblingWriteStorageKey(JSON.stringify([
      { id, name: 'cross', privateKey: 'K', reports: [], bundles: ['sha512-A', 'sha512-B'], createdAt: 1 },
    ]))
    // Local report mutation reads the sibling's blob in-lock.
    await setReportWorkspace('r.json', id)
    propagateWorkspaceChangesFromStorage()
    assert.deepEqual(bundleFired, [id], 'sibling bundles change surfaces after a cross-field local setReportWorkspace')
    unsubB()
  })

  it('upsertWorkspace pre-applied same bundles racing local upsert still fires bundle membership (round-13 W-6, bundle path)', async () => {
    // W-6 fix compares against `lastSeen` (what listeners observed),
    // not the in-lock `previous`. Without it a sibling tab that already
    // landed bundles=[X] before our local upsertWorkspace's readRaw
    // would mask the local change.
    const id = uniqueId('b-w6')
    await upsertWorkspace({ id, name: 'b-w6', privateKey: 'K', reports: [], bundles: [] })
    // Sibling pre-applies bundles=[X].
    globalThis.localStorage.setItem(STORAGE_KEY, JSON.stringify({
      version: 1,
      workspaces: [{ id, name: 'b-w6', privateKey: 'K', reports: [], bundles: ['sha512-X'], createdAt: 1 }],
    }))
    const fired = []
    const unsub = onBundleMembershipChanged((wid) => { fired.push(wid) })
    // Local upsert with the same bundles=[X].
    await upsertWorkspace({ id, name: 'b-w6', privateKey: 'K', reports: [], bundles: ['sha512-X'] })
    assert.deepEqual(fired, [id], 'bundle membership listener fires locally despite sibling pre-empt')
    unsub()
  })

  it('sibling create racing local setBundleWorkspace still fires the create listener (M4, bundle path)', async () => {
    const siblingId = uniqueId('m4-sibling')
    const targetId = uniqueId('m4-target')
    await upsertWorkspace({ id: targetId, name: 'target', privateKey: 'K', reports: [], bundles: [] })
    // Sibling write: target stays, sibling workspace is new.
    const created = []
    const unsub = onWorkspaceCreated((wid) => { created.push(wid) })
    await simulateSiblingWriteStorageKey(JSON.stringify([
      { id: targetId, name: 'target', privateKey: 'K', reports: [], bundles: [], createdAt: 1 },
      { id: siblingId, name: 'sib', privateKey: 'S', reports: [], bundles: [], createdAt: 2 },
    ]))
    // Local setBundleWorkspace touches `target` only — must not mark
    // `sibling` as observed, so the queued storage event still fires
    // for it. The mutation reads the sibling's blob inside the lock
    // (so the post-write blob includes both workspaces) and writes
    // back with bundles=[Q] on target — exercising the
    // local-write-merges-sibling-blob path the original M4 fix covers.
    await setBundleWorkspace('sha512-Q', targetId)
    propagateWorkspaceChangesFromStorage()
    assert.ok(created.includes(siblingId), 'sibling create still fires after local setBundleWorkspace')
    unsub()
  })

  it('sibling delete racing local setBundleWorkspace still fires the delete listener (M4, bundle path)', async () => {
    const doomedId = uniqueId('m4-doomed')
    const targetId = uniqueId('m4-target')
    await upsertWorkspace({ id: doomedId, name: 'doomed', privateKey: 'K', reports: [], bundles: [] })
    await upsertWorkspace({ id: targetId, name: 'target', privateKey: 'K', reports: [], bundles: [] })
    // Sibling deletes `doomed`.
    const deleted = []
    const unsub = onWorkspaceDeleted((wid) => { deleted.push(wid) })
    await simulateSiblingWriteStorageKey(JSON.stringify([
      { id: targetId, name: 'target', privateKey: 'K', reports: [], bundles: [], createdAt: 1 },
    ]))
    // Local setBundleWorkspace on target — reads sibling's post-delete
    // blob inside the lock. Must NOT mark `doomed` as observed (it
    // never appears in the post-write list, but pre-M4-fix logic could
    // still have leaked it).
    await setBundleWorkspace('sha512-Q', targetId)
    propagateWorkspaceChangesFromStorage()
    assert.deepEqual(deleted, [doomedId], 'sibling delete still fires after local setBundleWorkspace')
    unsub()
  })

  it('sibling privateKey rotation racing local setBundleWorkspace fires the rotation listener for the OTHER workspace (M4, bundle path)', async () => {
    // M4 generalization: a local setBundleWorkspace on workspace A
    // must not mark workspace B (sibling-rotated) as observed. Sibling
    // privateKey rotation on B should still surface on next propagate.
    const rotateId = uniqueId('m4-rot')
    const targetId = uniqueId('m4-target')
    await upsertWorkspace({ id: rotateId, name: 'rot', privateKey: 'OLD', reports: [], bundles: [] })
    await upsertWorkspace({ id: targetId, name: 'target', privateKey: 'K', reports: [], bundles: [] })
    // Sibling rotates the privateKey on `rotateId`.
    const rotated = []
    const unsub = onWorkspacePrivateKeyChanged((wid) => { rotated.push(wid) })
    await simulateSiblingWriteStorageKey(JSON.stringify([
      { id: rotateId, name: 'rot', privateKey: 'NEW', reports: [], bundles: [], createdAt: 1 },
      { id: targetId, name: 'target', privateKey: 'K', reports: [], bundles: [], createdAt: 2 },
    ]))
    await setBundleWorkspace('sha512-Q', targetId)
    propagateWorkspaceChangesFromStorage()
    assert.deepEqual(rotated, [rotateId], 'sibling privateKey rotation on OTHER workspace surfaces after local setBundleWorkspace')
    unsub()
  })

  it('setBundleWorkspace does NOT mask sibling reports[] mutation on the same workspace (cross-field H5)', async () => {
    // Symmetric to the cross-field H5 test for setReportWorkspace
    // (above): `markObservedFieldFor(ws, 'bundles')` must NOT pin the
    // reports field. A sibling tab that mutated `reports` racing our
    // local setBundleWorkspace should still surface as a report
    // membership listener fire on the next propagate run.
    const id = uniqueId('cross-h5b')
    await upsertWorkspace({ id, name: 'cross', privateKey: 'K', reports: ['a.json'], bundles: [] })
    const reportFired = []
    const unsubR = onReportMembershipChanged((wid) => { reportFired.push(wid) })
    await simulateSiblingWriteStorageKey(JSON.stringify([
      { id, name: 'cross', privateKey: 'K', reports: ['a.json', 'b.json'], bundles: [], createdAt: 1 },
    ]))
    await setBundleWorkspace('sha512-Z', id)
    propagateWorkspaceChangesFromStorage()
    assert.deepEqual(reportFired, [id], 'sibling reports change surfaces after a cross-field local setBundleWorkspace')
    unsubR()
  })

  it('filesSetEqual treats duplicates as a real change for bundles too (audit round-13 W-8, bundle path)', async () => {
    const id = uniqueId('b-dup')
    await upsertWorkspace({ id, name: 'b-dup', privateKey: 'K', reports: [], bundles: ['sha512-F', 'sha512-G'] })
    let fired = 0
    const unsub = onBundleMembershipChanged(() => { fired += 1 })
    await simulateSiblingWriteStorageKey(JSON.stringify({
      version: 1,
      workspaces: [{ id, name: 'b-dup', privateKey: 'K', reports: [], bundles: ['sha512-F', 'sha512-F'], createdAt: 1 }],
    }))
    propagateWorkspaceChangesFromStorage()
    assert.equal(fired, 1,
      'duplicate-bearing bundles list ≠ unique-set ⇒ bundle membership listener fires')
    unsub()
  })
})

describe('writeRaw quota failure (audit round-13 W-7)', () => {
  beforeEach(clearAll)

  it('a localStorage.setItem failure surfaces to the caller (no silent lastSeen drift)', async () => {
    // Pre-fix `writeRaw` swallowed the QuotaExceeded throw. The
    // public mutation function then continued into
    // `markObservedFor`, recording in `lastSeen` a workspace that
    // is NOT actually persisted. A subsequent sibling `storage`
    // event would diff lastSeen (has the entry) against readRaw
    // (doesn't have it) and fire a phantom delete listener; a
    // page reload would silently lose the workspace.
    //
    // Fix: writeRaw lets the throw propagate. mutateWorkspaces'
    // promise rejects. The caller sees the rejection BEFORE
    // markObservedFor runs. lastSeen stays clean.
    const id = uniqueId('quota')
    // Stub setItem just for the workspaces key.
    const real = globalThis.localStorage.setItem
    globalThis.localStorage.setItem = function setItemStub(k, v) {
      if (k === STORAGE_KEY) {
        const err = new Error('QuotaExceededError simulated')
        err.name = 'QuotaExceededError'
        throw err
      }
      return real.call(this, k, v)
    }
    try {
      let threw = false
      try {
        await upsertWorkspace({ id, name: 'quota-doomed', privateKey: 'K', reports: [] })
      } catch {
        threw = true
      }
      assert.equal(threw, true, 'failed write surfaces to caller')

      // Now lift the stub and trigger propagate. lastSeen should
      // NOT have the unpersisted workspace, so no phantom delete
      // fires.
      globalThis.localStorage.setItem = real
      let phantomDeletes = 0
      const unsub = onWorkspaceDeleted(() => { phantomDeletes += 1 })
      propagateWorkspaceChangesFromStorage()
      assert.equal(phantomDeletes, 0, 'no phantom delete fire (lastSeen unchanged)')
      unsub()
    } finally {
      globalThis.localStorage.setItem = real
    }
  })

  it('setBundleWorkspace failure also surfaces (no phantom membership fire)', async () => {
    // Parallel to the upsertWorkspace W-7 test above. `setWorkspaceMembership`
    // is the SECOND writeRaw caller (drag-drop hot path); a regression
    // that re-introduces a swallowed quota throw there would fire the
    // bundle membership listener locally even though the new state was
    // never persisted, leaving sidebar / sync subscribers staring at a
    // workspace that "has" the bundle on disk but doesn't, by JSON.
    const id = uniqueId('quota-b')
    await upsertWorkspace({ id, name: 'quota-b', privateKey: 'K', reports: [], bundles: [] })
    const real = globalThis.localStorage.setItem
    globalThis.localStorage.setItem = function setItemStub(k, v) {
      if (k === STORAGE_KEY) {
        const err = new Error('QuotaExceededError simulated')
        err.name = 'QuotaExceededError'
        throw err
      }
      return real.call(this, k, v)
    }
    try {
      const fired = []
      const unsub = onBundleMembershipChanged((wid) => { fired.push(wid) })
      let threw = false
      try {
        await setBundleWorkspace('sha512-Q', id)
      } catch {
        threw = true
      }
      assert.equal(threw, true, 'failed write surfaces to caller')
      assert.deepEqual(fired, [], 'no bundle membership fire on the failed write')

      // Lift the stub and trigger propagate. lastSeen should NOT have
      // absorbed the unpersisted bundle (no markObservedFieldFor ran
      // since affected was unreachable past the rejected await), so a
      // follow-up diff against the still-empty blob doesn't fire a
      // phantom membership listener.
      globalThis.localStorage.setItem = real
      let phantomFires = 0
      const unsubPropagate = onBundleMembershipChanged(() => { phantomFires += 1 })
      propagateWorkspaceChangesFromStorage()
      assert.equal(phantomFires, 0, 'no phantom membership fire (lastSeen unchanged)')
      unsubPropagate()
      unsub()
    } finally {
      globalThis.localStorage.setItem = real
    }
  })
})

describe('Web Lock serialises concurrent RMW (audit round-8 follow-up)', () => {
  beforeEach(clearAll)

  it('two concurrent createWorkspaces both end up in the persisted blob', async () => {
    // Round-8 follow-up: previously `createWorkspace` did a
    // synchronous readRaw → push → writeRaw; two tabs (or two
    // concurrent calls in the same tab) racing each other would
    // each read the pre-write blob, modify independently, and the
    // last writer would clobber the first's content. The blob is
    // now mutated under `navigator.locks.request(STORAGE_KEY)` so
    // the second mutator reads the post-first-write blob, sees
    // the first workspace, and appends its own — both survive.
    //
    // We exercise the lock by issuing two `createWorkspace` calls
    // concurrently. The mutator inside `mutateWorkspaces` yields
    // (await) once per call, giving the second call a chance to
    // start before the first finishes. The lock serialises them.
    const [a, b] = await Promise.all([
      createWorkspace('A'),
      createWorkspace('B'),
    ])
    const list = listWorkspaces().filter((w) => w.id === a.id || w.id === b.id)
    assert.equal(list.length, 2, 'both concurrent creates persisted')
  })

  it('upsertWorkspace + deleteWorkspace racing the same id resolve coherently', async () => {
    // Whichever lands first wins; the other operates on the post-
    // first-write blob. Without the lock, both could read the same
    // pre-write blob and produce divergent writes. With the lock:
    // either delete-then-upsert (workspace exists at end) or
    // upsert-then-delete (workspace gone at end).
    const id = uniqueId('race')
    await upsertWorkspace({ id, name: 'racer', privateKey: 'K', reports: [] })
    const [, ] = await Promise.all([
      deleteWorkspace(id),
      upsertWorkspace({ id, name: 'racer-v2', privateKey: 'K2', reports: [] }),
    ])
    const final = listWorkspaces().filter((w) => w.id === id)
    // Either ordering is correct. The point is the operations
    // didn't clobber each other's reads — exactly one of:
    //   - upsert ran first, then delete: workspace gone (length 0)
    //   - delete ran first, then upsert: workspace present
    //     (length 1, 'racer-v2')
    if (final.length === 0) {
      // upsert → delete: post-state is empty
    } else {
      assert.equal(final.length, 1)
      assert.equal(final[0].name, 'racer-v2', 'upsert ran after delete')
    }
  })

  it('setReportWorkspace serialises with a concurrent upsertWorkspace on a different id', async () => {
    // Two concurrent mutations to DIFFERENT workspaces both must
    // persist. Without the lock the loser's write would clobber
    // the winner's blob.
    const wsA = uniqueId('A')
    const wsB = uniqueId('B')
    await upsertWorkspace({ id: wsA, name: 'A', privateKey: 'K', reports: ['x.json'] })
    await Promise.all([
      setReportWorkspace('x.json', wsA),
      upsertWorkspace({ id: wsB, name: 'B', privateKey: 'K', reports: ['y.json'] }),
    ])
    const list = listWorkspaces()
    const a = list.find((w) => w.id === wsA)
    const b = list.find((w) => w.id === wsB)
    assert.ok(a, 'A persisted')
    assert.ok(b, 'B persisted')
    assert.deepEqual(a.reports, ['x.json'], 'A still owns x.json')
    assert.deepEqual(b.reports, ['y.json'], 'B owns y.json')
  })
})

describe('attachSharedWorkspace', () => {
  beforeEach(clearAll)

  it('inserts a new workspace and fires onWorkspaceCreated once', async () => {
    let fired = 0
    let firedId = null
    const unsub = onWorkspaceCreated((id) => { fired += 1; firedId = id })
    try {
      const id = uniqueId('shared')
      const result = await attachSharedWorkspace({
        id, name: 'Shared', privateKey: 'K',
      })
      assert.equal(result.status, 'attached')
      assert.equal(result.workspace.id, id)
      assert.equal(result.workspace.name, 'Shared')
      assert.deepEqual(result.workspace.reports, [])
      assert.deepEqual(result.workspace.bundles, [], 'fresh attach initializes bundles: []')
      assert.equal(fired, 1, 'create listener fires for the new workspace')
      assert.equal(firedId, id)
      const persisted = listWorkspaces().find((w) => w.id === id)
      assert.ok(persisted, 'workspace persisted')
      assert.deepEqual(persisted.bundles, [], 'persisted entry also carries bundles: []')
    } finally { unsub() }
  })

  it('refuses to overwrite an existing same-id workspace (no clobber of reports)', async () => {
    const id = uniqueId('shared')
    // Seed with reports[] so we can verify they aren't wiped.
    await upsertWorkspace({ id, name: 'Existing', privateKey: 'K1', reports: ['a.json'] })
    const result = await attachSharedWorkspace({
      id, name: 'Whatever', privateKey: 'K2',
    })
    assert.equal(result.status, 'already-attached')
    assert.equal(result.workspace.name, 'Existing')
    // The persisted entry is unchanged — name, key, AND reports.
    const persisted = listWorkspaces().find((w) => w.id === id)
    assert.equal(persisted.name, 'Existing')
    assert.equal(persisted.privateKey, 'K1')
    assert.deepEqual(persisted.reports, ['a.json'])
  })

  it('refuses a name collision against a different-id existing workspace', async () => {
    const otherId = uniqueId('other')
    await upsertWorkspace({ id: otherId, name: 'Foo', privateKey: 'K0', reports: [] })
    const result = await attachSharedWorkspace({
      id: uniqueId('shared'), name: 'Foo', privateKey: 'K1',
    })
    assert.equal(result.status, 'name-collision')
    assert.equal(result.existing.id, otherId)
    // No new entry persisted.
    assert.equal(listWorkspaces().length, 1)
  })

  it('treats control-char variants of an existing name as a collision (audit M)', async () => {
    // Existing entry stored canonically as 'Foo' (sanitized at write).
    await upsertWorkspace({ id: uniqueId('other'), name: 'Foo', privateKey: 'K', reports: [] })
    // Incoming name has an embedded SOH (U+0001) — `sanitizeWorkspaceName`
    // strips it to 'Foo', so the gate must reject. Pre-fix, the raw
    // `.trim()` compare let it through and persisted a same-display-
    // name twin.
    const result = await attachSharedWorkspace({
      id: uniqueId('shared'), name: 'Foo\u0001', privateKey: 'K2',
    })
    assert.equal(result.status, 'name-collision')
    assert.equal(listWorkspaces().length, 1, 'no twin row persisted')
  })

  it('rejects an empty / whitespace / all-control-char name', async () => {
    const r1 = await attachSharedWorkspace({ id: uniqueId('a'), name: '', privateKey: 'K' })
    assert.equal(r1.status, 'name-collision')
    assert.equal(r1.existing, null)
    const r2 = await attachSharedWorkspace({ id: uniqueId('b'), name: '\u0001\u0002', privateKey: 'K' })
    assert.equal(r2.status, 'name-collision')
    assert.equal(r2.existing, null)
    assert.equal(listWorkspaces().length, 0)
  })

  it('serialises two concurrent attachSharedWorkspace calls under the same name (audit L)', async () => {
    // Race: two recipients open the same share link in two tabs at
    // the same instant. Without a lock-atomic gate, both reads see
    // an empty list and both writes land — two `Foo` rows on disk.
    // With the gate, exactly one wins; the other sees the winner's
    // write and returns `name-collision`.
    const [a, b] = await Promise.all([
      attachSharedWorkspace({ id: uniqueId('s1'), name: 'Foo', privateKey: 'K1' }),
      attachSharedWorkspace({ id: uniqueId('s2'), name: 'Foo', privateKey: 'K2' }),
    ])
    const list = listWorkspaces()
    assert.equal(list.length, 1, 'exactly one Foo persists')
    const winners = [a, b].filter((r) => r.status === 'attached')
    const losers = [a, b].filter((r) => r.status === 'name-collision')
    assert.equal(winners.length, 1, 'exactly one race winner')
    assert.equal(losers.length, 1, 'exactly one race loser')
    assert.equal(winners[0].workspace.name, 'Foo')
    assert.equal(losers[0].existing.name, 'Foo')
  })
})

describe('sanitizeWorkspaceName (exported helper)', () => {
  it('matches the persisted form so call-sites can pre-compare against listWorkspaces()', () => {
    assert.equal(sanitizeWorkspaceName('  Foo  '), 'Foo')
    assert.equal(sanitizeWorkspaceName('Foo\u0001'), 'Foo')
    assert.equal(sanitizeWorkspaceName('\u0001\u0002'), null)
    assert.equal(sanitizeWorkspaceName(''), null)
    assert.equal(sanitizeWorkspaceName(null), null)
    assert.equal(sanitizeWorkspaceName(undefined), null)
  })
})

describe('mutateWorkspaces: cross-tab freshness (audit W / workspaces.js:102)', () => {
  beforeEach(clearAll)

  it('does not clobber a sibling tab\'s concurrent write (hydrates inside the lock)', async () => {
    // Seed W with one report — populates this tab's cache + disk.
    const wid = uniqueId()
    await upsertWorkspace({ id: wid, name: 'W', privateKey: 'k', reports: ['r1.json'] })

    // A sibling tab commits an added report straight to disk. We do NOT
    // hydrate here, so this tab's secure-storage cache stays stale at
    // [r1.json] — exactly the window the bug needs (the Web Lock grant
    // is a microtask, the sibling's `storage` event a later task, so the
    // in-lock cache read can precede it).
    globalThis.localStorage.setItem(STORAGE_KEY, JSON.stringify({
      version: 1,
      workspaces: [{ id: wid, name: 'W', privateKey: 'k', reports: ['r1.json', 'r2.json'], bundles: [], createdAt: Date.now() }],
    }))

    // Our own mutation. mutateWorkspaces now hydrates inside the lock, so
    // the read-modify-write sees the sibling's r2.json and preserves it.
    // Pre-fix it read the stale cache ([r1.json]) and the write dropped
    // r2.json (cross-tab lost update).
    await addReportToWorkspace('r3.json', wid)

    const ws = listWorkspaces().find((w) => w.id === wid)
    assert.ok(ws.reports.includes('r2.json'), 'sibling-added report survives the RMW')
    assert.ok(ws.reports.includes('r3.json'), 'our added report is present')
  })
})
