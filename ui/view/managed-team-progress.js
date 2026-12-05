import { fetchTeamProgress } from './client-managed.js'

// The landing's team counts, last read for this account. Re-read when the
// catalog (`teams`) changes and each time the landing is shown again, as
// triage and GitHub move on meanwhile; a failed read keeps the last. Till
// one lands, those the catalog came with (keptTeamProgress).
let reader = null
let progress = null
let readFor = null
let wasShown = false
let controller = null

export function landingTeamProgress({ managed, session, teams, shown }, changed) {
  const key = managed && session?.id && !session.publicShare && session.role !== 'none' ? `${session.id}\0${session.role}` : null
  if (key !== reader) {
    controller?.abort()
    controller = null
    reader = key
    progress = null
    readFor = null
  }
  const reshown = shown && !wasShown
  wasShown = shown
  if (key === null || !Array.isArray(teams) || teams.length === 0) return null
  if (shown && (reshown || teams !== readFor)) {
    readFor = teams
    void read(changed)
  }
  return progress ?? keptTeamProgress(teams)
}

// The counts the catalog came with (probeTeams), for the first paint; null if none.
const kept = new WeakMap()
function keptTeamProgress(teams) {
  if (!kept.has(teams)) {
    const counted = teams.filter(team => team.progress)
    kept.set(teams, counted.length > 0 || teams.progress
      ? { teams: new Map(counted.map(team => [team.id, team.progress])), total: teams.progress ?? null }
      : null)
  }
  return kept.get(teams)
}

async function read(changed) {
  controller?.abort()
  const own = controller = new AbortController()
  let next = null
  try { next = await fetchTeamProgress(own.signal) } catch { /* the last stays */ }
  if (controller !== own) return
  controller = null
  if (next) { progress = next; changed() }
}
