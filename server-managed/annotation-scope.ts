// Triage, comments and their trails belong to the place a report sits in: its
// repository and directory, or the report itself while it has neither. They
// are stored under `<scope>:<finding id>` in the finding_id columns, never
// under a finding ID alone. A report states its own finding IDs, so an ID
// proves nothing about who may read what was written under it; a report's
// place does, as placing a report there and reading one there both need it.
//
// Every read and write builds its keys from a report the request is allowed
// to read. A lookup by a bare finding ID matches no row.

import type { TeamReportAccessSnapshot } from './db-methods.ts'

// The scope that holds rows no report vouches for: annotations written before
// scopes, whose report is gone or recorded none. No request reads it.
export const LEGACY_SCOPE = 'legacy'

// A directory holds any character; a scope ends at its first colon.
const encodeDirectory = (directory: string): string => directory.replaceAll('%', '%25').replaceAll(':', '%3A')

// What each key in a repository begins with, whatever its directory. The dot
// ends the ID, so repository 7's is never the start of one in repository 70.
export const repositoryPrefix = (repoId: number): string => `r${repoId}.`

export const locationScope = (repoId: number, directory: string): string => `${repositoryPrefix(repoId)}${encodeDirectory(directory)}`

// Report IDs are UUIDs, so neither scope form contains a colon nor starts as the other does.
export const unassignedScope = (reportId: string): string => `u${reportId}`

export const reportScope = (report: { id: string; repoId: number | null; repoDirectory: string }): string =>
  report.repoId == null ? unassignedScope(report.id) : locationScope(report.repoId, report.repoDirectory)

export const annotationKey = (scope: string, findingId: string): string => `${scope}:${findingId}`

export const annotationKeys = (scope: string, findingIds: Iterable<string>): string[] => Array.from(findingIds, id => annotationKey(scope, id))

// The finding ID a stored key is for, as reports and clients name it.
export const keyFinding = (key: string): string => key.slice(key.indexOf(':') + 1)

// A stored row as it is sent: under its finding ID.
export const unscoped = <T extends { findingId: string }>(row: T): T => ({ ...row, findingId: keyFinding(row.findingId) })

// A team snapshot's reports by ID, each with its scope. A team shows only
// reports in its repositories, so each has one; one without shows no annotations.
export function teamScopes(snapshot: Pick<TeamReportAccessSnapshot, 'reports' | 'repositories'>): Map<string, string> {
  const repoIds = new Map(snapshot.repositories.map(repo => [repo.github, repo.repoId]))
  const scopes = new Map<string, string>()
  for (const report of snapshot.reports) {
    const repoId = report.repo.github == null ? undefined : repoIds.get(report.repo.github)
    if (repoId !== undefined) scopes.set(report.id, locationScope(repoId, report.repo.directory))
  }
  return scopes
}
export const teamReportScope = (snapshot: Pick<TeamReportAccessSnapshot, 'reports' | 'repositories'>, reportId: string): string | null =>
  teamScopes(snapshot).get(reportId) ?? null

// A shown report's findings as keys in its scope; none for a report without one.
export const teamReportKeys = (snapshot: Pick<TeamReportAccessSnapshot, 'reports' | 'repositories'>, reportId: string, findingIds: Iterable<string>): string[] => {
  const scope = teamReportScope(snapshot, reportId)
  return scope === null ? [] : annotationKeys(scope, findingIds)
}

// What a workspace's annotations are read by: `keys`, each shown finding in its
// report's scope, for triage and comments; `ids`, the findings, for issues,
// which are kept by finding ID with the repository each was filed in.
export interface TeamAnnotationKeys { keys: string[]; ids: string[] }
export function teamAnnotationKeys(snapshot: Pick<TeamReportAccessSnapshot, 'reports' | 'repositories'>,
  reports: ReadonlyMap<string, { ids: Iterable<string> }>): TeamAnnotationKeys {
  const ids = new Set<string>(), keys = new Set<string>(), scopes = teamScopes(snapshot)
  for (const [reportId, report] of reports) {
    const scope = scopes.get(reportId)
    for (const id of report.ids) {
      ids.add(id)
      if (scope !== undefined) keys.add(annotationKey(scope, id))
    }
  }
  return { keys: [...keys], ids: [...ids] }
}

// A workspace's triage by finding ID, in their order. A finding that two of its
// places hold has an entry in each: the workspace shows the one written last.
export function workspaceTriage<T extends { findingId: string; updatedAt: number }>(rows: readonly T[]): T[] {
  const latest = new Map<string, T>()
  for (const row of rows) {
    const id = keyFinding(row.findingId), kept = latest.get(id)
    if (!kept || row.updatedAt > kept.updatedAt) latest.set(id, { ...row, findingId: id })
  }
  return [...latest.values()].toSorted((a, b) => a.findingId < b.findingId ? -1 : a.findingId > b.findingId ? 1 : 0)
}

