import './_polyfills.js'
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createHash, randomUUID } from 'node:crypto'
import { openSqliteManagedDb } from '../server-managed/db.ts'
import { createSession } from '../server-managed/session.ts'
import { managedReportConfirmedDefaultOffered, managedTeamAppMetadata, managedTeamAppRows } from '../common/managed/team-app.js'
import { confirmedCoverage, tabKey } from '../common/finding-filters.js'
import { config, harness, memoryStore, setup } from './_managed-mutation-safety.js'
import { checkReportOpenings } from './_managed-report-opening.js'

const { state } = await import('../client/state.ts')
const { defaultConfidenceFloor, defaultRevalidateFilter, shouldLockConfirmed } = await import('../ui/view/filters.js')
const { configureRevalidation } = await import('../ui/view/format.js')

const app = id => ({ id, severity: 'high', confidence: 9, file: 'app.js', revalidate: 'revalidation', isApp: true })
const source = (id, extra = {}) => ({ id, severity: 'high', confidence: 9, file: 'app.js', isApp: false, ...extra })
// A pass that confirmed one finding and never reached another the range shows:
// Confirmed would hide `U`, so the report opens on Confidence.
const uncovered = (prefix = '') => ({ findings: [[app(`${prefix}A`), source(`${prefix}S`, { revalidate: 'confirmed' })], source(`${prefix}U`)] })
// A pass that answered everything it shows: it opens on Confirmed already.
const covered = { findings: [[app('CA'), source('CS', { revalidate: 'confirmed' })]] }
// Enough confirmed rows to tune the opening floor to 7, and a finding the pass
// never reached at 6 beneath it: it opens on Confirmed, but a `severity` not
// LOW keeps it from being an App view (common/finding-filters.js canLockConfirmed).
const belowFloor = severity => ({ findings: [
  ...Array.from({ length: 26 }, (_, i) => [app(`B${i}`), source(`BS${i}`, { revalidate: 'confirmed' })]),
  source('BM', { severity, confidence: 6 }),
] })
const report = (id, data, confirmedDefault) => ({ id, filename: `${id}.json`, data, ...confirmedDefault ? { confirmedDefault: true } : {} })

test('the switch is offered only for a report with Confirmed findings that is no App view on its own, by the stricter rule', () => {
  assert.equal(managedReportConfirmedDefaultOffered('uncovered.json', structuredClone(uncovered())), true)
  assert.equal(managedReportConfirmedDefaultOffered('covered.json', structuredClone(covered)), false, 'it is an App view already')
  assert.equal(managedReportConfirmedDefaultOffered('medium.json', belowFloor('medium')), true,
    'it opens on Confirmed, but would hide a finding not LOW in the 6–10 band')
  assert.equal(managedReportConfirmedDefaultOffered('low.json', belowFloor('low')), false, 'a LOW one below the floor may stay hidden')
  assert.equal(managedReportConfirmedDefaultOffered('source.json', { findings: [source('X')] }), false, 'no pass, no Confirmed to open on')
  assert.equal(managedReportConfirmedDefaultOffered('import.json', { source: 'codex-security', findings: [{ id: 'I', severity: 'high', file: 'a.js' }] }), false,
    'another analyzer\'s unjudged findings')
  assert.equal(managedReportConfirmedDefaultOffered('conflict.json', { findings: [[app('A'), source('S', { revalidate: 'confirmed' })], [app('B'), source('S', { revalidate: 'partial' })], source('U')] }), false,
    'contradicting verdicts open with no App layer')
  assert.equal(managedReportConfirmedDefaultOffered('links.json', { source: 'links', findings: [], links: [['A', 'B']] }), false)
  assert.equal(managedReportConfirmedDefaultOffered('stamped.json', { findings: uncovered().findings.map(group => Array.isArray(group)
    ? group.map(f => ({ ...f, _opensAsApp: true })) : { ...group, _opensAsApp: true }) }), true, 'its content cannot switch itself')
})

