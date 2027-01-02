import assert from 'node:assert/strict'
import { afterEach, beforeEach, mock, test } from 'node:test'
import { autorun, store } from '@rray/frontend/state-management'
import { beginViewNavigation } from '../ui/view/view-navigation.js'

const state = store({ serverMode: 'managed', currentView: 'findings', localMode: false, managedSession: { id: 'user', role: 'triage' } })
const calls = [], refreshes = []
let refresh = () => Promise.resolve(true)
let preview = false
// The revision the mocked annotation reads are answered at, and the teams
// whose reads were asked for before any report read them (start).
let readRevision = null
const started = []
mock.module('../client/index.js', { namedExports: { state, isManagedUiMode: () => state.serverMode === 'managed' && !state.localMode } })
mock.module('../ui/view/client-managed.js', { namedExports: {
  watchTeamFeed: (teamId, options) => {
    calls.push({ teamId, ...options })
    if (preview) return Promise.resolve()
    return new Promise(resolve => { options.signal.addEventListener('abort', resolve, { once: true }) })
  },
} })
mock.module('../ui/view/managed-triage.js', { namedExports: {
  createManagedAnnotationRead: teamId => Object.assign(() => Promise.resolve(null), { start: () => started.push(teamId), revision: () => readRevision }),
  refreshManagedReportTriage: (id, options) => { refreshes.push(['triage', id]); return refresh(options) },
} })
mock.module('../ui/view/managed-comments.js', { namedExports: {
  loadManagedReportComments: id => { refreshes.push(['comments', id]); return Promise.resolve(true) },
} })
const { managedTeamFeedLive, preloadManagedTeam, startManagedTeamFeed, stopManagedTeamFeed, setManagedTeamFeedRefresh } = await import('../ui/view/managed-feed.js')
const settle = async () => { for (let i = 0; i < 10; i++) await new Promise(resolve => { setImmediate(resolve) }) }
// A connection's events: its first, the catalog, which makes the feed live, and the annotations'.
const live = (call, revision) => call.onTeams(call.signal, revision)
const changed = (call, revision) => call.onUpdate(call.signal, revision)
// What an annotations event has team `one`'s report read again.
const reread = [['triage', 'one-report'], ['comments', 'one-report']]
function open(team, options) {
  state.currentManagedTeam = team
  state.managedReports = [{ id: `${team}-report` }, { id: `${team}-links` }]
  state.reports = [{ _managedReportId: `${team}-report` }]
  return startManagedTeamFeed(options)
}
// Another view, wanting the catalog alone.
function away(view = 'bundles') {
  beginViewNavigation(); state.currentView = view
  return startManagedTeamFeed({ catalogOnly: true })
}
beforeEach(() => {
  mock.timers.reset()
  mock.timers.enable({ apis: ['setTimeout'] })
  stopManagedTeamFeed(); beginViewNavigation()
  calls.length = 0; refreshes.length = 0; started.length = 0
  state.currentView = 'findings'; state.localMode = false
  state.managedSession = { id: 'user', role: 'triage' }
  state.managedTeams = [{ id: 'one', reports: [] }, { id: 'two', reports: [] }]
  refresh = () => Promise.resolve(true)
  preview = false
  readRevision = null
  setManagedTeamFeedRefresh(() => Promise.resolve(true))
})
afterEach(() => stopManagedTeamFeed())

test('one feed follows the focused team and reconnects only when its endpoint changes', async () => {
  open('one'); startManagedTeamFeed()
  assert.equal(calls.length, 1)
  assert.equal(await changed(calls[0]), true)
  assert.deepEqual(refreshes, reread)
  beginViewNavigation()
  assert.equal(calls[0].signal.aborted, false)
  open('two')
  assert.equal(calls[0].signal.aborted, true)
  assert.equal(calls.length, 2)
  assert.equal(calls[1].teamId, 'two')
  assert.equal(await changed(calls[0]), false)
  assert.equal(await changed(calls[1]), true)
  await live(calls[1])
  beginViewNavigation() // Home / bundle / Manage all begin navigation.
  state.currentManagedTeam = null
  startManagedTeamFeed()
  assert.equal(calls[1].signal.aborted, false, 'a view wanting the catalog alone keeps the team\'s stream, which tells it')
  assert.equal(calls.length, 2)
})