const sqlDirectory = (column: string): string => `replace(replace(${column}, '%', '%25'), ':', '%3A')`

// reportScope in SQL, for the report aliased `r`. Both SQLite and Postgres read it.
const SQL_REPORT_SCOPE = `CASE WHEN r.repo_id IS NULL THEN 'u' || r.id ELSE 'r' || r.repo_id || '.' || ${sqlDirectory('r.repo_directory')} END`

const TRIAGE_COLUMNS = 'color, triage, comment, fix, flagged, updated_by, updated_by_login, updated_at'
const TRIAGE_VALUES = TRIAGE_COLUMNS.split(', ').map(column => `t.${column}`).join(', ')

// Moves annotations stored by finding ID alone under the scope of the report
// each was written through. Runs once, in one transaction, in this order:
// triage rows and comments read the trails' report before the trails move.
//
// A report's scope is where it sits now, or for one since deleted, where it
// sat then, as its deletion is recorded in the activity log; one deleted in no
// repository, or with no such record, vouches for nothing. An annotation that
// no report vouches for goes to LEGACY_SCOPE.
//
// A triage row has no report of its own, so each scope its trail names gets
// the row as it stands. The table is emptied first: an old row whose finding
// ID happens to read as a scoped key must not become that scope's entry.
export const SCOPE_ANNOTATIONS_SQL: readonly string[] = [
  'CREATE TEMPORARY TABLE annotation_report_scope (id TEXT PRIMARY KEY, scope TEXT NOT NULL)',
  `INSERT INTO annotation_report_scope (id, scope) SELECT r.id, ${SQL_REPORT_SCOPE} FROM managed_report r`,
  `INSERT INTO annotation_report_scope (id, scope)
    SELECT report_id, scope FROM (
      SELECT a.report_id, 'r' || a.repo_id || '.' || ${sqlDirectory("COALESCE(a.repo_directory, '')")} AS scope,
        ROW_NUMBER() OVER (PARTITION BY a.report_id ORDER BY a.at DESC, a.id DESC) AS position
      FROM managed_activity a WHERE a.kind = 'delete' AND a.report_id IS NOT NULL AND a.repo_id IS NOT NULL) deleted
    WHERE position = 1 AND report_id NOT IN (SELECT id FROM managed_report)`,
  'CREATE TEMPORARY TABLE unscoped_finding_triage AS SELECT * FROM managed_finding_triage',
  'DELETE FROM managed_finding_triage',
  `INSERT INTO managed_finding_triage (finding_id, ${TRIAGE_COLUMNS})
    SELECT DISTINCT s.scope || ':' || t.finding_id, ${TRIAGE_VALUES}
    FROM unscoped_finding_triage t
    JOIN managed_finding_triage_event e ON e.finding_id = t.finding_id
    JOIN annotation_report_scope s ON s.id = e.report_id`,
  `INSERT INTO managed_finding_triage (finding_id, ${TRIAGE_COLUMNS})
    SELECT '${LEGACY_SCOPE}:' || t.finding_id, ${TRIAGE_VALUES}
    FROM unscoped_finding_triage t
    WHERE NOT EXISTS (SELECT 1 FROM managed_finding_triage_event e JOIN annotation_report_scope s ON s.id = e.report_id WHERE e.finding_id = t.finding_id)`,
  'DROP TABLE unscoped_finding_triage',
  // A comment keeps to one scope: where it was first written, or for one
  // older than comment trails, where its finding was first triaged.
  `UPDATE managed_finding_comment SET finding_id = COALESCE(
      (SELECT s.scope FROM managed_finding_comment_event e JOIN annotation_report_scope s ON s.id = e.report_id
        WHERE e.comment_id = managed_finding_comment.id ORDER BY e.seq LIMIT 1),
      (SELECT s.scope FROM managed_finding_triage_event e JOIN annotation_report_scope s ON s.id = e.report_id
        WHERE e.finding_id = managed_finding_comment.finding_id ORDER BY e.seq LIMIT 1),
      '${LEGACY_SCOPE}') || ':' || finding_id`,
  ...['managed_finding_triage_event', 'managed_finding_comment_event'].map(table => `UPDATE ${table} SET finding_id = COALESCE(
      (SELECT s.scope FROM annotation_report_scope s WHERE s.id = ${table}.report_id), '${LEGACY_SCOPE}') || ':' || finding_id`),
  'DROP TABLE annotation_report_scope',
]
