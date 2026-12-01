import { html } from 'lit'
import { keyed } from 'lit/directives/keyed.js'

// A team's icon: the avatar of the GitHub organization chosen for it on
// Manage → Teams (server-managed/team-icons.ts), served same-origin, over
// `fallback`, the default icon, which shows where the team has none or the
// avatar fails to load (ui/styles/team-avatar.css). A public link's teams
// carry none (client/managed/session.js probeTeams). Keyed by the image, so
// another one is loaded afresh, never left hidden.
export function teamIcon(team, fallback) {
  const id = team?.icon?.id
  if (!id) return fallback
  const src = `/api/avatar/org-${id}`
  return keyed(src, html`<span class="team-avatar-frame">${fallback}<img class="team-avatar" src=${src} alt="" loading="lazy" decoding="async"
    @error=${event => { event.currentTarget.hidden = true }}></span>`)
}
