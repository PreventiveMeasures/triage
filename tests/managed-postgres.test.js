import { checkLinkReports } from './_managed-link-reports.js'
import { checkRepositoryAliases, checkRepositoryRenames } from './_managed-repository-aliases.js'
import { checkManagedIssueFixes } from './_managed-issue-fixes.js'
import { checkHiddenTeams } from './_managed-hidden-teams.js'
import { checkTeamIcons } from './_managed-team-icons.js'
import { BEFORE_SCOPES_SQL, checkScopedAnnotations, seedUnscopedAnnotations } from './_managed-annotation-migration.js'
import { annotationPlaceChecks } from './_managed-annotation-places.js'
import { at as keyAt, onReport } from './_managed-annotation-keys.js'
import { checkReviewActivity } from './_managed-review-activity.js'
import { checkViewSessions } from './_managed-view-sessions.js'
import { checkTeamNpmScopes } from './_managed-team-npm-scopes.js'
import { checkGithubLinks, checkUsersByAccount } from './_managed-github-links.js'
import { checkRepositoryDependencyReviews, context, people, publish, reviewedRepo } from './_managed-repository-dependency-reviews.js'
import { packageOf, registry } from './_managed-npm.js'
import { npmVersionStore } from '../server-managed/npm-kept.ts'
import { checkBundleBuildConditions, checkBundleProvenance } from './_managed-bundle-provenance.js'
import { checkFoldedReads } from './_managed-folded-reads.js'
import { checkScanSchedules, checkScheduledRuns, scheduleInput, scheduleUsers } from './_managed-scan-schedules.js'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { Readable } from 'node:stream'
import { setTimeout as delay } from 'node:timers/promises'
import { createManagedRequestHandler } from '../server-managed/http.ts'
import { randomBytes, randomUUID } from 'node:crypto'
import { after, test } from 'node:test'
import { startPglite } from './_pglite.js'
import { checkBundleAccessSnapshots, checkBundleLocations, checkBundleVisibility } from './_managed-bundle-location.js'
import { checkBundleBuildLeases } from './_managed-bundle-build-leases.js'
import { checkManagementCatalog } from './_managed-catalog.js'
import { checkInitialAdminRecovery } from './_managed-initial-admin.js'
import { checkReportDedup } from './_managed-report-dedup.js'
import { checkReportOpenings } from './_managed-report-opening.js'
import { checkStorageDb, checkStorageMigrationOrder, storageTestKey } from './_managed-storage-db.js'
import { openPostgresManagedDb } from '../server-managed/db-neon.ts'
import { config, harness, memoryStore, removal, seedBundle, seedReport, setup } from './_managed-mutation-safety.js'
import { reportReferenceSnapshot } from '../server-managed/management.ts'
import { hashToken } from '../server-managed/crypto.ts'
import { serveTeamFeed } from '../server-managed/team-feed.ts'
import { parseStorageKey } from '../server-common/storage-crypto.ts'

// Tests run sequentially. Reuse the engine and migrated schema, resetting all
// rows and sequences to their initial state. A test that changes DDL invalidates
// the schema so the next fixture also recreates its functions and triggers,
// unless the catalog still matches the migrated one: upgrade tests drop what a
// migration adds and then run it again.
let sharedPg
let schemaChanged = true
let initialTables
let initialSequences
let migratedSchema
after(async () => { await (await sharedPg)?.close() })

// Everything a migration defines, column order included, and the versions applied.
const schemaSql = `SELECT md5(string_agg(x, E'\\n' ORDER BY x)) AS hash FROM (
  SELECT 'column ' || c.relname || ' ' || a.attnum || ' ' || a.attname || ' ' || format_type(a.atttypid, a.atttypmod)
    || ' ' || a.attnotnull::text || ' ' || coalesce(pg_get_expr(d.adbin, d.adrelid), '')
  FROM pg_attribute a JOIN pg_class c ON c.oid = a.attrelid
  LEFT JOIN pg_attrdef d ON d.adrelid = a.attrelid AND d.adnum = a.attnum
  WHERE c.relnamespace = 'public'::regnamespace AND a.attnum > 0 AND NOT a.attisdropped
  UNION ALL SELECT 'relation ' || relname || ' ' || relkind::text FROM pg_class WHERE relnamespace = 'public'::regnamespace
  UNION ALL SELECT 'constraint ' || conrelid::regclass::text || ' ' || conname || ' ' || pg_get_constraintdef(oid)
  FROM pg_constraint WHERE connamespace = 'public'::regnamespace
  UNION ALL SELECT 'index ' || indexdef FROM pg_indexes WHERE schemaname = 'public'
  UNION ALL SELECT 'trigger ' || pg_get_triggerdef(t.oid) FROM pg_trigger t JOIN pg_class c ON c.oid = t.tgrelid
  WHERE NOT t.tgisinternal AND c.relnamespace = 'public'::regnamespace
  UNION ALL SELECT 'function ' || pg_get_functiondef(oid) FROM pg_proc WHERE pronamespace = 'public'::regnamespace AND prokind = 'f'
  UNION ALL SELECT 'view ' || viewname || ' ' || definition FROM pg_views WHERE schemaname = 'public'
  UNION ALL SELECT 'version ' || version::text FROM managed_schema_version
) AS schema(x)`
async function schemaHash(pg) {
  try { return (await pg.query(schemaSql)).rows[0].hash } catch { return null }
}

async function database(t, options = {}) {
  const pg = await (sharedPg ??= startPglite())
  if (schemaChanged && migratedSchema && await schemaHash(pg) === migratedSchema) schemaChanged = false
  if (schemaChanged) await pg.exec('DROP SCHEMA public CASCADE; CREATE SCHEMA public;')
  else {
    // TRUNCATE takes PGlite ~50ms; deleting the rows takes ~5ms, with triggers
    // and foreign keys off as TRUNCATE leaves them, until this one implicit
    // transaction ends, and each sequence restarted.
    await pg.exec(`SET LOCAL session_replication_role = replica;
      ${initialTables.map(({ name }) => `DELETE FROM ${name};`).join(' ')}
      ${initialSequences.map(({ name, start }) => `SELECT setval('${name}', ${start}, false);`).join(' ')}`)
    for (const { name, rows } of initialTables) {
      if (rows.length > 0) await pg.query(`INSERT INTO ${name} SELECT * FROM json_populate_recordset(NULL::${name}, $1)`, [JSON.stringify(rows)])
    }
  }
  const queries = []
  const faults = {}
  // PGlite has one connection. A lease covers the complete transaction, just
  // like distinct connections do in production; never interleave BEGINs.
  let tail = Promise.resolve()
  const connect = async () => {
    const previous = tail
    let release
    tail = new Promise(resolve => { release = resolve })
    await previous
    let committed = false, inserted = false
    return {
      async query(sql, params) {
        queries.push(sql)
        if (/\b(?:ALTER|CREATE|DROP)\b/iu.test(sql)) schemaChanged = true
        if (faults.deleteBundle && sql.startsWith('DELETE FROM managed_bundle')) {
          faults.deleteBundle = false
          throw new Error('injected bundle deletion failure')
        }
        if (/INSERT INTO managed_(?:report|bundle) /u.test(sql)) inserted = true
        if (!params && sql.includes(';')) { await pg.exec(sql); return { rows: [] } }
        const result = await pg.query(sql, params)
        if (sql === 'COMMIT') {
          committed = true
          if (inserted && faults.upload === 'commit') {
            faults.upload = null
            throw new Error('injected lost COMMIT acknowledgement')
          }
        }
        return { ...result, rowCount: result.affectedRows }
      },
      release() {
        release()
        if (inserted && committed && faults.upload === 'release') {
          faults.upload = null
          return Promise.reject(new Error('injected connection close failure after COMMIT'))
        }
        return Promise.resolve()
      },
    }
  }
  const db = await openPostgresManagedDb(connect, { triageHistoryLimit: 2, ...options })
  t.after(() => db.close())
  if (schemaChanged) {
    const { rows: tables } = await pg.query("SELECT quote_ident(tablename) AS name FROM pg_tables WHERE schemaname = 'public' AND tablename <> 'managed_schema_version'")
    initialTables = []
    for (const { name } of tables) {
      const { rows } = await pg.query(`SELECT * FROM ${name}`)
      initialTables.push({ name, rows })
    }
    initialSequences = (await pg.query("SELECT quote_ident(sequencename) AS name, start_value AS start FROM pg_sequences WHERE schemaname = 'public'")).rows
    migratedSchema = await schemaHash(pg)
    schemaChanged = false
  }
  return { db, connect, queries, faults }
}
const identity = i => ({ githubUserId: i, login: `user${i}`, name: null, avatarUrl: null })

test('hidden teams disable navigation, grants and public links on Postgres', async t => {
  const { db } = await database(t)
  await checkHiddenTeams(db)
})

test('published package reviews show in history and count as their author\'s Last activity on Postgres', async t => {
  const { db } = await database(t)
  await checkReviewActivity(db)
})

test('Postgres migrates existing teams as visible and preserves hidden teams across restarts', async t => {
  const { db, connect } = await database(t)
  await db.createTeam('team', 'Team', 1)
  const legacy = await connect()
  try { await legacy.query('ALTER TABLE managed_team DROP COLUMN hidden; DELETE FROM managed_schema_version WHERE version = 18;') }
  finally { await legacy.release() }
  await db.close()
  const upgraded = await openPostgresManagedDb(connect)
  assert.equal((await upgraded.getTeam('team')).hidden, false)
  await upgraded.setTeamHidden('team', true, 2)
  await upgraded.close()
  const reopened = await openPostgresManagedDb(connect)
  t.after(() => reopened.close())
  assert.equal((await reopened.getTeam('team')).hidden, true)
})

test('Postgres moves existing annotations under the place of the report each was written through, once', async t => {
  const { db, connect } = await database(t)
  const seeded = await seedUnscopedAnnotations(db)
  const legacy = await connect()
  try { await legacy.query(BEFORE_SCOPES_SQL) } finally { await legacy.release() }
  await db.close()
  const upgraded = await openPostgresManagedDb(connect)
  await checkScopedAnnotations(upgraded, seeded)
  await upgraded.close()
  const reopened = await openPostgresManagedDb(connect)
  t.after(() => reopened.close())
  await checkScopedAnnotations(reopened, seeded)
})

for (const [name, check] of annotationPlaceChecks) {
  test(`${name}, on Postgres`, async t => {
    const { db } = await database(t)
    await check(db)
  })
}

test('team icons on Postgres', async t => {
  const { db } = await database(t)
  await checkTeamIcons(db)
})

test('Postgres adds team icons to existing teams as none chosen, as a BIGINT that holds a GitHub id', async t => {
  const { db, connect } = await database(t)
  await db.createTeam('team', 'Team', 1)
  const legacy = await connect()
  try { await legacy.query('ALTER TABLE managed_team DROP COLUMN icon_github_id, DROP COLUMN icon_login; DELETE FROM managed_schema_version WHERE version = 39;') }
  finally { await legacy.release() }
  await db.close()
  const upgraded = await openPostgresManagedDb(connect)
  t.after(() => upgraded.close())
  const read = await connect()
  try {
    const { rows } = await read.query(`SELECT column_name, data_type FROM information_schema.columns WHERE table_name = 'managed_team' AND column_name LIKE 'icon_%' ORDER BY column_name`)
    assert.deepEqual(rows.map(row => [row.column_name, row.data_type]), [['icon_github_id', 'bigint'], ['icon_login', 'text']])
  } finally { await read.release() }
  assert.equal('icon' in await upgraded.getTeam('team'), false)
  assert.equal(await upgraded.setTeamIcon('team', { id: 3_000_000_001, login: 'Acme' }, 2), true)
  assert.deepEqual((await upgraded.getTeam('team')).icon, { id: 3_000_000_001, login: 'Acme' })
})

test('Postgres bundle provenance labels builds and keeps them from upload renames', async t => {
  const { db } = await database(t)
  await checkBundleProvenance(db)
})

test('Postgres adds unknown provenance to existing bundles and records later builds as builds', async t => {
  const { db, connect } = await database(t)
  const bundle = { kind: 'stasis', byteSize: 1, uploadedBy: null, uploadedByLogin: 'alice', repoId: null }
  await db.insertBundle({ ...bundle, id: 'old', integrity: 'old', filename: 'old.stasis.code.br' }, 1)
  const legacy = await connect()
  try {
    await legacy.query(`ALTER TABLE managed_bundle DROP COLUMN provenance; DELETE FROM managed_schema_version WHERE version = 20;
      CREATE OR REPLACE FUNCTION managed_bundle_activity_insert() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        INSERT INTO managed_activity (id, kind, actor, action, repo, report_id, report, at, bundle_id, actor_id)
        VALUES ('bundle-upload:' || NEW.id, 'upload', NEW.uploaded_by_login, 'uploaded a bundle', NULL, NULL, NEW.filename, NEW.uploaded_at, NEW.id, NEW.uploaded_by);
        RETURN NEW;
      END $$;`)
  } finally { await legacy.release() }
  await db.close()
  const upgraded = await openPostgresManagedDb(connect)
  t.after(() => upgraded.close())
  assert.equal((await upgraded.getBundle('old')).provenance, null)
  await upgraded.insertBundle({ ...bundle, id: 'new', integrity: 'new', filename: 'new.stasis.code.br', provenance: 'build' }, 2)
  const { history } = await upgraded.listActivity({ page: 1, limit: 100, kind: 'upload', query: '', contexts: null })
  assert.deepEqual(history.map(entry => [entry.report, entry.action]), [
    ['new.stasis.code.br', 'built a bundle'], ['old.stasis.code.br', 'uploaded a bundle'],
  ])
})

test('Postgres records the conditions of server builds', async t => {
  const { db } = await database(t)
  await checkBundleBuildConditions(db)
})

