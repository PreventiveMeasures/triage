import { clientModeLabel, ensureBundleFindingsIndexed, ensureLinkedFindingsIndexed } from '#client/index.js'

// The OPFS-wide index walks read and parse every report on disk, so they wait
// for the boot's first view to be restored rather than compete with opening
// it. Those asked for meanwhile start at the release, if still in that mode.
let released = false
let askedIn = null

export function startIndexWalks() {
  if (!released) { askedIn = clientModeLabel(); return }
  ensureBundleFindingsIndexed().catch(() => {})
  ensureLinkedFindingsIndexed().catch(() => {})
}

export function releaseIndexWalks() {
  if (released) return
  released = true
  const asked = askedIn
  askedIn = null
  if (asked !== null && asked === clientModeLabel()) startIndexWalks()
}
