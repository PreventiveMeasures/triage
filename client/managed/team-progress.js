import { getJson } from './request.js'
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

// The landing's counts: `teams` by team ID (absent where the server counted
// none) and a `total` counting each finding and item once. Null if unreadable,
// or for a public link, which has no team landing.
export async function fetchTeamProgress(signal) {
  if (getPublicShare()) return null
  const body = await getJson('/api/teams/progress', null, { signal })
  const total = teamProgressFrom(body?.total)
  const teams = body?.teams
  if (!total || teams == null || typeof teams !== 'object' || Array.isArray(teams)) return null
  return { teams: new Map(Object.entries(teams).flatMap(([id, value]) => {
    const progress = teamProgressFrom(value)
    return progress ? [[id, progress]] : []
  })), total }
}