test('Postgres adds build conditions to existing bundles as unrecorded', async t => {
  const { db, connect } = await database(t)
  const bundle = { kind: 'stasis', byteSize: 1, uploadedBy: null, uploadedByLogin: 'alice', repoId: null, provenance: 'build' }
  await db.insertBundle({ ...bundle, id: 'old', integrity: 'old', filename: 'old.stasis.code.br' }, 1)
  const legacy = await connect()
  try { await legacy.query('ALTER TABLE managed_bundle DROP COLUMN build_conditions; DELETE FROM managed_schema_version WHERE version = 22;') }
  finally { await legacy.release() }
  await db.close()
  const upgraded = await openPostgresManagedDb(connect)
  t.after(() => upgraded.close())
  assert.equal((await upgraded.getBundle('old')).buildConditions, null)
  const conditions = { preset: 'browser', conditions: ['browser'], platforms: [] }
  await upgraded.insertBundle({ ...bundle, id: 'new', integrity: 'new', filename: 'new.stasis.code.br', buildConditions: conditions }, 2)
  assert.deepEqual((await upgraded.getBundle('new')).buildConditions, conditions)
})

test('Postgres adds when a dependency review was last published to a team to existing reviews, as a BIGINT that holds a time in milliseconds', async t => {
  const { db, connect } = await database(t)
  const users = await people(db)
  const legacy = await connect()
  try { await legacy.query('ALTER TABLE managed_dependency_review DROP COLUMN shared_at; DELETE FROM managed_schema_version WHERE version = 38;') }
  finally { await legacy.release() }
  await db.close()
  const upgraded = await openPostgresManagedDb(connect)
  t.after(() => upgraded.close())
  const read = await connect()
  try {
    const { rows } = await read.query(`SELECT data_type FROM information_schema.columns WHERE table_name = 'managed_dependency_review' AND column_name = 'shared_at'`)
    assert.deepEqual(rows.map(row => row.data_type), ['bigint'])
  } finally { await read.release() }
  await publish(upgraded, users.alice, context('pkg', '1.0.0'), ['one'])
  assert.deepEqual((await upgraded.changedReviewVersions([reviewedRepo.repoId], 0, [{ name: 'pkg', version: '1.0.0' }])).map(({ name }) => name), ['pkg'], 'published now, its time kept')
})

test('Postgres keeps when a dependency review was last published to a team as a BIGINT, upgraded from before 36 or with it added as an INTEGER already', async t => {
  for (const legacySql of [
    // Upgraded from 35: 36 adds the column, before 38 would.
    'ALTER TABLE managed_dependency_review DROP COLUMN shared_at; DELETE FROM managed_schema_version WHERE version >= 36;',
    // Upgraded so before this: 36 added it as an INTEGER, 38 changing nothing.
    'ALTER TABLE managed_dependency_review ALTER COLUMN shared_at TYPE INTEGER; DELETE FROM managed_schema_version WHERE version = 40;',
  ]) {
    await t.test(legacySql.split(';')[0], async st => {
      const { db, connect } = await database(st)
      const users = await people(db)
      const legacy = await connect()
      try { await legacy.query(legacySql) }
      finally { await legacy.release() }
      await db.close()
      const upgraded = await openPostgresManagedDb(connect)
      st.after(() => upgraded.close())
      const read = await connect()
      try {
        const { rows } = await read.query(`SELECT data_type FROM information_schema.columns WHERE table_name = 'managed_dependency_review' AND column_name = 'shared_at'`)
        assert.deepEqual(rows.map(row => row.data_type), ['bigint'])
      } finally { await read.release() }
      await publish(upgraded, users.alice, context('pkg', '1.0.0'), ['one'])
      assert.deepEqual((await upgraded.changedReviewVersions([reviewedRepo.repoId], 0, [{ name: 'pkg', version: '1.0.0' }])).map(({ name }) => name), ['pkg'])
    })
  }
})

test('Postgres adds upload keys to existing sessions, keeping the first stored key', async t => {
  const { db, connect } = await database(t)
  const userId = await db.upsertUser(identity(1), 1)
  await db.createSession({ id: 'session', userId, csrfToken: 'csrf', expiresAt: 100 }, 1)
  const legacy = await connect()
  try { await legacy.query('ALTER TABLE managed_session DROP COLUMN upload_key; DELETE FROM managed_schema_version WHERE version = 23;') }
  finally { await legacy.release() }
  await db.close()
  const upgraded = await openPostgresManagedDb(connect)
  t.after(() => upgraded.close())
  assert.equal((await upgraded.sessionWithUser('session', 2)).session.uploadKey, null)
  assert.equal(await upgraded.ensureSessionUploadKey('session', 'first'), 'first')
  assert.equal(await upgraded.ensureSessionUploadKey('session', 'second'), 'first')
  assert.equal((await upgraded.sessionWithUser('session', 2)).session.uploadKey, 'first')
  assert.equal(await upgraded.ensureSessionUploadKey('missing', 'third'), null)
})

test('Postgres view sessions share their SQLite semantics', async t => {
  const { db } = await database(t)
  await checkViewSessions(db)
})

test('Postgres adds view sessions to existing session tables', async t => {
  const { db, connect } = await database(t)
  const admin = await db.upsertUser(identity(1), 1), viewed = await db.upsertUser(identity(2), 1)
  await db.setUserRole(admin, 'admin')
  await db.createSession({ id: 'session', userId: admin, csrfToken: 'csrf', expiresAt: 100 }, 1)
  const legacy = await connect()
  try { await legacy.query('ALTER TABLE managed_session DROP COLUMN viewer_session; DELETE FROM managed_schema_version WHERE version = 24;') }
  finally { await legacy.release() }
  await db.close()
  const upgraded = await openPostgresManagedDb(connect)
  t.after(() => upgraded.close())
  assert.equal((await upgraded.sessionWithUser('session', 2)).user.id, admin, 'existing sign-ins are kept')
  assert.equal(await upgraded.createViewSession({ id: 'view', viewerSessionId: 'session', userId: viewed, csrfToken: 'view-csrf' }, 2), true)
  assert.equal((await upgraded.viewSessionWithUser('view', 'session', 3)).user.id, viewed)
  await upgraded.deleteSession('session')
  assert.equal(await upgraded.viewSessionWithUser('view', 'session', 3), null)
})

test('Postgres team npm scopes share normalization, membership and authorization semantics', async t => {
  const { db } = await database(t)
  await checkTeamNpmScopes(db)
})

test('Postgres adds team npm scopes to existing installations', async t => {
  const { db, connect } = await database(t)
  const session = await setup(db), sid = hashToken(session.setCookie.split(';')[0].slice(4))
  await db.createTeam('team', 'Team', 1)
  const legacy = await connect()
  try { await legacy.query('DROP TABLE managed_team_npm_scope; DELETE FROM managed_schema_version WHERE version = 26;') }
  finally { await legacy.release() }
  await db.close()
  const upgraded = await openPostgresManagedDb(connect)
  t.after(() => upgraded.close())
  assert.deepEqual(await upgraded.listTeamNpmScopes(), {})
  assert.deepEqual(await upgraded.setTeamNpmScopes(sid, 'team', ['@acme']), { added: ['@acme'], removed: [] })
  assert.deepEqual(await upgraded.listTeamNpmScopes(), { team: ['@acme'] })
})

test('Postgres scan schedules share their SQLite semantics: each its owner\'s, its targets held to grants as they are now', async t => {
  const { db } = await database(t)
  await checkScanSchedules(db)
})

test('Postgres adds scan schedules to existing installations', async t => {
  const { db, connect } = await database(t)
  const users = await scheduleUsers(db)
  const legacy = await connect()
  try {
    await legacy.query(`DROP TABLE managed_scan_schedule_result; DROP TABLE managed_scan_schedule_target; DROP TABLE managed_scan_schedule;
      DELETE FROM managed_schema_version WHERE version IN (42, 43);`)
  }
  finally { await legacy.release() }
  await db.close()
  const upgraded = await openPostgresManagedDb(connect)
  t.after(() => upgraded.close())
  assert.deepEqual(await upgraded.listScanSchedules(users.admin.sid), [])
  const saved = await upgraded.saveScanSchedule(users.admin.sid, null, scheduleInput([{ repoId: 1, path: 'stasis.lock.json' }]), Date.parse('2026-12-05T11:30:00Z'))
  assert.equal(saved.nextRunAt, Date.parse('2026-12-06T06:00:00Z'), 'a time in milliseconds, as a BIGINT holds it')
})

test('Postgres queues and takes scheduled runs as SQLite does', async t => {
  const { db } = await database(t)
  await checkScheduledRuns(db)
})

test('Postgres adds scan schedules\' results to installations that have schedules', async t => {
  const { db, connect } = await database(t)
  const users = await scheduleUsers(db)
  const now = Date.parse('2026-12-05T11:30:00Z')
  const kept = await db.saveScanSchedule(users.admin.sid, null, scheduleInput([{ repoId: 1, path: 'stasis.lock.json' }]), now)
  const legacy = await connect()
  try { await legacy.query('DROP TABLE managed_scan_schedule_result; DELETE FROM managed_schema_version WHERE version = 43;') }
  finally { await legacy.release() }
  await db.close()
  const upgraded = await openPostgresManagedDb(connect)
  t.after(() => upgraded.close())
  assert.deepEqual((await upgraded.listScanSchedules(users.admin.sid)).map(schedule => [schedule.id, schedule.targets[0].result]), [[kept.id, null]])
  assert.equal(await upgraded.queueDueScanSchedules(kept.nextRunAt), 1)
  assert.equal((await upgraded.claimScheduledTarget(kept.nextRunAt, 'claim', kept.nextRunAt + 1000, 3)).path, 'stasis.lock.json')
})

test('Postgres linked GitHub accounts share their SQLite semantics', async t => {
  const { db } = await database(t)
  await checkGithubLinks(db)
})

test('Postgres resolves activity\'s GitHub logins to the app\'s users as SQLite does', async t => {
  const { db } = await database(t)
  await checkUsersByAccount(db)
})

test('Postgres adds linked GitHub accounts to existing installations, keeping names as the sign-in accounts\' own', async t => {
  const { db, connect } = await database(t)
  const user = await db.upsertUser({ ...identity(1), name: 'Alice' }, 1)
  await db.setUserRole(user, 'view')
  await db.createSession({ id: 'session', userId: user, csrfToken: 'csrf', expiresAt: 100 }, 1)
  const legacy = await connect()
  try {
    await legacy.query(`ALTER TABLE managed_user DROP COLUMN avatar_link, DROP COLUMN name_link, DROP COLUMN github_name;
      DROP TABLE managed_github_link; DELETE FROM managed_schema_version WHERE version = 28;`)
  } finally { await legacy.release() }
  await db.close()
  const upgraded = await openPostgresManagedDb(connect)
  t.after(() => upgraded.close())
  assert.deepEqual(await upgraded.getProfile(user), { login: 'user1', name: 'Alice', githubName: 'Alice', nameAccount: null, avatarAccount: null, accounts: [] })
  const { id } = await upgraded.linkGithubAccount('session', { ...identity(2), name: 'Work' }, 2)
  assert.equal(await upgraded.upsertUser(identity(2), 3), null)
  await upgraded.setProfileChoice('session', { name: id }, 3)
  assert.equal((await upgraded.sessionWithUser('session', 3)).user.name, 'Work')
})

test('Postgres repository dependency reviews share their SQLite semantics', async t => {
  const { db } = await database(t)
  await checkRepositoryDependencyReviews(db)
})

// A team's reviews as its Dependencies tab lists them: the session seen, the
// page with its entries and teams, its versions' documents kept, and the
// reader's session, npm scopes and access to the team asked again, each one
// statement however many reviews.
test('Postgres lists a team\'s dependency reviews in a few statements, however many', async t => {
  const { db, queries } = await database(t)
  const users = await people(db)
  const handler = createManagedRequestHandler({ config, db, originGate: { isOriginAllowed: () => true }, isShuttingDown: () => false, track() {} })
  const pkgs = Array.from({ length: 5 }, (_, at) => packageOf(`lib-${at}`, '1.0.0', { 'index.js': `${at}` }))
  registry(t, pkgs)
  for (const { doc } of pkgs) {
    await npmVersionStore(db).write(doc.name, doc.version, doc)
    await publish(db, users.alice, context(doc.name, doc.version), ['one'])
  }
  const list = async () => {
    // ServerResponse exposes Node's EventEmitter contract.
    // eslint-disable-next-line unicorn/prefer-event-target
    const res = Object.assign(new EventEmitter(), { status: 0, body: '', writeHead(status) { this.status = status }, end(value) { this.body = value ?? ''; this.writableEnded = true } })
    await handler({ url: '/api/npm/reviews/team?teamId=one', method: 'GET', headers: { cookie: users.bob.setCookie.split(';')[0] } }, res)
    return res
  }
  assert.equal((await list()).status, 200)
  queries.length = 0
  const listed = await list()
  assert.equal(listed.status, 200)
  assert.equal(JSON.parse(listed.body).reviews.length, 5)
  assert.equal(queries.length, 4, queries.join('\n'))
  assert.equal(queries.filter(sql => /^(?:BEGIN|COMMIT)/u.test(sql)).length, 0)
  t.diagnostic(`reviews/team: ${queries.length} SQL statements for ${pkgs.length} reviews`)
})

test('Postgres adds dependency review to existing repositories, off', async t => {
  const { db, connect } = await database(t)
  await db.selectRepo(reviewedRepo, 1)
  const legacy = await connect()
  try {
    await legacy.query(`ALTER TABLE managed_selected_repo DROP COLUMN dependency_review, DROP COLUMN dependency_reviews_required, DROP COLUMN dependency_review_since,
      DROP COLUMN dependency_review_lockfiles;
      DELETE FROM managed_schema_version WHERE version IN (29, 30);`)
  } finally { await legacy.release() }
  await db.close()
  const upgraded = await openPostgresManagedDb(connect)
  t.after(() => upgraded.close())
  assert.deepEqual((await upgraded.listRepoDependencyReviews()).get(1), { enabled: false, required: 1, since: null, lockfiles: { mode: 'exclude', paths: [] } })
  assert.deepEqual(await upgraded.setRepoDependencyReview(1, { enabled: true, required: 2, since: null }), { enabled: true, required: 2, since: null, lockfiles: { mode: 'exclude', paths: [] } })
  const only = { mode: 'include', paths: ['package-lock.json', 'web/'] }
  assert.deepEqual(await upgraded.setRepoDependencyReview(1, { enabled: true, required: 2, lockfiles: only }), { enabled: true, required: 2, since: null, lockfiles: only })
  assert.deepEqual((await upgraded.listRepoDependencyReviews()).get(1), { enabled: true, required: 2, since: null, lockfiles: only })
})

