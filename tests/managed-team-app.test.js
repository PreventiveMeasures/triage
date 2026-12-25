import './_polyfills.js'
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { Readable, Writable } from 'node:stream'
import { reportEntries } from '@preventive/report'
import { openSqliteManagedDb } from '../server-managed/db.ts'
import { createSession } from '../server-managed/session.ts'
import { hashToken } from '../server-managed/crypto.ts'
import { createManagedRequestHandler } from '../server-managed/http.ts'
import { loadTeamReports } from '../server-managed/team-reports.ts'
import { managedTeamView } from '../common/managed/team-app.js'

const app = id => ({ id, severity: 'high', confidence: 9, file: 'app.js', revalidate: 'revalidation', isApp: true })
const source = id => ({ id, severity: 'high', confidence: 9, file: 'app.js', isApp: false })
const report = (id, ...findings) => ({ id, filename: `${id}.json`, data: { findings } })

// A team's App classification, without what one not App counts beside it.
const teamApp = workspace => {
  const told = managedTeamView(workspace).app
  return told.appMode ? told : { appMode: false }
}

test('managed teams use workspace App coverage, conflicting verdicts and linked finding counts', () => {
  const reports = [report('source', source('S')), report('app', [app('A'), { ...source('S'), revalidate: 'confirmed' }], app('B'))]
  assert.deepEqual(teamApp(reports), { appMode: true, appFindings: 2 })
  const links = { id: 'links', filename: 'links.json', data: { source: 'links', links: [['A', 'B']] } }
  assert.deepEqual(teamApp([...reports, links]), { appMode: true, appFindings: 1 })
  const globalLinks = [...reports]
  Object.defineProperty(globalLinks, 'links', { value: [['A', 'B']] })
  assert.deepEqual(teamApp(globalLinks), { appMode: true, appFindings: 1 }, 'global links count just like local link reports')
  assert.deepEqual(teamApp([...reports, report('uncovered', source('U'))]), { appMode: false })
  assert.deepEqual(teamApp([...reports, report('conflict', [app('A'), { ...source('S'), revalidate: 'partial' }])]), { appMode: false })
  assert.deepEqual(teamApp([]), { appMode: false })
  assert.deepEqual(teamApp([report('source', source('S'))]), { appMode: false })
})

for (const format of ['JSON', 'Markdown']) {
  test(`server backfills IDs before App coverage and counts are computed for ID-less ${format} reports`, async () => {
    const bodies = [
      JSON.stringify({ findings: [app('confirmed-app')] }),
      format === 'JSON' ? JSON.stringify({ findings: [{ ...app(undefined), description: 'App A' }, { ...app(undefined), description: 'App B' }] })
        : '# App A\n\n---\n**Severity:** high\n\n# App B\n\n---\n**Severity:** high\n',
      JSON.stringify({ findings: [{ ...source(undefined), description: 'Uncovered finding' }] }),
    ]
    const reports = bodies.map((body, i) => ({
      id: String(i), filename: i === 1 && format === 'Markdown' ? 'app.md' : `${i}.json`,
      byteSize: Buffer.byteLength(body), sha256: 'immutable', repo: { github: null, directory: '' },
      permissions: { security: true, dependencies: true },
    }))
    const loaded = await loadTeamReports({}, { get: id => Promise.resolve(Buffer.from(bodies[Number(id)])) }, {
      user: { id: 'user', role: 'view' }, teamId: 'team', repositories: [], reports,
    })
    const findings = loaded.flatMap(r => reportEntries(r.data).flat())
    assert.equal(findings.length, 4)
    assert.ok(findings.every(f => typeof f.id === 'string' && f.id.length > 0))
    assert.equal(new Set(findings.map(f => f.id)).size, 4, 'unrelated ID-less findings must remain distinct')
    assert.deepEqual(teamApp(loaded.slice(0, 2)), { appMode: true, appFindings: 3 })
    assert.deepEqual(teamApp(loaded), { appMode: false }, 'App findings must not cover unrelated source rows')
  })
}

