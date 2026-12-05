import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createClient } from '@preventive/upstream/github.js'
import { openSqliteManagedDb } from '../server-managed/db.ts'
import { fetchBundleAdvisories, fetchKnownBundleAdvisories, fetchKnownRepositoryAdvisories, lazyGithubClient, versionsRepositories } from '../server-managed/bundle-advisories.ts'
import { knownListings } from '../server-managed/known-listings.ts'
import { OSV, osvNone } from './_managed-npm.js'

const HOUR = 60 * 60_000
const listingUrl = repo => `https://api.github.com/repos/${repo}/security-advisories?state=published&per_page=100`
const repoAdvisory = (ghsa, name) => ({ ghsa_id: ghsa, state: 'published', summary: `Malware in ${name}`,
  vulnerabilities: [{ package: { ecosystem: 'npm', name }, vulnerable_version_range: '<2.0.0' }] })

// npm's registry with no advisories, OSV with none, and GitHub listing each
// repository's advisories as `listings` say (a status, or advisories), once
// `gate` lets it; each listing asked noted in `asked.github`, the names each
// registry request asks of in `asked.registry`, anything else in `asked.other`.
function stub(t, listings, gate = Promise.resolve()) {
  const asked = { github: [], other: [], registry: [] }
  t.mock.method(globalThis, 'fetch', async (input, init) => {
    const url = String(input)
    if (url.endsWith('/advisories/bulk')) { asked.registry.push(Object.keys(JSON.parse(init.body))); return Response.json({}) }
    if (url === OSV) return osvNone(init)
    const repo = Object.keys(listings).find(name => url.toLowerCase() === listingUrl(name))
    if (repo === undefined) { asked.other.push(url); return Response.json({ message: 'Not Found' }, { status: 404 }) }
    await gate
    asked.github.push(repo)
    return typeof listings[repo] === 'number' ? Response.json({}, { status: listings[repo] }) : Response.json(listings[repo])
  })
  return asked
}

// Work going on behind an answer, as http.ts trackBehind takes it.
function behind() {
  const work = []
  return Object.assign(promise => { work.push(promise) }, { settled: () => Promise.all(work) })
}

// `repo`'s listing of `ghsas` kept `age` ago, as upstream keeps one.
const keep = (db, repo, ghsas, age) => db.setUpstreamCacheEntry(`github/advisories/${repo}`,
  JSON.stringify({ v: 3, at: Date.now() - age, name: repo, advisories: ghsas.map(ghsa => ({ ghsa, title: 'Malware', cwe: [], ranges: [{ ecosystem: 'npm', name: 'dep', range: '<2.0.0' }] })) }), Date.now())

test('a listing is answered as known however old, one not known as none, neither waited on: each asked of GitHub behind, once a while', async t => {
  const db = openSqliteManagedDb(':memory:')
  t.after(() => db.close())
  const gate = Promise.withResolvers()
  const asked = stub(t, { 'org/old': [repoAdvisory('GHSA-2345-6789-cfgh', 'dep'), repoAdvisory('GHSA-3456-789c-fghj', 'dep')],
    'org/unseen': [repoAdvisory('GHSA-4567-89cf-ghjm', 'dep')] }, gate.promise)
  await keep(db, 'org/old', ['GHSA-2345-6789-cfgh'], 3 * HOUR)
  const work = behind()
  const store = knownListings(db, new AbortController().signal, { github: createClient({ token: null }), behind: work })
  for (let i = 0; i < 2; i++) {
    const old = await store.read('github/advisories', 'org/old')
    assert.deepEqual(old.advisories.map(({ ghsa }) => ghsa), ['GHSA-2345-6789-cfgh'])
    assert.ok(Date.now() - old.at < 1000, 'answered as kept just now, so that upstream takes it')
    assert.deepEqual((await store.read('github/advisories', 'org/unseen')).advisories, [])
  }
  const audited = await fetchBundleAdvisories([{ ecosystem: 'npm', name: 'dep', versions: ['1.0.0'], github: 'org/old' },
    { ecosystem: 'npm', name: 'new', versions: ['1.0.0'], github: 'org/unseen' }], new AbortController().signal, { repoAdvisories: true, cache: store })
  assert.deepEqual(audited.body.map(row => row.id), ['GHSA-2345-6789-cfgh'], 'upstream answered from the store, GitHub not waited on')
  assert.deepEqual(asked.github, [])
  gate.resolve()
  await work.settled()
  assert.deepEqual(asked.github.toSorted(), ['org/old', 'org/unseen'], 'each asked once, behind')
  const next = knownListings(db, new AbortController().signal, { github: createClient({ token: null }), behind: work })
  assert.equal((await next.read('github/advisories', 'org/old')).advisories.length, 2)
  assert.equal((await next.read('github/advisories', 'org/unseen')).advisories.length, 1)
  await work.settled()
  assert.equal(asked.github.length, 2, 'fresh: not asked again')
})