test('a finding counts as covered where any copy of it is of a report that opens as an App view on its own', () => {
  const rows = (...flags) => flags.map(flag => [{ id: 'F', _opensAsApp: flag }])
  const keys = groups => [...confirmedCoverage(groups, g => g, () => '')].filter(key => key === tabKey(groups[0][0]))
  assert.deepEqual(keys(rows(true)), ['F'])
  assert.deepEqual(keys(rows(true, true)), ['F'])
  assert.deepEqual(keys(rows(false, true)), ['F'], 'another report carrying it adds nothing to it')
  assert.deepEqual(keys(rows(false)), [])
})

test('a team whose only uncovered findings are in switched reports is an App team', () => {
  assert.deepEqual(managedTeamAppMetadata([report('r', uncovered())]), { appMode: false })
  assert.deepEqual(managedTeamAppMetadata([report('r', uncovered(), true)]), { appMode: true, appFindings: 1 })
  assert.deepEqual([...managedTeamAppRows([report('r', uncovered(), true)])], ['A'], 'its App view shows what Confirmed does')
  assert.deepEqual(managedTeamAppMetadata([report('r', uncovered(), true), report('c', covered)]), { appMode: true, appFindings: 2 })
  assert.deepEqual(managedTeamAppMetadata([report('r', uncovered('1'), true), report('s', uncovered('2'), true)]), { appMode: true, appFindings: 2 })
  assert.deepEqual(managedTeamAppMetadata([report('r', uncovered('1'), true), report('s', uncovered('2'))]), { appMode: false },
    'another report\'s violations keep the team out')
  assert.deepEqual(managedTeamAppMetadata([report('r', uncovered(), true), report('s', { findings: [source('U')] })]), { appMode: true, appFindings: 1 },
    'the same finding in a report nobody switched adds nothing to it')
  assert.deepEqual(managedTeamAppMetadata([report('r', uncovered(), true), report('s', { findings: [source('U'), source('V')] })]), { appMode: false },
    'one it adds does')
  assert.deepEqual(managedTeamAppMetadata([report('m', belowFloor('medium'))]), { appMode: false })
  assert.deepEqual(managedTeamAppMetadata([report('m', belowFloor('medium'), true)]), { appMode: true, appFindings: 26 },
    'nor does one it opens on Confirmed without, once switched')
  assert.deepEqual(managedTeamAppMetadata([report('r', { findings: uncovered().findings.map(group => Array.isArray(group)
    ? group.map(f => ({ ...f, _opensAsApp: true })) : { ...group, _opensAsApp: true }) })]), { appMode: false },
  'a stamp a report wrote itself counts for nothing')
})

// An App row the pass wrote with no score takes the range off a set: its
// floor is 0 (common/finding-filters.js rangeApplies), so every row counts.
const unscored = { findings: [[{ ...app('PA'), confidence: undefined }, source('PS', { revalidate: 'confirmed' })]] }

test('a team of reports that each open as App views is an App team, whatever floor or range they give one another', () => {
  for (const data of [belowFloor('low'), unscored]) assert.deepEqual(managedTeamAppMetadata([report('x', structuredClone(data))]).appMode, true)
  assert.deepEqual(managedTeamAppMetadata([report('x', belowFloor('low')), report('p', unscored)]), { appMode: true, appFindings: 27 },
    'the LOW finding below its own floor stays hidden, though the range is off beside the other')
  // A holds what B does, without its pass: alone not App, adding nothing to B.
  const B = belowFloor('low')
  const A = { findings: B.findings.map(group => Array.isArray(group) ? group.filter(f => !f.isApp).map(f => source(f.id, { confidence: 8 })) : group) }
  assert.deepEqual(managedTeamAppMetadata([report('a', structuredClone(A))]).appMode, false)
  for (const others of [[], [report('p', unscored)]]) {
    assert.deepEqual(managedTeamAppMetadata([report('a', structuredClone(A)), report('b', structuredClone(B)), ...others]).appMode, true)
  }
  assert.deepEqual(managedTeamAppMetadata([report('a', { findings: [...structuredClone(A).findings, source('NEW')] }), report('b', B)]).appMode, false,
    'one finding A adds holds the team off')
})

