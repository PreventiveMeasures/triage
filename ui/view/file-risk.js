// What was read of a version's files: an npm version's from the managed
// server's risk answer, a Stasis bundle's read here, as no server tells them.
import { npmVersionFileRisk } from '../../risk/npm/files.js'
import { npmHostFinding } from '../../risk/npm/held.js'
import { HOST_TAGS } from '../../risk/files/hosts.js'
import { CODE_FINDINGS } from '../../risk/files/runs-code.js'

// JSON keeps no Maps (or Infinity): the answer's records are restored to the
// shapes risk itself produces.
const mapOf = (record, key = name => name) => record ? new Map(Object.entries(record).map(([name, value]) => [key(name), value])) : null

const fileOf = ({ stamps, readability, runsCode, exfiltration, hosts }) => ({
  stamps, runsCode: mapOf(runsCode), exfiltration: mapOf(exfiltration), hosts: mapOf(hosts),
  readability: readability && { ...readability, controls: mapOf(readability.controls, Number) },
})

// Findings whose files say what was found by its kind or service.
const FOUND = new Set([...CODE_FINDINGS.keys(), ...[...HOST_TAGS.keys()].map(npmHostFinding)].map(id => `held-${id}`))
function findingOf(finding) {
  if (FOUND.has(finding.id)) return { ...finding, files: finding.files.map(row => ({ ...row, found: mapOf(row.found), ...row.added ? { added: mapOf(row.added) } : {} })) }
  return finding.id === 'popularity' ? { ...finding, tier: finding.tier ?? Infinity } : finding
}

// The server's answer (server-managed/npm-risk.ts) as the viewer reads it.
export const npmRiskOf = answer => ({
  oldVersion: answer.oldVersion ?? null,
  findings: answer.findings.map(findingOf),
  files: new Map(Object.entries(answer.files).map(([path, file]) => [path, fileOf(file)])),
  dependencies: answer.dependencies,
  score: answer.score ?? null,
})

// Null until the risk answer arrives, and for a Stasis bundle.
export const npmFilesRisk = details => details?.npm ? details.risk?.()?.files ?? null : null

const UNREAD = { stamps: [], readability: null, runsCode: null, exfiltration: null, hosts: null }
export function fileRiskOf(details, path) {
  if (!details?.npm) return npmVersionFileRisk(details, path)
  return npmFilesRisk(details)?.get(path) ?? UNREAD
}
