// Findings on one advisory, in reports on one repository and directory, are
// linked as duplicates (common/advisory-links.js), on a team's board, a
// report opened alone and a batch of reports, as a links document's are.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { Readable } from 'node:stream'
import { advisoryIds, advisoryLinks } from '../common/advisory-links.js'
import { mergeLinkGroups } from '../server-managed/link-reports.ts'
import { openSqliteManagedDb } from '../server-managed/db.ts'
import { createSession } from '../server-managed/session.ts'
import { createManagedRequestHandler } from '../server-managed/http.ts'
import { readTeamResponse } from './_team-response.js'

const GHSA = 'GHSA-jf85-cpcp-j695'
// As @preventive/upstream reports an advisory, and as deepview's own did.
const upstream = (id, advisory = {}) => ({ id, file: 'node_modules/lodash/index.js',
  advisory: { ecosystem: 'npm', name: 'lodash', id: GHSA, ghsa: GHSA, url: `https://github.com/advisories/${GHSA}`, ...advisory } })
const deepview = (id, advisory = {}) => ({ id, file: 'node_modules/lodash/index.js',
  advisory: { ghsa: GHSA, url: `https://github.com/advisories/${GHSA}`, package: 'lodash', severity: 'critical', ...advisory } })
const app = { github: 'acme/app', directory: '' }

test('an advisory is known by its GHSA and its own id, a GHSA or CVE in any case', () => {
  assert.deepEqual(advisoryIds({ id: GHSA.toUpperCase(), ghsa: GHSA }), [GHSA])
  assert.deepEqual(advisoryIds({ id: 'cve-2019-10744', ghsa: ` ${GHSA} ` }), [GHSA, 'CVE-2019-10744'])
  assert.deepEqual(advisoryIds({ id: 'npm:1234' }), ['npm:1234'])
  assert.deepEqual(advisoryIds({ id: 'MAL-2024-1', ghsa: GHSA }), [GHSA, 'MAL-2024-1'])
  for (const advisory of [null, undefined, 'GHSA-x', { id: '', ghsa: 7 }, { id: '  ' }]) assert.deepEqual(advisoryIds(advisory), [], JSON.stringify(advisory))
})

test('findings on one advisory are linked across reports and shapes, by the report\'s repository and directory', () => {
  const links = advisoryLinks([
    { data: { findings: [upstream('a'), { id: 'plain', file: 'src/a.js' }] }, repo: app },
    // The same repository however named, its root however written, a finding's
    // own repository (a dependency's) aside.
    { data: { findings: [[deepview('b', { ghsa: GHSA.toUpperCase() }), { id: 'sibling' }]] }, repo: { github: 'https://github.com/Acme/App.git', directory: './' } },
    { data: { findings: [{ ...deepview('c'), repo: { github: 'lodash/lodash' } }] }, repo: app },
  ])
  assert.deepEqual(links, [['a', 'b', 'c']], 'deepview\'s own shape is of npm\'s packages')
  assert.deepEqual(advisoryLinks([{ data: { findings: [upstream('one'), upstream('again')] }, repo: app }]), [['one', 'again']], 'one report\'s duplicates too')
  assert.deepEqual(advisoryLinks([{ data: { findings: [upstream('web')] }, repo: { github: 'acme/app', directory: 'web/' } },
    { data: { groups: [[deepview('web-too')]] }, repo: { github: 'acme/app', directory: './web' } }]), [['web', 'web-too']])
})

test('findings of another repository, directory or package, or of a report on none, are not linked', () => {
  const links = advisoryLinks([
    { data: { findings: [upstream('a')] }, repo: app },
    { data: { findings: [upstream('other-repo')] }, repo: { github: 'acme/other', directory: '' } },
    { data: { findings: [upstream('other-directory')] }, repo: { github: 'acme/app', directory: 'web' } },
    { data: { findings: [upstream('other-package', { name: 'lodash-es' }), deepview('other-package-too', { package: 'lodash.get' })] }, repo: app },
    // A package of the same name in another ecosystem is another package.
    { data: { findings: [upstream('other-ecosystem', { ecosystem: 'cargo' })] }, repo: app },
    { data: { findings: [upstream('other-advisory', { id: 'GHSA-29mw-wpgm-hmr9', ghsa: 'GHSA-29mw-wpgm-hmr9' })] }, repo: app },
    { data: { findings: [upstream('unassigned')] }, repo: { github: null, directory: '' } },
    { data: { findings: [upstream('unnamed')] }, repo: undefined },
    { data: { findings: [upstream(''), { ...upstream('x'), id: undefined }, { id: 'no-advisory', file: 'node_modules/lodash/index.js' }] }, repo: app },
    { data: { source: 'links', findings: [], links: [['a', 'other-repo']] }, repo: app },
  ])
  assert.deepEqual(links, [])
})