test('a recheck asks each listing first, however fresh, waited on until it aborts at most: one GitHub fails or is still giving answered as known, unchecked', async t => {
  const db = openSqliteManagedDb(':memory:')
  t.after(() => db.close())
  const gate = Promise.withResolvers()
  const asked = stub(t, { 'org/down': 503, 'org/slow': [], 'org/up': [repoAdvisory('GHSA-2345-6789-cfgh', 'dep')],
    'org/fresh': [repoAdvisory('GHSA-4567-89cf-ghjm', 'dep'), repoAdvisory('GHSA-5678-9cfg-hjmp', 'dep')] })
  const answered = globalThis.fetch
  t.mock.method(globalThis, 'fetch', async (input, init) => {
    if (String(input) === listingUrl('org/slow')) await gate.promise
    return answered(input, init)
  })
  await keep(db, 'org/down', ['GHSA-3456-789c-fghj'], 3 * HOUR)
  await keep(db, 'org/fresh', ['GHSA-4567-89cf-ghjm'], 60_000)
  const recheck = new AbortController(), work = behind()
  const store = knownListings(db, new AbortController().signal, { github: createClient({ token: null }), behind: work, recheck: recheck.signal })
  assert.deepEqual((await store.read('github/advisories', 'org/up')).advisories.map(({ ghsa }) => ghsa), ['GHSA-2345-6789-cfgh'], 'asked, and read as kept then')
  assert.deepEqual((await store.read('github/advisories', 'org/down')).advisories.map(({ ghsa }) => ghsa), ['GHSA-3456-789c-fghj'], 'as last known')
  assert.deepEqual((await store.read('github/advisories', 'org/fresh')).advisories.map(({ ghsa }) => ghsa), ['GHSA-4567-89cf-ghjm', 'GHSA-5678-9cfg-hjmp'],
    'kept a minute ago, asked again: one published since told')
  const slow = store.read('github/advisories', 'org/slow')
  setTimeout(() => { recheck.abort() }, 20)
  assert.deepEqual((await slow).advisories, [])
  assert.deepEqual([...store.unchecked].toSorted(), ['org/down', 'org/slow'])
  gate.resolve()
  await work.settled()
  assert.deepEqual(asked.github.toSorted(), ['org/down', 'org/fresh', 'org/slow', 'org/up'])
  assert.notEqual(await db.getUpstreamCacheEntry('github/advisories/org/slow'), null, 'kept once GitHub gave it, behind')
})

test('a wait asks only a listing not fresh, waited on until it aborts at most: one GitHub fails or is still giving answered as last kept, unchecked', async t => {
  const db = openSqliteManagedDb(':memory:')
  t.after(() => db.close())
  const gate = Promise.withResolvers()
  const asked = stub(t, { 'org/down': 503, 'org/fresh': [], 'org/old': [repoAdvisory('GHSA-2345-6789-cfgh', 'dep'), repoAdvisory('GHSA-3456-789c-fghj', 'dep')], 'org/slow': [] })
  const answered = globalThis.fetch
  t.mock.method(globalThis, 'fetch', async (input, init) => {
    if (String(input) === listingUrl('org/slow')) await gate.promise
    return answered(input, init)
  })
  await keep(db, 'org/down', ['GHSA-4567-89cf-ghjm'], 3 * HOUR)
  await keep(db, 'org/fresh', ['GHSA-5678-9cfg-hjmp'], 60_000)
  await keep(db, 'org/old', ['GHSA-2345-6789-cfgh'], 3 * HOUR)
  const wait = new AbortController(), work = behind()
  const store = knownListings(db, new AbortController().signal, { github: createClient({ token: null }), behind: work, wait: wait.signal })
  const read = async repo => (await store.read('github/advisories', repo)).advisories.map(({ ghsa }) => ghsa)
  assert.deepEqual(await read('org/fresh'), ['GHSA-5678-9cfg-hjmp'], 'fresh: as kept')
  assert.deepEqual(await read('org/old'), ['GHSA-2345-6789-cfgh', 'GHSA-3456-789c-fghj'], 'old: as GitHub gives it')
  assert.deepEqual(await read('org/down'), ['GHSA-4567-89cf-ghjm'], 'as last kept')
  const slow = read('org/slow')
  setTimeout(() => { wait.abort() }, 20)
  assert.deepEqual(await slow, [])
  assert.deepEqual([...store.unchecked].toSorted(), ['org/down', 'org/slow'])
  gate.resolve()
  await work.settled()
  assert.deepEqual(asked.github.toSorted(), ['org/down', 'org/old', 'org/slow'], 'the fresh one not asked')
})

