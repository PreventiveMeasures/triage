import { managedFetch } from './request.js'
import { getPublicShare } from './public-share.js'

// A count the server sent, else null.
const countOf = value => Number.isSafeInteger(value) && value >= 0 ? value : null

// One team's progress, or all teams' (server-managed/team-progress.ts), null
// unreadable: its findings In progress and Fixed, and the GitHub issues
// (open, closed) and pull requests (open, merged) linked to them.
export function teamProgressFrom(value) {
  const counts = [value?.inprogress, value?.fixed, value?.issues?.open, value?.issues?.closed, value?.pulls?.open, value?.pulls?.merged].map(countOf)
  if (counts.includes(null)) return null
  const [inprogress, fixed, issuesOpen, issuesClosed, pullsOpen, pullsMerged] = counts
  return { inprogress, fixed, issues: { open: issuesOpen, closed: issuesClosed }, pulls: { open: pullsOpen, merged: pullsMerged } }
}

// GET /api/teams/progress → the landing's counts: `teams`, by team ID (one
// the server counted none of absent), and `total`, of them all, each finding
// and item once. Null where they could not be read, or for a public link,
// which has no landing of teams.
export async function fetchTeamProgress(signal) {
  if (getPublicShare()) return null
  let body
  try {
    const res = await managedFetch('/api/teams/progress', { credentials: 'same-origin', headers: { accept: 'application/json' }, signal })
    if (!res.ok) return null
    body = await res.json()
  } catch { return null }
  const total = teamProgressFrom(body?.total)
  const teams = body?.teams
  if (!total || teams == null || typeof teams !== 'object' || Array.isArray(teams)) return null
  return { teams: new Map(Object.entries(teams).flatMap(([id, value]) => {
    const progress = teamProgressFrom(value)
    return progress ? [[id, progress]] : []
  })), total }
}