test('navigation during refresh drops the old continuation and refreshes only the new team', async () => {
  const pending = Promise.withResolvers()
  refresh = () => pending.promise
  open('one')
  const update = changed(calls[0])
  beginViewNavigation(); open('two')
  pending.resolve(true)
  assert.equal(await update, false)
  assert.deepEqual(refreshes, reread, 'parallel reads retain the old team scope')
})

test('reused reports retain their connection; local mode and account changes stop old subscriptions', () => {
  open('one'); beginViewNavigation(); startManagedTeamFeed()
  assert.equal(calls.length, 1)
  assert.equal(calls[0].signal.aborted, false)
  state.managedSession = { id: 'other', role: 'view' }
  startManagedTeamFeed()
  assert.equal(calls[0].signal.aborted, true)
  assert.equal(calls.length, 2)
  state.localMode = true; startManagedTeamFeed()
  assert.equal(calls[1].signal.aborted, true)
})

test('catalog refresh is awaited, failures retry, and stale callbacks cannot refresh another session', async () => {
  const catalogs = [], pending = Promise.withResolvers()
  setManagedTeamFeedRefresh((current, signal) => { catalogs.push({ current, signal }); return pending.promise })
  state.currentView = 'home'; state.currentManagedTeam = null
  startManagedTeamFeed({ catalogOnly: true })
  assert.equal(calls[0].teamId, null)
  const update = live(calls[0])
  assert.equal(catalogs.length, 1)
  pending.resolve(false)
  assert.equal(await update, false)
  state.managedSession = { id: 'other', role: 'view' }
  startManagedTeamFeed({ catalogOnly: true })
  assert.equal(catalogs[0].current(), false)
  assert.equal(catalogs[0].signal.aborted, true)
  assert.equal(await live(calls[0]), false)
  assert.equal(catalogs.length, 1)
})

test('catalog revisions reach the shared page catalog without changing its connection signal', async () => {
  const revisions = []
  setManagedTeamFeedRefresh((current, signal, revision) => { revisions.push(revision); assert.equal(current(), true); assert.equal(signal, calls[0].signal); return true })
  open('one')
  assert.equal(await live(calls[0], 'catalog-v1'), true)
  assert.deepEqual(revisions, ['catalog-v1'])
})

test('sidebar renders keep one feed and do not subscribe to triage before hydration', async () => {
  state.currentManagedTeam = 'one'
  startManagedTeamFeed({ catalogOnly: true })
  startManagedTeamFeed({ catalogOnly: true })
  assert.equal(calls.length, 1)
  assert.equal(calls[0].teamId, null)
  open('one')
  startManagedTeamFeed({ catalogOnly: true })
  assert.equal(calls.length, 2)
  assert.equal(calls[0].signal.aborted, true)
  assert.equal(calls[1].teamId, 'one')
  await live(calls[1])
  away('manage')
  assert.equal(calls[1].signal.aborted, false)
  assert.equal(calls.length, 2)
})

test('unapproved users and public-share landing never open a user catalog feed', () => {
  for (const session of [{ id: 'user', role: 'none' }, { id: 'share', role: 'view', publicShare: true }, null]) {
    state.managedSession = session
    state.currentView = 'home'
    startManagedTeamFeed({ catalogOnly: true })
  }
  assert.equal(calls.length, 0)
})

for (const view of ['workspace-reports', 'workspace-bundles', 'workspace-repositories', 'workspace-dependencies', 'workspace-risk']) {
  test(`${view} keeps the team's catalog feed without reading annotations, including public shares`, async () => {
    state.managedSession = { id: 'share', role: 'view', publicShare: true }
    state.currentView = view
    state.currentManagedTeam = 'one'
    state.currentManagedReport = null
    state.reports = []
    startManagedTeamFeed({ catalogOnly: true })
    startManagedTeamFeed()
    assert.equal(calls.length, 1)
    assert.equal(calls[0].teamId, 'one')
    assert.equal(await live(calls[0]), true)
    assert.equal(await changed(calls[0]), true)
    assert.deepEqual(refreshes, [])
  })
}

