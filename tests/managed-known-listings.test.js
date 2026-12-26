import assert from 'node:assert/strict'
import { test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { createClient } from '@preventive/upstream/github.js'
import { fetchBundleAdvisories, fetchKnownBundleAdvisories, fetchKnownRepositoryAdvisories, lazyGithubClient, versionsRepositories } from '../server-managed/bundle-advisories.ts'
import { knownListings } from '../server-managed/known-listings.ts'
import { ADVISORIES, OSV, osvNone } from './_managed-npm.js'
import { answerFetch } from './_fetch.js'
import { openDb } from './_managed-server.js'

const HOUR = 60 * 60_000
const listingUrl = repo => `https://api.github.com/repos/${repo}/security-advisories?state=published&per_page=100`
const repoAdvisory = (ghsa, name = 'dep') => ({ ghsa_id: ghsa, state: 'published', summary: `Malware in ${name}`,
  vulnerabilities: [{ package: { ecosystem: 'npm', name }, vulnerable_version_range: '<2.0.0' }] })

// npm's registry with no advisories, OSV with none, and GitHub listing each
// repository's advisories as `listings` say (a status, or advisories), once
// `gate` lets it; each listing asked noted in `asked.github`, the names each
// registry request asks of in `asked.registry`, anything else in `asked.other`.
function stub(t, listings, gate = () => {}) {
  const asked = { github: [], other: [], registry: [] }
  answerFetch(t, async (url, init) => {
    if (url === ADVISORIES) { asked.registry.push(Object.keys(JSON.parse(init.body))); return {} }
    if (url === OSV) return osvNone(init)
    const repo = Object.keys(listings).find(name => url.toLowerCase() === listingUrl(name))
    if (repo === undefined) { asked.other.push(url); return Response.json({ message: 'Not Found' }, { status: 404 }) }
    await gate(repo)
    asked.github.push(repo)
    return typeof listings[repo] === 'number' ? Response.json({}, { status: listings[repo] }) : listings[repo]
  })
  return asked
}

// Work going on behind an answer, as http.ts trackBehind takes it.
function behind() {
  const work = []
  return Object.assign(promise => { work.push(promise) }, { settled: () => Promise.all(work) })
}

const signal = () => new AbortController().signal
const github = createClient({ token: null })
const listingsOf = (db, work, options) => knownListings(db, signal(), { github, behind: work, ...options })
const ghsasOf = async (store, repo) => (await store.read('github/advisories', repo)).advisories.map(({ ghsa }) => ghsa)
const dep = (repo, name = 'dep', version = '1.0.0') => ({ ecosystem: 'npm', name, versions: [version], ...repo && { github: repo } })

// `repo`'s listing of `ghsas` kept `age` ago, as upstream keeps one.
const keep = (db, repo, ghsas, age) => db.setUpstreamCacheEntry(`github/advisories/${repo}`,
  JSON.stringify({ v: 3, at: Date.now() - age, name: repo, advisories: ghsas.map(ghsa => ({ ghsa, title: 'Malware', cwe: [], ranges: [{ ecosystem: 'npm', name: 'dep', range: '<2.0.0' }] })) }), Date.now())

test('a listing is answered as known however old, one not known as none, neither waited on: each asked of GitHub behind, once a while', async t => {
  const db = openDb(t)
  const gate = Promise.withResolvers()
  const asked = stub(t, { 'org/old': [repoAdvisory('GHSA-2345-6789-cfgh'), repoAdvisory('GHSA-3456-789c-fghj')],
    'org/unseen': [repoAdvisory('GHSA-4567-89cf-ghjm')] }, () => gate.promise)
  await keep(db, 'org/old', ['GHSA-2345-6789-cfgh'], 3 * HOUR)
  const work = behind()
  const store = listingsOf(db, work)
  for (let i = 0; i < 2; i++) {
    const old = await store.read('github/advisories', 'org/old')
    assert.deepEqual(old.advisories.map(({ ghsa }) => ghsa), ['GHSA-2345-6789-cfgh'])
    assert.ok(Date.now() - old.at < 1000, 'answered as kept just now, so that upstream takes it')
    assert.deepEqual(await ghsasOf(store, 'org/unseen'), [])
  }
  const audited = await fetchBundleAdvisories([dep('org/old'), dep('org/unseen', 'new')], signal(), { repoAdvisories: true, cache: store })
  assert.deepEqual(audited.body.map(row => row.id), ['GHSA-2345-6789-cfgh'], 'upstream answered from the store, GitHub not waited on')
  assert.deepEqual(asked.github, [])
  gate.resolve()
  await work.settled()
  assert.deepEqual(asked.github.toSorted(), ['org/old', 'org/unseen'], 'each asked once, behind')
  const next = listingsOf(db, work)
  assert.equal((await ghsasOf(next, 'org/old')).length, 2)
  assert.equal((await ghsasOf(next, 'org/unseen')).length, 1)
  await work.settled()
  assert.equal(asked.github.length, 2, 'fresh: not asked again')
})

test('a recheck asks each listing first, however fresh, but one GitHub gave in the last ten minutes, waited on until it aborts at most: one GitHub fails or is still giving answered as known, unchecked', async t => {
  const db = openDb(t)
  const gate = Promise.withResolvers()
  const asked = stub(t, { 'org/down': 503, 'org/slow': [], 'org/up': [repoAdvisory('GHSA-2345-6789-cfgh')],
    'org/fresh': [repoAdvisory('GHSA-4567-89cf-ghjm'), repoAdvisory('GHSA-5678-9cfg-hjmp')], 'org/rechecked': [repoAdvisory('GHSA-6789-cfgh-jmpq')] }, repo => repo === 'org/slow' && gate.promise)
  await keep(db, 'org/down', ['GHSA-3456-789c-fghj'], 3 * HOUR)
  await keep(db, 'org/fresh', ['GHSA-4567-89cf-ghjm'], 30 * 60_000)
  await keep(db, 'org/rechecked', [], 60_000)
  const recheck = new AbortController(), work = behind()
  const store = listingsOf(db, work, { recheck: recheck.signal })
  assert.deepEqual(await ghsasOf(store, 'org/up'), ['GHSA-2345-6789-cfgh'], 'asked, and read as kept then')
  assert.deepEqual(await ghsasOf(store, 'org/down'), ['GHSA-3456-789c-fghj'], 'as last known')
  assert.deepEqual(await ghsasOf(store, 'org/fresh'), ['GHSA-4567-89cf-ghjm', 'GHSA-5678-9cfg-hjmp'],
    'kept half an hour ago, asked again: one published since told')
  assert.deepEqual(await ghsasOf(store, 'org/rechecked'), [], 'kept a minute ago: as kept, not asked again')
  const slow = ghsasOf(store, 'org/slow')
  setTimeout(() => { recheck.abort() }, 20)
  assert.deepEqual(await slow, [])
  assert.deepEqual([...store.unchecked].toSorted(), ['org/down', 'org/slow'])
  assert.deepEqual(Object.fromEntries(store.states), { 'org/up': 'fresh', 'org/down': 'cached', 'org/fresh': 'fresh', 'org/rechecked': 'fresh', 'org/slow': 'unknown' })
  gate.resolve()
  await work.settled()
  assert.deepEqual(asked.github.toSorted(), ['org/down', 'org/fresh', 'org/slow', 'org/up'])
  assert.notEqual(await db.getUpstreamCacheEntry('github/advisories/org/slow'), null, 'kept once GitHub gave it, behind')
})

test('a wait asks only a listing not fresh, waited on until it aborts at most: one GitHub fails or is still giving answered as last kept, unchecked', async t => {
  const db = openDb(t)
  const gate = Promise.withResolvers()
  const asked = stub(t, { 'org/down': 503, 'org/fresh': [], 'org/old': [repoAdvisory('GHSA-2345-6789-cfgh'), repoAdvisory('GHSA-3456-789c-fghj')], 'org/slow': [] }, repo => repo === 'org/slow' && gate.promise)
  await keep(db, 'org/down', ['GHSA-4567-89cf-ghjm'], 3 * HOUR)
  await keep(db, 'org/fresh', ['GHSA-5678-9cfg-hjmp'], 60_000)
  await keep(db, 'org/old', ['GHSA-2345-6789-cfgh'], 3 * HOUR)
  const wait = new AbortController(), work = behind()
  const store = listingsOf(db, work, { wait: wait.signal })
  assert.deepEqual(await ghsasOf(store, 'org/fresh'), ['GHSA-5678-9cfg-hjmp'], 'fresh: as kept')
  assert.deepEqual(await ghsasOf(store, 'org/old'), ['GHSA-2345-6789-cfgh', 'GHSA-3456-789c-fghj'], 'old: as GitHub gives it')
  assert.deepEqual(await ghsasOf(store, 'org/down'), ['GHSA-4567-89cf-ghjm'], 'as last kept')
  const slow = ghsasOf(store, 'org/slow')
  setTimeout(() => { wait.abort() }, 20)
  assert.deepEqual(await slow, [])
  assert.deepEqual([...store.unchecked].toSorted(), ['org/down', 'org/slow'])
  gate.resolve()
  await work.settled()
  assert.deepEqual(asked.github.toSorted(), ['org/down', 'org/old', 'org/slow'], 'the fresh one not asked')
})

test('a wait or a recheck takes a listing still in turn behind answers ahead of them, GitHub asked of it once', async t => {
  const db = openDb(t)
  // The first four asked behind under way till `gate` lets them, the fifth in turn.
  const gate = Promise.withResolvers(), repos = ['org/a', 'org/b', 'org/c', 'org/d', 'org/e']
  const asked = stub(t, Object.fromEntries(repos.map(repo => [repo, [repoAdvisory('GHSA-2345-6789-cfgh'), repoAdvisory('GHSA-3456-789c-fghj')]])),
    repo => repo !== 'org/e' && gate.promise)
  for (const repo of repos) await keep(db, repo, ['GHSA-2345-6789-cfgh'], 3 * HOUR)
  const work = behind()
  t.after(() => { gate.resolve(); return work.settled() })
  const known = listingsOf(db, work)
  for (const repo of repos) await known.read('github/advisories', repo)
  const waiting = listingsOf(db, work, { wait: signal() })
  assert.equal((await ghsasOf(waiting, 'org/e')).length, 2, 'as GitHub gave it, the four before it still under way')
  assert.deepEqual(asked.github, ['org/e'])
  gate.resolve()
  await work.settled()
  assert.deepEqual(asked.github.toSorted(), repos, 'each once, the fifth not again in its turn')
})

test('a recheck asks GitHub eight listings at a time, each recheck going on from where the last stopped', async t => {
  const db = openDb(t)
  const repos = Array.from({ length: 30 }, (_, i) => `org/r${i}`)
  let most = 0, open = 0
  const asked = stub(t, Object.fromEntries(repos.map(repo => [repo, []])), async () => {
    most = Math.max(most, ++open)
    await delay(20)
    open--
  })
  const work = behind()
  // A recheck given 50ms: some answered, the rest unknown.
  const first = listingsOf(db, work, { recheck: AbortSignal.timeout(50) })
  await Promise.all(repos.map(repo => first.read('github/advisories', repo)))
  assert.equal(most, 8)
  const fresh = [...first.states.values()].filter(state => state === 'fresh').length
  assert.ok(fresh > 0 && fresh < repos.length, `some answered: ${fresh}`)
  await work.settled()
  // The rest asked behind were kept meanwhile: the next recheck asks none again.
  asked.github.length = 0
  const next = listingsOf(db, work, { recheck: AbortSignal.timeout(5000) })
  await Promise.all(repos.map(repo => next.read('github/advisories', repo)))
  assert.deepEqual([asked, [...next.states.values()].every(state => state === 'fresh')], [{ github: [], other: [], registry: [] }, true])
})

test('a listing is kept however long GitHub took to give it', async t => {
  const db = openDb(t)
  stub(t, { 'org/slow': [repoAdvisory('GHSA-2345-6789-cfgh')] })
  // Every time limit already past by the time GitHub answers.
  t.mock.method(AbortSignal, 'timeout', () => AbortSignal.abort())
  const work = behind()
  const store = listingsOf(db, work)
  assert.deepEqual(await ghsasOf(store, 'org/slow'), [])
  await work.settled()
  assert.equal(JSON.parse(await db.getUpstreamCacheEntry('github/advisories/org/slow')).advisories.length, 1)
})

test('a recheck answers each listing as GitHub gave it, though it can\'t be kept', async t => {
  const db = openDb(t)
  stub(t, { 'org/up': [repoAdvisory('GHSA-2345-6789-cfgh')] })
  await keep(db, 'org/up', ['GHSA-3456-789c-fghj'], 3 * HOUR)
  t.mock.method(db, 'setUpstreamCacheEntry', () => Promise.reject(new Error('down')))
  const work = behind()
  const store = listingsOf(db, work, { recheck: signal() })
  assert.deepEqual(await ghsasOf(store, 'org/up'), ['GHSA-2345-6789-cfgh'])
  assert.deepEqual([...store.unchecked], [])
  assert.deepEqual(JSON.parse(await db.getUpstreamCacheEntry('github/advisories/org/up')).advisories.map(({ ghsa }) => ghsa), ['GHSA-3456-789c-fghj'], 'not kept')
  await work.settled()
})

test('a bundle\'s advisories have its repositories\' as known, nothing waited on nor looked up; a recheck looks up and asks, failing nothing; each told fresh, cached or unknown', async t => {
  const db = openDb(t)
  const asked = stub(t, { 'org/dep': 503 })
  await keep(db, 'org/dep', ['GHSA-2345-6789-cfgh'], 30 * 24 * HOUR)
  const packages = [dep('org/dep'), dep(null, 'unnamed')]
  const work = behind()
  const known = await fetchKnownBundleAdvisories(packages, signal(), { db, behind: work })
  assert.deepEqual([known.status, known.body.map(row => [row.name, row.id, row.source]), known.repositories], [200, [['dep', 'GHSA-2345-6789-cfgh', 'repository']],
    { fresh: 0, cached: ['org/dep'], unknown: [] }])
  const lookups = () => asked.other.filter(url => url.endsWith('/1.0.0'))
  assert.deepEqual(lookups(), [], 'no package\'s repository looked up')
  await work.settled()
  assert.deepEqual(asked.github, ['org/dep'], 'the stale one asked behind')
  const rechecked = await fetchKnownBundleAdvisories(packages, signal(), { recheck: true, db, behind: work })
  assert.deepEqual([rechecked.status, rechecked.body.map(row => row.id), rechecked.repositories], [200, ['GHSA-2345-6789-cfgh'], { fresh: 0, cached: ['org/dep'], unknown: [] }],
    'GitHub failing: as last known')
  assert.deepEqual(lookups(), ['https://registry.npmjs.org/unnamed/1.0.0'], 'the one naming none looked up')
  await work.settled()
})

test('a bundle\'s advisories with `wait` have its repositories\' listings not known fresh asked first and waited on, none looked up', async t => {
  const db = openDb(t)
  const asked = stub(t, { 'org/dep': [repoAdvisory('GHSA-3456-789c-fghj')] })
  await keep(db, 'org/dep', ['GHSA-2345-6789-cfgh'], 3 * HOUR)
  const packages = [dep('org/dep'), dep(null, 'unnamed')]
  const work = behind()
  const waited = await fetchKnownBundleAdvisories(packages, signal(), { wait: signal(), db, behind: work })
  assert.deepEqual([waited.status, waited.body.map(row => [row.name, row.id, row.source]), waited.repositories], [200, [['dep', 'GHSA-3456-789c-fghj', 'repository']],
    { fresh: 1, cached: [], unknown: [] }])
  assert.deepEqual(asked.github, ['org/dep'])
  assert.deepEqual(asked.other.filter(url => url.endsWith('/1.0.0')), [], 'no package\'s repository looked up')
  await work.settled()
})

test('what packages\' repositories publish is told as known, upstream asked only of those a listing names; with `wait`, those not fresh asked first', async t => {
  const db = openDb(t)
  const gate = Promise.withResolvers()
  const asked = stub(t, { 'org/dep': [repoAdvisory('GHSA-3456-789c-fghj')], 'org/unseen': [repoAdvisory('GHSA-4567-89cf-ghjm', 'new')] }, () => gate.promise)
  await keep(db, 'org/dep', ['GHSA-2345-6789-cfgh'], 3 * HOUR)
  await keep(db, 'org/quiet', [], 0)
  const packages = [dep('org/dep'), dep('org/quiet', 'quiet'), dep('org/unseen', 'new')]
  const work = behind()
  const known = await fetchKnownRepositoryAdvisories(packages, signal(), { db, github, behind: work })
  assert.deepEqual([known.advisories.map(row => [row.name, row.id, row.source]), known.again], [[['dep', 'GHSA-2345-6789-cfgh', 'repository']], true])
  assert.deepEqual(asked.registry, [['dep']], 'npm\'s registry asked of the one a listing names alone, its own advisories left out')
  assert.deepEqual(asked.github, [], 'GitHub not waited on')
  gate.resolve()
  await work.settled()
  assert.deepEqual(asked.github.toSorted(), ['org/dep', 'org/unseen'], 'the old and the unknown listing asked behind')
  const waited = await fetchKnownRepositoryAdvisories(packages, signal(), { db, github, behind: work, wait: signal() })
  assert.deepEqual([waited.advisories.map(row => [row.name, row.id]), waited.again], [[['dep', 'GHSA-3456-789c-fghj'], ['new', 'GHSA-4567-89cf-ghjm']], false])
  assert.equal(asked.github.length, 2, 'fresh now: not asked again')
  await db.setUpstreamCacheEntry('github/advisories/org/dep', '{}', Date.now())
  const rechecked = await fetchKnownRepositoryAdvisories(packages.slice(0, 1), signal(), { db, github, behind: work, wait: signal() })
  assert.deepEqual([rechecked.advisories.map(row => row.id), rechecked.again, asked.github.length], [['GHSA-3456-789c-fghj'], false, 3], 'one not kept as upstream keeps it asked first, waited on')
  await work.settled()
})

test('what packages\' repositories publish, waited on till the wait is up, is told as last known of those GitHub hasn\'t given by then', async t => {
  const db = openDb(t)
  const gate = Promise.withResolvers()
  stub(t, { 'org/dep': [repoAdvisory('GHSA-3456-789c-fghj')] }, () => gate.promise)
  await keep(db, 'org/dep', ['GHSA-2345-6789-cfgh'], 3 * HOUR)
  const wait = new AbortController(), work = behind()
  setTimeout(() => { wait.abort() }, 20)
  const known = await fetchKnownRepositoryAdvisories([dep('org/dep')], signal(), { db, github, behind: work, wait: wait.signal })
  assert.deepEqual([known.advisories.map(row => row.id), known.again], [['GHSA-2345-6789-cfgh'], true])
  gate.resolve()
  await work.settled()
})

test('a name whose versions name different repositories has each version\'s repository\'s advisories', async t => {
  const db = openDb(t)
  stub(t, {})
  await keep(db, 'org/old', ['GHSA-2345-6789-cfgh'], 0)
  await keep(db, 'org/new', ['GHSA-3456-789c-fghj'], 0)
  const known = await fetchKnownRepositoryAdvisories([dep('org/old'), dep('org/new', 'dep', '1.5.0')], signal(), { db, github, behind: behind() })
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
  assert.deepEqual(told.packages.map(pkg => [pkg.name, pkg.versions, pkg.github.toLowerCase()]),
    [['moved', ['1.0.0'], 'org/old'], ['moved', ['2.0.0', '2.1.0'], 'org/new'], ['plain', ['1.0.0'], 'org/plain']])
  assert.equal(told.unknown, false)
  assert.equal((await versionsRepositories(store, [{ name: 'plain', versions: ['1.0.0', '9.9.9'] }])).unknown, true, 'one not kept')
  // Those of no document kept, as told otherwise.
  const unread = []
  const known = keys => { unread.push(keys); return Promise.resolve(new Map([['later@1.0.0', 'org/later'], ['later@2.0.0', null]])) }
  const later = [{ name: 'plain', versions: ['1.0.0'] }, { name: 'later', versions: ['1.0.0', '2.0.0'] }]
  assert.deepEqual(await versionsRepositories(store, later, known), { packages: [{ name: 'plain', versions: ['1.0.0'], github: 'org/plain' }, { name: 'later', versions: ['1.0.0'], github: 'org/later' }], unknown: false })
  assert.equal((await versionsRepositories(store, later, known)).unknown, false)
  assert.deepEqual(unread, [['later@1.0.0', 'later@2.0.0']], 'asked once, of those alone')
  assert.equal((await versionsRepositories(store, [{ name: 'later', versions: ['3.0.0'] }], known)).unknown, true)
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