test('Postgres repository aliases share matching, validation and authorization semantics', async t => {
  const { db } = await database(t)
  await checkRepositoryAliases(db)
})

test('Postgres renames a repository GitHub renamed, its old name an alias of it where that names nothing else', async t => {
  const { db } = await database(t)
  await checkRepositoryRenames(db)
})

test('Postgres migrates repository aliases and retains rows across restart', async t => {
  const { db, connect } = await database(t)
  await setup(db)
  const old = await connect()
  try { await old.query('DROP TABLE managed_repository_alias; DELETE FROM managed_schema_version WHERE version = 17;') }
  finally { await old.release() }
  await db.close()
  const reopened = await openPostgresManagedDb(connect)
  t.after(() => reopened.close())
  assert.deepEqual(await reopened.listRepositoryAliases(), [])
  const connection = await connect()
  try {
    await connection.query("INSERT INTO managed_repository_alias VALUES ('alias', 'org/old', 'a', 2, 'projects/a')")
  } finally { await connection.release() }
  const restarted = await openPostgresManagedDb(connect)
  t.after(() => restarted.close())
  assert.deepEqual(await restarted.getRepositoryImportLocation('org/old', 'a/src'), { repoId: 2, directory: 'projects/a/src' })
})

test('Postgres fixtures isolate rows, sequences, revision counters and schema changes', async t => {
  const first = await database(t)
  await first.db.upsertUser(identity(1), 1)
  await first.db.createTeam('old-team', 'Old team', 1)
  await first.db.setTriage('old-finding', { color: 'red' }, null, null, 1)
  await first.db.close()

  const second = await database(t)
  assert.deepEqual(await second.db.listUsers(), [])
  assert.deepEqual(await second.db.listTeams(), [])
  const connection = await second.connect()
  try {
    assert.deepEqual((await connection.query('SELECT * FROM managed_finding_triage_event')).rows, [])
    const [revision] = (await connection.query('SELECT * FROM managed_change_revision')).rows
    assert.equal(Number(revision.catalog), 0)
    assert.equal(Number(revision.annotations), 0)
  } finally { await connection.release() }
  await second.db.setTriage('new-finding', { color: 'blue' }, null, null, 2)
  const changed = await second.connect()
  try {
    const [event] = (await changed.query('SELECT seq FROM managed_finding_triage_event')).rows
    assert.equal(Number(event.seq), 1, 'identity sequences restart with the fixture')
    await changed.query('CREATE TABLE fixture_extra (id INTEGER)')
  } finally { await changed.release() }
  await second.db.close()

  const third = await database(t)
  const clean = await third.connect()
  try {
    assert.equal((await clean.query("SELECT to_regclass('fixture_extra') AS name")).rows[0].name, null)
    assert.deepEqual((await clean.query('SELECT * FROM managed_finding_triage_event')).rows, [])
  } finally { await clean.release() }
})

test('Postgres upgrades and persists nullable repository default caches without changing selection metadata', async t => {
  const { db, connect } = await database(t)
  await db.selectRepo({ repoId: 1, fullName: 'org/repo', private: false, installationId: null, defaultBranch: 'main', htmlUrl: '', addedBy: null }, 1)
  let [repo] = await db.listSelectedRepos()
  assert.equal(repo.cachedDefaultBranch, null)
  assert.equal(await db.cacheRepoDefaultBranch(repo, 'release'), true)
  assert.equal((await db.listSelectedRepos())[0].cachedDefaultBranch, 'release')
  const legacy = await connect()
  try { await legacy.query('ALTER TABLE managed_selected_repo DROP COLUMN cached_default_branch; DELETE FROM managed_schema_version WHERE version = 12;') }
  finally { await legacy.release() }
  const upgraded = await openPostgresManagedDb(connect)
  t.after(() => upgraded.close())
  ;[repo] = await upgraded.listSelectedRepos()
  assert.equal(repo.cachedDefaultBranch, null)
  assert.equal(repo.defaultBranch, 'main')
  assert.equal(await upgraded.cacheRepoDefaultBranch({ ...repo, fullName: 'wrong/repo' }, 'bad'), false)
  assert.equal(await upgraded.cacheRepoDefaultBranch(repo, 'next'), true)
  const reopened = await openPostgresManagedDb(connect)
  t.after(() => reopened.close())
  assert.equal((await reopened.listSelectedRepos())[0].cachedDefaultBranch, 'next')
  assert.equal(await reopened.cacheRepoDefaultBranch(repo, null), true)
  assert.equal((await reopened.listSelectedRepos())[0].cachedDefaultBranch, null)
})

test('Postgres management catalogs preserve permission and linked-bundle filtering', async t => {
  const { db } = await database(t)
  await checkManagementCatalog(db)
})

test('Postgres reads reports for their opening in one write and carries a switched report to its team and public link', async t => {
  const { db } = await database(t)
  await checkReportOpenings(db)
})

test('Postgres management catalogs use a fixed query budget as reports and bundles grow', async t => {
  const { db, queries, connect } = await database(t), session = await setup(db)
  const bundles = memoryStore(), reports = memoryStore(), send = harness(db, reports, bundles)
  await db.createTeam('team', 'Team', 1)
  await db.setTeamRepo('team', 1, '')
  await db.setTeamMember('team', session.userId, { dependencies: true, security: true })
  const budgets = { admin: [6, 11], manage: [8, 13] }
  for (let count = 1; count <= 20; count++) {
    const bundle = await seedBundle(db, bundles, session.userId)
    const report = await seedReport(db, reports, session.userId)
    const connection = await connect()
    try { await connection.query('UPDATE managed_report SET bundle_id=$1 WHERE id=$2', [bundle, report]) }
    finally { await connection.release() }
    if (count !== 1 && count !== 20) continue
    if (count === 20) {
      for (let repoId = 3; repoId <= 25; repoId++) {
        await db.selectRepo({ repoId, fullName: `org/repo${repoId}`, private: true,
          installationId: null, defaultBranch: 'main', htmlUrl: '', addedBy: session.userId }, 1)
      }
    }
    for (const role of ['admin', 'manage']) {
      await db.setUserRole(session.userId, role)
      for (const [index, kind] of ['reports', 'bundles'].entries()) {
        queries.length = 0
        const response = await send(`/api/admin/${kind}`, { session, method: 'GET' })
        assert.equal(response.status, 200)
        assert.equal(JSON.parse(response.body)[kind].length, count)
        assert.equal(queries.length, budgets[role][index])
      }
    }
  }
})

test('Postgres public feed validates idle polls with one SQL statement', async t => {
  const { db, queries } = await database(t), reports = memoryStore(), session = await setup(db)
  const sessionId = hashToken(session.setCookie.split(';')[0].slice(4))
  await db.createTeam('team', 'Team', 1)
  await db.setTeamRepo('team', 1, '')
  await db.setReportVisible(await seedReport(db, reports, session.userId), true)
  await db.createWorkspaceShare(sessionId, Date.now(), 'team', 'share')
  const snapshot = await db.getWorkspaceShare('share')
  const state = await db.getWorkspaceShareFeedState('share')
  const perPoll = []
  db.withRequest = async work => {
    const before = queries.length
    await work()
    perPoll.push(queries.length - before)
  }
  // eslint-disable-next-line unicorn/prefer-event-target
  const res = new EventEmitter()
  Object.assign(res, { headersSent: false, destroyed: false, writeHead() { this.headersSent = true }, flushHeaders() {}, write() { return true }, end() {} })
  await serveTeamFeed(res, { db, reportStore: reports, isShuttingDown: () => perPoll.length === 3 }, snapshot,
    async () => assert.deepEqual(await db.getWorkspaceShare('share'), snapshot),
    { pollMs: 1, readState: () => db.getWorkspaceShareFeedState('share') })
  assert.deepEqual(perPoll, [10, 1, 1])
  await db.updateWorkspaceShare(sessionId, Date.now(), 'team', 'share', { security: true, dependencies: false })
  assert.notEqual((await db.getWorkspaceShareFeedState('share')).grant, state.grant)
  await db.revokeWorkspaceShares(sessionId, Date.now(), 'team', 'share')
  assert.equal(await db.getWorkspaceShareFeedState('share'), null)
})

test('Postgres reads folded into one statement answer as the reads they fold', async t => {
  const { db } = await database(t)
  await checkFoldedReads(db)
})

test('Postgres bundle access snapshots preserve role, owner, directory and advisory grants', async t => {
  const { db } = await database(t)
  await checkBundleAccessSnapshots(db)
})

test('Postgres bundle delivery and advisories use bounded authorization reads', async t => {
  const { db, queries } = await database(t), session = await setup(db)
  const bundleId = randomUUID()
  await db.createTeam('team', 'Team', Date.now())
  await db.setTeamRepo('team', 1, 'app')
  await db.setTeamMember('team', session.userId, { dependencies: true, security: true })
  await db.insertBundle({ id: bundleId, integrity: 'hash', filename: 'app.stasis.code.br', kind: 'stasis',
    byteSize: 12, uploadedBy: null, repoId: 1, repoDirectory: 'app' }, Date.now())
  const open = () => Promise.resolve({ stream: Readable.from(['cached bytes']), size: 12 })
  const handler = createManagedRequestHandler({ config, db, bundleStore: { open },
    bundleCache: { open, advisoryInventory: () => Promise.resolve({ packages: [], skipped: [] }) },
    originGate: { isOriginAllowed: () => true }, isShuttingDown: () => false, track() {} })
  for (const role of ['admin', 'manage', 'triage', 'view']) {
    await db.setUserRole(session.userId, role)
    for (const part of ['metadata', 'contents', 'download', 'advisories']) {
      // eslint-disable-next-line unicorn/prefer-event-target
      const res = new EventEmitter()
      Object.assign(res, { writeHead(status) { this.status = status }, end() { this.writableEnded = true } })
      queries.length = 0
      await handler({ url: `/api/bundles/${bundleId}/${part}?team=team`, method: part === 'advisories' ? 'GET' : 'HEAD',
        headers: { cookie: session.setCookie.split(';')[0] } }, res)
      assert.equal(res.status, 200, `${role}/${part}`)
      // Each access snapshot is one statement, whatever the role, outside any transaction.
      assert.equal(queries.length, 1 + (part === 'advisories' ? 3 : 2))
      assert.ok(!queries.some(sql => /^(?:BEGIN|COMMIT)\b/u.test(sql)), `${role}/${part}`)
      assert.equal(queries.filter(sql => sql.startsWith('UPDATE managed_user SET last_seen_at')).length, 1)
      t.diagnostic(`${role}/${part}: ${queries.length} SQL statements, ${queries.filter(sql => sql.startsWith('UPDATE managed_user SET last_seen_at')).length} presence writes`)
    }
  }
})

test('Postgres migration orders reports before bundles, smallest first, and resumes old cursors', async t => {
  const { db } = await database(t, { storageEncryptionKey: storageTestKey })
  await checkStorageMigrationOrder(db)
})

for (const failure of ['commit', 'release']) {
  test(`Postgres upload bytes survive ${failure} errors after commit, including retries`, async t => {
    const { db, faults } = await database(t)
    const session = await setup(db)
    const bundles = memoryStore(), reports = memoryStore(), send = harness(db, reports, bundles)
    t.mock.method(console, 'warn', () => {})
    for (const type of ['report', 'bundle']) {
      const store = type === 'report' ? reports : bundles
      faults.upload = failure
      const request = { session, body: Buffer.from(type === 'report' ? '{"findings":[]}' : 'opaque bundle bytes') }
      const response = await send(`/api/admin/${type}s`, request)
      assert.equal(response.status, 201, 'writer-locked reconciliation confirms the committed upload')
      assert.equal(JSON.parse(response.body).byteSize, request.body.length)
      assert.equal(JSON.parse(response.body).deduped, undefined)
      const [record] = type === 'report' ? await db.listReports() : await db.listBundles()
      assert.deepEqual(await store.get(record.id), request.body, 'committed bytes must not be mistaken for an orphan')
      const retry = await send(`/api/admin/${type}s`, request)
      assert.equal(retry.status, 200)
      assert.equal(JSON.parse(retry.body).deduped, true)
      assert.equal(JSON.parse(retry.body).id, record.id)
      assert.deepEqual(await store.get(record.id), request.body)
      assert.equal(store.blobs.size, 1)
    }
  })
}

test('Postgres repository removal compares report references and rolls back partial deletion', async t => {
  const { db, faults } = await database(t)
  const session = await setup(db)
  const bundles = memoryStore(), reports = memoryStore(), send = harness(db, reports, bundles)
  const reportId = await seedReport(db, reports, session.userId)
  const bundleId = await seedBundle(db, bundles, session.userId)
  // The same finding ID in repository 2 has triage of its own (annotation-scope.ts).
  for (const repoId of [1, 2]) await db.setTriage(keyAt(repoId, 'shared-finding'), { fix: `PR-${repoId}` }, session.userId, 'admin', Date.now())
  // No report carries this one, nor sits in its directory.
  await db.setTriage(keyAt(1, 'stale-finding', 'src'), { fix: 'PR-3' }, session.userId, 'admin', Date.now())
  const keys = [keyAt(1, 'shared-finding'), keyAt(1, 'stale-finding', 'src'), keyAt(2, 'shared-finding')]
  const snapshot = reportReferenceSnapshot(await db.listReports())
  const survivor = await seedReport(db, reports, session.userId, 2)
  const repo = (await db.listAllRepos()).find(row => row.repoId === 1)
  const sessionId = hashToken(session.setCookie.split(';')[0].slice('sid='.length))
  await assert.rejects(db.removeRepository(sessionId, repo, { reports: snapshot }), { message: 'repository-changed' })
  assert.equal((await db.listTriage(keys)).length, 3)
  faults.deleteBundle = true
  t.mock.method(console, 'warn', () => {})
  assert.equal((await send('/api/admin/repositories/remove', { session, body: { ...removal, deleteTriage: true } })).status, 500)
  assert.ok(await db.getReport(reportId))
  assert.ok(await db.getBundle(bundleId))
  assert.equal((await db.listAllRepos()).length, 2)
  assert.equal((await db.listTriage(keys)).length, 3)
  assert.ok(await reports.get(reportId))
  assert.ok(await bundles.get(bundleId))
  assert.equal((await send('/api/admin/repositories/remove', { session, body: { ...removal, deleteTriage: true } })).status, 200)
  assert.ok(await db.getReport(survivor))
  assert.deepEqual((await db.listTriage(keys)).map(row => [row.findingId, row.fix]), [[keyAt(2, 'shared-finding'), 'PR-2']])
})