test('catalog and triage refreshes use connection cancellation without stopping the subscription', async () => {
  const catalogs = [], connection = new AbortController(), pending = Promise.withResolvers()
  setManagedTeamFeedRefresh((current, signal) => { catalogs.push({ current, signal }); return pending.promise })
  open('one')
  const catalog = calls[0].onTeams(connection.signal)
  assert.equal(catalogs[0].signal, connection.signal)
  connection.abort()
  pending.resolve(true)
  assert.equal(await catalog, false)
  assert.equal(catalogs[0].current(), false)
  assert.equal(calls[0].signal.aborted, false, 'the watcher can reconnect in the same view')

  const next = new AbortController(), triage = Promise.withResolvers()
  let readSignal
  refresh = ({ signal }) => { readSignal = signal; return triage.promise }
  const update = calls[0].onUpdate(next.signal)
  next.abort()
  assert.equal(readSignal.aborted, true)
  triage.resolve(true)
  assert.equal(await update, false)
  assert.deepEqual(refreshes, reread, 'cancellation stops the shared annotation refresh')
  assert.equal(calls[0].signal.aborted, false)
})

test('the first feed event hydrates once; sidebar renders and its fallback do not repeat annotation reads', async () => {
  const pending = Promise.withResolvers(), reads = []
  const ready = open('one', { hydrate: signal => { reads.push(signal); return pending.promise } })
  assert.deepEqual(reads, [], 'wait for the initial feed baseline before reading annotations')
  assert.equal(await live(calls[0]), true)
  assert.deepEqual(reads, [])
  const update = changed(calls[0])
  await Promise.resolve()
  assert.equal(reads.length, 1)
  assert.equal(reads[0].aborted, false)
  assert.equal(startManagedTeamFeed({ catalogOnly: true }), ready)
  mock.timers.tick(5_000)
  pending.resolve(true)
  assert.equal(await ready, true)
  assert.equal(await update, true)
  assert.equal(calls.length, 1)
  assert.equal(reads.length, 1)
  assert.deepEqual(refreshes, [], 'the initial event does not reread triage and comments')
  assert.equal(await changed(calls[0]), true)
  assert.deepEqual(refreshes, reread, 'later changes still refresh both')
})

test('HTTP fallback loads a stalled feed and a late first event catches changes since loading began', async () => {
  const pending = Promise.withResolvers()
  let reads = 0
  const ready = open('one', { hydrate: () => { reads++; return pending.promise } })
  mock.timers.tick(1_000)
  await Promise.resolve()
  assert.equal(reads, 1)
  const update = changed(calls[0])
  assert.deepEqual(refreshes, [], 'live refresh cannot overtake initial hydration')
  pending.resolve(true)
  assert.equal(await ready, true)
  assert.equal(await update, true)
  assert.equal(reads, 1)
  assert.deepEqual(refreshes, reread)
})

test('a late first event telling the revision HTTP hydration read at reads nothing again; another revision, or none, reads again', async () => {
  readRevision = 'r1'
  const hydrated = []
  const ready = open('one', { hydrate: (signal, readAnnotations) => { hydrated.push(readAnnotations); return Promise.resolve(true) } })
  mock.timers.tick(1_000)
  assert.equal(await ready, true)
  assert.equal(hydrated[0].revision(), 'r1', 'the view hydrates with the feed\'s annotation read')
  assert.equal(await changed(calls[0], 'r1'), true)
  assert.deepEqual(refreshes, [], 'the revision hydration read at: nothing read again')
  readRevision = 'r2'
  assert.equal(await changed(calls[0], 'r2'), true)
  assert.deepEqual(refreshes, reread, 'a change since reads again')
  assert.equal(await changed(calls[0], 'r2'), true)
  assert.equal(refreshes.length, 2, 'a reconnect telling the revision last read reads nothing')
  assert.equal(await changed(calls[0]), true)
  assert.equal(refreshes.length, 4, 'an event telling no revision reads again')
  assert.equal(hydrated.length, 1)
})

test('a first event arriving while HTTP hydration reads, telling the revision it reads at, reads nothing once it is done', async () => {
  readRevision = 'r1'
  const pending = Promise.withResolvers()
  const ready = open('one', { hydrate: () => pending.promise })
  mock.timers.tick(1_000)
  await Promise.resolve()
  const update = changed(calls[0], 'r1')
  pending.resolve(true)
  assert.equal(await ready, true)
  assert.equal(await update, true)
  assert.deepEqual(refreshes, [])
})