test('a team whose security restriction leaves only other analyzers\' findings stays an App team', async () => {
  const bodies = [
    { type: 'security', findings: [[app('pass'), { ...source('code'), revalidate: 'confirmed' }]] },
    { source: 'codex-security', findings: [{ id: 'import', severity: 'bug', title: 'Imported bug', file: 'app.js' }] },
  ]
  const classify = async security => {
    const reports = bodies.map((body, i) => ({ id: String(i), filename: `${i}.json`, byteSize: JSON.stringify(body).length, sha256: `restricted-${i}`,
      repo: { github: null, directory: '' }, permissions: { dependencies: true, security } }))
    const loaded = await loadTeamReports({}, { get: id => Promise.resolve(Buffer.from(JSON.stringify(bodies[Number(id)]))) }, {
      user: { id: 'user', role: 'view' }, teamId: `restricted-${security}`, repositories: [], reports,
    })
    return { app: teamApp(loaded), ids: loaded.flatMap(r => reportEntries(r.data).flat().map(f => f.id)) }
  }
  assert.deepEqual(await classify(true), { app: { appMode: true, appFindings: 2 }, ids: ['pass', 'code', 'import'] })
  assert.deepEqual(await classify(false), { app: { appMode: true, appFindings: 1 }, ids: ['import'] })
})

const config = { sessionCookieName: 'sid', cookieSecure: false, sessionTtlMs: 3_600_000, allowShare: true }

// Teams in one repository: `app` holds an App report, `mixed` adds a source
// report the App does not cover, `code` holds only a source report, `empty`
// publishes nothing.
async function fixture(t) {
  const db = openSqliteManagedDb(':memory:')
  t.after(() => db.close())
  const sessions = {}
  for (const [i, login] of ['admin', 'reader', 'peer'].entries()) {
    sessions[login] = await createSession(config, db, { githubUserId: i + 1, login, name: null, avatarUrl: null }, Date.now())
    await db.setUserRole(sessions[login].userId, login === 'admin' ? 'admin' : 'view')
  }
  await db.selectRepo({ repoId: 1, fullName: 'org/repo', private: true, installationId: null, defaultBranch: 'main', htmlUrl: '', addedBy: sessions.admin.userId }, Date.now())
  const blobs = new Map(), reads = []
  const store = { failing: false, get(id) {
    reads.push(id)
    return Promise.resolve(store.failing ? null : blobs.get(id) ?? null)
  } }
  async function seed(id, directory, body, visible = true, bundleId = null) {
    const bytes = Buffer.from(JSON.stringify(body))
    blobs.set(id, bytes)
    await db.insertReport({ id, filename: `${id}.json`, analyzer: null, contentType: 'application/json', repoId: 1, repoDirectory: directory, visible,
      byteSize: bytes.length, sha256: bytes.toString('base64'), uploadedBy: sessions.admin.userId, bundleId, bundleIntegrity: bundleId }, Date.now())
  }
  for (const team of ['app', 'mixed', 'code', 'empty']) {
    await db.createTeam(team, team, Date.now())
    await db.setTeamRepo(team, 1, team)
    for (const login of ['reader', 'peer']) await db.setTeamMember(team, sessions[login].userId, { dependencies: true, security: true })
  }
  await seed('app-report', 'app', { findings: [app('A'), app('B')] })
  await seed('mixed-app', 'mixed', { findings: [app('C')] })
  await seed('mixed-source', 'mixed', { findings: [source('S')] })
  await seed('code-source', 'code', { findings: [source('T')] })
  // An instance serving over `managed`, what it keeps in memory its own.
  function serve(managed) {
    const handler = createManagedRequestHandler({ config, db: managed, reportStore: store, originGate: { isOriginAllowed: () => true },
      isShuttingDown: () => false, track() {} })
    async function request(path, { login = 'reader', headers = {} } = {}) {
      const req = Readable.from([])
      Object.assign(req, { url: path, method: 'GET', headers: { cookie: sessions[login]?.setCookie.split(';', 1)[0], ...headers } })
      const chunks = []
      const res = new Writable({ write(chunk, _encoding, callback) { chunks.push(chunk); callback() } })
      res.writeHead = (status, values) => { res.status = status; res.headers = values }
      await handler(req, res)
      return { status: res.status, body: JSON.parse(Buffer.concat(chunks).toString()) }
    }
    const catalog = async (login) => {
      const response = await request('/api/teams', { login })
      assert.equal(response.status, 200)
      return { revision: response.body.revision, apps: Object.fromEntries(response.body.teams.map(team => [team.id, team.app])) }
    }
    return { request, catalog }
  }
  // Another instance over the same database, or over `managed` reading it.
  const instance = (managed = new Proxy(db, {})) => serve(managed)
  return { db, sessions, store, reads, seed, instance, ...serve(db) }
}

