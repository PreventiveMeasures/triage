// Reads folded into one statement answer as the reads they fold did, on
// either database: getAnnotations as listTriage and listComments, by annotation
// key, and listManagedIssues, by finding ID; getReportView as getReport and
// userCanReadReport;
// getUserTokens as the tokens set; sessionWithUser as getSessionWithUser,
// recording presence; getUserTeamFeedSnapshot as getFeedState and
// listTeamsForUser; getBundleAccessSnapshot as the session, getBundle and the
// grants its role asks for (userCanReadBundle, userCanReadRepoPath and
// userCanReadBundleAdvisories).
import assert from 'node:assert/strict'
import { at } from './_managed-annotation-keys.js'

// SQLite rows have no prototype; rows read out of JSON have the plain one.
const plain = value => structuredClone(value)
const identity = n => ({ githubUserId: n, login: `user${n}`, name: n === 1 ? null : `User ${n}`, avatarUrl: null })

export async function checkFoldedReads(db) {
  const admin = await db.upsertUser(identity(1), 1), member = await db.upsertUser(identity(2), 2), outsider = await db.upsertUser(identity(3), 3)
  await db.setUserRole(admin, 'admin')
  await db.setUserRole(member, 'triage')
  await db.setUserRole(outsider, 'manage')
  await db.selectRepo({ repoId: 7, fullName: 'org/repo', private: true, installationId: null, defaultBranch: 'main', htmlUrl: '', addedBy: admin }, 3)
  await db.createTeam('team', 'Team', 3)
  await db.setTeamRepo('team', 7, 'app')
  await db.setTeamMember('team', member, { dependencies: true, security: false })
  for (const [id, directory, visible, uploadedBy] of [['published', 'app', true, admin], ['draft', 'app/sub', false, outsider], ['outside', 'other', true, admin]]) {
    await db.insertReport({ id, filename: `${id}.json`, contentType: 'application/json', byteSize: 10, sha256: id, uploadedBy, uploadedByLogin: null,
      repoId: 7, repoDirectory: directory, analyzer: null, visible, bundleId: null, bundleIntegrity: null }, 4)
  }

  // Annotations: rows with every kind of value, read for ids with and without rows.
  // Triage and comments are kept where `published` sits; issues by finding ID.
  const keyOf = id => at(7, id, 'app'), keysOf = findings => findings.map(keyOf)
  await db.setTriage(keyOf('a'), { color: 'red', flagged: true }, member, 'user2', 5)
  await db.setTriage(keyOf('b'), { triage: 'done', flagged: false, fix: 'https://github.com/org/repo/pull/1' }, null, 'gone', 6)
  await db.setTriage(keyOf('c'), { comment: 'note' }, admin, 'user1', 7)
  await db.createComment({ findingId: keyOf('b'), body: 'second', authorId: member, authorLogin: 'user2', reportId: 'published' }, 9)
  await db.createComment({ findingId: keyOf('a'), body: 'first', authorId: admin, authorLogin: 'user1', reportId: 'published' }, 8)
  await db.createComment({ findingId: keyOf('a'), body: 'third', authorId: null, authorLogin: 'bot', reportId: 'published' }, 10)
  assert.equal(await db.claimManagedIssue({ findingId: 'b', repoId: 7, repository: 'org/repo', requestId: 'request', createdBy: member, createdAt: 11 }), true)
  assert.equal(await db.finishManagedIssue('b', 'request', 'https://github.com/org/repo/issues/2'), true)
  assert.equal(await db.claimManagedIssue({ findingId: 'a', repoId: 7, repository: 'org/repo', requestId: 'pending', createdBy: admin, createdAt: 12 }), true)
  // The last two ask for triage and comments of some findings and issues of others.
  for (const [annotated, ids] of [...[['a', 'b', 'c', 'missing'], ['c', 'a'], ['missing'], []].map(both => [both, both]), [['a', 'c'], ['b']], [[], ['a', 'b']]]) {
    const keys = keysOf(annotated)
    assert.deepEqual(plain(await db.getAnnotations(keys, ids)),
      plain({ triage: await db.listTriage(keys), comments: await db.listComments(keys), issues: await db.listManagedIssues(ids) }), JSON.stringify([annotated, ids]))
  }
  assert.deepEqual((await db.getAnnotations(keysOf(['a']), ['a'])).comments.map(comment => comment.body), ['first', 'third'])
  assert.deepEqual((await db.getAnnotations(keysOf(['a', 'b']), ['a', 'b'])).comments.map(comment => [comment.authorLogin, comment.authorName]),
    [['user1', null], ['user2', 'User 2'], ['bot', null]], 'each author by their login and the name they chose')
  assert.deepEqual((await db.getAnnotations(keysOf(['a', 'b']), ['a', 'b'])).triage.map(row => row.flagged), [true, false])

  // Report views, for each user and report, a missing one included.
  for (const user of [admin, member, outsider, 'nobody']) {
    for (const id of ['published', 'draft', 'outside', 'missing']) {
      const report = await db.getReport(id)
      assert.deepEqual(await db.getReportView(user, id),
        report && { uploadedBy: report.uploadedBy, visible: report.visible, readable: await db.userCanReadReport(user, id),
          repoId: report.repoId, repoDirectory: report.repoDirectory }, `${user} ${id}`)
    }
  }

  // Tokens: none kept, kept, a missing user.
  assert.equal(await db.getUserTokens(member), null)
  await db.setUserTokens(member, { accessToken: 'access', refreshToken: 'refresh', expiresAt: 99 })
  assert.deepEqual(await db.getUserTokens(member), { accessToken: 'access', refreshToken: 'refresh', expiresAt: 99 })
  assert.equal(await db.getUserTokens('nobody'), null)

  // Sessions: the own session read, and presence recorded, never moved back.
  await db.createSession({ id: 'own', userId: member, csrfToken: 'csrf', expiresAt: 1000 }, 20)
  const seenAt = async () => (await db.listUsers()).find(user => user.id === member).lastSeenAt
  assert.deepEqual(plain(await db.sessionWithUser('own', 30)), plain(await db.getSessionWithUser('own', 30)))
  assert.equal(await seenAt(), 30)
  assert.ok(await db.sessionWithUser('own', 25))
  assert.equal(await seenAt(), 30, 'an earlier read leaves the later presence')
  assert.equal(await db.sessionWithUser('own', 1000), null, 'expired')
  assert.equal(await db.sessionWithUser('missing', 30), null)
  assert.equal(await seenAt(), 30)

  // Feed catalogs.
  const feed = await db.getUserTeamFeedSnapshot('own', 40), state = await db.getFeedState('own', 40)
  assert.deepEqual(feed.user, state.user)
  assert.equal(feed.catalog, state.catalog)
  assert.deepEqual(plain(feed.teams), plain(await db.listTeamsForUser(member)))
  assert.deepEqual(feed.teams.map(team => team.reports.map(report => report.id)), [['published']])
  assert.equal(await db.getUserTeamFeedSnapshot('own', 1000), null)

  // Bundle access, for each role, bundle and advisories team, through an own
  // session and an admin's view of the same user: published and unpublished,
  // in and beside a team's directory, in a hidden team's, uploaded by the
  // user, unassigned, and missing.
  const reader = await db.upsertUser(identity(4), 50)
  await db.createSession({ id: 'reader', userId: reader, csrfToken: 'csrf', expiresAt: 1000 }, 50)
  await db.createSession({ id: 'admin', userId: admin, csrfToken: 'csrf', expiresAt: 1000 }, 50)
  assert.equal(await db.createViewSession({ id: 'view', viewerSessionId: 'admin', userId: reader, csrfToken: 'view-csrf' }, 50), true)
  for (const [team, path, security] of [['secure', 'app', true], ['plain', 'lib', false], ['hidden', 'secret', true]]) {
    await db.createTeam(team, team, 50)
    await db.setTeamRepo(team, 7, path)
    await db.setTeamMember(team, reader, { dependencies: false, security })
  }
  await db.setTeamHidden('hidden', true, 50)
  const bundles = { app: [7, 'app', admin, true], draft: [7, 'app/sub', admin, false], lib: [7, 'lib', null, true], sibling: [7, 'application', null, true],
    secret: [7, 'secret', null, true], owned: [7, 'elsewhere', reader, true], 'owned-draft': [7, 'elsewhere', reader, false],
    unassigned: [null, '', null, true], 'owned-unassigned': [null, '', reader, true] }
  for (const [id, [repoId, repoDirectory, uploadedBy, visible]] of Object.entries(bundles)) {
    await db.insertBundle({ id, integrity: id, filename: `${id}.stasis`, kind: 'stasis', byteSize: 12, repoId, repoDirectory, uploadedBy, visible }, 51)
  }
  const granted = new Set()
  const checkBundleAccess = async (session, role, teams) => {
    const { user } = session === 'view' ? await db.getViewSessionWithUser('view', 'admin', 60) : await db.getSessionWithUser(session, 60)
    const manager = ['admin', 'manage'].includes(role)
    assert.deepEqual([user.id, user.role], [reader, role])
    for (const id of [...Object.keys(bundles), 'missing']) {
      const bundle = await db.getBundle(id)
      const allowed = bundle && role !== 'none' && (manager || bundle.visible) && (role === 'admin' || (manager ? await db.userCanReadBundle(reader, id)
        : bundle.repoId !== null && await db.userCanReadRepoPath(reader, bundle.repoId, bundle.repoDirectory)))
      for (const team of teams) {
        const access = await db.getBundleAccessSnapshot(session, 60, id, team)
        const advisories = manager || (team !== undefined && await db.userCanReadBundleAdvisories(reader, id, team))
        assert.deepEqual(plain(access), plain(allowed ? { bundle, canReadAdvisories: advisories } : { bundle: null, canReadAdvisories: false }),
          `${role} ${session} ${id} ${team}`)
        if (access.bundle) granted.add(`${role} ${id}${access.canReadAdvisories ? ' advisories' : ''}`)
      }
    }
  }
  for (const role of ['admin', 'manage', 'triage', 'view', 'none']) {
    await db.setUserRole(reader, role)
    await checkBundleAccess('reader', role, [undefined, null, 'secure', 'plain', 'hidden', 'team', 'missing'])
    await checkBundleAccess('view', role, [undefined, 'secure'])
  }
  // Each rule both grants and denies something in these.
  assert.deepEqual([...granted].filter(key => !/^(?:admin|manage) /u.test(key)).toSorted(),
    ['triage app', 'triage app advisories', 'triage lib', 'view app', 'view app advisories', 'view lib'])
  assert.deepEqual([...granted].filter(key => key.startsWith('manage ')).toSorted(), ['manage app advisories', 'manage draft advisories',
    'manage lib advisories', 'manage owned advisories', 'manage owned-draft advisories', 'manage owned-unassigned advisories'])
  assert.equal(await db.getBundleAccessSnapshot('reader', 1000, 'app'), null, 'expired')
  assert.equal(await db.getBundleAccessSnapshot('missing', 60, 'app'), null)
}
