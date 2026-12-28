// `client/state.js` — repo-URL helpers + cross-tab repo-URL listener.
//
// The state module is mostly a centralised mutable view-state
// container; the repo-URL helpers + cross-tab handler are the only
// pieces with side-effects worth pinning. Round-9 M2 added the
// `state.repoEditing` bail to the cross-tab handler.

import assert from 'node:assert/strict'
import { beforeEach, describe, it } from 'node:test'
import { createLocalStorage } from './_local-storage.js'

if (globalThis.localStorage === undefined) {
  globalThis.localStorage = createLocalStorage()
}

const {
  REPO_URLS_KEY,
  adoptRepoUrlFor,
  adoptRepoUrls,
  loadRepoUrlFor,
  onRepoUrlChanged,
  propagateRepoUrlChangesFromStorage,
  readRepoUrlMap,
  saveRepoUrlFor,
  state,
} = await import('../client/state.ts')
const { drainWriteChain, mutate } = await import('../client/secure-storage.js')

function clearState() {
  globalThis.localStorage.clear()
  // The map is served from secure-storage's in-memory cache, which
  // the line above does not reach: clear the entries themselves, or
  // a URL one test wrote is still readable in the next.
  for (const name of Object.keys(readRepoUrlMap())) saveRepoUrlFor(name, '')
  state.currentFile = null
  state.repoUrl = ''
  state.repoEditing = false
}

// Queued behind the saves made so far, so the map includes them.
async function storedRepoUrls() {
  await mutate(REPO_URLS_KEY, () => null)
  return JSON.parse(localStorage.getItem(REPO_URLS_KEY))
}

describe('saveRepoUrlFor / loadRepoUrlFor', () => {
  beforeEach(clearState)

  it('round-trips per filename', () => {
    saveRepoUrlFor('a.json', 'https://github.com/o/a')
    saveRepoUrlFor('b.json', 'https://github.com/o/b')
    assert.equal(loadRepoUrlFor('a.json'), 'https://github.com/o/a')
    assert.equal(loadRepoUrlFor('b.json'), 'https://github.com/o/b')
  })

  it('saving an empty value clears the entry', () => {
    saveRepoUrlFor('a.json', 'https://github.com/o/a')
    saveRepoUrlFor('a.json', '')
    assert.equal(loadRepoUrlFor('a.json'), '')
  })

  it("keeps a URL a sibling tab wrote since this tab's last read", async () => {
    saveRepoUrlFor('a.json', 'https://github.com/o/a')
    await storedRepoUrls()
    localStorage.setItem(REPO_URLS_KEY, JSON.stringify({ 'a.json': 'https://github.com/o/a', 'b.json': 'https://github.com/o/sibling' }))
    saveRepoUrlFor('a.json', 'https://github.com/o/a2')
    saveRepoUrlFor('c.json', 'https://github.com/o/c')
    saveRepoUrlFor('c.json', '')
    assert.deepEqual(readRepoUrlMap(), { 'a.json': 'https://github.com/o/a2' }, 'read back at once')
    const expected = { 'a.json': 'https://github.com/o/a2', 'b.json': 'https://github.com/o/sibling' }
    assert.deepEqual(await storedRepoUrls(), expected)
    assert.deepEqual(readRepoUrlMap(), expected)
  })

  it('returns "" for unknown names', () => {
    assert.equal(loadRepoUrlFor('never-saved'), '')
  })

  it('returns "" for falsy name input (defensive)', () => {
    assert.equal(loadRepoUrlFor(''), '')
    assert.equal(loadRepoUrlFor(null), '')
  })

  it('survives a corrupt JSON blob in localStorage', () => {
    globalThis.localStorage.setItem('deepview.repoUrls', '{not json')
    assert.equal(loadRepoUrlFor('whatever'), '', 'corrupt blob → empty map')
    saveRepoUrlFor('a.json', 'https://github.com/o/a')
    assert.equal(loadRepoUrlFor('a.json'), 'https://github.com/o/a',
      'next save overwrites the corrupt blob')
  })
})

