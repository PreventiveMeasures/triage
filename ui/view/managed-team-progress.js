import { fetchTeamProgress } from './client-managed.js'

// The landing's counts of the reader's teams (fetchTeamProgress), as last
// read for their account: none till one is. Read where the landing shows
// (`shown`), anew as their catalog (`teams`) changes, and each time the
// landing is shown again, triage and GitHub having moved on meanwhile; a
// failed read keeps the last. `changed` is called once a read lands.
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
  return progress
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