// A team clicked: its reports load (state.reports empty) while its feed
// connects and its annotations are asked for; then they are in.
function preload(team) {
  state.currentManagedTeam = team
  state.managedReports = []
  state.reports = []
  return preloadManagedTeam(new AbortController().signal)
}
const loaded = team => {
  state.managedReports = [{ id: `${team}-report` }]
  state.reports.push({ _managedReportId: `${team}-report` })
}

test('a team preloaded as its reports load connects and asks for its annotations at once, hydrating with that read without waiting for the feed', async () => {
  readRevision = 'r1'
  const annotations = preload('one')
  assert.equal(calls.length, 1, 'the feed connects as the reports load')
  assert.deepEqual(started, ['one'], 'the annotations are asked for as the reports are')
  assert.equal(await changed(calls[0], 'r1'), true)
  assert.deepEqual(refreshes, [], 'a view still loading reads nothing for an event')
  loaded('one')
  const hydrated = []
  const ready = startManagedTeamFeed({ hydrate: (signal, readAnnotations) => { hydrated.push(readAnnotations); return Promise.resolve(true) }, annotations })
  assert.equal(await ready, true, 'no fallback wait: the read is under way')
  assert.equal(hydrated[0], annotations.read)
  await settle()
  assert.deepEqual(refreshes, [], 'an event told while loading, at the revision read, reads nothing again')
  assert.equal(calls.length, 1)
  assert.equal(await changed(calls[0], 'r1'), true)
  assert.deepEqual(refreshes, [])
})

test('an event told while a preloaded team\'s reports load, at another revision than its read, reads again once it hydrates', async () => {
  readRevision = 'r0'
  const annotations = preload('one')
  assert.equal(await changed(calls[0], 'r1'), true)
  loaded('one')
  assert.equal(await startManagedTeamFeed({ hydrate: () => Promise.resolve(true), annotations }), true)
  await settle()
  assert.deepEqual(refreshes, reread)
})

test('a preload\'s read, its connection replaced before the reports are in, counts every event of the new one as after it', async () => {
  readRevision = 'r0'
  const annotations = preload('one')
  stopManagedTeamFeed()
  loaded('one')
  const ready = startManagedTeamFeed({ hydrate: () => Promise.resolve(true), annotations })
  assert.equal(calls.length, 2)
  assert.equal(await ready, true)
  assert.equal(await changed(calls[1], 'r0'), true)
  assert.deepEqual(refreshes, [], 'its revision: nothing read again')
  assert.equal(await changed(calls[1], 'r1'), true)
  assert.deepEqual(refreshes, reread)
})

test('the first reactive render after hydration keeps the same report scope and live subscription', async () => {
  const ready = open('one', { hydrate: () => true })
  assert.equal(await changed(calls[0]), true)
  assert.equal(await ready, true)
  // StateElement renders lazily wrap nested values in reactive proxies.
  const dispose = autorun(() => state.reports.length)
  dispose()
  assert.equal(await live(calls[0]), true)
  assert.equal(await changed(calls[0]), true)
  assert.deepEqual(refreshes, reread)
})

test('preview without a feed hydrates immediately without waiting for the fallback timer', async () => {
  preview = true
  let reads = 0
  assert.equal(await open('one', { hydrate: () => { reads++; return true } }), true)
  assert.equal(reads, 1)
  mock.timers.tick(5_000)
  assert.equal(reads, 1)
})

test('navigation cancels pending initial loading before or during hydration', async () => {
  let reads = 0
  let ready = open('one', { hydrate: () => { reads++; return true } })
  beginViewNavigation()
  assert.equal(await ready, false)
  mock.timers.tick(5_000)
  assert.equal(await changed(calls[0]), true, 'a detached view does not force a reconnect')
  assert.equal(reads, 0)

  const pending = Promise.withResolvers()
  let signal
  ready = open('two', { hydrate: value => { signal = value; return pending.promise } })
  const update = changed(calls[1])
  await Promise.resolve()
  beginViewNavigation()
  assert.equal(signal.aborted, true)
  assert.equal(await ready, false)
  assert.equal(await update, true, 'cancel hydration without reconnecting')
  pending.resolve(true)
  assert.deepEqual(refreshes, [])
})