test('Postgres per-row encryption keys and migration progress are shared across instances', async t => {
  const { db, connect } = await database(t, { storageEncryptionKey: storageTestKey })
  const other = await openPostgresManagedDb(connect, { storageEncryptionKey: storageTestKey })
  try { await checkStorageDb(db, other) } finally { await other.close() }
})

for (const existingColumns of [false, true]) {
  test(`Postgres versions storage encryption once and skips hot-table DDL on restart (existing columns: ${existingColumns})`, async t => {
    const { connect, db, queries } = await database(t, { storageEncryptionKey: storageTestKey })
    const id = randomUUID()
    await db.insertBundle({ id, integrity: 'sha512-test', filename: 'bundle', kind: null, byteSize: 1, uploadedBy: null, repoId: null }, 100)
    let row = await db.getStorageRow('bundle', id), state = null
    if (existingColumns) {
      state = await db.enableStorageEncryption()
      row = await db.ensureStorageDataKey('bundle', id)
    }
    const previous = await connect()
    try {
      await previous.query('DELETE FROM managed_schema_version WHERE version = 9')
      if (!existingColumns) {
        await previous.query(`
          ALTER TABLE managed_report DROP COLUMN data_key, DROP COLUMN storage_encrypted;
          ALTER TABLE managed_bundle DROP COLUMN data_key, DROP COLUMN storage_encrypted;
          ALTER TABLE managed_user DROP COLUMN gh_tokens_encrypted;
          DROP TABLE managed_storage_encryption;`)
      }
    } finally { await previous.release() }
    for (let restart = 0; restart < 2; restart++) {
      queries.length = 0
      const reopened = await openPostgresManagedDb(connect, { storageEncryptionKey: storageTestKey })
      const altered = queries.filter(sql => /^ALTER TABLE managed_(report|bundle|user)\b/u.test(sql))
      assert.equal(altered.length, restart === 0 ? 3 : 0, 'installed storage columns require no exclusive table locks on later starts')
      try {
        assert.deepEqual(await reopened.getStorageEncryption(), state)
        assert.deepEqual(await reopened.getStorageRow('bundle', id), row, 'upgrading preserves rows and wrapped keys')
      } finally { await reopened.close() }
    }
  })
}

test('Postgres concurrent activation rejects a different key without replacing the installation marker', async t => {
  const { db, connect } = await database(t, { storageEncryptionKey: storageTestKey })
  const other = await openPostgresManagedDb(connect, { storageEncryptionKey: parseStorageKey(randomBytes(32).toString('base64')) })
  try {
    const [enabled, rejected] = await Promise.allSettled([db.enableStorageEncryption(), other.enableStorageEncryption()])
    assert.equal(enabled.status, 'fulfilled')
    assert.equal(rejected.status, 'rejected')
    assert.match(rejected.reason.message, /encryption key/u)
    assert.deepEqual(await db.getStorageEncryption(), enabled.value)
    await assert.rejects(other.getStorageEncryption(), /encryption key/u)
  } finally { await other.close() }
})

test('Postgres report uploads reuse content across instances and upgrade without removing legacy copies', async t => {
  const { db, connect } = await database(t)
  const previous = await connect()
  try { await previous.query('DROP INDEX managed_report_hash_idx; DELETE FROM managed_schema_version WHERE version = 8;') }
  finally { await previous.release() }
  const other = await openPostgresManagedDb(connect)
  try { await checkReportDedup(db, other) }
  finally { await other.close() }
  const upgraded = await connect()
  try { assert.equal((await upgraded.query("SELECT indexname FROM pg_indexes WHERE indexname = 'managed_report_hash_idx'")).rows.length, 1) }
  finally { await upgraded.release() }
})

test('Postgres indexes reports and bundles by repository on upgrade', async t => {
  const { connect } = await database(t)
  const previous = await connect()
  try { await previous.query('DROP INDEX managed_report_repo_idx; DROP INDEX managed_bundle_repo_idx; DELETE FROM managed_schema_version WHERE version = 31;') }
  finally { await previous.release() }
  await (await openPostgresManagedDb(connect)).close()
  const upgraded = await connect()
  try {
    assert.deepEqual((await upgraded.query("SELECT indexname FROM pg_indexes WHERE indexname IN ('managed_report_repo_idx', 'managed_bundle_repo_idx') ORDER BY indexname")).rows.map(row => row.indexname),
      ['managed_bundle_repo_idx', 'managed_report_repo_idx'])
  } finally { await upgraded.release() }
})

test('Postgres bundle slugs migrate deterministically, persist, and resolve upload collisions', async t => {
  const { db, connect } = await database(t)
  const ids = ['11111111-1111-4111-8111-123456789abc', '22222222-2222-4222-8222-123456789abc']
  for (const id of ids) await db.insertBundle({ id, integrity: id, filename: `${id}.map`, kind: 'sourcemap', byteSize: 1, repoId: null, uploadedBy: null }, 100)
  assert.deepEqual((await db.listBundles()).map(bundle => bundle.slug), ['123456789abc', ids[1]])
  const old = await connect()
  try { await old.query('ALTER TABLE managed_bundle DROP COLUMN slug; DELETE FROM managed_schema_version WHERE version = 6;') }
  finally { await old.release() }
  const upgraded = await openPostgresManagedDb(connect)
  try {
    assert.deepEqual((await upgraded.listBundles()).map(bundle => bundle.slug), ['123456789abc', ids[1]])
    await upgraded.deleteBundle(ids[0])
  } finally { await upgraded.close() }
  const reopened = await openPostgresManagedDb(connect)
  try { assert.equal((await reopened.getBundle(ids[1])).slug, ids[1]) }
  finally { await reopened.close() }
})

test('Postgres upgrades existing databases for durable, revocable workspace shares', async t => {
  const { db, connect } = await database(t)
  const userId = await db.upsertUser(identity(1), 1)
  await db.setUserRole(userId, 'manage')
  await db.createSession({ id: 'session', userId, csrfToken: 'csrf', expiresAt: 100 }, 1)
  await db.createTeam('team', 'Team', 1)
  await db.setTeamMember('team', userId, { security: true, dependencies: true })
  // Simulate an existing installation predating the share table migration.
  const old = await connect()
  try {
    await old.query('DROP TABLE managed_workspace_share; DELETE FROM managed_schema_version WHERE version = 4;')
  } finally { await old.release() }
  const upgraded = await openPostgresManagedDb(connect)
  try {
    assert.equal(await upgraded.createWorkspaceShare('session', 2, 'team', 'token-hash'), true)
    assert.equal(await upgraded.createWorkspaceShare('session', 100, 'team', 'expired-session-token'), false)
    assert.equal(await upgraded.createWorkspaceShare('session', 2, 'missing', 'foreign-token'), false)
    const snapshot = await upgraded.getWorkspaceShare('token-hash')
    assert.equal(snapshot.team.id, 'team')
    assert.equal(snapshot.user.role, 'view')
    await db.deleteSession('session')
    assert.ok(await upgraded.getWorkspaceShare('token-hash'), 'public link survives issuer logout')
    await db.setUserRole(userId, 'view')
    assert.equal(await upgraded.getWorkspaceShare('token-hash'), null)
    await db.setUserRole(userId, 'manage')
    await db.createSession({ id: 'session', userId, csrfToken: 'csrf', expiresAt: 100 }, 3)
    assert.equal(await upgraded.revokeWorkspaceShares('session', 4, 'team'), true)
    assert.equal(await upgraded.getWorkspaceShare('token-hash'), null)
    assert.equal((await db.listUsers()).length, 1, 'sharing never creates a login identity')
  } finally { await upgraded.close() }
})

test('Postgres recovers the configured sole No access user on login only', async t => {
  const { db } = await database(t)
  await checkInitialAdminRecovery(db)
})

test('Postgres initial admin does not restore revoked roles when other users exist', async t => {
  const { db, connect } = await database(t)
  const [first] = await Promise.all([
    db.upsertUser(identity(7), 1, 7), db.upsertUser(identity(8), 2, 8), db.upsertUser(identity(7), 3, 7),
  ])
  assert.deepEqual((await db.listUsers()).map(user => user.role), ['admin', 'none'])
  await db.setUserRole(first, 'none')
  const reopened = await openPostgresManagedDb(connect)
  try {
    await reopened.upsertUser(identity(7), 4, 7)
    await reopened.upsertUser(identity(9), 5, 9)
    assert.deepEqual((await reopened.listUsers()).map(user => user.role), ['none', 'none', 'none'])
  } finally { await reopened.close() }
})

test('Postgres rejects initial-admin promotion once a nonmatching user has registered', async t => {
  const { db } = await database(t)
  await Promise.all([db.upsertUser(identity(1), 1, 7), db.upsertUser(identity(7), 2, 7)])
  assert.deepEqual((await db.listUsers()).map(user => user.role), ['none', 'none'])
})