describe('adoptRepoUrlFor', () => {
  beforeEach(clearState)

  it('fills a report this browser has no URL for', async () => {
    assert.equal(await adoptRepoUrlFor('r.json', 'https://github.com/o/r'), true)
    assert.equal(loadRepoUrlFor('r.json'), 'https://github.com/o/r')
  })

  it('leaves a URL the reader typed here alone', async () => {
    saveRepoUrlFor('r.json', 'https://github.com/mine/local')
    assert.equal(await adoptRepoUrlFor('r.json', 'https://github.com/theirs/remote'), false)
    assert.equal(loadRepoUrlFor('r.json'), 'https://github.com/mine/local')
  })

  it("declines a URL a sibling tab wrote after this tab's last read", async () => {
    // The window a check here followed by a write would drive
    // straight through: the sibling's URL is on disk, but this tab's
    // cache — what `loadRepoUrlFor` serves — has not seen the storage
    // event yet. The decision is made on the in-lock hydrate instead,
    // so it sees the write this tab cannot.
    await drainWriteChain()
    localStorage.setItem(REPO_URLS_KEY, JSON.stringify({ 'r.json': 'https://github.com/o/sibling' }))
    assert.equal(loadRepoUrlFor('r.json'), '', 'this tab still reads the map as empty')
    assert.equal(await adoptRepoUrlFor('r.json', 'https://github.com/o/file'), false)
    assert.equal(loadRepoUrlFor('r.json'), 'https://github.com/o/sibling',
      "the sibling's URL survives the import")
  })

  it('ignores a missing name or URL', async () => {
    assert.equal(await adoptRepoUrlFor('', 'https://github.com/o/r'), false)
    assert.equal(await adoptRepoUrlFor(null, 'https://github.com/o/r'), false)
    assert.equal(await adoptRepoUrlFor('r.json', ''), false)
    assert.deepEqual(readRepoUrlMap(), {})
  })

  it("refreshes the active report's chip", async () => {
    state.currentFile = 'r.json'
    state.repoUrl = ''
    await adoptRepoUrlFor('r.json', 'https://github.com/o/r')
    assert.equal(state.repoUrl, 'https://github.com/o/r')
  })

  it('leaves the chip alone while the reader is editing it', async () => {
    state.currentFile = 'r.json'
    state.repoUrl = 'mid-edit-typed-by-user'
    state.repoEditing = true
    assert.equal(await adoptRepoUrlFor('r.json', 'https://github.com/o/r'), true)
    assert.equal(state.repoUrl, 'mid-edit-typed-by-user')
    assert.equal(loadRepoUrlFor('r.json'), 'https://github.com/o/r', 'stored either way')
  })

  it('fires repo-URL listeners only when the URL landed', async () => {
    // The bundle index stamps `loadRepoUrlFor` at index time and
    // re-indexes off this signal; a declined adoption changed
    // nothing, so it must stay quiet.
    const fired = []
    const off = onRepoUrlChanged((name) => fired.push(name))
    try {
      await adoptRepoUrlFor('r.json', 'https://github.com/o/r')
      assert.deepEqual(fired, ['r.json'])
      await adoptRepoUrlFor('r.json', 'https://github.com/o/other')
      assert.deepEqual(fired, ['r.json'], 'declined adoption is silent')
    } finally { off() }
  })
})