test('the team catalog says which teams open as App teams before any team is opened', async t => {
  const h = await fixture(t)
  const { apps } = await h.catalog('reader')
  assert.deepEqual(apps, { app: { appMode: true, appFindings: 2 }, mixed: { appMode: false, appReports: 1, findings: 2 },
    code: { appMode: false, appReports: 0, findings: 1 }, empty: { appMode: false } }, 'a non-App team counts its findings and its reports open as App alone')
  assert.deepEqual(h.reads.toSorted(), ['app-report', 'code-source', 'mixed-app', 'mixed-source'], 'only published team reports are read')
  h.reads.length = 0
  assert.deepEqual((await h.catalog('reader')).apps, apps)
  assert.deepEqual((await h.catalog('peer')).apps, apps, 'the same access shares one classification')
  assert.deepEqual(h.reads, [], 'an unchanged catalog reuses its classification')
})

test('another instance answers a team\'s classification as stored, reading no report; a reader allowed otherwise is classified apart', async t => {
  const h = await fixture(t)
  const { apps } = await h.catalog('reader')
  h.reads.length = 0
  const other = h.instance()
  assert.deepEqual((await other.catalog('reader')).apps, apps)
  assert.deepEqual((await other.catalog('peer')).apps, apps, 'the same access shares one stored classification')
  assert.deepEqual(h.reads, [], 'kept in the database, read of it')
  await h.db.setTeamMember('app', h.sessions.reader.userId, { dependencies: true, security: false })
  await other.catalog('reader')
  assert.deepEqual(h.reads, ['app-report'], 'other permissions are another workspace')
  h.reads.length = 0
  await h.db.setUserRole(h.sessions.peer.userId, 'triage')
  await other.catalog('peer')
  assert.deepEqual(h.reads.toSorted(), ['app-report', 'code-source', 'mixed-app', 'mixed-source'], 'and another role')
  h.reads.length = 0
  await h.instance().catalog('reader')
  assert.deepEqual(h.reads, [], 'each stored for every instance')
})

test('a classification read across a change of access is kept for neither catalog', async t => {
  const h = await fixture(t)
  await h.seed('secret', 'app', { type: 'security', findings: [{ id: 'secret', severity: 'high', file: 'src/secret.js' }] })
  const grant = security => h.db.setTeamMember('app', h.sessions.reader.userId, { dependencies: true, security })
  // The reader loses security findings after their catalog is read, before
  // the team's workspace is.
  let racing = true
  const racer = h.instance(new Proxy(h.db, { get(db, name, receiver) {
    if (name !== 'getTeamReportAccessSnapshot') return Reflect.get(db, name, receiver)
    return async (...args) => {
      if (racing && args[2] === 'app') { racing = false; await grant(false) }
      return db.getTeamReportAccessSnapshot(...args)
    }
  } }))
  const listed = async server => (await server.request('/api/teams')).body.teams.find(team => team.id === 'app').reports.map(entry => entry.id).toSorted()
  assert.deepEqual(await listed(racer), ['app-report'], 'answered as the catalog it reloads')
  await grant(true)
  assert.deepEqual(await listed(h.instance()), ['app-report', 'secret'], 'what the change read is not kept for the access before it')
})

test('catalog changes reclassify teams under a new revision', async t => {
  const h = await fixture(t)
  const first = await h.catalog('reader')
  // Drafts are not part of the team's published workspace.
  await h.seed('draft', 'app', { findings: [source('D')] }, false)
  const drafted = await h.catalog('reader')
  assert.deepEqual(drafted.apps.app, { appMode: true, appFindings: 2 })
  await h.db.setReportVisible('draft', true)
  const published = await h.catalog('reader')
  assert.notEqual(published.revision, first.revision)
  assert.deepEqual(published.apps.app, { appMode: false, appReports: 1, findings: 3 }, 'an uncovered source report takes the team out of App mode')
  await h.db.setReportVisible('draft', false)
  assert.deepEqual((await h.catalog('reader')).apps.app, { appMode: true, appFindings: 2 })
  await h.seed('links', 'app', { source: 'links', findings: [], links: [['A', 'B']] })
  assert.deepEqual((await h.catalog('reader')).apps.app, { appMode: true, appFindings: 1 }, 'linked findings count once')
  await h.db.setReportVisible('mixed-source', false)
  assert.deepEqual((await h.catalog('reader')).apps.mixed, { appMode: true, appFindings: 1 })
})