test('a watchdog timeout releases the feed callback while a reconnect waits for the same initial hydration', async () => {
  const connection = new AbortController(), pending = Promise.withResolvers()
  let reads = 0, signal
  const ready = open('one', { hydrate: value => { reads++; signal = value; return pending.promise } })
  const update = calls[0].onUpdate(connection.signal)
  await Promise.resolve()
  connection.abort()
  assert.equal(await update, false)
  assert.equal(signal.aborted, false)
  const reconnect = calls[0].onUpdate(new AbortController().signal)
  assert.deepEqual(refreshes, [])
  pending.resolve(true)
  assert.equal(await ready, true)
  assert.equal(await reconnect, true)
  assert.equal(reads, 1)
  assert.deepEqual(refreshes, reread)
})

test('failed initial hydration cannot mark the view ready or apply live refreshes', async () => {
  const ready = open('one', { hydrate: () => false })
  assert.equal(await changed(calls[0]), false)
  assert.equal(await ready, false)
  assert.deepEqual(refreshes, [])
})

test('Home, bundle selections and bundle tabs reuse one catalog connection', async () => {
  const revisions = []
  setManagedTeamFeedRefresh((current, signal, revision) => { assert.ok(current()); revisions.push(revision); return true })
  for (const view of ['home', 'bundles', 'bundles', 'bundles', 'manage', 'home']) {
    beginViewNavigation()
    state.currentView = view
    state.currentManagedTeam = view === 'bundles' ? 'one' : null
    startManagedTeamFeed({ catalogOnly: true })
    assert.equal(calls.length, 1)
    assert.equal(calls[0].teamId, null)
    assert.equal(calls[0].signal.aborted, false)
  }
  assert.equal(await live(calls[0], 'updated'), true)
  assert.deepEqual(revisions, ['updated'])
})

test('workspace and report navigation hydrates new reports using the existing team stream', async () => {
  const reads = []
  const workspace = open('one', { hydrate: () => { reads.push('workspace'); return true } })
  assert.equal(await changed(calls[0]), true)
  assert.equal(await workspace, true)
  for (const report of ['first', 'second', 'workspace']) {
    beginViewNavigation()
    startManagedTeamFeed({ catalogOnly: true })
    state.reports = [{ _managedReportId: report }]
    state.managedReports = [{ id: report }]
    assert.equal(await startManagedTeamFeed({ hydrate: () => { reads.push(report); return true } }), true)
    startManagedTeamFeed()
    startManagedTeamFeed({ catalogOnly: true })
    assert.equal(calls.length, 1)
    assert.equal(calls[0].signal.aborted, false)
  }
  assert.deepEqual(reads, ['workspace', 'first', 'second', 'workspace'])
  assert.deepEqual(refreshes, [], 'one hydration per page, no duplicate live reads')
  assert.equal(await changed(calls[0]), true)
  assert.deepEqual(refreshes, [['triage', 'workspace'], ['comments', 'workspace']])
})

test('updates received between Findings and Files are applied without reopening the stream', async () => {
  open('one')
  assert.equal(await changed(calls[0]), true)
  refreshes.length = 0
  beginViewNavigation()
  assert.equal(await changed(calls[0]), true)
  assert.deepEqual(refreshes, [], 'no reads into the detached view')
  state.currentView = 'files'
  startManagedTeamFeed()
  await settle()
  assert.equal(calls.length, 1)
  assert.deepEqual(refreshes, reread)
  refreshes.length = 0
  beginViewNavigation()
  state.currentView = 'findings'
  startManagedTeamFeed()
  await settle()
  assert.deepEqual(refreshes, [], 'unchanged annotations need no extra reads')
})

test('same-team navigation cancels old reads without making the feed reconnect or dropping an update', async () => {
  const pending = Promise.withResolvers()
  let oldSignal
  refresh = ({ signal }) => { oldSignal = signal; return pending.promise }
  open('one')
  const update = changed(calls[0])
  beginViewNavigation()
  assert.equal(oldSignal.aborted, true)
  assert.equal(await update, true)
  refresh = () => Promise.resolve(true)
  startManagedTeamFeed()
  pending.resolve(true)
  await settle()
  assert.equal(calls.length, 1)
  assert.deepEqual(refreshes, [...reread, ...reread])
})