describe('adoptRepoUrls', () => {
  beforeEach(clearState)

  it('fills the empty slots and reports which they were', async () => {
    saveRepoUrlFor('held.json', 'https://github.com/mine/local')
    const landed = await adoptRepoUrls({
      'held.json': 'https://github.com/theirs/remote',
      'free.json': 'https://github.com/theirs/free',
    })
    assert.deepEqual(landed, ['free.json'])
    assert.equal(loadRepoUrlFor('held.json'), 'https://github.com/mine/local')
    assert.equal(loadRepoUrlFor('free.json'), 'https://github.com/theirs/free')
  })

  it('skips entries with no name or no URL', async () => {
    const landed = await adoptRepoUrls({ '': 'https://github.com/o/r', 'r.json': '', 'ok.json': 'o/ok' })
    assert.deepEqual(landed, ['ok.json'])
    assert.deepEqual(readRepoUrlMap(), { 'ok.json': 'o/ok' })
  })

  it("declines the ones a sibling tab wrote after this tab's last read", async () => {
    // Half the map is taken on disk by a write this tab's cache has
    // not seen — the window a check out here followed by a write
    // would drive straight through.
    await drainWriteChain()
    localStorage.setItem(REPO_URLS_KEY, JSON.stringify({ 'a.json': 'https://github.com/o/sibling' }))
    assert.equal(loadRepoUrlFor('a.json'), '', 'this tab still reads the map as empty')
    const landed = await adoptRepoUrls({
      'a.json': 'https://github.com/o/file-a',
      'b.json': 'https://github.com/o/file-b',
    })
    assert.deepEqual(landed, ['b.json'])
    assert.equal(loadRepoUrlFor('a.json'), 'https://github.com/o/sibling', "the sibling's URL survives")
    assert.equal(loadRepoUrlFor('b.json'), 'https://github.com/o/file-b')
  })

  it('fires listeners for the adopted names only', async () => {
    saveRepoUrlFor('held.json', 'https://github.com/mine/local')
    const fired = []
    const off = onRepoUrlChanged((name) => fired.push(name))
    try {
      await adoptRepoUrls({ 'held.json': 'o/declined', 'free.json': 'o/taken' })
      assert.deepEqual(fired, ['free.json'])
      await adoptRepoUrls({})
      assert.deepEqual(fired, ['free.json'], 'an empty offer is silent')
    } finally { off() }
  })
})

describe('propagateRepoUrlChangesFromStorage (cross-tab)', () => {
  beforeEach(clearState)

  it('updates state.repoUrl when the active file\'s URL changed in storage', () => {
    state.currentFile = 'active.json'
    state.repoUrl = ''
    saveRepoUrlFor('active.json', 'https://github.com/o/active')
    propagateRepoUrlChangesFromStorage()
    assert.equal(state.repoUrl, 'https://github.com/o/active')
  })

  it('is a no-op when state.currentFile is null', () => {
    state.currentFile = null
    state.repoUrl = ''
    saveRepoUrlFor('whatever.json', 'https://github.com/o/x')
    propagateRepoUrlChangesFromStorage()
    assert.equal(state.repoUrl, '')
  })

  it('bails when state.repoEditing is true (audit round-9 M2)', () => {
    // Round-9 M2: the user has the header chip expanded into its
    // <input> and is mid-typing. A sibling tab's saveRepoUrlFor
    // fires the storage event here; without the bail, state.repoUrl
    // would be overwritten and the user's typed-but-unsaved URL
    // would vanish on the next render.
    state.currentFile = 'active.json'
    state.repoUrl = 'mid-edit-typed-by-user'
    state.repoEditing = true
    saveRepoUrlFor('active.json', 'https://github.com/o/sibling-write')
    propagateRepoUrlChangesFromStorage()
    assert.equal(state.repoUrl, 'mid-edit-typed-by-user',
      'in-progress edit preserved across sibling write')
  })

  it('reads the new URL when repoEditing flips back to false', () => {
    state.currentFile = 'active.json'
    state.repoUrl = ''
    state.repoEditing = true
    saveRepoUrlFor('active.json', 'https://github.com/o/while-editing')
    propagateRepoUrlChangesFromStorage()
    assert.equal(state.repoUrl, '', 'still bailed during edit')
    // User commits / blurs the input → repoEditing=false. Next
    // propagate (e.g. another sibling write) picks up the URL.
    state.repoEditing = false
    saveRepoUrlFor('active.json', 'https://github.com/o/post-edit')
    propagateRepoUrlChangesFromStorage()
    assert.equal(state.repoUrl, 'https://github.com/o/post-edit')
  })
})
