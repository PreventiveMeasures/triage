import { html } from 'lit'
import { keyed } from 'lit/directives/keyed.js'
import { getPublicShare } from '../../client/managed/public-share.js'

// The image of a team's icon: the avatar of the GitHub organization chosen
// for it on Manage → Teams (server-managed/team-icons.ts), served same-origin;
// null for the default icon, and on a public link, which serves none.
export function teamIconSrc(team) {
  const id = team?.icon?.id
  return Number.isSafeInteger(id) && id > 0 && !getPublicShare() ? `/api/avatar/org-${id}` : null
}

// A team's icon: its organization's avatar over `fallback`, the default icon,
// which shows where the team has none or the avatar fails to load. The
// avatar's class names it (`team-avatar`) for its surface to size; its frame
// (`team-avatar-frame`) hides the default while the avatar shows. Keyed by
// the image, so another one is loaded afresh, never left hidden.
export function teamIcon(team, fallback) {
  const src = teamIconSrc(team)
  if (src === null) return fallback
  return keyed(src, html`<span class="team-avatar-frame">${fallback}<img class="team-avatar" src=${src} alt="" loading="lazy" decoding="async"
    @error=${event => { event.currentTarget.hidden = true }}></span>`)
}