test('a wait joins a listing asked behind though still in turn, rather than asking GitHub of it again', async t => {
  const db = openSqliteManagedDb(':memory:')
  t.after(() => db.close())
  // The first four asked behind under way till `gate` lets them, the fifth in turn.
  const gate = Promise.withResolvers(), repos = ['org/a', 'org/b', 'org/c', 'org/d', 'org/e']
  const asked = stub(t, Object.fromEntries(repos.map(repo => [repo, [repoAdvisory('GHSA-2345-6789-cfgh', 'dep'), repoAdvisory('GHSA-3456-789c-fghj', 'dep')]])))
  const answered = globalThis.fetch
  t.mock.method(globalThis, 'fetch', async (input, init) => {
    if (String(input) !== listingUrl('org/e')) await gate.promise
    return answered(input, init)
  })
  for (const repo of repos) await keep(db, repo, ['GHSA-2345-6789-cfgh'], 3 * HOUR)
  const work = behind()
  const known = knownListings(db, new AbortController().signal, { github: createClient({ token: null }), behind: work })
  for (const repo of repos) await known.read('github/advisories', repo)
  const waiting = knownListings(db, new AbortController().signal, { github: createClient({ token: null }), behind: work, wait: new AbortController().signal })
  const read = waiting.read('github/advisories', 'org/e')
  await new Promise(resolve => { setTimeout(resolve, 20) })
  assert.deepEqual(asked.github, [], 'not asked out of turn')
  gate.resolve()
  assert.equal((await read).advisories.length, 2, 'as GitHub gave it')
  await work.settled()
  assert.deepEqual(asked.github.toSorted(), repos, 'each once')
})

test('a listing is kept however long GitHub took to give it', async t => {
  const db = openSqliteManagedDb(':memory:')
  t.after(() => db.close())
  stub(t, { 'org/slow': [repoAdvisory('GHSA-2345-6789-cfgh', 'dep')] })
  // Every time limit already past by the time GitHub answers.
  t.mock.method(AbortSignal, 'timeout', () => AbortSignal.abort())
  const work = behind()
  const store = knownListings(db, new AbortController().signal, { github: createClient({ token: null }), behind: work })
  assert.deepEqual((await store.read('github/advisories', 'org/slow')).advisories, [])
  await work.settled()
  assert.equal(JSON.parse(await db.getUpstreamCacheEntry('github/advisories/org/slow')).advisories.length, 1)
})

test('a recheck answers each listing as GitHub gave it, though it can\'t be kept', async t => {
  const db = openSqliteManagedDb(':memory:')
  t.after(() => db.close())
  stub(t, { 'org/up': [repoAdvisory('GHSA-2345-6789-cfgh', 'dep')] })
  await keep(db, 'org/up', ['GHSA-3456-789c-fghj'], 3 * HOUR)
  t.mock.method(db, 'setUpstreamCacheEntry', () => Promise.reject(new Error('down')))
  const work = behind()
  const store = knownListings(db, new AbortController().signal, { github: createClient({ token: null }), behind: work, recheck: new AbortController().signal })
  assert.deepEqual((await store.read('github/advisories', 'org/up')).advisories.map(({ ghsa }) => ghsa), ['GHSA-2345-6789-cfgh'])
  assert.deepEqual([...store.unchecked], [])
  assert.deepEqual(JSON.parse(await db.getUpstreamCacheEntry('github/advisories/org/up')).advisories.map(({ ghsa }) => ghsa), ['GHSA-3456-789c-fghj'], 'not kept')
  await work.settled()
})

