// Persistent workspace activity. Uploads are recorded in the same transaction
// as their metadata; triage reuses its existing immutable trail, including
// legacy entries. Never copy annotation bodies or credentials into this feed.
import { randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import { type ManagedSql, sqliteTransaction } from './sql.ts'
import { inUserTeamScope } from './db-schema.ts'
import { reviewsIn } from './dependency-reviews.ts'
import { REVIEW_VERDICTS } from '../common/dependency-reviews.js'

export interface ActivityInput {
  kind: 'access' | 'repository' | 'visibility' | 'delete'
  actor: string
  actorId?: string | null
  action: string
  repo?: string | null
  reportId?: string | null
  bundleId?: string | null
  repoId?: number | null
  repoDirectory?: string | null
  report?: string | null
}

export interface ActivityContext {
  finding: string
  reportId: string
  report: string
  repo: string | null
}

// `actor` is the login of who acted as it is now, else the one recorded;
// `actorId` the user they are (null for a legacy login), and `actorName` the
// name they chose to show, as it is now.
export type ActivityEntry = {
  id: string; kind: string; actor: string | null; actorId: string | null; actorName: string | null; action: string
  repo: string | null; reportId: string | null; report: string | null
  finding: string | null; at: number
}

export interface ActivityQuery {
  page: number
  limit: number
  kind: string
  query: string
  repo?: string
  actor?: string
  // null = admin; [] = no accessible findings. Context is supplied by the
  // server, never by the client, with each `finding` an annotation key
  // (annotation-scope.ts). It also replaces potentially private context from an
  // old report of the same place.
  contexts: ActivityContext[] | null
  userId?: string
}

export interface ActivityFilters {
  repos: string[]
  // `id` is the actor's filter key; `userId` the user, null for a legacy login.
  users: { id: string; userId: string | null; login: string; name: string | null; detail: string | null }[]
}

export interface ActivityStore {
  recordActivity(entry: ActivityInput, at: number): Promise<void>
  // With where each sits, which its findings' trails are kept under (annotation-scope.ts).
  listActivityReports(userId: string): Promise<(Omit<ActivityContext, 'finding'> & { repoId: number; repoDirectory: string })[]>
  listActivity(query: ActivityQuery): Promise<{ history: ActivityEntry[]; total: number; page: number; limit: number; filters: ActivityFilters }>
}

const triageFields = `'triage:' || e.seq AS id, 'triage' AS kind,
  COALESCE(u.login, e.actor_login) AS actor, e.actor_id AS actorId,
  CASE WHEN e.color IS NULL AND e.triage IS NULL AND e.comment IS NULL AND e.fix IS NULL AND e.flagged IS NULL
    THEN 'cleared triage' ELSE 'updated triage' END AS action`
const commentFields = `'comment:' || e.seq AS id, 'triage' AS kind,
  COALESCE(u.login, e.actor_login) AS actor, e.actor_id AS actorId, e.action`
// A finding trail's events with the context each recorded.
const recordedEvents = (fields: string, table: string) => `SELECT ${fields}, e.repo, e.report_id AS reportId, e.report, e.finding_id AS finding, e.at
  FROM ${table} e LEFT JOIN managed_user u ON u.id = e.actor_id`
// Published package reviews, read from the reviews, never copied into
// managed_activity: each once, when first published, with its final verdict and
// target, never its comments. Publishing to more teams or revoking adds none.
const reviewVerdict = `CASE r.status ${Object.entries(REVIEW_VERDICTS)
  .map(([status, label]) => `WHEN '${status}' THEN '${label.replace(/ \(.*\)$/u, '')}'`).join(' ')} END`
const reviewedVersion = (name: string, version: string, patch: string) => `${name} || '@' || ${version} || CASE WHEN ${patch} <> '' THEN ' (patched)' ELSE '' END`
const reviewEvents = (where = '') => `SELECT 'review:' || r.id AS id, 'review' AS kind, r.user_login AS actor, r.user_id AS actorId,
  'published a review' || COALESCE(' (' || ${reviewVerdict} || ')', '') AS action,
  NULL AS repo, NULL AS reportId,
  ${reviewedVersion('r.package', 'r.version', 'r.patch_hash')} || CASE WHEN r.base_package = '' THEN ''
    WHEN r.base_package = r.package THEN ' compared with ' || r.base_version || CASE WHEN r.base_patch_hash <> '' THEN ' (patched)' ELSE '' END
    ELSE ' compared with ' || ${reviewedVersion('r.base_package', 'r.base_version', 'r.base_patch_hash')} END AS report,
  NULL AS finding, r.published_at AS at
  FROM managed_dependency_review r WHERE r.published_at IS NOT NULL${where}`
const adminSource = `${recordedEvents(triageFields, 'managed_finding_triage_event')}
  UNION ALL ${recordedEvents(commentFields, 'managed_finding_comment_event')} UNION ALL
  SELECT id, kind, actor, actor_id AS actorId, action, repo, report_id AS reportId, report, NULL AS finding, at FROM managed_activity
  UNION ALL ${reviewEvents()}`
// Accessible findings' events, with the context the server gives each. Keep the
// finite set of findings outside the indexed event lookup: scanning all events
// against json_each for every row is quadratic.
const contextEvents = (fields: string, table: string) => `SELECT ${fields},
  json_extract(c.value, '$.repo') AS repo, json_extract(c.value, '$.reportId') AS reportId,
  json_extract(c.value, '$.report') AS report, e.finding_id AS finding, e.at
  FROM json_each(:contexts) c
  CROSS JOIN ${table} e ON e.finding_id = json_extract(c.value, '$.finding')
  LEFT JOIN managed_user u ON u.id = e.actor_id`
const managerSource = `${contextEvents(triageFields, 'managed_finding_triage_event')}
  UNION ALL ${contextEvents(commentFields, 'managed_finding_comment_event')}
  UNION ALL SELECT a.id, a.kind, a.actor, a.actor_id AS actorId,
    CASE WHEN a.kind = 'repository' THEN 'changed a report repository assignment' ELSE a.action END AS action,
    p.full_name AS repo, r.id AS reportId, r.filename AS report, NULL AS finding, a.at
  FROM managed_activity a JOIN managed_report r ON r.id = a.report_id
  LEFT JOIN managed_selected_repo p ON p.repo_id = r.repo_id
  WHERE ${inUserTeamScope(':userId', 'r')}
  UNION ALL SELECT a.id, a.kind, a.actor, a.actor_id AS actorId,
    CASE WHEN a.kind = 'repository' THEN 'changed a bundle repository assignment' ELSE a.action END AS action,
    p.full_name AS repo, NULL AS reportId, b.filename AS report, NULL AS finding, a.at
  FROM managed_activity a JOIN managed_bundle b ON b.id = a.bundle_id
  LEFT JOIN managed_selected_repo p ON p.repo_id = b.repo_id
  WHERE a.report_id IS NULL AND ${inUserTeamScope(':userId', 'b')}
  UNION ALL SELECT a.id, a.kind, a.actor, a.actor_id AS actorId, a.action, a.repo, a.report_id AS reportId,
    a.report, NULL AS finding, a.at FROM managed_activity a
  WHERE a.kind = 'delete' AND (a.report_id IS NOT NULL OR a.bundle_id IS NOT NULL)
    AND NOT EXISTS (SELECT 1 FROM managed_report WHERE id = a.report_id)
    AND NOT EXISTS (SELECT 1 FROM managed_bundle WHERE id = a.bundle_id)
    AND ${inUserTeamScope(':userId', 'a')}
  UNION ALL ${reviewEvents(` AND (r.user_id = :userId OR EXISTS (SELECT 1 FROM managed_dependency_review_team rt
    JOIN managed_team t ON t.id = rt.team_id JOIN managed_user u ON u.id = :userId
    WHERE rt.review_id = r.id AND ${reviewsIn(false)}))`)}`

export const ACTIVITY_SCHEMA = `
    CREATE TABLE IF NOT EXISTS managed_activity (
      id TEXT PRIMARY KEY, kind TEXT NOT NULL, actor TEXT, action TEXT NOT NULL,
      repo TEXT, report_id TEXT, report TEXT, at INTEGER NOT NULL,
      bundle_id TEXT, repo_id INTEGER, repo_directory TEXT, actor_id TEXT
    ) STRICT;
    CREATE INDEX IF NOT EXISTS managed_activity_at_idx ON managed_activity(at, id);
    CREATE INDEX IF NOT EXISTS finding_triage_event_at_idx ON managed_finding_triage_event(at, seq);
`

export function initActivityMethods(db: DatabaseSync): void {
  db.exec(ACTIVITY_SCHEMA)
  migrateActivityScope(db)
  db.exec('CREATE INDEX IF NOT EXISTS managed_activity_actor_at_idx ON managed_activity(actor_id, at)')
  // Stable upload IDs make backfill idempotent; snapshots have no cascading FKs,
  // as deletion is itself activity. CREATE TRIGGER IF NOT EXISTS keeps an older
  // body: replace one predating server-built bundles, which records builds as uploads.
  const bundleTrigger = db.prepare("SELECT sql FROM sqlite_schema WHERE type = 'trigger' AND name = 'managed_bundle_activity'").get() as { sql: string } | undefined
  if (bundleTrigger && !bundleTrigger.sql.includes('provenance')) db.exec('DROP TRIGGER managed_bundle_activity')
  for (const type of ['report', 'bundle']) {
    const columns = `id, kind, actor, action, repo, report_id, report, at, bundle_id, actor_id`
    const values = (alias: string) => `'${type}-upload:' || ${alias}.id, 'upload',
      COALESCE(${alias}.uploaded_by_login, (SELECT login FROM managed_user WHERE id = ${alias}.uploaded_by)), ${uploadAction(type, alias)},
      (SELECT full_name FROM managed_selected_repo WHERE repo_id = ${alias}.repo_id),
      ${type === 'report' ? `${alias}.id` : 'NULL'}, ${alias}.filename, ${alias}.uploaded_at,
      ${type === 'bundle' ? `${alias}.id` : 'NULL'}, ${alias}.uploaded_by`
    db.exec(`
      CREATE TRIGGER IF NOT EXISTS managed_${type}_activity AFTER INSERT ON managed_${type}
      BEGIN INSERT INTO managed_activity (${columns}) SELECT ${values('NEW')}; END;
      INSERT OR IGNORE INTO managed_activity (${columns}) SELECT ${values('source')} FROM managed_${type} source;
    `)
  }
}

// The creation entry for a stored report or bundle. Shared with the Postgres
// trigger function; `alias` is the trigger row (NEW) or a backfill alias.
export function uploadAction(type: string, alias: string): string {
  return type === 'bundle' ? `CASE WHEN ${alias}.provenance = 'build' THEN 'built a bundle' ELSE 'uploaded a bundle' END` : `'uploaded a ${type}'`
}

export function activityMethods(db: ManagedSql): ActivityStore {
  const insert = db.prepare(`INSERT INTO managed_activity (id, kind, actor, action, repo, report_id, report, at, bundle_id, repo_id, repo_directory, actor_id)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
  const admin = activityStatements(db, adminSource)
  const manager = activityStatements(db, managerSource)
  const reports = db.prepare(`SELECT r.id AS reportId, r.filename AS report, p.full_name AS repo, r.repo_id AS repoId, r.repo_directory AS repoDirectory
    FROM managed_report r JOIN managed_selected_repo p ON p.repo_id = r.repo_id
    WHERE ${inUserTeamScope('?', 'r')}
    ORDER BY r.uploaded_at DESC, r.id`)
  return {
    async recordActivity(entry, at) {
      await insert.run(randomUUID(), entry.kind, entry.actor, entry.action, entry.repo ?? null, entry.reportId ?? null, entry.report ?? null, at,
        entry.bundleId ?? null, entry.repoId ?? null, entry.repoDirectory ?? null, entry.actorId ?? null)
    },
    async listActivityReports(userId) {
      return ((await reports.all(userId)) as (Omit<ActivityContext, 'finding'> & { repoId: number | string; repoDirectory: string })[])
        .map(row => ({ ...row, repoId: Number(row.repoId) }))
    },
    async listActivity({ page, limit, kind, query, repo = '', actor = '', contexts, userId }) {
      const stmts = contexts == null ? admin : manager
      const scope = contexts == null ? {} : { contexts: JSON.stringify(contexts), userId: userId ?? '' }
      const params = { ...scope, kind, query, repo, actor }
      const read = async (at: number) => (await stmts.rows.all({ ...params, limit, offset: (at - 1) * limit })) as (ActivityEntry & { total: number | string })[]
      // A page's rows carry the total. Only a page past the last has none to
      // carry it: it is counted, and the last page read in its place.
      let currentPage = page, rows = await read(page)
      let total = rows.length > 0 ? Number(rows[0]!.total) : 0
      if (rows.length === 0 && page > 1) {
        total = Number(((await stmts.count.get(params)) as { total: number | string }).total)
        currentPage = Math.min(page, Math.max(1, Math.ceil(total / limit)))
        if (currentPage !== page) rows = total === 0 ? [] : await read(currentPage)
      }
      const history = rows.map(({ total: _total, ...entry }) => entry)
      const filters: ActivityFilters = { repos: [], users: [] }
      type FacetRow = { facet: string; id: string; userId: string | null; login: string; name: string | null; detail: string | null }
      for (const row of (await stmts.filters.all(scope)) as FacetRow[]) {
        if (row.facet === 'repo') filters.repos.push(row.id)
        else filters.users.push({ id: row.id, userId: row.userId, login: row.login, name: row.name, detail: row.detail })
      }
      return { history, total, page: currentPage, limit, filters }
    },
  }
}

// Both rows and selector choices come from the authorized source. Keep legacy
// login-only actors separate: a historical login is not proof of user identity.
// A user shows by their login and name as they are now, as in the selector.
function activityStatements(db: ManagedSql, source: string) {
  // A trail is kept under its finding's annotation key (annotation-scope.ts);
  // a reader is told, and searches by, the finding ID after the key's scope.
  const activity = `WITH events AS (${source}), activity AS (
    SELECT e.id, e.kind, COALESCE(u.login, e.actor) AS actor, e.actorId, u.name AS actorName, e.action,
      e.repo, e.reportId, e.report, substr(e.finding, instr(e.finding, ':') + 1) AS finding, e.at, COALESCE('user:' || e.actorId, 'legacy:' || e.actor) AS actorKey
    FROM events e LEFT JOIN managed_user u ON u.id = e.actorId
  )`
  const filtered = `${activity} SELECT id, kind, actor, actorId, actorName, action, repo, reportId, report, finding, at FROM activity
    WHERE (:kind = 'all' OR kind = :kind)
    AND (:repo = '' OR repo = :repo) AND (:actor = '' OR actorKey = :actor)
    AND (:query = '' OR instr(lower(coalesce(actor, '') || ' ' || coalesce(actorName, '') || ' ' || action || ' ' ||
      coalesce(repo, '') || ' ' || coalesce(report, '') || ' ' || coalesce(finding, '')), lower(:query)) > 0)`
  // A page's rows each carry the total, so the source is read once for both;
  // the selector choices, repositories then users, once between them.
  return {
    count: db.prepare(`SELECT count(*) AS total FROM (${filtered}) AS filtered`),
    rows: db.prepare(`SELECT filtered.*, count(*) OVER () AS total FROM (${filtered}) AS filtered ORDER BY at DESC,
      CASE WHEN kind = 'triage' THEN CAST(substr(id, instr(id, ':') + 1) AS INTEGER) ELSE 0 END DESC,
      id DESC LIMIT :limit OFFSET :offset`),
    filters: db.prepare(`${activity} SELECT 'repo' AS facet, repo AS id, NULL AS userId, repo AS login, NULL AS name, NULL AS detail,
      repo AS sort, '' AS tiebreak
      FROM (SELECT DISTINCT repo FROM activity WHERE repo IS NOT NULL AND repo <> '') AS repos
      UNION ALL SELECT 'user' AS facet, a.actorKey AS id, a.actorId AS userId, COALESCE(a.actor, a.actorId) AS login, a.actorName AS name,
      CASE WHEN a.actorId IS NULL THEN 'Legacy actor' ELSE NULL END AS detail, COALESCE(a.actor, a.actorId) AS sort, a.actorKey AS tiebreak FROM (
        SELECT actorKey, actorId, actor, actorName, ROW_NUMBER() OVER (PARTITION BY actorKey ORDER BY at DESC, id DESC) AS position
        FROM activity WHERE actorKey IS NOT NULL AND actorKey <> 'legacy:'
      ) a WHERE a.position = 1
      ORDER BY facet, sort, tiebreak`),
  }
}

function migrateActivityScope(db: DatabaseSync): void {
  const columns = new Set((db.prepare('PRAGMA table_info(managed_activity)').all() as { name: string }[]).map(column => column.name))
  const missing = [['bundle_id', 'TEXT'], ['repo_id', 'INTEGER'], ['repo_directory', 'TEXT'], ['actor_id', 'TEXT']].filter(([name]) => !columns.has(name!))
  if (missing.length === 0) return
  sqliteTransaction(db, 'BEGIN', () => {
    for (const [name, type] of missing) db.exec(`ALTER TABLE managed_activity ADD COLUMN ${name} ${type}`)
    if (!columns.has('bundle_id') || !columns.has('actor_id')) {
      db.exec('DROP TRIGGER IF EXISTS managed_report_activity; DROP TRIGGER IF EXISTS managed_bundle_activity;')
    }
    if (!columns.has('bundle_id')) db.exec("UPDATE managed_activity SET bundle_id = substr(id, 15) WHERE id LIKE 'bundle-upload:%'")
    if (!columns.has('actor_id')) {
      // Existing upload targets retain a reliable uploader identity. Do not
      // guess identities from historical logins: names can change or be reused.
      for (const type of ['report', 'bundle']) {
        db.exec(`UPDATE managed_activity SET actor_id = (
          SELECT uploaded_by FROM managed_${type} WHERE id = substr(managed_activity.id, 15)
        ) WHERE id LIKE '${type}-upload:%'`)
      }
    }
    // Legacy deletions/assignments without a durable target/scope remain
    // admin-only; neither filenames nor repository names authorize access.
  })
}
