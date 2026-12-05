// The receiving half of finding-link.js: resolve a `v=` hint to a local
// report or workspace, or else scan stored reports for the finding.
import { computeLinkHint } from './finding-link.js'
import { listFiles, readFile } from './storage.js'
import { listWorkspaces } from './workspaces.js'
import { loadFindings } from '@preventive/report'

export async function workspaceForHint(hint) {
  if (!hint) return null
  const workspaces = listWorkspaces()
  const hints = await Promise.all(workspaces.map((w) => computeLinkHint('workspace', w.id)))
  const idx = hints.indexOf(hint)
  return idx === -1 ? null : workspaces[idx]
}

// Hashes names from the directory listing; no report is read. On a hint
// collision the first name wins, and the caller re-checks it.
export async function reportForHint(hint) {
  if (!hint) return null
  const names = await listFiles()
  const hints = await Promise.all(names.map((n) => computeLinkHint('report', n)))
  const idx = hints.indexOf(hint)
  return idx === -1 ? null : names[idx]
}

// Reads through the report library, so derived ids match too.
async function reportHasFinding(name, id) {
  let content
  try {
    content = await readFile(name)
  } catch {
    // One unreadable file (e.g. deleted by another tab) mustn't abort the search.
    return false
  }
  if (content == null) return false
  const report = await loadFindings(content)
  return report?.findings.some((f) => f.id === id) ?? false
}

// The first stored report holding `id`, or null; `skip` names reports
// already searched. Expensive (reads each report), so only used once the
// hints have failed.
export async function findReportWithFinding(id, { skip = [] } = {}) {
  if (!id) return null
  const skipped = new Set(skip)
  const names = (await listFiles()).filter((n) => !skipped.has(n))
  for (const name of names) {
    if (await reportHasFinding(name, id)) return name
  }
  return null
}

export function workspacesHoldingReport(reportName) {
  if (!reportName) return []
  return listWorkspaces().filter((w) => w.reports.includes(reportName))
}