test('a bundle\'s advisories have its repositories\' as known, nothing waited on nor looked up; a recheck looks up and asks, failing nothing', async t => {
  const db = openSqliteManagedDb(':memory:')
  t.after(() => db.close())
  const asked = stub(t, { 'org/dep': 503 })
  await keep(db, 'org/dep', ['GHSA-2345-6789-cfgh'], 30 * 24 * HOUR)
  const packages = [{ ecosystem: 'npm', name: 'dep', versions: ['1.0.0'], github: 'org/dep' }, { ecosystem: 'npm', name: 'unnamed', versions: ['1.0.0'] }]
  const work = behind()
  const known = await fetchKnownBundleAdvisories(packages, new AbortController().signal, { db, behind: work })
  assert.deepEqual([known.status, known.body.map(row => [row.name, row.id, row.source]), known.unchecked], [200, [['dep', 'GHSA-2345-6789-cfgh', 'repository']], undefined])
  const lookups = () => asked.other.filter(url => url.endsWith('/1.0.0'))
  assert.deepEqual(lookups(), [], 'no package\'s repository looked up')
  await work.settled()
  assert.deepEqual(asked.github, ['org/dep'], 'the stale one asked behind')
  const rechecked = await fetchKnownBundleAdvisories(packages, new AbortController().signal, { recheck: true, db, behind: work })
  assert.deepEqual([rechecked.status, rechecked.body.map(row => row.id), rechecked.unchecked], [200, ['GHSA-2345-6789-cfgh'], ['org/dep']])
  assert.deepEqual(lookups(), ['https://registry.npmjs.org/unnamed/1.0.0'], 'the one naming none looked up')
  await work.settled()
})

test('what packages\' repositories publish is told as known, upstream asked only of those a listing names; with `wait`, those not fresh asked first', async t => {
  const db = openSqliteManagedDb(':memory:')
  t.after(() => db.close())
  const gate = Promise.withResolvers()
  const asked = stub(t, { 'org/dep': [repoAdvisory('GHSA-3456-789c-fghj', 'dep')], 'org/unseen': [repoAdvisory('GHSA-4567-89cf-ghjm', 'new')] }, gate.promise)
  await keep(db, 'org/dep', ['GHSA-2345-6789-cfgh'], 3 * HOUR)
  await keep(db, 'org/quiet', [], 0)
  const packages = [{ ecosystem: 'npm', name: 'dep', versions: ['1.0.0'], github: 'org/dep' }, { ecosystem: 'npm', name: 'quiet', versions: ['1.0.0'], github: 'org/quiet' },
    { ecosystem: 'npm', name: 'new', versions: ['1.0.0'], github: 'org/unseen' }]
  const github = createClient({ token: null }), work = behind()
  const known = await fetchKnownRepositoryAdvisories(packages, new AbortController().signal, { db, github, behind: work })
  assert.deepEqual([known.advisories.map(row => [row.name, row.id, row.source]), known.again], [[['dep', 'GHSA-2345-6789-cfgh', 'repository']], true])
  assert.deepEqual(asked.registry, [['dep']], 'npm\'s registry asked of the one a listing names alone, its own advisories left out')
  assert.deepEqual(asked.github, [], 'GitHub not waited on')
  gate.resolve()
  await work.settled()
  assert.deepEqual(asked.github.toSorted(), ['org/dep', 'org/unseen'], 'the old and the unknown listing asked behind')
  const waited = await fetchKnownRepositoryAdvisories(packages, new AbortController().signal, { db, github, behind: work, wait: new AbortController().signal })
  assert.deepEqual([waited.advisories.map(row => [row.name, row.id]), waited.again], [[['dep', 'GHSA-3456-789c-fghj'], ['new', 'GHSA-4567-89cf-ghjm']], false])
  assert.equal(asked.github.length, 2, 'fresh now: not asked again')
  await db.setUpstreamCacheEntry('github/advisories/org/dep', '{}', Date.now())
  const rechecked = await fetchKnownRepositoryAdvisories(packages.slice(0, 1), new AbortController().signal, { db, github, behind: work, wait: new AbortController().signal })
  assert.deepEqual([rechecked.advisories.map(row => row.id), rechecked.again, asked.github.length], [['GHSA-3456-789c-fghj'], false, 3], 'one not kept as upstream keeps it asked first, waited on')
  await work.settled()
})

