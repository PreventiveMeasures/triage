import { createHash } from 'node:crypto'
import type { ManagedSql } from './sql.ts'

// Team catalog summaries (team-app.ts), stored for every instance since working
// one out builds the whole workspace. Keyed by the hashed catalog content key, so
// readers whose workspaces differ never share one; old ones are reaped (index.ts).
export const TEAM_APP_SUMMARY_SCHEMA = `
CREATE TABLE IF NOT EXISTS managed_team_app_summary (
  summary_key TEXT PRIMARY KEY,
  summary     TEXT NOT NULL,
  stored_at   INTEGER NOT NULL
) STRICT;
`

export interface TeamAppSummaryStore {
  // Hashed key (teamAppSummaryKey) → summary for those of `keys` kept.
  getTeamAppSummaries(keys: string[]): Promise<Map<string, string>>
  setTeamAppSummary(key: string, summary: string, storedAt: number): Promise<void>
  // Removes those stored before `before`; how many.
  deleteTeamAppSummaries(before: number): Promise<number>
}

// Raise when how a summary is worked out changes: summaries stored by another
// deployment or version are worked out again.
const SUMMARY_VERSION = 3
const DEPLOYMENT = process.env['VERCEL_DEPLOYMENT_ID'] ?? null

export const teamAppSummaryKey = (key: string): string => createHash('sha256').update(JSON.stringify([SUMMARY_VERSION, DEPLOYMENT, key])).digest('base64url')

export function teamAppSummaryMethods(db: ManagedSql): TeamAppSummaryStore {
  const getMany = db.prepare('SELECT summary_key, summary FROM managed_team_app_summary WHERE summary_key IN (SELECT value FROM json_each(?))')
  const set = db.prepare(`INSERT INTO managed_team_app_summary (summary_key, summary, stored_at) VALUES (?, ?, ?)
    ON CONFLICT (summary_key) DO UPDATE SET summary = excluded.summary, stored_at = excluded.stored_at`)
  const remove = db.prepare('DELETE FROM managed_team_app_summary WHERE stored_at < ?')
  return {
    async getTeamAppSummaries(keys) {
      if (keys.length === 0) return new Map()
      const rows = await getMany.all(JSON.stringify(keys)) as { summary_key: string; summary: string }[]
      return new Map(rows.map(row => [row.summary_key, row.summary]))
    },
    async setTeamAppSummary(key, summary, storedAt) {
      await set.run(key, summary, storedAt)
    },
    async deleteTeamAppSummaries(before) {
      return Number((await remove.run(before)).changes)
    },
  }
}
