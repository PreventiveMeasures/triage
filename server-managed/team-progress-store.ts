import type { ManagedSql } from './sql.ts'

// Each reader's landing counts as last counted (team-progress.ts keptProgress),
// shared across instances so GET /api/teams can send them before a recount.
export const TEAM_PROGRESS_SCHEMA = `
CREATE TABLE IF NOT EXISTS managed_team_progress (
  user_id  TEXT PRIMARY KEY REFERENCES managed_user(id) ON DELETE CASCADE,
  progress TEXT NOT NULL
) STRICT;
`

export interface TeamProgressStore {
  setTeamProgress(userId: string, progress: string): Promise<void>
}

export function teamProgressMethods(db: ManagedSql): TeamProgressStore {
  const set = db.prepare(`INSERT INTO managed_team_progress (user_id, progress) VALUES (?, ?)
    ON CONFLICT (user_id) DO UPDATE SET progress = excluded.progress`)
  return {
    async setTeamProgress(userId, progress) {
      await set.run(userId, progress)
    },
  }
}