test('a view opens a switched report on Confirmed, its outcome locked as the App view, and the same rows unswitched on Confidence', () => {
  state.showRevalidation = true
  state.upstreamOnly = false
  state.revalidationDetailed = false
  state.severityMode = 'corrected'
  configureRevalidation(true)
  const groups = flag => uncovered().findings.map(group => (Array.isArray(group) ? group : [group]).map(f => ({ ...f, _opensAsApp: flag })))
  for (const [flag, opens, locked] of [[false, '', false], [true, 'confirmed', true]]) {
    const rows = groups(flag)
    assert.equal(defaultRevalidateFilter(rows, defaultConfidenceFloor(rows)), opens)
    assert.equal(shouldLockConfirmed(rows), locked)
  }
})

// A team board as its view merges it (ui/view/group.js), each report's findings
// stamped as ingest.js stamps them, `_opensAsApp` as the server told it.
test('a team board of reports that each open as App views opens locked on Confirmed', async () => {
  const { getShownGroups, clearMergedGroups } = await import('../ui/view/group.js')
  const { isAppFinding } = await import('@preventive/report')
  const loaded = (id, data, opensAsApp) => {
    const entries = data.findings.map(entry => Array.isArray(entry) ? entry : [entry])
    const judged = entries.flat().some(f => f.revalidate && f.revalidate !== 'revalidation')
    return { fileName: `${id}.json`, _managedReportId: id, groups: entries.map(group => group.map(f => ({ ...f, _reportName: `${id}.json`,
      _managedReportId: id, _opensAsApp: opensAsApp, _source: null, isApp: f.isApp ?? isAppFinding(f, null), _sourcePass: judged }))) }
  }
  const opens = reports => {
    Object.assign(state, { showRevalidation: true, upstreamOnly: false, revalidationDetailed: false, severityMode: 'corrected', viewMode: 'kanban',
      shownTriage: null, triage: new Map(), workspaceMerges: [], currentWorkspace: 'managed-team:team', reports })
    configureRevalidation(true)
    clearMergedGroups()
    const groups = getShownGroups()
    return [defaultRevalidateFilter(groups, defaultConfidenceFloor(groups)), shouldLockConfirmed(groups)]
  }
  const B = belowFloor('low')
  const A = { findings: B.findings.map(group => Array.isArray(group) ? group.filter(f => !f.isApp).map(f => source(f.id, { confidence: 8 })) : group) }
  try {
    assert.deepEqual(opens([loaded('x', B, false), loaded('p', unscored, false)]), ['', false], 'told nothing, the range off beside the other holds it off')
    assert.deepEqual(opens([loaded('x', B, true), loaded('p', unscored, true)]), ['confirmed', true])
    assert.deepEqual(opens([loaded('a', A, false), loaded('b', B, true), loaded('p', unscored, true)]), ['confirmed', true], 'A adds nothing to B')
  } finally {
    Object.assign(state, { reports: [], currentWorkspace: null, viewMode: 'list' })
    clearMergedGroups()
  }
})

// Uploads, the reports page, the switch and a team reading it, over HTTP.
async function fixture(t) {
  const db = openSqliteManagedDb(':memory:')
  t.after(() => db.close())
  const reports = memoryStore(), send = harness(db, reports)
  const session = await setup(db)
  await db.createTeam('team', 'Team', 1)
  await db.setTeamRepo('team', 1, '')
  await db.setTeamMember('team', session.userId, { dependencies: true, security: true })
  const upload = async (name, data) => {
    const res = await send('/api/admin/reports', { session, body: Buffer.from(JSON.stringify({ repo: { github: 'org/repo1' }, ...data })),
      headers: { 'x-report-filename': `${name}.json`, 'content-type': 'application/json' } })
    assert.equal(res.status, 201, res.body)
    return JSON.parse(res.body).id
  }
  const get = async path => {
    const res = await send(path, { session, method: 'GET' })
    assert.equal(res.status, 200, res.body)
    return JSON.parse(res.body)
  }
  const listed = async () => Object.fromEntries((await get('/api/admin/reports')).reports.map(r => [r.filename.replace(/\.json$/u, ''), [r.confirmedOffered, r.confirmedDefault]]))
  const switchTo = (reportId, confirmedDefault, as = session) => send('/api/admin/reports/set-opening', { session: as, body: { reportId, confirmedDefault } })
  const team = async () => (await get('/api/teams')).teams.find(entry => entry.id === 'team')
  return { db, reports, send, session, upload, get, listed, switchTo, team }
}