test('an event during retained-stream hydration is applied after that hydration finishes', async () => {
  open('one')
  assert.equal(await changed(calls[0]), true)
  refreshes.length = 0
  const pending = Promise.withResolvers()
  let reads = 0
  beginViewNavigation()
  const ready = open('one', { hydrate: () => { reads++; return pending.promise } })
  await Promise.resolve()
  const update = changed(calls[0])
  pending.resolve(true)
  assert.equal(await ready, true)
  assert.equal(await update, true)
  assert.equal(reads, 1)
  assert.equal(calls.length, 1)
  assert.deepEqual(refreshes, reread)
})

test('failed catch-up refreshes reconnect and retry instead of consuming the missed event', async () => {
  open('one')
  beginViewNavigation()
  assert.equal(await changed(calls[0]), true)
  refresh = () => Promise.resolve(false)
  startManagedTeamFeed()
  await settle()
  assert.equal(calls.length, 2)
  assert.equal(calls[0].signal.aborted, true)
  refresh = () => Promise.resolve(true)
  assert.equal(await changed(calls[1]), true)
  assert.deepEqual(refreshes, [...reread, ...reread])
})

test('a live event joining navigation catch-up propagates its watchdog to the shared read', async () => {
  open('one')
  beginViewNavigation()
  assert.equal(await changed(calls[0]), true)
  const connection = new AbortController(), pending = Promise.withResolvers()
  let readSignal
  refresh = ({ signal }) => { readSignal = signal; return pending.promise }
  startManagedTeamFeed()
  const update = calls[0].onUpdate(connection.signal)
  assert.deepEqual(refreshes, reread, 'catch-up and live refresh share their read')
  connection.abort()
  assert.equal(readSignal.aborted, true)
  assert.equal(await update, false)
  pending.resolve(false)
  await settle()
  assert.equal(calls.length, 2)
  assert.deepEqual(refreshes, reread, 'a canceled read cannot start another refresh')
  refresh = () => Promise.resolve(true)
  assert.equal(await changed(calls[1]), true)
})

test('hidden report navigation subscribes to its individual updates, then restores the team stream', () => {
  state.managedTeams = [{ id: 'one', reports: [{ id: 'draft', visible: false }, { id: 'published', visible: true }] }]
  state.currentManagedReport = null
  open('one')
  assert.equal(calls[0].reportId, null)
  state.currentManagedReport = 'draft'
  open('one')
  assert.equal(calls[0].signal.aborted, true)
  assert.equal(calls[1].reportId, 'draft')
  state.currentManagedReport = 'published'
  open('one')
  assert.equal(calls[1].signal.aborted, true)
  assert.equal(calls[2].reportId, null)
})

test('a view wanting the catalog alone keeps the team\'s stream, reading nothing for it; the team\'s view takes it back, an update meanwhile applied', async () => {
  const catalogs = []
  setManagedTeamFeedRefresh((current, signal, revision) => { catalogs.push(revision); return true })
  open('one'); startManagedTeamFeed()
  await live(calls[0], 'v1')
  for (const view of ['bundles', 'manage', 'home', 'npm']) { away(view); startManagedTeamFeed() }
  assert.equal(calls.length, 1)
  assert.equal(calls[0].signal.aborted, false)
  assert.equal(await live(calls[0], 'v2'), true)
  assert.deepEqual(catalogs, ['v1', 'v2'], 'the catalog told as a catalog feed tells it')
  assert.equal(await changed(calls[0]), true)
  assert.deepEqual(refreshes, [], 'no annotations read for a view not the team\'s')
  beginViewNavigation(); state.currentView = 'findings'
  open('one')
  await settle()
  assert.equal(calls.length, 1)
  assert.deepEqual(refreshes, reread, 'the update meanwhile applied once the team\'s view is back')
  away('manage')
  state.managedTeams = [{ id: 'two', reports: [] }]
  startManagedTeamFeed({ catalogOnly: true })
  assert.equal(calls[0].signal.aborted, true, 'a team left or deleted is kept no more, lest a reconnect find it gone')
  assert.equal(calls[1].teamId, null)
})

