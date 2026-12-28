// Per-finding deep links, the DOM half: a parsed ref navigated to, unhidden,
// painted, scrolled into view and ringed.
import { isManagedUiMode, saveTriage, state } from '#client/index.js'
import { report } from './dom.js'
import { unhideFinding } from './finding-link.js'
import { locateLinkedFinding, locateReportFinding } from './finding-link-route.js'
import { findGroupById, groupKey, syncGroupTriage } from './group.js'
import { switchToFile, switchToManagedTeam, switchToWorkspace } from './ingest.js'
import { scrollRootOf } from './lazy-render.js'
import { render } from './render.js'
import { renderSidebar } from './sidebar.js'

// Long enough to catch the eye after the scroll, gone before it reads as a selection.
const FLASH_MS = 1600
const FLASH_CLASS = 'link-target'

// Naming no report: the hints are digests of names never learnt.
const NOT_FOUND = "Couldn't find that finding in any of your reports. "
  + 'Import the report it came from, then open the link again.'

let flashTimer = null
let flashed = null

// Frames an element must hold still for a scroll to count as finished, and
// the most to wait (a smooth scroll across a long list takes under two seconds).
const SETTLE_FRAMES = 3
const SETTLE_MAX_FRAMES = 150
// Corrections after the first scroll; capped for a target the scroller can't
// centre (the last card in a list).
const SCROLL_ROUNDS = 5

function flash(el) {
  if (flashTimer !== null) clearTimeout(flashTimer)
  // `flashed` is kept, as document.querySelector can't see into the table's shadow root.
  flashed?.classList.remove(FLASH_CLASS)
  flashed = el
  el.classList.add(FLASH_CLASS)
  flashTimer = setTimeout(() => {
    el.classList.remove(FLASH_CLASS)
    flashTimer = flashed = null
  }, FLASH_MS)
}

function settled(el) {
  return new Promise((resolve) => {
    let last = null
    let still = 0
    let frames = 0
    const tick = () => {
      const top = Math.round(el.getBoundingClientRect().top)
      still = top === last ? still + 1 : 0
      last = top
      if (still >= SETTLE_FRAMES || ++frames >= SETTLE_MAX_FRAMES) resolve()
      else requestAnimationFrame(tick)
    }
    requestAnimationFrame(tick)
  })
}

// The lists scroll under the header and toolbar: the scroller's box, cut to the window.
function visibleBox(el) {
  let top = 0
  let bottom = window.innerHeight
  const scroller = scrollRootOf(el)
  if (scroller) {
    const s = scroller.getBoundingClientRect()
    top = Math.max(top, s.top)
    bottom = Math.min(bottom, s.bottom)
  }
  return { top, bottom }
}

// Where a `block: 'center'` scroll leaves `el`: wholly visible, or for one
// taller than the box, across its middle.
function inView(el) {
  const r = el.getBoundingClientRect()
  if (r.height === 0) return false
  const { top, bottom } = visibleBox(el)
  if (bottom <= top) return false
  const mid = (top + bottom) / 2
  return (r.top >= top && r.bottom <= bottom) || (r.top <= mid && r.bottom >= mid)
}

// The lists only estimate unbuilt rows' heights, so a smooth scroll lands
// short; once it settles the heights around it are real, and an instant one corrects it.
async function scrollToSettled(el) {
  el.scrollIntoView({ block: 'center', behavior: 'smooth' })
  for (let round = 0; round < SCROLL_ROUNDS; round++) {
    await settled(el)
    if (!el.isConnected || inView(el)) return
    el.scrollIntoView({ block: 'center', behavior: 'instant' })
  }
}

// Where `gid` may show twice: the table's row, not its details card (matched
// on `group`, as `data-gid` lands a microtask later); kanban's board card,
// not the modal; the focus card, not its "up next" entry.
async function findRenderedFinding(gid) {
  const escaped = CSS.escape(gid)
  if (state.viewMode === 'table') {
    const table = report.querySelector('finding-table')
    if (table) {
      try { await table.updateComplete } catch {}
      for (const row of table.shadowRoot?.querySelectorAll('finding-row') ?? []) {
        if (row.group && groupKey(row.group) === gid) return row
      }
    }
  }
  if (state.viewMode === 'kanban') {
    const card = report.querySelector(`.kanban-card[data-gid="${escaped}"]`)
    if (card) return card
  }
  return report.querySelector(`finding-card[data-gid="${escaped}"]`)
    ?? report.querySelector(`[data-gid="${escaped}"]`)
}

async function focusFound(hit, id, isCurrent = () => true) {
  const gid = unhideFinding(hit.group, id)
  // Levelled as the detail surfaces level a clicked group, saved after the paint.
  const shownGroup = findGroupById(gid)
  if (shownGroup && syncGroupTriage(shownGroup)) queueMicrotask(saveTriage)
  render()
  await renderSidebar({ revealSelection: true })
  if (!isCurrent()) return { ok: false }
  const el = await findRenderedFinding(gid)
  if (!isCurrent()) return { ok: false }
  // Navigated and selected all the same; only the scroll is missing.
  if (!el) return { ok: true }
  // A lazy shell built first, so the scroll lands on its real height.
  if (typeof el.ensureRendered === 'function') await el.ensureRendered()
  await scrollToSettled(el)
  if (!isCurrent()) return { ok: false }
  flash(el)
  return { ok: true }
}

// `{ ok: true }` once on screen, else `{ ok: false, reason }`.
export async function revealFinding(ref, { openManagedReport = switchToManagedTeam, isCurrent = () => true } = {}) {
  if (!ref?.id) return { ok: false, reason: 'This link is missing a finding id.' }
  const hit = await locateLinkedFinding(ref, {
    openReport: switchToFile,
    openWorkspace: switchToWorkspace,
    openManagedReport,
    isCurrent,
  })
  if (!isCurrent()) return { ok: false }
  if (!hit) return { ok: false, reason: isManagedUiMode() ? "Couldn't find that finding in the team reports you can access." : NOT_FOUND }
  return focusFound(hit, ref.id, isCurrent)
}

// The Links view names a specific report's copy, even when a workspace
// holds several reports with that id. Open it directly so the selected
// copy retains that report's severity, corrections, and annotations.
export async function revealFindingInReport(id, reportName, managedReportId = null) {
  if (!id || !reportName) return { ok: false, reason: 'Missing finding id or report name.' }
  const hit = await locateReportFinding(id, reportName, managedReportId, {
    openReport: switchToFile,
    openManagedReport: switchToManagedTeam,
  })
  if (!hit) {
    return {
      ok: false,
      reason: managedReportId ? `Could not open that finding in "${reportName}". Open the team and try again.`
        : `Couldn't find that finding in "${reportName}". `
        + 'It may have been re-imported since this links file was written.',
    }
  }
  return focusFound(hit, id)
}