test('advisories sharing any id are one, through a third, once groups are merged', () => {
  const links = advisoryLinks([{ data: { findings: [
    upstream('by-ghsa', { ghsa: undefined }),
    upstream('both', { id: 'OSV-2024-1' }),
    upstream('by-id', { id: 'OSV-2024-1', ghsa: undefined }),
  ] }, repo: app }])
  assert.deepEqual(links, [['by-ghsa', 'both'], ['both', 'by-id']])
  assert.deepEqual(mergeLinkGroups(links), [['by-ghsa', 'both', 'by-id']])
})

async function fixture(t) {
  const db = openSqliteManagedDb(':memory:')
  t.after(() => db.close())
  const config = { sessionCookieName: 'sid', cookieSecure: false, sessionTtlMs: 3600000 }
  const blobs = new Map(), sessions = {}
  for (const [i, role] of ['admin', 'triage'].entries()) {
    const s = await createSession(config, db, { githubUserId: i + 1, login: role, name: null, avatarUrl: null }, Date.now())
    await db.setUserRole(s.userId, role)
    sessions[role] = s
  }
  for (const [repoId, fullName] of [[1, 'acme/app'], [2, 'acme/other']]) {
    await db.selectRepo({ repoId, fullName, private: false, installationId: null, defaultBranch: 'main', htmlUrl: '', addedBy: sessions.admin.userId }, Date.now())
  }
  for (const [team, dependencies] of [['broad', true], ['no-deps', false]]) {
    await db.createTeam(team, team, Date.now())
    for (const repoId of [1, 2]) await db.setTeamRepo(team, repoId, '')
    await db.setTeamMember(team, sessions.triage.userId, { security: true, dependencies })
  }
  async function seed(id, data, repoId = 1) {
    const body = Buffer.from(JSON.stringify(data))
    blobs.set(id, body)
    await db.insertReport({ id, filename: `${id}.json`, analyzer: null, repoId, repoDirectory: '', contentType: 'application/json', byteSize: body.length,
      sha256: body.toString('base64'), uploadedBy: sessions.admin.userId, visible: true, bundleId: null, bundleIntegrity: null }, Date.now())
  }
  let pending
  const handler = createManagedRequestHandler({ config, db, reportStore: { get: id => Promise.resolve(blobs.get(id)) },
    originGate: { isOriginAllowed: () => true }, isShuttingDown: () => false, track: p => { pending = p } })
  async function request(path, role, { method = 'GET', body, accept } = {}) {
    const session = sessions[role]
    const req = Readable.from(body === undefined ? [] : [Buffer.from(JSON.stringify(body))])
    Object.assign(req, { url: path, method, headers: { cookie: session.setCookie.split(';')[0], 'x-csrf-token': session.csrfToken, ...accept ? { accept } : {} } })
    const res = { statusCode: 0, body: '', headersSent: false,
      writeHead(status) { this.statusCode = status }, write(data) { this.body += data; return true }, end(data) { this.body += data ?? ''; this.headersSent = true } }
    handler(req, res)
    await pending
    assert.equal(res.statusCode, 200, `${method} ${path}`)
    const sent = JSON.parse(res.body)
    return /^\/api\/teams\/[^/]+\/reports(?:\?|$)/u.test(path) ? readTeamResponse(sent) : sent
  }
  return { seed, request }
}

test('a team\'s board, a report alone and a batch of reports link findings on one advisory, as each reader sees them', async t => {
  const h = await fixture(t)
  await h.seed('first', { source: 'deepview', findings: [upstream('a'), upstream('a-again'), { id: 'plain', file: 'src/app.js' }] })
  await h.seed('second', { source: 'deepview', findings: [deepview('b')] })
  await h.seed('elsewhere', { source: 'deepview', findings: [deepview('other-repo')] }, 2)

  assert.deepEqual((await h.request('/api/teams/broad/reports', 'triage')).links, [['a', 'a-again', 'b']])
  // Dependency findings are left out for a reader without dependency access,
  // and so are their links.
  const noDeps = await h.request('/api/teams/no-deps/reports', 'triage')
  assert.deepEqual(noDeps.reports.flatMap(report => report.data.findings.map(f => f.id)), ['plain'])
  assert.equal(Object.hasOwn(noDeps, 'links'), false)

  assert.deepEqual((await h.request('/api/reports/first', 'admin', { accept: 'application/json' })).links, [['a', 'a-again']])
  assert.equal(Object.hasOwn(await h.request('/api/reports/second', 'admin', { accept: 'application/json' }), 'links'), false)
  const batch = await h.request('/api/reports/query', 'admin', { method: 'POST', body: { ids: ['first', 'second', 'elsewhere'] } })
  assert.deepEqual(batch.links, [['a', 'a-again', 'b']])
})