test('a kept stream gives way to another team, another session, role or token, local mode and no role; a view loading its own reports or a public share keeps none', async () => {
  const back = async team => { beginViewNavigation(); state.currentView = 'findings'; open(team); await live(calls.at(-1)) }
  open('one'); await live(calls[0]); away()
  await back('two')
  assert.equal(calls[0].signal.aborted, true)
  assert.equal(calls[1].teamId, 'two')
  for (const session of [{ id: 'other', role: 'triage' }, { id: 'other', role: 'view' }, { id: 'other', role: 'view', csrfToken: 'new' }]) {
    away()
    const last = calls.at(-1)
    state.managedSession = session
    startManagedTeamFeed({ catalogOnly: true })
    assert.equal(last.signal.aborted, true)
    assert.equal(calls.at(-1).teamId, null, 'another session starts its own catalog feed')
    await back('two')
  }
  away(); state.managedSession = { id: 'other', role: 'none' }
  startManagedTeamFeed({ catalogOnly: true })
  assert.equal(calls.at(-1).signal.aborted, true)
  state.managedSession = { id: 'other', role: 'view', csrfToken: 'new' }
  await back('two'); away(); state.localMode = true
  startManagedTeamFeed({ catalogOnly: true })
  assert.equal(calls.at(-1).signal.aborted, true)
  state.localMode = false
  // A view hydrating its own reports takes the stream for its team, none kept.
  await back('two'); away()
  const before = calls.length
  state.currentView = 'findings'; state.currentManagedTeam = null
  startManagedTeamFeed({ hydrate: () => true })
  assert.equal(calls.length, before + 1)
  assert.equal(calls.at(-1).teamId, null)
  state.managedSession = { id: 'share', role: 'view', publicShare: true }
  await back('one')
  const shared = calls.at(-1)
  away()
  assert.equal(shared.signal.aborted, true, 'a public share\'s stream goes with its team')
})

test('a team stream connecting, or reconnecting after a drop, tells no catalog meanwhile: a view wanting the catalog alone opens a catalog feed at once', async () => {
  open('one'); away()
  assert.equal(calls[0].signal.aborted, true, 'connecting')
  assert.equal(calls[1].teamId, null)
  beginViewNavigation(); state.currentView = 'findings'; open('one')
  await live(calls[2])
  calls[2].onDrop()
  away()
  assert.equal(calls[2].signal.aborted, true, 'reconnecting after a drop')
  assert.equal(calls[3].teamId, null)
})

test('the feed is live once a connection has told the catalog, and not before, once it drops, closes, pauses or the session changes', async () => {
  state.currentView = 'home'; state.currentManagedTeam = null
  assert.equal(managedTeamFeedLive(), false, 'none open')
  startManagedTeamFeed({ catalogOnly: true })
  assert.equal(managedTeamFeedLive(), false, 'connecting')
  assert.equal(await live(calls[0], 'v1'), true)
  assert.equal(managedTeamFeedLive(), true)
  calls[0].onDrop()
  assert.equal(managedTeamFeedLive(), false, 'reconnecting')
  await live(calls[0], 'v1')
  assert.equal(managedTeamFeedLive(), true, 'reconnected')
  setManagedTeamFeedRefresh(() => Promise.resolve(false))
  calls[0].onDrop()
  assert.equal(await live(calls[0], 'v2'), false)
  assert.equal(managedTeamFeedLive(), false, 'a catalog it could not read tells nothing')
  setManagedTeamFeedRefresh(() => Promise.resolve(true))
  await live(calls[0], 'v2')
  state.managedSession = { id: 'user', role: 'view' }
  assert.equal(managedTeamFeedLive(), false, 'another role')
  state.managedSession = { id: 'user', role: 'triage' }
  assert.equal(managedTeamFeedLive(), true)
  globalThis.document = Object.assign(new EventTarget(), { hidden: false })
  try {
    calls[0].onClose()
    assert.equal(managedTeamFeedLive(), false, 'closed')
  } finally { delete globalThis.document }
  startManagedTeamFeed({ catalogOnly: true })
  await live(calls.at(-1))
  assert.equal(managedTeamFeedLive(), true)
  stopManagedTeamFeed()
  assert.equal(managedTeamFeedLive(), false, 'stopped, as when paused hidden')
})