test('restricted readers do not see reports their permissions leave empty; unrestricted readers keep empty reports', async t => {
  const h = await fixture(t)
  await h.seed('secret', 'app', { type: 'security', findings: [{ id: 'secret', severity: 'high', file: 'src/secret.js' }] })
  await h.seed('blank', 'app', { findings: [] })
  await h.seed('dependency', 'app', { findings: [{ id: 'dependency', severity: 'high', file: 'node_modules/third/index.js' }] })
  await h.seed('secret-links', 'app', { source: 'links', findings: [], links: [['secret', 'A']] })
  const listed = async login => {
    const response = await h.request('/api/teams', { login })
    return response.body.teams.find(team => team.id === 'app').reports.map(entry => entry.id).toSorted()
  }
  const all = ['app-report', 'blank', 'dependency', 'secret', 'secret-links']
  assert.deepEqual(await listed('reader'), all, 'with both permissions every report stays, empty or not')
  await h.db.setTeamMember('app', h.sessions.reader.userId, { dependencies: true, security: false })
  assert.deepEqual(await listed('reader'), ['app-report', 'dependency'])
  await h.db.setTeamMember('app', h.sessions.reader.userId, { dependencies: false, security: true })
  assert.deepEqual(await listed('reader'), ['app-report', 'secret', 'secret-links'])
  assert.deepEqual(await listed('peer'), all, 'another reader\'s grants are their own')
  const adminSession = hashToken(h.sessions.admin.setCookie.split(';', 1)[0].split('=')[1]), token = 'B'.repeat(43)
  assert.equal(await h.db.createWorkspaceShare(adminSession, Date.now(), 'app', hashToken(token), { dependencies: true, security: false }), true)
  const shared = await h.request('/api/teams/app/shared', { login: null, headers: { 'x-deepview-share': token } })
  assert.deepEqual(shared.body.team.reports.map(entry => entry.id).toSorted(), ['app-report', 'dependency'], 'a restricted public link lists the same')
})

test('the team catalog names each published report\'s own type, as stored for every instance', async t => {
  const h = await fixture(t)
  const minimist = { ecosystem: 'npm', name: 'minimist', source: 'osv', id: 'GHSA-xvch-5gv4-984h' }
  await h.seed('advised', 'app', { source: 'deepview', type: 'dependencies', findings: [],
    dependencies: [{ advisory: minimist, reachable: false, triggerable: false, significant: false, verdict: 'Nothing imports it.' }] })
  await h.seed('reached', 'app', { source: 'deepview', type: 'dependencies', findings: [{ id: 'reached', severity: 'high', file: 'node_modules/minimist/index.js', advisory: minimist }] })
  const listed = async server => (await server.request('/api/teams')).body.teams.find(team => team.id === 'app').reports
    .map(entry => [entry.id, entry.type, entry.findings]).toSorted(([a], [b]) => a.localeCompare(b))
  const expected = [['advised', 'dependencies', 0], ['app-report', undefined, 2], ['reached', 'dependencies', 1]]
  assert.deepEqual(await listed(h), expected, 'a dependencies report with no findings stays in the catalog, its rows Risk\'s')
  h.reads.length = 0
  assert.deepEqual(await listed(h.instance()), expected)
  assert.deepEqual(h.reads, [], 'read of the stored summary')
})

test('unavailable reports leave a team unclassified until a later catalog read succeeds', async t => {
  const h = await fixture(t)
  t.mock.method(console, 'warn', () => {})
  h.store.failing = true
  assert.deepEqual((await h.catalog('reader')).apps, { app: null, mixed: null, code: null, empty: { appMode: false } })
  h.store.failing = false
  assert.deepEqual((await h.catalog('reader')).apps.app, { appMode: true, appFindings: 2 })
})