test('managers switch a report that offers it; its team reads it switched, and opens as an App team', async t => {
  const h = await fixture(t)
  const switched = await h.upload('uncovered', uncovered())
  const plain = await h.upload('covered', covered)
  assert.deepEqual(await h.listed(), { uncovered: [true, false], covered: [false, false] }, 'read as each is uploaded')
  for (const id of [switched, plain]) await h.db.setReportVisible(id, true)
  const before = await h.team()
  assert.equal(before.app.appMode, false)

  const refused = await h.switchTo(plain, true)
  assert.equal(refused.status, 409)
  assert.equal(JSON.parse(refused.body).error, 'not-offered')
  assert.equal((await h.switchTo(switched, true)).status, 200)
  assert.deepEqual(await h.listed(), { uncovered: [true, true], covered: [false, false] })
  const after = await h.team()
  assert.notEqual(after.reports.find(r => r.id === switched).cacheKey, before.reports.find(r => r.id === switched).cacheKey,
    'the switch changes the report\'s catalog key, so views of it reload')
  assert.deepEqual(after.app, { appMode: true, appFindings: 2 })
  const workspace = await h.get('/api/teams/team/reports')
  assert.deepEqual(workspace.reports.map(r => [r.id, r.confirmedDefault, r.opensAsApp]).toSorted(), [[switched, true, true], [plain, undefined, true]].toSorted(),
    'each told whether it opens as an App view on its own, switched or not')
  const lite = await h.get('/api/teams/team/reports?lite=1')
  assert.equal(lite.folded, 'app', 'its board is sent the rows the App view shows')

  const history = await h.get('/api/admin/history')
  assert.ok(history.history.some(entry => entry.action === 'set a report to open on Confirmed' && entry.reportId === switched))
  assert.equal((await h.switchTo(switched, true)).status, 200)
  assert.equal((await h.get('/api/admin/history')).total, history.total, 'an unchanged switch adds no history')

  assert.equal((await h.switchTo(switched, false)).status, 200)
  assert.equal((await h.team()).app.appMode, false)
  assert.equal((await h.switchTo(plain, false)).status, 200, 'off is always allowed')
  assert.equal((await h.switchTo(switched, 'yes')).status, 400)
})

test('a report uploaded before the switch existed is read for it as the reports page lists it, or as it is switched', async t => {
  const h = await fixture(t)
  const legacy = async (name, data) => {
    const bytes = Buffer.from(JSON.stringify(data)), id = randomUUID()
    await h.reports.put(id, bytes)
    await h.db.insertReport({ id, filename: `${name}.json`, contentType: 'application/json', byteSize: bytes.length,
      sha256: createHash('sha256').update(bytes).digest('base64url'), uploadedBy: h.session.userId, repoId: 1, visible: false }, Date.now())
    return id
  }
  const listedLater = await legacy('listed', uncovered())
  const switchedFirst = await legacy('switched', uncovered('2'))
  const missing = await legacy('missing', covered)
  h.reports.blobs.delete(missing)
  assert.equal((await h.db.getReport(listedLater)).confirmedOffered, null)
  assert.equal((await h.switchTo(switchedFirst, true)).status, 200, 'read as it is switched')
  assert.deepEqual(await h.listed(), { listed: [true, false], switched: [true, true], missing: [null, false] }, 'one whose bytes are missing is read again later')
  assert.equal((await h.db.getReport(listedLater)).confirmedOffered, true, 'and kept')
  assert.equal((await h.switchTo(missing, true)).status, 503)
})

test('a manager cannot switch a report outside their access', async t => {
  const h = await fixture(t)
  const id = await h.upload('uncovered', uncovered())
  const other = await createSession(config, h.db, { githubUserId: 9, login: 'other', name: null, avatarUrl: null }, Date.now())
  await h.db.setUserRole(other.userId, 'manage')
  assert.equal((await h.switchTo(id, true, other)).status, 404)
  await h.db.setUserRole(other.userId, 'triage')
  assert.equal((await h.switchTo(id, true, other)).status, 403)
  assert.equal((await h.db.getReport(id)).confirmedDefault, false)
})

test('SQLite reads reports for their opening in one write and carries a switched report to its team and public link', async t => {
  const db = openSqliteManagedDb(':memory:')
  t.after(() => db.close())
  await checkReportOpenings(db)
})