test('what packages\' repositories publish, waited on till the wait is up, is told as last known of those GitHub hasn\'t given by then', async t => {
  const db = openSqliteManagedDb(':memory:')
  t.after(() => db.close())
  const gate = Promise.withResolvers()
  stub(t, { 'org/dep': [repoAdvisory('GHSA-3456-789c-fghj', 'dep')] }, gate.promise)
  await keep(db, 'org/dep', ['GHSA-2345-6789-cfgh'], 3 * HOUR)
  const wait = new AbortController(), work = behind()
  setTimeout(() => { wait.abort() }, 20)
  const known = await fetchKnownRepositoryAdvisories([{ ecosystem: 'npm', name: 'dep', versions: ['1.0.0'], github: 'org/dep' }], new AbortController().signal,
    { db, github: createClient({ token: null }), behind: work, wait: wait.signal })
  assert.deepEqual([known.advisories.map(row => row.id), known.again], [['GHSA-2345-6789-cfgh'], true])
  gate.resolve()
  await work.settled()
})

test('a name whose versions name different repositories has each version\'s repository\'s advisories', async t => {
  const db = openSqliteManagedDb(':memory:')
  t.after(() => db.close())
  stub(t, {})
  await keep(db, 'org/old', ['GHSA-2345-6789-cfgh'], 0)
  await keep(db, 'org/new', ['GHSA-3456-789c-fghj'], 0)
  const known = await fetchKnownRepositoryAdvisories([{ ecosystem: 'npm', name: 'dep', versions: ['1.0.0'], github: 'org/old' },
    { ecosystem: 'npm', name: 'dep', versions: ['1.5.0'], github: 'org/new' }], new AbortController().signal, { db, github: createClient({ token: null }), behind: behind() })
  assert.deepEqual(known.advisories.map(row => [row.id, row.versions]).toSorted(), [['GHSA-2345-6789-cfgh', ['1.0.0']], ['GHSA-3456-789c-fghj', ['1.5.0']]])
})

test('packages\' versions are given by the repository each one\'s kept document names, those not kept unknown', async () => {
  const documents = { 'moved@1.0.0': 'https://github.com/org/old', 'moved@2.0.0': 'https://github.com/org/new', 'moved@2.1.0': 'git+https://github.com/Org/New.git',
    'plain@1.0.0': 'https://github.com/org/plain', 'none@1.0.0': undefined }
  const store = { readMany: versions => Promise.resolve(new Map(versions.flatMap(({ name, version }) => {
    const key = `${name}@${version}`
    return Object.hasOwn(documents, key) ? [[key, { at: 0, json: { name, version, ...documents[key] && { repository: documents[key] } } }]] : []
  }))) }
  const asked = [{ name: 'moved', versions: ['1.0.0', '2.0.0', '2.1.0'] }, { name: 'plain', versions: ['1.0.0'] }, { name: 'none', versions: ['1.0.0'] }]
  const told = await versionsRepositories(store, asked)
  assert.deepEqual(told.packages.map(({ name, versions, github }) => [name, versions, github.toLowerCase()]),
    [['moved', ['1.0.0'], 'org/old'], ['moved', ['2.0.0', '2.1.0'], 'org/new'], ['plain', ['1.0.0'], 'org/plain']])
  assert.equal(told.unknown, false)
  assert.equal((await versionsRepositories(store, [{ name: 'plain', versions: ['1.0.0', '9.9.9'] }])).unknown, true, 'one not kept')
})

test('a lazy client asks for its token once, as first needed, and asks GitHub with it for whatever it is asked', async t => {
  const authorized = []
  t.mock.method(globalThis, 'fetch', (input, init) => {
    authorized.push((input instanceof Request ? input.headers : new Headers(init?.headers)).get('authorization'))
    return Promise.resolve(Response.json({ message: 'Not Found' }, { status: 404 }))
  })
  let tokens = 0
  const client = lazyGithubClient(() => { tokens++; return Promise.resolve('gho_token') })
  assert.equal(tokens, 0)
  await assert.rejects(client.listRepoAdvisories({ repo: 'org/dep' }), error => error.status === 404)
  await assert.rejects(client.getRepoHead({ repo: 'rubysec/ruby-advisory-db' }), error => error.status === 404)
  assert.equal(tokens, 1)
  assert.equal(authorized.length, 2)
  for (const header of authorized) assert.match(header ?? '', /gho_token/u)
})
