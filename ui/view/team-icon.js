import { html } from 'lit'
import { keyed } from 'lit/directives/keyed.js'

// A team's default icon, as the sidebar and Manage → Repositories show it.
export const TEAM_ICON = html`<svg class="team-icon" viewBox="0 0 16 16" width="13" height="13" fill="currentColor" aria-hidden="true"><path d="M5.5 8a2.25 2.25 0 1 0 0-4.5 2.25 2.25 0 0 0 0 4.5Zm0 1C3.2 9 1.75 10.2 1.75 11.6V13h7.5v-1.4C9.25 10.2 7.8 9 5.5 9Zm5.25-1a2 2 0 1 0 0-4 2 2 0 0 0 0 4Zm.25 1c-.43 0-.83.05-1.2.15.86.62 1.45 1.5 1.45 2.45V13h3.25v-1.3C14.5 10.1 13.15 9 11 9Z"/></svg>`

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