test('Postgres initial-admin population check runs only for a matching No access login', async t => {
  const { db, queries } = await database(t)
  const userId = await db.upsertUser(identity(7), 1)
  for (const [role, configuredId] of [['none', null], ['none', 8], ['view', 7], ['triage', 7], ['manage', 7], ['admin', 7], ['none', 7]]) {
    await db.setUserRole(userId, role)
    queries.length = 0
    await db.upsertUser(identity(7), 2, configuredId)
    const checks = queries.filter(sql => /NOT EXISTS\s*\(SELECT 1 FROM managed_user/iu.test(sql))
    assert.equal(checks.length, role === 'none' && configuredId === 7 ? 1 : 0,
      `population check for role=${role}, configuredId=${configuredId}`)
  }
})

test('Postgres recovery and registration serialize across managed instances', async t => {
  for (const recoveryFirst of [true, false]) {
    const { db, connect } = await database(t)
    await db.upsertUser(identity(7), 1)
    const other = await openPostgresManagedDb(connect)
    try {
      const recovery = () => db.upsertUser(identity(7), 2, 7)
      const signup = () => other.upsertUser(identity(8), 2, 7)
      await Promise.all(recoveryFirst ? [recovery(), signup()] : [signup(), recovery()])
      assert.deepEqual(Object.fromEntries((await db.listUsers()).map(user => [user.login, user.role])), {
        user7: recoveryFirst ? 'admin' : 'none', user8: 'none',
      })
    } finally { await other.close() }
  }
})

test('Postgres report batches snapshot sessions, scoped grants, and metadata with constant SQL round trips', async t => {
  const { db, queries } = await database(t)
  const admin = await db.upsertUser(identity(1), 1), viewer = await db.upsertUser(identity(2), 2)
  await db.setUserRole(viewer, 'view')
  await db.createSession({ id: 'session', userId: viewer, csrfToken: 'csrf', expiresAt: 1000 }, 2)
  await db.selectRepo({ repoId: 7, fullName: 'org/repo', private: true, installationId: null, defaultBranch: 'main', htmlUrl: '', addedBy: admin }, 3)
  for (const [team, path, permissions] of [
    ['app', 'packages/app', { dependencies: false, security: true }],
    ['sub', 'packages/app/sub', { dependencies: true, security: false }],
  ]) {
    await db.createTeam(team, team, 3)
    await db.setTeamRepo(team, 7, path)
    await db.setTeamMember(team, viewer, permissions)
  }
  const ids = []
  for (let i = 0; i < 32; i++) {
    const id = `r-${i}`
    await db.insertReport({ id, filename: `${id}.json`, contentType: 'application/json', byteSize: 100, sha256: id,
      uploadedBy: admin, uploadedByLogin: 'user1', repoId: 7, repoDirectory: i % 2 === 0 ? 'packages/app' : 'packages/app/sub',
      analyzer: null, visible: true, bundleId: null, bundleIntegrity: null }, 4)
    ids.push(id)
  }
  queries.length = 0
  const single = await db.getReportAccessSnapshot('session', 10, ids.slice(0, 1))
  const count = queries.length
  assert.equal(single.reports.length, 1)
  assert.equal(count, 1, 'one statement: the session, the bulk report grants and the links together')
  queries.length = 0
  const batch = await db.getReportAccessSnapshot('session', 10, [...ids, ids[0], 'missing'])
  assert.equal(queries.length, count)
  assert.ok(!queries[0].startsWith('BEGIN'))
  assert.equal(batch.reports.length, ids.length)
  for (const [index, id] of ids.entries()) {
    const report = batch.reports.find(entry => entry.id === id)
    assert.deepEqual(report.permissions, { dependencies: index % 2 !== 0, security: true })
    assert.equal(report.repo.github, 'org/repo')
  }
  queries.length = 0
  assert.equal(await db.userCanReadReport(viewer, ids[0]), true)
  assert.deepEqual(await db.reportPermissionsFor(viewer, ids[1]), { dependencies: true, security: true })
  assert.equal(queries.length, 2, 'single-statement reads take no transaction')
  queries.length = 0
  const app = await db.getTeamReportAccessSnapshot('session', 10, 'app')
  assert.equal(queries.length, 1, 'one statement: session, membership, reports, repository scopes and links')
  assert.deepEqual(app.repositories, [{ repoId: 7, github: 'org/repo', path: 'packages/app' }])
  assert.equal(app.reports.length, 32)
  assert.ok(app.reports.every(report => !report.permissions.dependencies && report.permissions.security))
  const sub = await db.getTeamReportAccessSnapshot('session', 10, 'sub')
  assert.equal(sub.reports.length, 16)
  assert.ok(sub.reports.every(report => report.permissions.dependencies && !report.permissions.security))
  assert.equal((await db.getTeamReportAccessSnapshot('session', 10, 'missing')).teamId, null)
  await db.setReportVisible(ids[0], false)
  for (const role of ['manage', 'admin']) {
    await db.setUserRole(viewer, role)
    assert.equal((await db.getTeamReportAccessSnapshot('session', 10, 'app')).reports.length, 31, 'aggregate excludes hidden reports for privileged users')
    assert.equal((await db.getTeamReportAccessSnapshot('session', 10, 'app', ids[0])).reports.length, 1, 'hidden selection loads only the individually authorized report')
    assert.equal((await db.getTeamReportAccessSnapshot('session', 10, 'app', ids[1])).reports.length, 31, 'published selections still classify the whole workspace')
  }
  await db.setUserRole(viewer, 'view')
  assert.equal((await db.getTeamReportAccessSnapshot('session', 10, 'app', ids[0])).reports.length, 31)
  await db.setTeamRepo('app', 7, 'elsewhere')
  await db.removeTeamRepo('app', 7, 'packages/app')
  await db.removeTeamMember('sub', viewer)
  assert.deepEqual((await db.getReportAccessSnapshot('session', 10, ids)).reports, [])
  await db.setUserRole(viewer, 'admin')
  assert.equal((await db.getReportAccessSnapshot('session', 10, ids)).reports.length, ids.length)
  assert.equal(await db.getReportAccessSnapshot('session', 1000, ids), null)
  await db.deleteSession('session')
  assert.equal(await db.getReportAccessSnapshot('session', 10, ids), null)
})

test('Postgres managed store: auth, scopes, uploads, history, comments, and restart', async t => {
  const { db, connect } = await database(t)
  const [admin, user] = await Promise.all([db.upsertUser(identity(1), 10), db.upsertUser(identity(2), 11)])
  assert.deepEqual((await db.listUsers()).map(u => u.role), ['none', 'none'])
  await db.setUserRole(admin, 'admin')
  assert.equal(await db.upsertUser(identity(1), 12), admin)
  await db.setUserRole(user, 'manage')
  await db.createSession({ id: 's', userId: user, csrfToken: 'csrf', expiresAt: 1000 }, 20)
  assert.equal((await db.sessionWithUser('s', 21)).user.id, user)
  assert.equal(await db.sessionWithUser('s', 1001), null)
  await db.setUserTokens(user, { accessToken: 'token', refreshToken: null, expiresAt: 500 })
  assert.equal((await db.getUserTokens(user)).accessToken, 'token')
  assert.equal(await db.getUserGithubId(admin), 1)
  assert.equal(await db.getUserGithubId(user), 2)
  assert.equal(await db.getUserGithubId('missing'), null)
  await db.selectRepo({ repoId: 1, fullName: 'Owner/Repo', private: true, installationId: 2, defaultBranch: 'main', htmlUrl: 'https://github.com/Owner/Repo', addedBy: admin }, 30)
  const team = randomUUID()
  assert.equal(await db.createTeam(team, 'team', 30), true)
  assert.equal(await db.createTeam(randomUUID(), 'team', 30), false)
  await db.setTeamMember(team, user, { dependencies: true, security: true })
  await db.setTeamRepo(team, 1, 'src')
  assert.equal(await db.userCanReadRepoPath(user, 1, 'src/sub'), true)
  assert.equal(await db.userCanReadRepoPath(user, 1, 'src-other'), false)
  const bundle = randomUUID(), report = randomUUID()
  await db.insertBundle({ id: bundle, integrity: 'sha512-abc', filename: 'source.map', kind: 'sourcemap', byteSize: 20, uploadedBy: admin, uploadedByLogin: 'user1', repoId: 1, repoDirectory: 'src' }, 40)
  await db.insertReport({ id: report, filename: 'report.json', contentType: 'application/json', byteSize: 30, sha256: 'hash', uploadedBy: admin, uploadedByLogin: 'user1', repoId: 1, repoDirectory: 'src', analyzer: null, visible: true, bundleId: null, bundleIntegrity: 'sha512-abc' }, 41)
  await db.linkReportsToBundle('sha512-abc', bundle, user)
  assert.equal((await db.listReports(user))[0].bundleId, bundle)
  assert.equal((await db.getReport(report)).bundleId, bundle)
  assert.deepEqual(await db.listReportFilenamesWithBundleHash(bundle, 'hash'), ['report.json'])
  assert.deepEqual(await db.listReportFilenamesWithBundleHash(bundle, 'other'), [])
  const forBundle = { id: report, filename: 'report.json', bundleId: bundle, readable: true }
  assert.deepEqual(await db.listReportsForBundle(bundle, 'sha512-other'), [forBundle])
  assert.deepEqual(await db.listReportsForBundle(randomUUID(), 'sha512-abc'), [forBundle])
  assert.deepEqual(await db.listReportsForBundle(randomUUID(), 'sha512-other'), [])
  assert.deepEqual(await db.listReportsForBundle(bundle, 'sha512-abc', user), [forBundle], 'read through the team\'s src grant')
  await db.setReportRepo(report, 1, 'elsewhere')
  assert.deepEqual(await db.listReportsForBundle(bundle, 'sha512-abc', user), [{ ...forBundle, readable: false }])
  await db.setReportRepo(report, 1, 'src')
  assert.deepEqual(await db.listReportsForRepo(1), [{ id: report, filename: 'report.json', sha256: 'hash', bundleId: bundle }])
  assert.equal((await db.listReports())[0].id, report)
  assert.equal((await db.listBundles(user))[0].byteSize, 20)
  assert.equal((await db.getBundleByIntegrity('sha512-abc')).id, bundle)
  assert.equal(await db.userCanReadBundle(user, bundle), true)
  assert.equal(await db.userCanReadReport(user, report), true)
  assert.deepEqual(await db.reportPermissionsFor(user, report), { dependencies: true, security: true })
  const teamReport = (await db.listTeamsForUser(user))[0].reports[0]
  assert.equal(teamReport.id, report)
  assert.equal(teamReport.repoFullName, 'Owner/Repo')
  assert.equal(teamReport.repoDirectory, 'src')
  assert.equal((await db.listTeams())[0].members[0].userId, user)
  assert.equal((await db.listActivityReports(user))[0].reportId, report)
  assert.equal((await db.listRepoScopesForUser(user))[0].repoId, 1)
  await db.setTriageEntries([['f', { color: 'red' }]], user, 'user2', 50, report)
  await db.setTriage('f', { color: 'blue' }, user, 'user2', 51)
  await db.setTriage('f', null, user, 'user2', 52)
  assert.equal((await db.listTriageHistory('f', 10)).length, 2)
  assert.deepEqual((await db.listTriageHistory('f', 10)).map(({ actorId, actorLogin, actorName }) => ({ actorId, actorLogin, actorName })), [
    { actorId: user, actorLogin: 'user2', actorName: null }, { actorId: user, actorLogin: 'user2', actorName: null },
  ])
  assert.equal((await db.listTriage(['f']))[0].color, null)
  const comment = await db.createComment({ findingId: 'f', body: 'hello', authorId: user, authorLogin: 'user2', reportId: report }, 60)
  const edits = await Promise.all(['one', 'two'].map(body => db.editComment(comment.id, user, 'user2', body, 1, report, 61)))
  assert.equal(edits.filter(e => e === 'conflict').length, 1)
  assert.equal((await db.getComment(comment.id)).version, 2)
  await db.recordActivity({ kind: 'visibility', actor: 'user2', actorId: user, action: 'published', reportId: report }, 70)
  const query = { page: 1, limit: 20, kind: 'all', query: '', contexts: null }
  assert.equal((await db.listActivity(query)).total, 7)
  const scoped = await db.listActivity({ ...query, query: 'hello', userId: user, contexts: [{ finding: 'f', reportId: report, report: 'report.json', repo: 'Owner/Repo' }] })
  assert.equal(scoped.total, 0, 'comment bodies do not leak to history')
  assert.equal((await db.listActivity({ ...query, userId: user, contexts: [] })).total, 3)
  // A page's rows carry the total; past the last page, it is counted and the last page read.
  const past = await db.listActivity({ ...query, limit: 3, page: 99 })
  assert.deepEqual([past.total, past.page, past.history.length], [7, 3, 1])
  assert.deepEqual(past.history[0], (await db.listActivity({ ...query, limit: 3, page: 3 })).history[0])
  assert.equal(Object.hasOwn(past.history[0], 'total'), false, 'the total is not an entry field')
  assert.deepEqual(past.filters, (await db.listActivity(query)).filters)
  assert.deepEqual(past.filters.repos, ['Owner/Repo'])
  assert.deepEqual(past.filters.users.map(({ id, login, detail }) => [id, login, detail]), [[`user:${admin}`, 'user1', null], [`user:${user}`, 'user2', null]])
  assert.deepEqual({ ...await db.getUser(user) }, { id: user, login: 'user2', name: null, avatarUrl: null, role: (await db.listUsers()).find(u => u.id === user).role })
  assert.equal(await db.getUser('missing'), null)
  assert.equal((await db.listUsers()).find(u => u.id === user).lastActivityAt, 70)
  // Each actor by the name they chose, as it is now, as the selector has them.
  await db.upsertUser({ ...identity(2), name: 'User Two' }, 71)
  const named = await db.listActivity({ ...query, query: 'user two' })
  assert.deepEqual(named.history.map(entry => entry.action), ['published', 'edited a comment', 'added a comment', 'cleared triage', 'updated triage'])
  assert.ok(named.history.every(entry => entry.actorId === user && entry.actor === 'user2' && entry.actorName === 'User Two'))
  assert.deepEqual(named.filters.users.map(({ userId, name }) => [userId, name]), [[admin, null], [user, 'User Two']])
  const restarted = await openPostgresManagedDb(connect)
  assert.equal((await restarted.sessionWithUser('s', 80)).user.id, user)
  await restarted.close()
  assert.equal(await db.deleteTriage(['f']), 1)
  assert.deepEqual(await db.listComments(['f']), [])
  assert.equal(await db.renameTeam(team, 'renamed', 80), 'ok')
  await db.setTeamRepo(team, 1, null)
  assert.equal((await db.listTeams())[0].repos.length, 1)
  assert.equal(await db.deleteExpiredSessions(1001), 1)
  assert.equal(await db.deleteBundle(bundle), true)
  assert.equal((await db.listReports())[0].bundleId, null)
  assert.equal(await db.deleteReport(report), true)
  assert.equal(await db.deleteTeam(team), true)
  assert.equal(await db.deleteRepo(1), true)
})

test('Postgres batch rollback preserves current triage and history', async t => {
  const { db } = await database(t)
  const user = await db.upsertUser(identity(1), 1)
  await assert.rejects(db.setTriageEntries([['f', { color: 'red' }]], 'missing-user', null, 2))
  assert.deepEqual(await db.listTriage(['f']), [])
  assert.deepEqual(await db.listTriageHistory('f', 10), [])
  await db.setTriage('f', { color: 'green' }, user, 'user1', 3)
  assert.equal((await db.listTriageHistory('f', 10)).length, 1)
})

test('Postgres preserves undated comments, deletion history, and user filters', async t => {
  const { db } = await database(t)
  const author = await db.upsertUser(identity(1), 1)
  const other = await db.upsertUser(identity(2), 2)
  const dated = await db.createComment({ findingId: 'f', body: 'dated', authorId: author, authorLogin: 'user1' }, 10)
  const undated = await db.createComment({ findingId: 'f', body: 'undated', authorId: other, authorLogin: 'user2', createdAt: null }, 20)
  assert.equal(undated.createdAt, null)
  assert.equal(undated.updatedAt, null)
  assert.deepEqual((await db.listComments(['f'])).map(c => c.id), [undated.id, dated.id])
  const query = { page: 1, limit: 20, kind: 'all', query: '', contexts: null, actor: `user:${other}` }
  const filtered = await db.listActivity(query)
  assert.equal(filtered.total, 1)
  assert.equal(filtered.history[0].actor, 'user2')
  assert.deepEqual(filtered.filters.users.map(u => u.login), ['user1', 'user2'])
  assert.equal(await db.deleteComment(undated.id, author, 'user1', 1, '', 30), 'forbidden')
  assert.equal(await db.deleteComment(undated.id, other, 'user2', 2, '', 30), 'conflict')
  assert.equal(await db.deleteComment(undated.id, other, 'user2', 1, '', 30), 'deleted')
  assert.equal((await db.listActivity(query)).history[0].action, 'deleted a comment')
  assert.equal(await db.deleteComment(dated.id, author, 'user1', 1, '', 31), 'deleted')
  assert.deepEqual(await db.listComments(['f']), [])
  assert.deepEqual(await db.listCommentedFindingIds(['f']), ['f'])
  assert.equal(await db.deleteTriage(['f']), 1, 'purge includes findings with only comment audit events')
  assert.deepEqual(await db.listCommentedFindingIds(['f']), [])
})

test('Postgres admins can delete unattributed comments with version checks and their own audit identity', async t => {
  const { db, connect } = await database(t)
  const admin = await db.upsertUser(identity(1), 1), user = await db.upsertUser(identity(2), 2)
  await db.setUserRole(user, 'manage')
  await db.setUserRole(admin, 'admin')
  const input = { findingId: 'f', body: 'imported', authorId: null, authorLogin: null }
  const imported = await db.createComment(input, 10)
  assert.equal(await db.deleteComment(imported.id, user, 'user2', 1, '', 20), 'forbidden')
  assert.equal(await db.deleteComment(imported.id, admin, 'user1', 2, '', 20), 'conflict')
  assert.equal(await db.editComment(imported.id, admin, 'user1', 'claimed', 1, '', 20), 'forbidden')
  assert.equal(await db.deleteComment(imported.id, admin, 'user1', 1, '', 20), 'deleted')
  assert.equal(await db.getComment(imported.id), null)
  const history = await db.listActivity({ page: 1, limit: 20, kind: 'all', query: '', contexts: null })
  assert.equal(history.total, 2, 'forbidden and conflicting changes add no events')
  assert.equal(history.history[0].actor, 'user1')
  assert.equal(history.history[0].action, 'deleted a comment')
  const orphan = await db.createComment({ ...input, authorId: user, authorLogin: 'user2' }, 21)
  assert.equal(await db.deleteComment(orphan.id, admin, 'user1', 1, '', 22), 'forbidden')
  const connection = await connect()
  try { await connection.query('DELETE FROM managed_user WHERE id = $1', [user]) } finally { await connection.release() }
  assert.equal(await db.deleteComment(orphan.id, admin, 'user1', 1, '', 23), 'deleted')
  const next = await db.createComment(input, 24)
  await db.setUserRole(admin, 'manage')
  assert.equal(await db.deleteComment(next.id, admin, 'user1', 1, '', 25), 'forbidden', 'role comes from the current database row')
})

test('Postgres upgrades existing managed databases for report-source lookup without losing data', async t => {
  const { db, connect } = await database(t)
  const user = await db.upsertUser(identity(1), 1)
  const previous = await connect()
  try {
    await previous.query('DROP INDEX managed_report_bundle_hash_idx; DELETE FROM managed_schema_version WHERE version = 2;')
  } finally { await previous.release() }
  for (let i = 0; i < 2; i++) {
    const reopened = await openPostgresManagedDb(connect)
    assert.equal((await reopened.listUsers()).find(row => row.id === user).login, 'user1')
    await reopened.close()
  }
  const upgraded = await connect()
  try {
    assert.equal((await upgraded.query("SELECT indexname FROM pg_indexes WHERE indexname = 'managed_report_bundle_hash_idx'")).rows.length, 1)
    assert.equal((await upgraded.query('SELECT version FROM managed_schema_version WHERE version = 2')).rows.length, 1)
  } finally { await upgraded.release() }
})

test('Postgres bundle advisories use only security grants on the bundle repository', async t => {
  const { db } = await database(t)
  const user = await db.upsertUser(identity(1), 1)
  await db.setUserRole(user, 'view')
  await db.selectRepo({ repoId: 7, fullName: 'org/repo', private: true, installationId: null, defaultBranch: 'main', htmlUrl: '', addedBy: user }, 2)
  await db.insertBundle({ id: 'bundle', integrity: 'sha512-test', filename: 'test.stasis.code.br', kind: 'stasis', byteSize: 12, uploadedBy: user, uploadedByLogin: 'user1', repoId: 7 }, 2)
  for (const team of ['security', 'dependencies']) {
    await db.createTeam(team, team, 2)
    await db.setTeamRepo(team, 7, null)
    await db.setTeamMember(team, user, { dependencies: team === 'dependencies', security: team === 'security' })
  }
  assert.equal(await db.userCanReadBundleAdvisories(user, 'bundle', null), true)
  assert.equal(await db.userCanReadBundleAdvisories(user, 'bundle', 'security'), true)
  assert.equal(await db.userCanReadBundleAdvisories(user, 'bundle', 'dependencies'), false)
  assert.equal(await db.userCanReadBundleAdvisories(user, 'missing', null), false)
  await db.removeTeamRepo('security', 7)
  assert.equal(await db.userCanReadBundleAdvisories(user, 'bundle', null), false)
})

test('Postgres upgrades existing databases and retains GitHub metadata across restarts without eviction', async t => {
  const { connect, db } = await database(t)
  await db.close()
  const connection = await connect()
  try { await connection.query('DROP TABLE managed_github_metadata, managed_github_repository_visibility; DELETE FROM managed_schema_version WHERE version IN (10, 14);') } finally { await connection.release() }
  const upgraded = await openPostgresManagedDb(connect)
  const { checkGithubMetadataStore } = await import('./_managed-github-metadata.js')
  const merged = await checkGithubMetadataStore(upgraded)
  await upgraded.close()
  const reopened = await openPostgresManagedDb(connect)
  try {
    assert.deepEqual(await reopened.listGithubMetadata([merged.key]), [merged])
    assert.deepEqual(await reopened.listGithubRepositoryVisibility([8]), [{ repoId: 8, github: 'Org/Public', public: true, checkedAt: 1 }])
  }
  finally { await reopened.close() }
})

test('Postgres adds the commit and tag caches to existing databases and retains them across restarts', async t => {
  const { connect, db } = await database(t)
  await db.selectRepo({ repoId: 7, fullName: 'Org/Repo', private: true, installationId: null, defaultBranch: 'main', htmlUrl: '', addedBy: null }, Date.now())
  await db.close()
  const connection = await connect()
  try { await connection.query('DROP TABLE managed_github_tag_listing, managed_github_tag, managed_github_commit; DELETE FROM managed_schema_version WHERE version = 25;') } finally { await connection.release() }
  const upgraded = await openPostgresManagedDb(connect)
  const { checkGithubCommitStore } = await import('./_managed-github-metadata.js')
  const commit = await checkGithubCommitStore(upgraded)
  await upgraded.close()
  const reopened = await openPostgresManagedDb(connect)
  try {
    assert.deepEqual(await reopened.listGithubCommits([commit.key]), [commit])
    assert.deepEqual(await reopened.listGithubCommitTags([commit.key]), [{ key: commit.key, name: 'v1' }])
  }
  finally { await reopened.close() }
})

test('Postgres adds the upstream cache to existing databases and retains it across restarts', async t => {
  const { connect, db } = await database(t)
  await db.close()
  const connection = await connect()
  try { await connection.query('DROP TABLE managed_upstream_cache; DELETE FROM managed_schema_version WHERE version = 21;') } finally { await connection.release() }
  const upgraded = await openPostgresManagedDb(connect)
  const { checkUpstreamCacheStore } = await import('./_managed-upstream-cache.js')
  const { key, value } = await checkUpstreamCacheStore(upgraded)
  await upgraded.close()
  const reopened = await openPostgresManagedDb(connect)
  try { assert.equal(await reopened.getUpstreamCacheEntry(key), value) }
  finally { await reopened.close() }
})

test('Postgres adds closure reasons and attempts to an existing metadata table without discarding its cache', async t => {
  const { connect, db } = await database(t)
  const cached = { key: '7:issue:9', title: 'Legacy issue', description: 'Retained body', status: 'closed', stateReason: null, fetchedAt: 1, attemptedAt: null }
  await db.setGithubMetadata([cached])
  await db.close()
  const connection = await connect()
  try { await connection.query('ALTER TABLE managed_github_metadata DROP COLUMN state_reason, DROP COLUMN attempted_at; DROP TABLE managed_github_repository_visibility; DELETE FROM managed_schema_version WHERE version = 14;') }
  finally { await connection.release() }
  for (let i = 0; i < 2; i++) {
    const upgraded = await openPostgresManagedDb(connect)
    try {
      assert.deepEqual(await upgraded.listGithubMetadata([cached.key]), [cached])
      cached.stateReason = 'completed'
      cached.fetchedAt++
      await upgraded.setGithubMetadata([cached])
      cached.attemptedAt = 100 + i
      await upgraded.recordGithubMetadataAttempts([cached.key], cached.attemptedAt)
    } finally { await upgraded.close() }
  }
})

test('Postgres annotation revisions track visible changes across connections, trimming and purges', async t => {
  const { db, connect } = await database(t)
  const peer = await openPostgresManagedDb(connect, { triageHistoryLimit: 1 })
  t.after(() => peer.close())
  const initial = await db.getAnnotationRevision(['finding'], [])
  await peer.setTriage('hidden', { color: 'red' }, null, null, 1)
  assert.equal(await db.getAnnotationRevision(['finding'], []), initial)
  await peer.setTriage('finding', { color: 'red' }, null, null, 1)
  const red = await db.getAnnotationRevision(['finding'], [])
  assert.notEqual(red, initial)
  await peer.setTriage('finding', { color: 'blue' }, null, null, 1)
  assert.notEqual(await db.getAnnotationRevision(['finding'], []), red)
  const blue = await db.getAnnotationRevision(['finding'], [])
  await peer.setTriage('finding', { color: 'blue' }, null, null, 2)
  assert.equal(await db.getAnnotationRevision(['finding'], []), blue)
  await peer.createComment({ findingId: 'finding', body: 'note', authorId: null, authorLogin: null }, 3)
  assert.notEqual(await db.getAnnotationRevision(['finding'], []), blue)
  await peer.deleteTriage(['finding'])
  assert.equal(await db.getAnnotationRevision(['finding'], []), initial)
  await peer.setTriage('finding', { color: 'red' }, null, null, 1)
  assert.notEqual(await db.getAnnotationRevision(['finding'], []), red)
})

test('Postgres finding catalog pages use stable IDs and continue after deleting the cursor report', async t => {
  const { db } = await database(t)
  const user = await db.upsertUser(identity(1), 1)
  const store = memoryStore()
  const ids = []
  for (let i = 0; i < 4; i++) ids.push(await seedReport(db, store, user, null))
  ids.sort()
  const first = await db.listFindingCatalogReports('', 2)
  assert.deepEqual(first.map(row => row.id), ids.slice(0, 2))
  assert.ok(first.every(row => typeof row.byteSize === 'number' && row.byteSize > 0))
  await db.deleteReport(first[1].id)
  const second = await db.listFindingCatalogReports(first[1].id, 2)
  assert.deepEqual(second.map(row => row.id), ids.slice(2))
  assert.deepEqual(await db.listFindingCatalogReports(second[1].id, 2), [])
})

test('Postgres workspace triage imports compare and write atomically with other triage writers', async t => {
  const { db, queries } = await database(t)
  const id = await db.upsertUser(identity(1), 1)
  const actor = { id, login: 'user1' }
  const reportId = await seedReport(db, memoryStore(), id, null)
  // Stored where the report sits: on the report itself, as it is in no repository.
  const f = onReport(reportId, 'f')
  const initial = await db.getImportTriage(reportId, ['f'])
  const expected = { f: initial.f.version }
  const results = await Promise.all([
    db.importTriage([['f', { color: 'red', comment: 'Imported' }]], expected, actor, reportId, 2),
    db.importTriage([['f', { color: 'blue', comment: 'Other import' }]], expected, actor, reportId, 3),
  ])
  assert.deepEqual(results, [true, false])
  assert.equal((await db.listTriage([f]))[0].color, 'red')
  assert.equal((await db.listComments([f])).length, 1)
  assert.equal((await db.listComments([f]))[0].authorId, null)
  assert.ok(queries.some(query => query.includes('pg_advisory_xact_lock')))
  const snapshot = await db.getImportTriage(reportId, ['f'])
  await db.setTriage(f, { color: 'green' }, id, 'user1', 4)
  assert.equal(await db.importTriage([['f', { color: 'blue' }]], { f: snapshot.f.version }, actor, reportId, 5), false)
  assert.equal((await db.listTriage([f]))[0].color, 'green')
  const missing = await db.getImportTriage(reportId, ['new-finding'])
  await db.deleteReport(reportId)
  assert.deepEqual(await db.getImportTriage(reportId, ['new-finding']), {}, 'a removed report has no place to read')
  assert.deepEqual(await db.listTriage([f]), [], 'what was written on a report in no repository goes with it')
  assert.equal(await db.importTriage([['new-finding', { comment: 'No orphan comment' }]], { 'new-finding': missing['new-finding'].version }, actor, reportId, 6), false)
  assert.equal((await db.listComments([onReport(reportId, 'new-finding'), 'new-finding'])).length, 0)
  assert.equal((await db.listTriage([onReport(reportId, 'new-finding'), 'new-finding'])).length, 0)
})

test('Postgres feed snapshots scope catalogs to the session and release read-only transactions', async t => {
  const { db, connect, queries } = await database(t)
  const peer = await openPostgresManagedDb(connect)
  t.after(() => peer.close())
  const user = await db.upsertUser(identity(1), 1)
  await db.setUserRole(user, 'view')
  await db.createSession({ id: 'feed-session', userId: user, csrfToken: 'csrf', expiresAt: 1000 }, 1)
  const read = () => db.getUserTeamFeedSnapshot('feed-session', 10)
  const initial = await read()
  assert.deepEqual(initial.user, { id: user, role: 'view' })
  await peer.createTeam('team', 'Team', 1)
  assert.equal((await read()).revision, initial.revision, 'nonmember teams do not notify')
  await peer.setTeamMember('team', user, { security: false, dependencies: false })
  const member = await read()
  assert.notEqual(member.revision, initial.revision)
  await peer.setTeamMember('team', user, { security: true, dependencies: false })
  assert.notEqual((await read()).revision, member.revision, 'empty-team grants notify')
  await peer.selectRepo({ repoId: 7, fullName: 'org/repo', private: false, installationId: null, defaultBranch: 'main', htmlUrl: '', addedBy: user }, 1)
  await peer.setTeamRepo('team', 7, 'app')
  const scoped = await read()
  await peer.insertReport({ id: 'hidden', filename: 'report.json', contentType: 'application/json', byteSize: 1,
    sha256: 'hidden', uploadedBy: user, repoId: 7, repoDirectory: 'outside', visible: true }, 1)
  assert.equal((await read()).revision, scoped.revision)
  await peer.insertReport({ id: 'report', filename: 'report.json', contentType: 'application/json', byteSize: 1,
    sha256: 'hash', uploadedBy: user, repoId: 7, repoDirectory: 'app', visible: true, bundleIntegrity: 'bundle-hash' }, 1)
  const content = await read()
  assert.notEqual(content.revision, scoped.revision)
  await peer.insertBundle({ id: 'bundle', integrity: 'bundle-hash', filename: 'bundle.stasis', kind: 'stasis', byteSize: 1, uploadedBy: user, repoId: 7, repoDirectory: 'app' }, 1)
  const bundled = await read()
  assert.notEqual(bundled.revision, content.revision)
  const beforeRepair = await db.listTeamsForUser(user)
  await peer.linkReportsToBundle('bundle-hash', 'bundle', user)
  const repaired = await read()
  const afterRepair = await db.listTeamsForUser(user)
  assert.notEqual(repaired.revision, bundled.revision, 'report-to-bundle repairs notify without changing the bundle catalog')
  assert.deepEqual(afterRepair[0].bundles, beforeRepair[0].bundles)
  assert.notEqual(afterRepair[0].reports[0].cacheKey, beforeRepair[0].reports[0].cacheKey)
  await peer.setTriage('finding', { color: 'red' }, user, 'user1', 1)
  queries.length = 0
  const annotated = await read()
  assert.equal(annotated.revision, repaired.revision, 'catalogs exclude annotations')
  assert.equal(queries.length, 1, 'one statement: the session, the revisions and every list of the catalog')
  assert.equal(queries.some(sql => /UPDATE|INSERT|DELETE/u.test(sql)), false)
  assert.deepEqual(annotated.teams, await db.listTeamsForUser(user), 'the catalog listTeamsForUser reads apart')
  await peer.removeTeamMember('team', user)
  assert.equal((await read()).revision, initial.revision)
  await peer.deleteSession('feed-session')
  assert.equal(await read(), null)
})


test('Postgres bundle directories scope catalogs, access, advisories, public links, and activity', async t => {
  const { db } = await database(t)
  await checkBundleLocations(db)
})

test('Postgres migrates bundle locations to root and preserves directory edits on restart', async t => {
  const { db, connect } = await database(t)
  await db.selectRepo({ repoId: 1, fullName: 'org/repo', private: true, installationId: null, defaultBranch: 'main', htmlUrl: '', addedBy: null }, 1)
  await db.insertBundle({ id: 'bundle', integrity: 'hash', filename: 'source.map', kind: 'sourcemap', byteSize: 1, repoId: 1, uploadedBy: null }, 1)
  const legacy = await connect()
  try { await legacy.query('ALTER TABLE managed_bundle DROP COLUMN repo_directory; DELETE FROM managed_schema_version WHERE version IN (7, 31);') }
  finally { await legacy.release() }
  const upgraded = await openPostgresManagedDb(connect)
  try {
    assert.equal((await upgraded.getBundle('bundle')).repoDirectory, '')
    await upgraded.setBundleRepo('bundle', 1, 'foo/sub')
  } finally { await upgraded.close() }
  const reopened = await openPostgresManagedDb(connect)
  try { assert.equal((await reopened.getBundleByIntegrity('hash')).repoDirectory, 'foo/sub') }
  finally { await reopened.close() }
})

test('Postgres upgrades and retains immutable managed issue references across connections', async t => {
  const { db, connect } = await database(t)
  const old = await connect()
  try { await old.query('DROP TABLE managed_finding_issue; DELETE FROM managed_schema_version WHERE version = 10;') } finally { await old.release() }
  const upgraded = await openPostgresManagedDb(connect)
  const userId = await upgraded.upsertUser(identity(1), 1)
  const claim = { findingId: 'finding', repoId: 7, repository: 'o/r', requestId: 'first', createdBy: userId, createdAt: 1 }
  const results = await Promise.all([upgraded.claimManagedIssue(claim), db.claimManagedIssue({ ...claim, requestId: 'second' })])
  assert.deepEqual(results, [true, false])
  assert.equal(await db.finishManagedIssue('finding', 'second', 'https://github.com/o/r/issues/2'), false)
  assert.equal(await upgraded.finishManagedIssue('finding', 'first', 'https://github.com/o/r/issues/1'), true)
  assert.equal(await db.finishManagedIssue('finding', 'first', 'https://github.com/o/r/issues/2'), false)
  await db.releaseManagedIssue('finding', 'first')
  await upgraded.close()
  const reopened = await openPostgresManagedDb(connect)
  try { assert.equal((await reopened.getManagedIssue('finding')).issueUrl, 'https://github.com/o/r/issues/1') }
  finally { await reopened.close() }
})

test('Postgres upload reconciliation waits under the writer lock before authorizing cleanup', async t => {
  const { db, queries } = await database(t)
  queries.length = 0
  assert.equal(await db.resolveBundleUpload('absent'), null)
  assert.equal(await db.resolveReportUpload('absent'), null)
  assert.equal(queries.filter(sql => sql.includes('pg_advisory_xact_lock')).length, 2)
})

test('Postgres warm schemas and single-statement reads avoid DDL and transaction round trips', async t => {
  const { connect, queries } = await database(t)
  queries.length = 0
  let opened = 0
  const db = await openPostgresManagedDb(() => { opened++; return connect() }, {}, true)
  t.after(() => db.close())
  assert.equal(queries.length, 1, 'the schema checked current in one read')
  assert.ok(queries.every(query => query.startsWith('SELECT')))
  opened = 0; queries.length = 0
  await db.withRequest(async () => {
    assert.deepEqual(await Promise.all([db.getReport('missing'), db.getBundle('missing'), db.getStorageRow('report', 'missing')]), [null, null, null])
  })
  assert.equal(opened, 1, 'concurrent operations reuse one request-owned connection without interleaving transactions')
  assert.equal(queries.length, 3)
  await db.withRequest(() => db.getReport('missing'))
  assert.equal(opened, 2, 'a completed invocation retains no sockets')
})

test('Postgres authentication retains last-seen updates without taking the global mutation lock', async t => {
  const { db, queries } = await database(t)
  const session = await setup(db)
  const id = hashToken(session.setCookie.split(';')[0].slice(4)), now = Date.now() + 100
  queries.length = 0
  assert.equal((await db.sessionWithUser(id, now)).user.id, session.userId)
  assert.equal(queries.length, 1, 'the session read and its presence recorded in one statement')
  assert.ok(queries.every(query => !query.includes('pg_advisory_xact_lock')))
  assert.equal((await db.listUsers()).find(user => user.id === session.userId).lastSeenAt, now)
})

test('Postgres bulk triage uses bounded queries and preserves no-ops, tombstones, and retention', async t => {
  const { db, queries } = await database(t)
  const entries = Array.from({ length: 100 }, (_, i) => [`f${i}`, { color: 'red', flagged: false }])
  queries.length = 0
  await db.setTriageEntries(entries, null, 'actor', 10)
  assert.equal(queries.length, 7, 'one read, upsert, history insert, and trim for the batch, plus transaction/lock')
  assert.equal((await db.listTriage(entries.map(([id]) => id))).length, 100)
  await db.setTriageEntries(entries, null, 'actor', 20)
  assert.equal((await db.listTriageHistory('f0', 10)).length, 1, 'no-op writes add no history')
  await db.setTriageEntries(entries.map(([id]) => [id, null]), null, 'actor', 30)
  await db.setTriageEntries(entries.map(([id]) => [id, { triage: 'done' }]), null, 'actor', 40)
  const history = await db.listTriageHistory('f0', 10)
  assert.deepEqual(history.map(event => event.at), [40, 30])
  assert.equal(history[1].flagged, null)
  assert.equal(history[1].color, null)
})

test('maintenance leases coordinate instances and an expired owner cannot release its successor', async t => {
  const { db, connect } = await database(t)
  const peer = await openPostgresManagedDb(connect)
  t.after(() => peer.close())
  assert.equal(await db.claimMaintenanceLease('first', 10, 100), true)
  assert.equal(await peer.claimMaintenanceLease('second', 20, 200), false)
  assert.equal(await peer.claimMaintenanceLease('second', 100, 200), true)
  await db.finishMaintenanceLease('first', 101)
  assert.equal(await db.claimMaintenanceLease('third', 102, 300), false)
  await peer.finishMaintenanceLease('second', 105)
  assert.equal(await db.claimMaintenanceLease('third', 105, 300), true)
})

test('Postgres bundle build admission is atomic across instances and recovers expired owners', async t => {
  const { db, connect, queries } = await database(t)
  const peer = await openPostgresManagedDb(connect)
  t.after(() => peer.close())
  await checkBundleBuildLeases(db, peer, async owner => {
    const connection = await connect()
    try { await connection.query('UPDATE managed_bundle_build_lease SET expires_at = 0 WHERE owner = $1', [owner]) }
    finally { await connection.release() }
  })
  queries.length = 0
  const claims = await Promise.all(Array.from({ length: 8 }, (_, i) => (i % 2 ? db : peer).claimBundleBuildLease(`user-${i}`, `owner-${i}`)))
  assert.equal(claims.filter(Boolean).length, 2)
  assert.equal(queries.filter(query => query.includes('pg_advisory_xact_lock')).length, 8, 'admission snapshots are serialized across connections')
  for (const [i, won] of claims.entries()) if (won) await db.releaseBundleBuildLease(`owner-${i}`)
  const duplicates = await Promise.all([db.claimBundleBuildLease('same-user', 'one'), peer.claimBundleBuildLease('same-user', 'two')])
  assert.equal(duplicates.filter(Boolean).length, 1)
})

test('Postgres upgrades build leases once without hot-start DDL', async t => {
  const { connect, queries } = await database(t)
  const previous = await connect()
  try { await previous.query('DROP TABLE managed_bundle_build_lease; DELETE FROM managed_schema_version WHERE version = 13;') }
  finally { await previous.release() }
  const upgraded = await openPostgresManagedDb(connect)
  t.after(() => upgraded.close())
  assert.equal(await upgraded.claimBundleBuildLease('user', 'owner'), true)
  queries.length = 0
  const reopened = await openPostgresManagedDb(connect)
  t.after(() => reopened.close())
  assert.ok(queries.every(query => query.startsWith('SELECT')))
  assert.equal(await reopened.claimBundleBuildLease('user', 'duplicate'), false)
})

test('request-owned connections rollback failures and reconnect before subsequent operations', async t => {
  const { connect } = await database(t)
  let opened = 0, released = 0
  const db = await openPostgresManagedDb(async () => {
    opened++
    const connection = await connect()
    return { query: connection.query, release: async () => { released++; await connection.release() } }
  }, {}, true)
  t.after(() => db.close())
  opened = 0; released = 0
  await db.withRequest(async () => {
    await assert.rejects(db.setTeamRepo('missing', 123, ''), /foreign key/u)
    assert.equal(await db.getReport('missing'), null)
  })
  assert.equal(opened, 2)
  assert.equal(released, 2)
  await assert.rejects(db.withRequest(async () => { await db.getReport('missing'); throw new Error('request failed') }), /request failed/u)
  assert.equal(opened, 3)
  assert.equal(released, 3, 'request failures also close the socket')
})

test('Postgres team routes take a statement per read, none for a transaction', async t => {
  const { db, queries } = await database(t)
  const reports = memoryStore(), send = harness(db, reports), session = await setup(db)
  await db.setUserRole(session.userId, 'triage')
  await db.createTeam('team', 'Team', Date.now())
  await db.setTeamRepo('team', 1, null)
  await db.setTeamMember('team', session.userId, { dependencies: true, security: true })
  const id = await seedReport(db, reports, session.userId)
  await db.setReportVisible(id, true)
  await send('/api/teams/team/reports', { session, method: 'GET' })
  for (const [path, budget, reads] of [
    ['/api/teams', 7, 'the session seen, the catalog and its fence, the classification looked for as stored, its snapshot, and it stored, and the last commits told'],
    ['/api/teams/team/reports', 3, 'the session seen, and the team snapshot before and after the kept workspace'],
    [`/api/reports/${id}/triage?team=team`, 7, 'the session seen, the report view and the team snapshot, the three again, and the entries'],
  ]) {
    queries.length = 0
    const response = await send(path, { session, method: 'GET' })
    assert.equal(response.status, 200, path)
    assert.equal(queries.length, budget, `${path}: ${reads}`)
    assert.equal(queries.filter(sql => /^(?:BEGIN|COMMIT)/u.test(sql)).length, 0, path)
  }
})

// Each a single statement, its own snapshot: neither a transaction around
// it nor the writer lock, a cache write held to its own conditional upsert.
test('Postgres reads and cache writes of one statement send it alone, no transaction, no writer lock', async t => {
  const { db, queries } = await database(t)
  const now = Date.now(), session = await setup(db)
  const pull = { key: 'pull:org/repo1#1', title: 'Fix', description: null, status: 'open', stateReason: null, fetchedAt: now }
  for (const [name, call] of [
    ['hasTeamNpmScope', () => db.hasTeamNpmScope('@org')],
    ['listUserNpmScopes', () => db.listUserNpmScopes(session.userId)],
    ['listTeamNpmScopes', () => db.listTeamNpmScopes()],
    ['listDependencyReviewTeams', () => db.listDependencyReviewTeams(session.userId)],
    ['listDependencyReviewEnabledTeams', () => db.listDependencyReviewEnabledTeams()],
    ['setGithubMetadata', () => db.setGithubMetadata([pull])],
    ['recordGithubMetadataAttempts', () => db.recordGithubMetadataAttempts([pull.key], now)],
    ['listGithubMetadata', () => db.listGithubMetadata([pull.key])],
    ['setGithubRepositoryVisibility', () => db.setGithubRepositoryVisibility([{ repoId: 1, github: 'org/repo1', public: false, checkedAt: now }])],
    ['listGithubRepositoryVisibility', () => db.listGithubRepositoryVisibility([1])],
    ['listLinkReports', () => db.listLinkReports()],
    ['listLegacyLinkReports', () => db.listLegacyLinkReports()],
    ['listReportFilenamesWithBundleHash', () => db.listReportFilenamesWithBundleHash('bundle', 'sha')],
    ['listReportsForBundle', () => db.listReportsForBundle('bundle', 'sha512-abc', session.userId)],
    ['listReportsForRepo', () => db.listReportsForRepo(1)],
    ['listBundlesForRepo', () => db.listBundlesForRepo(1)],
    ['listFindingCatalogReports', () => db.listFindingCatalogReports('', 10)],
    ['userCanReadBundleAdvisories', () => db.userCanReadBundleAdvisories(session.userId, 'bundle', null)],
  ]) {
    queries.length = 0
    await call()
    assert.equal(queries.length, 1, `${name}: ${queries.join('\n')}`)
  }
  assert.equal((await db.listGithubMetadata([pull.key]))[0]?.attemptedAt, now, 'the writes made')
  assert.equal((await db.listGithubRepositoryVisibility([1]))[0]?.public, false)
})

// The router's gate reads the session; a handler's own first read takes what
// it read, asking nothing again, and a read after another asks again.
test('Postgres routes read their session once, at the gate, but again after what they read', async t => {
  const { db, queries } = await database(t)
  const reports = memoryStore(), send = harness(db, reports), session = await setup(db)
  for (const [path, budget, reads] of [
    ['/api/auth/session', 2, 'the session seen, and the teams its user reviews dependencies in'],
    ['/api/admin/users', 2, 'the session seen at the gate, and the users'],
    ['/api/admin/scan/models', 1, 'the session seen at the gate, which the handler\'s own read takes'],
  ]) {
    await send(path, { session, method: 'GET' })
    queries.length = 0
    const response = await send(path, { session, method: 'GET' })
    assert.equal(response.status, 200, path)
    assert.equal(queries.length, budget, `${path}: ${reads}\n${queries.join('\n')}`)
    assert.equal(queries.filter(sql => /^SELECT[^]*FROM managed_session/u.test(sql) || sql.startsWith('UPDATE managed_user SET last_seen_at')).length, 1, `${path}: one session read`)
  }
  await db.setUserRole(session.userId, 'triage')
  queries.length = 0
  assert.equal((await send('/api/admin/users', { session, method: 'GET' })).status, 403, 'the gate\'s read held to the route\'s role')
})

test('Postgres team annotation batches have a constant query budget across reports', async t => {
  const { db, queries } = await database(t)
  const reports = memoryStore(), send = harness(db, reports), session = await setup(db)
  await db.setUserRole(session.userId, 'triage')
  await db.createTeam('team', 'Team', Date.now())
  await db.setTeamRepo('team', 1, null)
  await db.setTeamMember('team', session.userId, { dependencies: true, security: true })
  const reportIds = []
  for (let i = 0; i < 10; i++) {
    const id = await seedReport(db, reports, session.userId)
    reportIds.push(id)
    await db.setReportVisible(id, true)
  }
  await db.setTriage(keyAt(1, 'shared-finding'), { color: 'red' }, null, null, 1)
  queries.length = 0
  const response = await send('/api/teams/team/annotations', { session, method: 'GET' })
  assert.equal(response.status, 200)
  const batch = JSON.parse(response.body)
  assert.equal(Object.keys(batch.reports).length, 10)
  assert.ok(Object.values(batch.reports).every(ids => ids.includes('shared-finding')))
  assert.deepEqual(batch.entries, { 'shared-finding': { color: 'red' } })
  assert.equal(queries.length, 5, 'one presence update, two one-statement access snapshots including global links, and one statement each for the revision and the annotations')
  assert.equal(queries.filter(sql => sql.startsWith('UPDATE managed_user SET last_seen_at')).length, 1)

  queries.length = 0
  const triage = await send(`/api/reports/${reportIds[0]}/triage?team=team`, { session, method: 'GET' })
  const comments = await send(`/api/reports/${reportIds[0]}/comments?team=team`, { session, method: 'GET' })
  assert.equal(triage.status, 200)
  assert.equal(comments.status, 200)
  const separateQueries = queries.length
  queries.length = 0
  const focused = await send(`/api/teams/team/annotations?reportId=${reportIds[0]}`, { session, method: 'GET' })
  assert.equal(focused.status, 200)
  const { revision, ...annotations } = JSON.parse(focused.body)
  assert.match(revision, /^[\w-]{43}$/u)
  assert.deepEqual(annotations, { reports: { [reportIds[0]]: ['shared-finding'] },
    entries: JSON.parse(triage.body).entries, comments: JSON.parse(comments.body).comments, issues: {} })
  assert.equal(queries.length, 5, 'focused hydration and refresh share the same constant query budget')
  assert.equal(queries.filter(sql => sql.startsWith('UPDATE managed_user SET last_seen_at')).length, 1)
  assert.ok(queries.length < separateQueries)
  t.diagnostic(`Focused annotations: ${separateQueries} SQL statements in two requests -> ${queries.length} in one request`)
})

test('Postgres zero-row mutations do not invalidate feeds, including after upgrade', async t => {
  const { db, connect } = await database(t), session = await setup(db)
  const id = hashToken(session.setCookie.split(';')[0].slice(4))
  const connection = await connect()
  try { await connection.query('DELETE FROM managed_schema_version WHERE version = 11') }
  finally { await connection.release() }
  const upgraded = await openPostgresManagedDb(connect)
  t.after(() => upgraded.close())
  const before = await upgraded.getFeedState(id, Date.now())
  await upgraded.setReportVisible('missing', true)
  await upgraded.removeTeamMember('missing', session.userId)
  await upgraded.deleteTriage(['missing'])
  assert.deepEqual(await upgraded.getFeedState(id, Date.now()), before)
  await upgraded.createTeam('team', 'Team', Date.now())
  assert.ok((await upgraded.getFeedState(id, Date.now())).catalog > before.catalog)
})

test('HTTP feeds release their request connection before polling sleeps', async t => {
  const { connect } = await database(t)
  let active = 0
  const db = await openPostgresManagedDb(async () => {
    const connection = await connect(); active++
    return { query: connection.query, async release() { active--; await connection.release() } }
  }, {}, true)
  t.after(() => db.close())
  const session = await setup(db)
  const handler = createManagedRequestHandler({ config, db, reportStore: memoryStore(),
    originGate: { isOriginAllowed: () => true }, isShuttingDown: () => false, track() {} })
  // eslint-disable-next-line unicorn/prefer-event-target
  const res = new EventEmitter()
  let published = false
  Object.assign(res, { headersSent: false, destroyed: false, writeHead() { this.headersSent = true }, flushHeaders() {},
    write() { published = true; return true }, end() {}, destroy() { this.destroyed = true; this.emit('close') } })
  const done = handler({ url: '/api/teams/feed', method: 'GET', headers: { cookie: session.setCookie.split(';')[0] } }, res)
  try {
    for (let i = 0; i < 100; i++) { if (published) break; await delay(5) }
    assert.equal(published, true)
    await delay(20)
    assert.equal(active, 0, 'no connection remains leased during the three-second wait')
  } finally { res.destroy(); await done }
  assert.equal(active, 0)
})


test('Postgres bundle visibility controls catalogs, access, public links and feed revisions', async t => {
  const { db } = await database(t)
  await checkBundleVisibility(db)
})

test('Postgres visibility migration preserves existing bundles and later visibility edits', async t => {
  const { db, connect } = await database(t)
  await db.insertBundle({ id: 'bundle', integrity: 'hash', filename: 'app.map', kind: 'sourcemap', byteSize: 1, repoId: null, uploadedBy: null }, 1)
  const legacy = await connect()
  try { await legacy.query('ALTER TABLE managed_bundle DROP COLUMN visible; DELETE FROM managed_schema_version WHERE version = 15;') }
  finally { await legacy.release() }
  const upgraded = await openPostgresManagedDb(connect)
  try {
    assert.equal((await upgraded.getBundle('bundle')).visible, true)
    await upgraded.setBundleVisible('bundle', false)
  } finally { await upgraded.close() }
  const reopened = await openPostgresManagedDb(connect)
  try { assert.equal((await reopened.getBundle('bundle')).visible, false) }
  finally { await reopened.close() }
})


test('Postgres encrypts global link reports and fences enabled snapshots', async t => {
  const { db, connect } = await database(t, { storageEncryptionKey: storageTestKey })
  await checkLinkReports(db, async () => {
    const connection = await connect()
    try { return (await connection.query('SELECT * FROM managed_link_report')).rows } finally { await connection.release() }
  })
})


test('Postgres automatic issue fixes are separate, conditional, scoped and revisioned', async t => {
  const { db } = await database(t)
  await checkManagedIssueFixes(db)
})

test('Postgres upgrades saved issues and retains derived fixes after restart', async t => {
  const { db, connect } = await database(t)
  const fix = 'https://github.com/o/r/pull/2', url = 'https://github.com/o/r/issues/1'
  await db.claimManagedIssue({ findingId: 'f', repoId: 1, repository: 'o/r', requestId: 'r', createdBy: null, createdAt: 1 })
  await db.finishManagedIssue('f', 'r', url)
  const legacy = await connect()
  try {
    await legacy.query(`ALTER TABLE managed_finding_issue DROP COLUMN auto_fix_url, DROP COLUMN auto_fix_checked_at, DROP COLUMN duplicate_of_url;
      DELETE FROM managed_schema_version WHERE version IN (19, 35);`)
  } finally { await legacy.release() }
  await db.close()
  const upgraded = await openPostgresManagedDb(connect)
  assert.equal((await upgraded.getManagedIssue('f')).issueUrl, url)
  assert.equal((await upgraded.getManagedIssue('f')).autoFixUrl, null)
  assert.equal((await upgraded.getManagedIssue('f')).duplicateOfUrl, null)
  await upgraded.setManagedIssueTracking('f', url, { autoFix: null, duplicateOf: null }, { autoFix: fix, duplicateOf: 'https://github.com/o/r/issues/9' }, 100)
  await upgraded.close()
  const reopened = await openPostgresManagedDb(connect)
  t.after(() => reopened.close())
  assert.equal((await reopened.getManagedIssue('f')).autoFixUrl, fix)
  assert.equal((await reopened.getManagedIssue('f')).duplicateOfUrl, 'https://github.com/o/r/issues/9')
})

test('dependency reviews publish, revoke and continue as frozen sets (Postgres)', async t => {
  const { db } = await database(t)
  const { checkDependencyReviews } = await import('./_managed-dependency-reviews.js')
  await checkDependencyReviews(db)
})

test('a review keeps the shasums of the tarballs it reads, as its writer tells them (Postgres)', async t => {
  const { db } = await database(t)
  const { checkReviewedTarballs } = await import('./_managed-dependency-reviews.js')
  await checkReviewedTarballs(db)
})

test('Postgres adds the shasums of the tarballs dependency reviews read to an existing installation, none known of those written before', async t => {
  const { db, connect } = await database(t)
  const users = await people(db)
  const before = await publish(db, users.alice, context('pkg', '1.0.0', '0.9.0'), ['one'])
  const legacy = await connect()
  try {
    await legacy.query(`ALTER TABLE managed_dependency_review DROP COLUMN shasum, DROP COLUMN base_shasum;
      DELETE FROM managed_schema_version WHERE version = 32;`)
  } finally { await legacy.release() }
  await db.close()
  const upgraded = await openPostgresManagedDb(connect)
  t.after(() => upgraded.close())
  const [kept] = await upgraded.listOwnDependencyReviewsById(users.alice.userId, [before.id])
  assert.deepEqual([kept.shasum, kept.baseShasum], [null, null])
  const tarballs = { shasum: 'a'.repeat(40), baseShasum: 'b'.repeat(40) }
  const started = await upgraded.changeDependencyReview(context('pkg', '2.0.0', '1.0.0'), users.alice.sid, { action: 'start', reviewId: null, revision: null }, Date.now(), tarballs)
  assert.deepEqual({ shasum: started.shasum, baseShasum: started.baseShasum }, tarballs)
})

test('a patched version\'s reviews are of its patch, apart from those of it unpatched, each keeping where its patch was read (Postgres)', async t => {
  const { db } = await database(t)
  const { checkPatchedReviews } = await import('./_managed-dependency-reviews.js')
  await checkPatchedReviews(db)
})

test('Postgres adds the patch dependency reviews are of to an existing installation, none of those written before, its drafts one a comparison of each patch', async t => {
  const { db, connect } = await database(t)
  const users = await people(db)
  const before = await publish(db, users.alice, context('pkg', '1.0.0', '0.9.0'), ['one'])
  const draft = await db.changeDependencyReview(context('pkg', '2.0.0', '1.0.0'), users.alice.sid, { action: 'start', reviewId: null, revision: null }, Date.now())
  const legacy = await connect()
  try {
    await legacy.query(`DROP INDEX managed_dependency_review_drafts_idx; ALTER TABLE managed_dependency_review DROP COLUMN patch_hash, DROP COLUMN patch_source, DROP COLUMN base_patch_hash;
      CREATE UNIQUE INDEX managed_dependency_review_unpublished_idx ON managed_dependency_review(user_id, ecosystem, package, version, integrity, base_package, base_version, base_integrity)
        WHERE published_at IS NULL;
      DELETE FROM managed_schema_version WHERE version IN (33, 36);`)
  } finally { await legacy.release() }
  await db.close()
  const upgraded = await openPostgresManagedDb(connect)
  t.after(() => upgraded.close())
  const [kept] = await upgraded.listOwnDependencyReviewsById(users.alice.userId, [before.id])
  assert.deepEqual([kept.patchHash, kept.patchSource], [null, null])
  const patched = await upgraded.changeDependencyReview({ ...context('pkg', '2.0.0', '1.0.0'), patchHash: 'a'.repeat(64) }, users.alice.sid,
    { action: 'start', reviewId: null, revision: null }, Date.now(), { shasum: null, baseShasum: null, patch: { repoId: 1, commit: 'c'.repeat(40), path: 'p.patch' } })
  assert.notEqual(patched.id, draft.id, 'a draft of the patch beside the version\'s own')
  assert.deepEqual(patched.patchSource, { repoId: 1, commit: 'c'.repeat(40), path: 'p.patch' })
})

test('a team\'s reviews in one statement, each as it is read alone, and their reader asked again in one (Postgres)', async t => {
  const { db } = await database(t)
  const { checkTeamReviewList } = await import('./_managed-dependency-reviews.js')
  await checkTeamReviewList(db)
})


test('Postgres upgrades dependency reviews on an existing installation', async t => {
  const { db, connect } = await database(t)
  await db.createTeam('team', 'Existing team', 100)
  const legacy = await connect()
  try {
    await legacy.query(`DROP TABLE managed_dependency_review_team; DROP TABLE managed_dependency_file_review;
      DROP TABLE managed_dependency_review; ALTER TABLE managed_team DROP COLUMN dependency_review;
      DELETE FROM managed_schema_version WHERE version = 27;`)
  } finally { await legacy.release() }
  await db.close()
  const upgraded = await openPostgresManagedDb(connect)
  t.after(() => upgraded.close())
  assert.equal((await upgraded.getTeam('team')).name, 'Existing team')
  assert.deepEqual(await upgraded.listDependencyReviewEnabledTeams(), [])
})
