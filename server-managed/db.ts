// SQLite bootstrap and legacy upgrades. Runtime methods are shared with Neon.
import { mkdirSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { migrateSlugs } from './slugs.ts'
import { migrateReportLocations } from './report-migration.ts'
import { initCommentMethods } from './comments.ts'
import { initActivityMethods } from './activity.ts'
import { revisionSchema } from './revisions.ts'
import { SCOPE_ANNOTATIONS_SQL } from './annotation-scope.ts'
import { MANAGED_SCHEMA, REPORT_OPENING_COLUMNS, REPO_UPLOAD_INDEXES, TEAM_ICON_COLUMNS, VIEW_SESSION_INDEX } from './db-schema.ts'
import { GITHUB_LINK_USER_COLUMNS } from './github-links.ts'
import { REPOSITORY_DEPENDENCY_REVIEW_COLUMNS } from './repository-dependency-reviews.ts'
import { DEPENDENCY_REVIEW_COLUMNS, DEPENDENCY_REVIEW_INDEXES } from './dependency-reviews.ts'
import { STORAGE_SCHEMA } from './storage-db.ts'
import { GITHUB_COMMIT_SCHEMA, GITHUB_METADATA_SCHEMA, GITHUB_STATE_REASON_COLUMN } from './github-metadata.ts'
import { MANAGED_ISSUE_SCHEMA } from './managed-issues.ts'
import { BUNDLE_BUILD_LEASE_SCHEMA } from './bundle-build-leases.ts'
import { UPSTREAM_CACHE_SCHEMA } from './upstream-cache.ts'
import { TEAM_APP_SUMMARY_SCHEMA } from './team-app-summaries.ts'
import { TEAM_PROGRESS_SCHEMA } from './team-progress-store.ts'
import { SCAN_SCHEDULE_RESULT_SCHEMA, SCAN_SCHEDULE_SCHEMA } from './scan-schedules.ts'
import { managedTableRenames } from './db-table-names.ts'
import { type ManagedDb, type ManagedDbOptions, createManagedMethods } from './db-methods.ts'
import { createSqliteDriver, scopeManagedMethods, sqliteTransaction } from './sql.ts'
export type * from './db-methods.ts'

function migrateManagedTableNames(db: DatabaseSync): void {
  sqliteTransaction(db, 'BEGIN IMMEDIATE', () => {
    db.exec('CREATE TABLE IF NOT EXISTS managed_schema_version (version INTEGER PRIMARY KEY) STRICT;')
    if (!db.prepare('SELECT version FROM managed_schema_version WHERE version = 3').get()) {
      const rows = db.prepare("SELECT name FROM sqlite_schema WHERE type = 'table'").all() as { name: string }[]
      for (const [from, to] of managedTableRenames(new Set(rows.map(row => row.name)))) {
        db.exec(`ALTER TABLE ${from} RENAME TO ${to}`)
      }
      db.exec('INSERT INTO managed_schema_version VALUES (3)')
    }
  })
}

// Preserve the legacy single-path links while adding path to their identity.
function migrateTeamRepoPaths(db: DatabaseSync): void {
  const columns = db.prepare('PRAGMA table_info(managed_team_repo)').all() as { name: string; pk: number }[]
  if (columns.some(column => column.name === 'path' && column.pk === 3)) return
  sqliteTransaction(db, 'BEGIN IMMEDIATE', () => db.exec(`CREATE TABLE managed_team_repo_paths (
      team_id TEXT NOT NULL REFERENCES managed_team(id) ON DELETE CASCADE,
      repo_id INTEGER NOT NULL REFERENCES managed_selected_repo(repo_id) ON DELETE CASCADE,
      path TEXT NOT NULL DEFAULT '', PRIMARY KEY (team_id, repo_id, path)
    ) STRICT;
    INSERT INTO managed_team_repo_paths SELECT team_id, repo_id, COALESCE(path, '') FROM managed_team_repo;
    DROP TABLE managed_team_repo;
    ALTER TABLE managed_team_repo_paths RENAME TO managed_team_repo;
    CREATE INDEX team_repo_repo_idx ON managed_team_repo(repo_id);`))
}

// Add `column` to `table` if it's missing (a lightweight migration for DBs that
// predate the column; `table`/`column` are code constants, never user input).
function ensureColumn(db: DatabaseSync, table: string, column: string, type: string): boolean {
  const cols = db.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[]
  if (cols.some((c) => c.name === column)) return false
  db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${type}`)
  return true
}

export function openSqliteManagedDb(path: string, options: ManagedDbOptions = {}): ManagedDb {
  mkdirSync(dirname(path), { recursive: true })
  const db = new DatabaseSync(path)
  try {
    db.exec('PRAGMA journal_mode = WAL;')
    // The bootstrap commits each statement alone (~120 fsyncs under FULL). Each
    // step is idempotent, so one lost to a power failure reruns on the next open;
    // FULL is restored after, and the next commit's WAL fsync persists it all.
    db.exec('PRAGMA synchronous = NORMAL;')
    db.exec('PRAGMA foreign_keys = ON;')
    migrateManagedTableNames(db)
    db.exec(MANAGED_SCHEMA + GITHUB_METADATA_SCHEMA + GITHUB_COMMIT_SCHEMA + MANAGED_ISSUE_SCHEMA + STORAGE_SCHEMA + BUNDLE_BUILD_LEASE_SCHEMA + UPSTREAM_CACHE_SCHEMA + TEAM_APP_SUMMARY_SCHEMA + TEAM_PROGRESS_SCHEMA + SCAN_SCHEDULE_SCHEMA + SCAN_SCHEDULE_RESULT_SCHEMA)
    ensureColumn(db, 'managed_selected_repo', 'cached_default_branch', 'TEXT')
    ensureColumn(db, 'managed_session', 'upload_key', 'TEXT')
    ensureColumn(db, 'managed_session', 'viewer_session', 'TEXT REFERENCES managed_session(id) ON DELETE CASCADE')
    db.exec(VIEW_SESSION_INDEX)
    for (const table of ['managed_report', 'managed_bundle']) {
      ensureColumn(db, table, 'data_key', 'TEXT')
      ensureColumn(db, table, 'storage_encrypted', 'INTEGER NOT NULL DEFAULT 0')
    }
    ensureColumn(db, 'managed_user', 'gh_tokens_encrypted', 'INTEGER NOT NULL DEFAULT 0')
    // Existing names are the sign-in accounts' own: none was chosen yet.
    for (const [column, type] of GITHUB_LINK_USER_COLUMNS) {
      if (ensureColumn(db, 'managed_user', column, type) && column === 'github_name') db.exec('UPDATE managed_user SET github_name = name')
    }
    ensureColumn(db, 'managed_github_metadata', 'state_reason', GITHUB_STATE_REASON_COLUMN)
    ensureColumn(db, 'managed_github_metadata', 'attempted_at', 'INTEGER')
    // Existing public links must opt in too; never preserve an implicit grant.
    ensureColumn(db, 'managed_workspace_share', 'dependencies', 'INTEGER NOT NULL DEFAULT 0')
    ensureColumn(db, 'managed_workspace_share', 'security', 'INTEGER NOT NULL DEFAULT 0')
    migrateTeamRepoPaths(db)
    migrateSlugs(db)
    if (ensureColumn(db, 'managed_user', 'last_seen_at', 'INTEGER')) {
      // Session creation is known authentication activity. updated_at is not:
      // role changes and token refreshes also wrote it. Keep unknowns NULL.
      db.exec(`UPDATE managed_user SET last_seen_at = (
        SELECT MAX(s.created_at) FROM managed_session s WHERE s.user_id = managed_user.id
      )`)
    }
    ensureColumn(db, 'managed_report', 'uploaded_by_login', 'TEXT')
    ensureColumn(db, 'managed_report', 'repo_embedded', 'INTEGER NOT NULL DEFAULT 0')
    migrateReportLocations(db, join(dirname(path), 'reports'))
    ensureColumn(db, 'managed_report', 'analyzer', 'TEXT')
    // Existing reports are read for it as the reports page lists them
    // (report-opening.ts), and none was switched yet.
    for (const [column, type] of REPORT_OPENING_COLUMNS) ensureColumn(db, 'managed_report', column, type)
    // Existing rows predate publication controls and were already visible; new
    // rows still use the hidden default and must be explicitly published.
    if (ensureColumn(db, 'managed_report', 'visible', 'INTEGER NOT NULL DEFAULT 0')) db.prepare('UPDATE managed_report SET visible = 1 WHERE visible = 0').run()
    ensureColumn(db, 'managed_bundle', 'uploaded_by_login', 'TEXT')
    ensureColumn(db, 'managed_bundle', 'repo_directory', "TEXT NOT NULL DEFAULT ''")
    db.exec(REPO_UPLOAD_INDEXES)
    ensureColumn(db, 'managed_bundle', 'visible', 'INTEGER NOT NULL DEFAULT 1')
    // Existing rows stay NULL (unknown): some may have been built on the server.
    ensureColumn(db, 'managed_bundle', 'provenance', 'TEXT')
    ensureColumn(db, 'managed_bundle', 'build_conditions', 'TEXT')
    ensureColumn(db, 'managed_team', 'hidden', 'INTEGER NOT NULL DEFAULT 0')
    ensureColumn(db, 'managed_team', 'dependency_review', 'INTEGER NOT NULL DEFAULT 0')
    for (const [column, type] of TEAM_ICON_COLUMNS) ensureColumn(db, 'managed_team', column, type)
    ensureColumn(db, 'managed_finding_issue', 'auto_fix_url', 'TEXT')
    ensureColumn(db, 'managed_finding_issue', 'auto_fix_checked_at', 'INTEGER')
    ensureColumn(db, 'managed_finding_issue', 'duplicate_of_url', 'TEXT')
    ensureColumn(db, 'managed_selected_repo', 'active', 'INTEGER NOT NULL DEFAULT 1')
    for (const [column, type] of REPOSITORY_DEPENDENCY_REVIEW_COLUMNS) ensureColumn(db, 'managed_selected_repo', column, type)
    for (const [column, type] of DEPENDENCY_REVIEW_COLUMNS) ensureColumn(db, 'managed_dependency_review', column, type)
    db.exec(DEPENDENCY_REVIEW_INDEXES)
    ensureColumn(db, 'managed_finding_triage_event', 'report_id', 'TEXT')
    ensureColumn(db, 'managed_finding_triage_event', 'report', 'TEXT')
    ensureColumn(db, 'managed_finding_triage_event', 'repo', 'TEXT')
    initCommentMethods(db)
    initActivityMethods(db)
    // Annotations move under the scope of the report each was written through
    // (annotation-scope.ts): once, as a second run would scope them twice.
    if (!db.prepare('SELECT version FROM managed_schema_version WHERE version = 44').get()) {
      sqliteTransaction(db, 'BEGIN IMMEDIATE', () => {
        for (const statement of SCOPE_ANNOTATIONS_SQL) db.exec(statement)
        db.exec('INSERT INTO managed_schema_version VALUES (44)')
      })
    }
    db.exec(revisionSchema())
    db.exec('PRAGMA synchronous = FULL;')
  } catch (err) {
    try { db.close() } catch {}
    throw err
  }

  const driver = createSqliteDriver(db)
  return scopeManagedMethods(createManagedMethods(driver, options), driver)
}