test('public links carry their workspace classification', async t => {
  const h = await fixture(t)
  const adminSession = hashToken(h.sessions.admin.setCookie.split(';', 1)[0].split('=')[1]), token = 'A'.repeat(43)
  assert.equal(await h.db.createWorkspaceShare(adminSession, Date.now(), 'app', hashToken(token), { dependencies: true, security: true }), true)
  const shared = await h.request('/api/teams/app/shared', { login: null, headers: { 'x-deepview-share': token } })
  assert.equal(shared.status, 200)
  assert.deepEqual(shared.body.team.app, { appMode: true, appFindings: 2 })
})

test('the client keeps only well-formed App classifications from the catalog', async t => {
  const { probeTeams } = await import('../client/managed/session.js')
  const sent = [{ appMode: true, appFindings: 3 }, { appMode: false, appFindings: 9 }, { appMode: false, appReports: 0, findings: 4 }, { appMode: false, appReports: 2 },
    { appMode: false, appReports: -1, findings: -4 }, { appMode: false, appReports: 0.5, findings: '4' },
    { appMode: true }, { appMode: true, appFindings: -1 }, { appMode: true, appFindings: 1.5 }, { appMode: 'true', appFindings: 1 }, null, undefined]
  t.mock.method(globalThis, 'fetch', () => Promise.resolve(Response.json({
    teams: sent.map((value, i) => ({ id: `team-${i}`, name: `Team ${i}`, reports: [], bundles: [], app: value })),
  })))
  const kept = (await probeTeams()).map(team => team.app)
  assert.deepEqual(kept.slice(0, 6), [{ appMode: true, appFindings: 3 }, { appMode: false }, { appMode: false, appReports: 0, findings: 4 }, { appMode: false, appReports: 2 },
    { appMode: false }, { appMode: false }], 'malformed counts are dropped, leaving the team expanded')
  assert.ok(kept.slice(6).every(value => value === undefined), 'malformed or missing classifications leave the team expanded')
})

test('the client keeps a catalog report\'s type only where it is a string', async t => {
  const { probeTeams } = await import('../client/managed/session.js')
  const sent = ['dependencies', 'security', 7, null, undefined]
  t.mock.method(globalThis, 'fetch', () => Promise.resolve(Response.json({
    teams: [{ id: 'team', name: 'Team', bundles: [], reports: sent.map((type, i) => ({ id: `report-${i}`, filename: `${i}.json`, findings: 0, type })) }],
  })))
  const [team] = await probeTeams()
  assert.deepEqual(team.reports.map(entry => entry.type), ['dependencies', 'security', undefined, undefined, undefined])
  assert.ok(team.reports.every(entry => entry.findings === 0))
})

test('the team catalog counts each published report\'s findings, and names its bundle where that is one of its team\'s', async t => {
  const h = await fixture(t)
  for (const [id, directory] of [['code-bundle', 'code'], ['app-bundle', 'app']]) {
    await h.db.insertBundle({ id, integrity: id, filename: `${id}.stasis`, kind: 'stasis', byteSize: 12, repoId: 1, repoDirectory: directory, uploadedBy: null }, Date.now())
  }
  await h.seed('code-linked', 'code', { findings: [source('U'), source('V'), source('W')] }, true, 'code-bundle')
  await h.seed('code-foreign', 'code', { findings: [] }, true, 'app-bundle')
  await h.seed('code-hidden', 'code', { findings: [source('X')] }, false)
  // An admin in the team, who sees its hidden reports too.
  await h.db.setTeamMember('code', h.sessions.admin.userId, { dependencies: true, security: true })
  const { status, body } = await h.request('/api/teams', { login: 'admin' })
  assert.equal(status, 200)
  const reports = Object.fromEntries(body.teams.flatMap(team => team.reports.map(entry => [entry.id, [entry.findings, entry.bundleId]])))
  assert.deepEqual(reports, {
    'code-source': [1, undefined], 'code-linked': [3, 'code-bundle'], 'code-foreign': [0, undefined], 'code-hidden': [undefined, undefined],
  }, "a bundle another team's names none; a report not published counts none")
  const { body: reader } = await h.request('/api/teams')
  assert.deepEqual(reader.teams.find(team => team.id === 'app').reports.map(entry => [entry.id, entry.findings]), [['app-report', 2]])
})
