// A package's finding on the Packages tab of repository risk
// (repository-risk.js): its tooltip (repository-risk-finding.js), what it is
// in a line and what of it the scan kept (server-managed/repository-risk-assess.ts
// toldFinding), as the package's own page tells it at length
// (ui/view/npm-overview.js): the advisories naming it malware, npm's
// deprecation message, the accounts that published it, its tier by
// downloads, its install scripts, its files each with what it holds, its
// dependencies by their specs, and the hosts it names anew; how many more
// than those kept in a note. A finding kept before its detail was says what
// it is alone.
import { OBFUSCATED_COUNTED } from '../../risk/files/readability.js'
import { EXFILTRATION } from '../../risk/files/hosts.js'
import { RUNS_CODE } from '../../risk/files/runs-code.js'
import { formatBytes } from '../scan/metrics.js'
import { html } from 'lit'
import { code, findingTip, lines, styled } from './repository-risk-finding.js'

// What each finding is, code in backticks.
const ABOUT = {
  'malware': 'An advisory names this version malware.',
  'deprecated': 'npm marks this version deprecated.',
  'publisher': 'Published by a different npm account than the version before.',
  'provenance-lost': 'Published without the npm provenance the version before has.',
  'too-new': 'Published too recently to trust yet.',
  'popularity': 'Few downloads: outside npm’s top 20,000 packages.',
  'held-install-scripts': 'Runs scripts as it installs.',
  'held-runs-code': 'Code that runs other code or programs.',
  'held-credentials': 'Code that reaches for credentials.',
  'held-exfiltration': 'Names a host that catches whatever is sent to it.',
  'held-remote': 'Names a service malicious code sends what it takes to, or fetches payloads from.',
  'held-ip-lookup': 'Looks up the machine’s public IP address.',
  'held-obfuscated': 'Code with an obfuscator’s fingerprint.',
  'held-symlinks': 'Symlinks, which Yarn installs.',
  'held-non-registry-deps': 'Dependencies from outside npm’s registry.',
  'held-unused-deps': 'Dependencies nothing imports, installed all the same.',
  'large-code': 'Large new code since the version before.',
  'now-unreadable': 'Files that became unreadable since the version before: minified or packed.',
  'binary-code': 'Code files that aren’t text.',
  'new-hosts': 'Hosts its code names that the version before didn’t.',
}

const STANDING = { known: 'publishes a top package', maintainer: 'a maintainer', new: 'new to the package', unknown: 'unknown' }
// An npm account in its standing's color, as the package's page tints one
// (npm-overview.js publisherBadge): green known, yellow a maintainer, else
// orange.
const ACCOUNT_TINTS = { known: 'is-known', maintainer: 'is-maintainer' }
const account = (name, standing) => styled(html`<span class=${`npm-compare-account ${ACCOUNT_TINTS[standing] ?? 'is-unknown'}`}>~${name}</span>`, `~${name}`)
const named = (map, keys) => (keys ?? []).map(key => map.get(key)?.name ?? key).join(', ')

// A file's row: its path, and what it holds.
const FILES = {
  'held-runs-code': file => named(RUNS_CODE, file.kinds),
  'held-credentials': file => named(RUNS_CODE, file.kinds),
  'held-exfiltration': file => named(EXFILTRATION, file.services),
  'held-remote': file => named(EXFILTRATION, file.services),
  'held-ip-lookup': file => named(EXFILTRATION, file.services),
  'held-obfuscated': file => [file.names ? `${file.names.toLocaleString('en')}${file.names >= OBFUSCATED_COUNTED ? '+' : ''} names such as ` : null,
    file.names ? code('_0x1a2b') : null, file.names && file.loop ? ', ' : null, file.loop ? code('while(!![])') : null].filter(Boolean),
  'held-symlinks': file => ['→ ', code(file.link), file.outside ? ', out of the package' : ''],
  'large-code': file => formatBytes(file.bytes),
  'binary-code': file => formatBytes(file.bytes),
  'now-unreadable': file => `longest line ${Number(file.was).toLocaleString('en')} → ${Number(file.now).toLocaleString('en')} characters`,
}

// Its rows, and how many more it found than those (`shown`).
function rowsOf(finding, row) {
  const { id } = finding
  if (id === 'malware') return [...row.malware?.size ? [['Advisories', lines([...row.malware].map(code))]] : []]
  if (id === 'deprecated') return finding.message ? [['npm says', finding.message]] : []
  if (id === 'publisher' && finding.now) {
    return [['Before', [account(finding.was, finding.wasStanding), `, ${STANDING[finding.wasStanding] ?? 'unknown'}`]],
      ['Now', [account(finding.now, finding.nowStanding), `, ${STANDING[finding.nowStanding] ?? 'unknown'}`]]]
  }
  if (id === 'too-new' && row.risk?.published) return [['Published', new Date(row.risk.published).toLocaleDateString('en', { dateStyle: 'medium' })]]
  if (id === 'popularity' && 'tier' in finding) return [['Downloads', finding.tier === null ? 'Fewer than npm’s top packages' : `npm’s top ${finding.tier.toLocaleString('en')}`]]
  if (FILES[id]) return (finding.files ?? []).map(file => [code(file.path), FILES[id](file)])
  if (id === 'held-install-scripts') return (finding.scripts ?? []).map(([script, command]) => [code(script), code(command)])
  if (id === 'held-non-registry-deps' || id === 'held-unused-deps') return (finding.dependencies ?? []).map(dependency => [code(dependency.name), code(dependency.spec)])
  if (id === 'new-hosts') return (finding.hosts ?? []).map(host => [code(host.host), host.path ? [code(host.path), host.line ? `, line ${host.line}` : ''] : ''])
  return []
}

// What lowers its severity, or how many more it found than its rows.
function noteOf(finding, row, shown) {
  if (finding.id === 'malware' && row.risk?.findings?.some(({ id, takenDown }) => id === 'malware' && takenDown)) return 'Taken down by npm'
  if (finding.id === 'publisher' && finding.major) return 'In a major release'
  if (finding.id === 'popularity' && finding.known) return finding.scope ? `In ${finding.scope}, a scope only a known publisher publishes in` : 'Published by an account that publishes a top package'
  const more = (finding.count ?? 0) - shown
  return more > 0 ? `And ${more.toLocaleString('en')} more` : null
}

// A package's finding's tooltip (findingTip): `label` it, of the package
// `row` (its advisories of malware, its published date).
export function packageFindingTip(finding, row, label) {
  const rows = rowsOf(finding, row)
  return findingTip({ label, severity: finding.severity, about: ABOUT[finding.id] ?? null, rows, note: noteOf(finding, row, rows.length) })
}
