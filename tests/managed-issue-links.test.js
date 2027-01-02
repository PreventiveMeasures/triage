import assert from 'node:assert/strict'
import { test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { lookupIssueLinks } from '../server-managed/github-issue-links.ts'
import { visibleManagedIssues } from '../server-managed/managed-issues.ts'
import { config, harness, joinTeam, memoryStore, seedReport, setup } from './_managed-mutation-safety.js'
import { openDbFile } from './_managed-db-file.js'
import { checkManagedIssueFixes } from './_managed-issue-fixes.js'
import { userTokens } from './_managed-repository.js'
import { sidOf } from './_managed-reviewers.js'
import { openDb } from './_managed-server.js'

const issueAt = number => `https://github.com/org/repo1/issues/${number}`
const issueUrl = issueAt(1)
const pullUrl = number => `https://github.com/org/repo1/pull/${number}`
const repository = { databaseId: 1, nameWithOwner: 'org/repo1' }
const pull = (number, extra = {}) => ({ number, title: `PR ${number}`, body: 'Details', state: 'OPEN', isDraft: false,
  createdAt: `2026-09-${String(number).padStart(2, '0')}T00:00:00Z`, repository, ...extra })
const issue = (nodes, extra = {}) => ({ number: 1, title: 'Issue', body: 'Description', state: 'OPEN', stateReason: null,
  closedByPullRequestsReferences: { nodes, pageInfo: { hasNextPage: false, endCursor: null } }, ...extra })
// An issue's linked pull requests, of which there are more, from `endCursor`.
const pageOf = (nodes, endCursor) => ({ closedByPullRequestsReferences: { nodes, pageInfo: { hasNextPage: true, endCursor } } })
const none = { autoFix: null, duplicateOf: null }
const response = (...items) => Response.json({ data: Object.fromEntries(items.map((item, i) => [`r${i}`, { ...repository, item }])) })

// Answers each aliased read from `items`, by `owner/name#number`, recording
// each request's reads, as `owner/name#number` (`+` where read linked);
// `told` is what else it says of their repository.
function github(items, requests = [], told = {}) {
  return (url, init) => {
    const reads = JSON.parse(init.body).query.split('\n').map(line => {
      const [, alias, owner, name, number] = /(r\d+): repository\(owner: "([^"]+)", name: "([^"]+)"\) \{ databaseId nameWithOwner visibility item: (?:issue|pullRequest)\(number: (\d+)\)/u.exec(line)
      return { alias, key: `${owner}/${name}#${number}`, linked: line.includes('duplicateOf {') }
    })
    requests.push(reads.map(read => read.key + (read.linked ? '+' : '')))
    return Response.json({ data: Object.fromEntries(reads.map(read => [read.alias, items[read.key] ? { ...repository, ...told, item: items[read.key] } : null])) })
  }
}

// A team of the session's, and an issue created of its finding: `lookup` reads `urls`
// as `fetchImpl` answers, `apply` keeps what that read, `track` keeps `next` of the
// issue, and `saved` is the issue as it is kept.
async function fixture(t) {
  const db = openDb(t), session = await setup(db), sessionId = sidOf(session)
  await db.setUserTokens(session.userId, { ...userTokens, accessToken: 'viewer-token' })
  await joinTeam(db, session)
  await db.claimManagedIssue({ findingId: 'shared-finding', repoId: 1, repository: 'org/repo1', requestId: 'r', createdBy: session.userId, createdAt: 1 })
  await db.finishManagedIssue('shared-finding', 'r', issueUrl)
  const snapshot = await db.getTeamReportAccessSnapshot(sessionId, Date.now(), 'team')
  const saved = () => db.getManagedIssue('shared-finding')
  const lookup = async (fetchImpl, urls = [issueUrl], access = snapshot) => lookupIssueLinks(config, db, access, urls, await db.listManagedIssues(['shared-finding']), fetchImpl)
  const apply = async updates => assert.equal(await db.applyManagedIssueFixes(sessionId, snapshot, updates), true)
  const track = next => db.setManagedIssueTracking('shared-finding', issueUrl, none, { ...none, ...next }, 1)
  return { db, session, sessionId, snapshot, saved, lookup, apply, track }
}

// The same, the finding in a report the team reads: what the session is answered under
// /api/teams/, parsed, and the team's fixes read again, as GitHub answers.
async function workspace(t) {
  const f = await fixture(t), store = memoryStore()
  const reportId = await seedReport(f.db, store, f.session.userId)
  await f.db.setReportVisible(reportId, true)
  const send = harness(f.db, store)
  const get = async path => {
    const { status, body } = await send(`/api/teams/${path}`, { session: f.session, method: 'GET' })
    return { status, body: JSON.parse(body) }
  }
  const answer = async path => {
    const { status, body } = await get(path)
    assert.equal(status, 200)
    return body
  }
  return { ...f, reportId, get, annotations: () => answer('team/annotations'), refresh: () => answer('team/fixes') }
}

test('SQLite automatic issue fixes are separate, conditional, scoped and revisioned', async t => {
  await checkManagedIssueFixes(openDb(t))
})

test('one GraphQL request fetches issue status, latest eligible linked PR and manual Fix metadata', async t => {
  const f = await fixture(t)
  const calls = []
  const result = await f.lookup((url, init) => {
    calls.push(url)
    assert.equal(url, 'https://api.github.com/graphql')
    assert.equal(init.method, 'POST'); assert.equal(init.redirect, 'error')
    assert.equal(init.headers.authorization, 'Bearer viewer-token')
    assert.ok(init.signal instanceof AbortSignal)
    const { query } = JSON.parse(init.body)
    assert.match(query, /closedByPullRequestsReferences\(first: 100, includeClosedPrs: true/u)
    assert.match(query, /pullRequest\(number: 2\)/u)
    return response(issue([pull(5), pull(8, { state: 'CLOSED' }), pull(7, { isDraft: true }), pull(4, { state: 'MERGED' })], { state: 'CLOSED', stateReason: 'COMPLETED' }), pull(2, { state: 'CLOSED' }))
  }, [issueUrl, pullUrl(2), pullUrl(2) + '/files'])
  assert.equal(calls.length, 1)
  assert.deepEqual(result.fixes.map(fix => [fix.url, fix.status, fix.stateReason]), [
    [issueUrl, 'closed', 'completed'], [pullUrl(2), 'closed', null], [pullUrl(2) + '/files', 'closed', null], [pullUrl(7), 'draft', null],
  ])
  assert.deepEqual(result.updates[0].next, { autoFix: pullUrl(7), duplicateOf: null })
  assert.equal((await f.saved()).autoFixUrl, null, 'lookup itself has no unscoped writes')
  assert.deepEqual(await f.db.listGithubMetadata(['1:issue:1', '1:pull:7']), [], 'nothing is kept of a repository whose visibility GitHub did not tell')
})

test('what a lookup reads is kept in the shared cache, a private repository recorded private first, newer than its record public', async t => {
  const f = await fixture(t)
  await f.db.setGithubRepositoryVisibility([{ repoId: 1, github: 'org/repo1', public: true, checkedAt: Date.now() - 1000 }])
  const before = Date.now()
  const read = (visibility, one, two) => f.lookup(github({ 'org/repo1#1': one, 'org/repo1#2': two }, [], { visibility }), [issueUrl, pullUrl(2)])
  await read('PRIVATE', issue([pull(5)], { state: 'CLOSED', stateReason: 'COMPLETED' }), pull(2, { state: 'MERGED' }))
  const [visibility] = await f.db.listGithubRepositoryVisibility([1])
  assert.equal(visibility.public, false, 'no older public grant serves what this viewer alone was shown')
  assert.ok(visibility.checkedAt >= before)
  const kept = async () => (await f.db.listGithubMetadata(['1:issue:1', '1:pull:2'])).map(entry => [entry.key, entry.title, entry.status, entry.stateReason]).toSorted()
  assert.deepEqual(await kept(), [['1:issue:1', 'Issue', 'closed', 'completed'], ['1:pull:2', 'PR 2', 'merged', null]])
  await read('PUBLIC', issue([pull(5)]), pull(2))
  assert.deepEqual(await kept(), [['1:issue:1', 'Issue', 'open', null], ['1:pull:2', 'PR 2', 'merged', null]], 'a public one\'s too, a merged one staying merged')
  assert.equal((await f.db.listGithubRepositoryVisibility([1]))[0].public, false, 'a public answer grants nothing by itself')
})

test('complete reads always follow the newest eligible PR, replace old automatic values and clear absent links', async t => {
  const f = await fixture(t)
  await f.db.setTriage('shared-finding', { fix: pullUrl(2) }, f.session.userId, 'admin', 1)
  const manual = await f.db.listTriage(['shared-finding'])
  for (const [nodes, next] of [[ [pull(3)], pullUrl(3) ], [ [pull(9, { state: 'MERGED' }), pull(10, { state: 'CLOSED' })], pullUrl(9) ], [ [pull(11, { state: 'CLOSED' })], null ], [ [], null ]]) {
    const result = await f.lookup(() => response(issue(nodes)))
    const previous = (await f.saved()).autoFixUrl
    assert.deepEqual(result.updates.map(update => update.next.autoFix), previous === next ? [] : [next], 'an unchanged Fix is not written')
    await f.apply(result.updates)
    assert.equal((await f.saved()).autoFixUrl, next)
    assert.deepEqual(await f.db.listTriage(['shared-finding']), manual)
  }
})

test('pagination considers every linked PR and issues extra requests only for unfinished connections', async t => {
  const f = await fixture(t)
  let calls = 0
  const result = await f.lookup((url, init) => {
    calls++
    if (calls === 1) return response(issue([], pageOf([pull(3)], 'cursor-1')), pull(2))
    assert.match(JSON.parse(init.body).query, /after: "cursor-1"/u)
    assert.doesNotMatch(JSON.parse(init.body).query, /pullRequest\(number: 2\)/u)
    return response(issue([pull(8, { state: 'MERGED' })]))
  }, [issueUrl, pullUrl(2)])
  assert.equal(calls, 2)
  assert.equal(result.updates[0].next.autoFix, pullUrl(8))
})

for (const [name, fetchImpl] of [
  ['network failure', () => { throw new Error('offline') }],
  ['HTTP failure', () => new Response(null, { status: 429 })],
  ['partial GraphQL error', () => Response.json({ data: { r0: { ...repository, item: issue([]) } }, errors: [{ message: 'incomplete' }] })],
  ['null response', () => Response.json(null)],
  ['missing connection', () => response(issue([], { closedByPullRequestsReferences: null }))],
  ['malformed PR', () => response(issue([pull(3, { state: 'UNKNOWN' })]))],
  ['repository ID mismatch', () => Response.json({ data: { r0: { ...repository, databaseId: 2, item: issue([]) } } })],
  ['foreign PR', () => response(issue([pull(3, { repository: { databaseId: 2, nameWithOwner: 'org/repo2' } })]))],
]) {
  test(`${name} preserves the old automatic Fix`, async t => {
    const f = await fixture(t)
    await f.track({ autoFix: pullUrl(2) })
    const result = await f.lookup(fetchImpl)
    assert.deepEqual(result.updates, [])
    assert.equal((await f.saved()).autoFixUrl, pullUrl(2))
  })
}

test('a failed later page never replaces a previous automatic Fix with an incomplete selection', async t => {
  const f = await fixture(t)
  let calls = 0
  const result = await f.lookup(() => ++calls === 1 ? response(issue([], pageOf([pull(3)], 'cursor'))) : new Response(null, { status: 500 }))
  assert.equal(result.fixes[0].url, issueUrl)
  assert.deepEqual(result.updates, [])
})

test('more than 200 saved links are handled in bounded batches without permanently dropping the remainder', async t => {
  const f = await fixture(t)
  let calls = 0
  const urls = Array.from({ length: 201 }, (_, i) => pullUrl(i + 1))
  const result = await f.lookup((url, init) => {
    calls++
    return response(...[...JSON.parse(init.body).query.matchAll(/pullRequest\(number: (\d+)\)/gu)].map(match => pull(Number(match[1]))))
  }, urls)
  assert.equal(calls, 2)
  assert.equal(result.fixes.length, 201)
})

test('unscoped or malformed links never access user credentials or GitHub', async t => {
  const f = await fixture(t)
  t.mock.method(f.db, 'getUserTokens', () => assert.fail('no credentials for unscoped links'))
  assert.deepEqual(await f.lookup(() => assert.fail('no upstream request'), ['https://github.com/org/repo2/issues/1', 'https://evil.test/1']), { fixes: [], updates: [] })
})

test('issue projections hide foreign repositories, automatic PRs outside the team, and public shares', async t => {
  const f = await fixture(t), saved = await f.db.listManagedIssues(['shared-finding'])
  assert.equal(visibleManagedIssues(saved, f.snapshot).length, 1)
  assert.deepEqual(visibleManagedIssues([{ ...saved[0], repoId: 2 }], f.snapshot), [])
  assert.equal(visibleManagedIssues([{ ...saved[0], autoFixUrl: 'https://github.com/org/repo2/pull/2' }], f.snapshot)[0].autoFixUrl, null)
  assert.deepEqual(visibleManagedIssues(saved, { ...f.snapshot, user: { ...f.snapshot.user, id: 'share:token' } }), [])
})

test('workspace refresh saves the derived Fix and exposes both links through scoped annotations', async t => {
  const f = await workspace(t), requests = []
  await f.db.setTriage('shared-finding', { fix: pullUrl(2) }, f.session.userId, 'admin', 1)
  t.mock.method(globalThis, 'fetch', github({ 'org/repo1#1': issue([pull(3)]), 'org/repo1#2': pull(2) }, requests))
  await f.refresh()
  assert.equal(requests.length, 1)
  const data = await f.annotations()
  assert.deepEqual(data.issues, { 'shared-finding': { url: issueUrl, autoFix: pullUrl(3), duplicateOf: null } })
  assert.equal(data.entries['shared-finding'].fix, pullUrl(2))
  assert.ok(data.reports[f.reportId].includes('shared-finding'))
})

test('scoped annotations keep a saved issue\'s Fix named by its repository\'s name before GitHub renamed it, as its fixes do', async t => {
  const f = await workspace(t)
  t.mock.method(globalThis, 'fetch', github({ 'org/repo1#1': issue([pull(3)]) }))
  await f.refresh()
  assert.equal((await f.saved()).autoFixUrl, pullUrl(3))
  assert.ok(await f.db.renameRepository({ repoId: 1, fullName: 'org/renamed', htmlUrl: 'https://github.com/org/renamed' }, 'org/repo1', true))
  assert.deepEqual((await f.annotations()).issues, { 'shared-finding': { url: issueUrl, autoFix: pullUrl(3), duplicateOf: null } })
})

test('a link naming a repository as GitHub named it before a rename is read under its name now, and kept as it', async t => {
  const f = await fixture(t)
  assert.ok(await f.db.renameRepository({ repoId: 1, fullName: 'org/renamed', htmlUrl: 'https://github.com/org/renamed' }, 'org/repo1', true))
  const requests = []
  const result = await f.lookup(github({ 'org/renamed#1': issue([]), 'org/renamed#2': pull(2, { state: 'MERGED' }) }, requests, { nameWithOwner: 'org/renamed', visibility: 'PRIVATE' }),
    [issueUrl, pullUrl(2)], await f.db.getTeamReportAccessSnapshot(f.sessionId, Date.now(), 'team'))
  assert.deepEqual(requests, [['org/renamed#1+', 'org/renamed#2']])
  assert.deepEqual(result.fixes.map(fix => [fix.url, fix.status]), [[issueUrl, 'open'], [pullUrl(2), 'merged']], 'told by the URLs it was asked for')
  assert.deepEqual((await f.db.listGithubMetadata(['1:issue:1', '1:pull:2'])).map(entry => [entry.key, entry.status]).toSorted(), [['1:issue:1', 'open'], ['1:pull:2', 'merged']])
})

test('the landing counts a team\'s saved issues and its Fix links as its fixes were last read, its saved issue\'s fixing pull request once that is read too', async t => {
  const f = await workspace(t)
  await f.db.setTriage('shared-finding', { triage: 'inprogress', fix: pullUrl(2) }, f.session.userId, 'admin', 1)
  t.mock.method(globalThis, 'fetch', github({ 'org/repo1#1': issue([pull(3)]), 'org/repo1#2': pull(2, { state: 'MERGED' }), 'org/repo1#3': pull(3) }, [], { visibility: 'PRIVATE' }))
  const progress = async () => (await f.get('progress')).body.teams.team
  assert.deepEqual(await progress(), { inprogress: 1, fixed: 0, issues: { open: 0, closed: 0 }, pulls: { open: 0, merged: 0 } }, 'none read yet')
  await f.refresh()
  assert.deepEqual(await progress(), { inprogress: 1, fixed: 0, issues: { open: 1, closed: 0 }, pulls: { open: 0, merged: 1 } })
  await f.refresh()
  assert.deepEqual(await progress(), { inprogress: 1, fixed: 0, issues: { open: 1, closed: 0 }, pulls: { open: 1, merged: 1 } })
})

test('a workspace refresh writes nothing for an unchanged derived Fix, so open feeds see no annotation change', async t => {
  const f = await workspace(t), items = { 'org/repo1#1': issue([pull(3)]), 'org/repo1#3': pull(3) }
  t.mock.method(globalThis, 'fetch', github(items))
  const writes = t.mock.method(f.db, 'applyManagedIssueFixes')
  const revision = async () => (await f.db.getFeedState(f.sessionId, Date.now())).annotations
  await f.refresh()
  const saved = await f.saved(), written = await revision()
  assert.equal(saved.autoFixUrl, pullUrl(3))
  assert.equal(writes.mock.callCount(), 1)
  await f.refresh()
  assert.equal(writes.mock.callCount(), 1, 'no write transaction')
  assert.deepEqual(await f.saved(), saved, 'not even the check time')
  assert.equal(await revision(), written)
  items['org/repo1#1'] = issue([pull(3), pull(4)])
  await f.refresh()
  assert.equal(writes.mock.callCount(), 2)
  assert.equal((await f.saved()).autoFixUrl, pullUrl(4))
  assert.ok(await revision() > written, 'a changed one still notifies feeds')
})

test('an older lookup never replaces a newer change to the derived Fix, even one back to the Fix it read', async t => {
  const f = await fixture(t)
  const reading = async nodes => (await f.lookup(() => response(issue(nodes)))).updates
  const stored = async () => (await f.saved()).autoFixUrl
  await f.apply(await reading([pull(3)]))
  // Lookups that start while another is waiting on GitHub, each a later check.
  const overlapping = async () => {
    const answer = Promise.withResolvers(), asked = Promise.withResolvers()
    const lookup = f.lookup(() => { asked.resolve(); return answer.promise })
    await asked.promise
    await delay(2)
    return { lookup, answer: nodes => answer.resolve(response(issue(nodes))) }
  }
  const older = await overlapping()
  await f.apply(await reading([pull(3), pull(5)]))
  await f.apply(await reading([pull(3), pull(5, { state: 'CLOSED' })]))
  assert.equal(await stored(), pullUrl(3), 'changed to 5 and back')
  older.answer([pull(3), pull(4)])
  const { updates } = await older.lookup
  assert.deepEqual(updates.map(update => [update.previous.autoFix, update.next.autoFix]), [[pullUrl(3), pullUrl(4)]])
  await f.apply(updates)
  assert.equal(await stored(), pullUrl(3), 'the change back was checked later')

  // An older lookup that differs can land after a newer unchanged one, which
  // wrote nothing, as it can land before one, which then finds the Fix it read
  // gone. Either way the next lookup, finding the stored Fix differs, writes.
  const slower = await overlapping()
  assert.deepEqual(await reading([pull(3)]), [])
  slower.answer([pull(3), pull(6)])
  await f.apply((await slower.lookup).updates)
  assert.equal(await stored(), pullUrl(6))
  await f.apply(await reading([pull(3)]))
  assert.equal(await stored(), pullUrl(3))
})

test('SQLite upgrades saved issues without replacing their references and retains automatic fixes after restart', async t => {
  const { db: original, reopen } = await openDbFile(t)
  await original.claimManagedIssue({ findingId: 'f', repoId: 1, repository: 'org/repo1', requestId: 'request', createdBy: null, createdAt: 1 })
  await original.finishManagedIssue('f', 'request', issueUrl)
  const upgraded = await reopen(legacy => legacy.exec('ALTER TABLE managed_finding_issue DROP COLUMN auto_fix_url; ALTER TABLE managed_finding_issue DROP COLUMN auto_fix_checked_at; ALTER TABLE managed_finding_issue DROP COLUMN duplicate_of_url;'))
  const saved = await upgraded.getManagedIssue('f')
  assert.deepEqual([saved.issueUrl, saved.autoFixUrl, saved.duplicateOfUrl], [issueUrl, null, null])
  await upgraded.setManagedIssueTracking('f', issueUrl, none, { autoFix: pullUrl(2), duplicateOf: null }, 100)
  assert.equal((await (await reopen()).getManagedIssue('f')).autoFixUrl, pullUrl(2))
})

test('an error on one GraphQL alias does not block other issues and manual metadata', async t => {
  const f = await fixture(t)
  const result = await f.lookup(() => Response.json({ data: { r0: { ...repository, item: issue([]) }, r1: { ...repository, item: pull(2) } },
    errors: [{ path: ['r0', 'item', 'closedByPullRequestsReferences'], message: 'Unavailable' }] }), [issueUrl, pullUrl(2)])
  assert.deepEqual(result.updates, [], 'the errored connection cannot clear a saved automatic Fix')
  assert.deepEqual(result.fixes.map(fix => fix.url), [pullUrl(2)])
})

test('losing team access during GitHub lookup discards metadata and the derived write', async t => {
  const f = await workspace(t)
  t.mock.method(globalThis, 'fetch', async () => {
    await f.db.setTeamHidden('team', true, Date.now())
    return response(issue([pull(3)]))
  })
  assert.equal((await f.get('team/fixes')).status, 404)
  assert.equal((await f.saved()).autoFixUrl, null)
})

// Closed as a duplicate: the saved issue stays, and the one it duplicates is
// followed, as a redirect is, for its status and pull requests.
// Closed as a duplicate of `reference`, or of issue `reference` in repo1.
const duplicate = reference => ({ state: 'CLOSED', stateReason: 'DUPLICATE',
  duplicateOf: typeof reference === 'number' ? { number: reference, repository } : reference })

test('an issue closed as a duplicate tracks the one it duplicates, beside it, and that one is read first thereafter', async t => {
  const f = await fixture(t), requests = []
  const items = {
    'org/repo1#1': issue([pull(3)], duplicate({ number: 9, repository: { databaseId: 1, nameWithOwner: 'ORG/Repo1' } })),
    'org/repo1#9': issue([pull(5)], { number: 9, title: 'Original' }),
  }
  const result = await f.lookup(github(items, requests))
  assert.deepEqual(requests, [['org/repo1#1+'], ['org/repo1#9+']], 'the one it duplicates is read once it is known')
  assert.deepEqual(result.fixes.map(fix => [fix.url, fix.status, fix.stateReason]), [
    [issueUrl, 'closed', 'duplicate'], [issueAt(9), 'open', null], [pullUrl(5), 'open', null],
  ])
  assert.deepEqual(result.updates.map(update => update.next), [{ autoFix: pullUrl(5), duplicateOf: issueAt(9) }], 'named as the workspace names its repository')
  await f.apply(result.updates)
  const saved = await f.saved()
  assert.deepEqual([saved.issueUrl, saved.autoFixUrl, saved.duplicateOfUrl], [issueUrl, pullUrl(5), issueAt(9)], 'the saved issue is not replaced')

  // Kept, the duplicate is read with the saved issue, as a cached redirect is.
  requests.length = 0
  const again = await f.lookup(github(items, requests), [issueUrl, issueAt(9)])
  assert.deepEqual(requests, [['org/repo1#1+', 'org/repo1#9+']])
  assert.deepEqual(again.updates, [], 'unchanged, nothing is written')

  // The saved issue's own pull requests still count, the newest winning.
  items['org/repo1#1'] = issue([pull(3), pull(7)], duplicate(9))
  assert.deepEqual((await f.lookup(github(items))).updates.map(update => update.next), [{ autoFix: pullUrl(7), duplicateOf: issueAt(9) }])
})

for (const [name, reopened] of [['reopened', { state: 'OPEN', stateReason: 'REOPENED' }], ['closed as completed', { state: 'CLOSED', stateReason: 'COMPLETED' }]]) {
  test(`an issue ${name} drops the duplicate it was saved with`, async t => {
    const f = await fixture(t), requests = []
    await f.track({ duplicateOf: issueAt(9) })
    const items = { 'org/repo1#1': issue([], { ...duplicate(9), ...reopened }), 'org/repo1#9': issue([pull(5)], { number: 9 }) }
    const result = await f.lookup(github(items, requests), [issueUrl, issueAt(9)])
    assert.deepEqual(requests, [['org/repo1#1+', 'org/repo1#9+']])
    assert.deepEqual(result.updates.map(update => update.next), [none], 'nor takes its pull requests')
  })
}

test('a newest pull request outside the workspace keeps the saved Fix, and the duplicate is saved all the same', async t => {
  const f = await fixture(t)
  await f.track({ autoFix: pullUrl(2) })
  const foreign = pull(5, { repository: { databaseId: 2, nameWithOwner: 'org/repo2' } })
  const result = await f.lookup(github({ 'org/repo1#1': issue([pull(3)], duplicate(9)), 'org/repo1#9': issue([foreign], { number: 9 }) }))
  assert.deepEqual(result.updates.map(update => update.next), [{ autoFix: pullUrl(2), duplicateOf: issueAt(9) }])
  assert.equal(result.fixes.some(fix => fix.url.includes('/repo2/')), false, 'nor is the foreign pull request disclosed')
})

for (const [name, reference] of [
  ['outside the workspace repositories', { number: 4, repository: { databaseId: 2, nameWithOwner: 'org/repo2' } }],
  ['under a repository ID it does not have', { number: 4, repository: { databaseId: 7, nameWithOwner: 'org/repo1' } }],
]) {
  test(`a duplicate ${name} is neither followed nor saved`, async t => {
    const f = await fixture(t), requests = []
    const result = await f.lookup(github({ 'org/repo1#1': issue([], duplicate(reference)), 'org/repo2#4': issue([pull(5)], { number: 4 }) }, requests))
    assert.deepEqual(requests, [['org/repo1#1+']])
    assert.deepEqual(result.fixes.map(fix => fix.url), [issueUrl])
    assert.deepEqual(result.updates, [])
  })
}

test('duplicates are followed in turn to the last, as far as five, and a cycle ends', async t => {
  const f = await fixture(t), requests = []
  const chain = Object.fromEntries(Array.from({ length: 8 }, (_, i) => [`org/repo1#${i + 1}`, issue(i === 2 ? [pull(4)] : [], { number: i + 1, ...duplicate(i + 2) })]))
  const result = await f.lookup(github(chain, requests))
  assert.equal(requests.length, 6)
  assert.deepEqual(result.updates.map(update => update.next), [{ autoFix: pullUrl(4), duplicateOf: issueAt(6) }])

  const cycle = { 'org/repo1#1': issue([], duplicate(9)), 'org/repo1#9': issue([], { number: 9, ...duplicate(1) }) }
  requests.length = 0
  assert.deepEqual((await f.lookup(github(cycle, requests))).updates.map(update => update.next), [{ autoFix: null, duplicateOf: issueAt(9) }])
  assert.deepEqual(requests, [['org/repo1#1+'], ['org/repo1#9+']])
})

test('a duplicate whose read fails, or which GitHub refuses to name, keeps what was saved and the issue\'s status', async t => {
  const f = await fixture(t)
  const kept = { autoFix: pullUrl(2), duplicateOf: issueAt(9) }
  await f.track(kept)
  let calls = 0
  const failed = await f.lookup(() => ++calls === 1 ? response(issue([], duplicate(12))) : new Response(null, { status: 502 }))
  assert.equal(calls, 2)
  assert.deepEqual(failed.updates, [])
  const refused = await f.lookup(() => Response.json({ data: { r0: { ...repository, item: issue([], duplicate(null)) } },
    errors: [{ type: 'FORBIDDEN', path: ['r0', 'item', 'duplicateOf'], message: 'Resource not accessible' }] }))
  assert.deepEqual(refused.fixes.map(fix => [fix.url, fix.stateReason]), [[issueUrl, 'duplicate']])
  assert.deepEqual(refused.updates, [])
  const malformed = await f.lookup(() => response(issue([], duplicate({ number: 'twelve', repository }))))
  assert.deepEqual(malformed.updates, [])
  const saved = await f.saved()
  assert.deepEqual([saved.autoFixUrl, saved.duplicateOfUrl], [kept.autoFix, kept.duplicateOf])
})

test('a duplicate outside the team is hidden from its projections', async t => {
  const f = await fixture(t), saved = await f.db.listManagedIssues(['shared-finding'])
  assert.equal(visibleManagedIssues([{ ...saved[0], duplicateOfUrl: issueAt(9) }], f.snapshot)[0].duplicateOfUrl, issueAt(9))
  assert.equal(visibleManagedIssues([{ ...saved[0], duplicateOfUrl: 'https://github.com/org/repo2/issues/9' }], f.snapshot)[0].duplicateOfUrl, null)
  assert.equal(visibleManagedIssues([{ ...saved[0], duplicateOfUrl: pullUrl(9) }], f.snapshot)[0].duplicateOfUrl, null)
})

test('workspace refresh saves the duplicate, exposes it through annotations, and reads it with the issue next time', async t => {
  const f = await workspace(t), requests = []
  t.mock.method(globalThis, 'fetch', github({ 'org/repo1#1': issue([], duplicate(9)), 'org/repo1#9': issue([pull(5)], { number: 9 }) }, requests))
  assert.deepEqual((await f.refresh()).fixes.map(fix => [fix.url, fix.status]), [[issueUrl, 'closed'], [issueAt(9), 'open'], [pullUrl(5), 'open']])
  assert.deepEqual((await f.annotations()).issues, { 'shared-finding': { url: issueUrl, autoFix: pullUrl(5), duplicateOf: issueAt(9) } })
  requests.length = 0
  await f.refresh()
  assert.deepEqual(requests, [['org/repo1#1+', 'org/repo1#5', 'org/repo1#9+']])
})
