// A package's finding's tooltip on the Packages tab of repository risk: what it
// is, and what of it the scan kept (server-managed/repository-risk-assess.ts
// toldFinding); a finding kept before its detail was says what it is alone.
import { OBFUSCATED_COUNTED } from '../../risk/files/readability.js'
import { EXFILTRATION } from '../../risk/files/hosts.js'
import { CODE_FINDINGS, RUNS_CODE } from '../../risk/files/runs-code.js'
import { formatBytes } from '../scan/metrics.js'
import { html } from 'lit'
import { code, findingTip, lines, styled } from './repository-risk-finding.js'

// Each finding's label (risk/npm/held.js, combined.js, compare.js) and what it is, code in backticks.
const FINDINGS = {
  'malware': ['Malware', 'An advisory names this version malware.'],
  'deprecated': ['Deprecated', 'npm marks this version deprecated.'],
  'publisher': ['Publisher changed', 'Published by a different npm account than the version before.'],
  'provenance-lost': ['Provenance lost', 'Published without the npm provenance the version before has.'],
  'trusted-publisher-lost': ['Trusted publisher lost', 'Published by an account, where a CI npm trusts published the version before.'],
  'too-new': ['Too new', 'Published too recently to trust yet.'],
  'popularity': ['Unpopular', 'Few downloads: outside npm’s top 20,000 packages. It raises the score of what else is found, and nothing alone.'],
  'held-install-scripts': ['Install scripts', 'Runs scripts as it installs: its own, a bundled package’s, or its native build’s commands.'],
  'held-unlisted-scripts': ['Unlisted scripts', 'Its `package.json` runs install scripts npm’s registry doesn’t list for it.'],
  'held-runs-code': ['Runs code', 'Code that runs other code or programs.'],
  'held-credentials': ['Credentials', 'Code that reaches for credentials.'],
  'held-whole-env': ['Whole environment', 'Code that reads out the whole environment.'],
  'held-publish': ['Publishes to npm', 'Code that publishes to npm.'],
  'held-shell': ['Shell commands', 'Shell commands that fetch code or hand it off.'],
  'held-persistence': ['Persistence', 'Names a place code runs from again later.'],
  'held-exfiltration': ['Exfiltration host', 'Names a host that catches whatever is sent to it.'],
  'held-remote': ['Remote host', 'Names a service malicious code sends what it takes to, or fetches payloads from.'],
  'held-ip-lookup': ['IP lookup', 'Looks up the machine’s public IP address.'],
  'held-obfuscated': ['Obfuscated', 'Code with an obfuscator’s fingerprint.'],
  'held-invisible': ['Invisible characters', 'Characters no one sees, enough of them to hide code or text.'],
  'held-symlinks': ['Symlinks', 'Symlinks, which Yarn installs.'],
  'held-non-registry-deps': ['Non-registry dependencies', 'Dependencies from outside npm’s registry.'],
  'held-unused-deps': ['Unused deps', 'Dependencies nothing imports, installed all the same.'],
  'new-deps': ['New deps', 'Dependencies new since the version before whose packages call for a look.'],
  'large-code': ['Large new code', 'Large new code since the version before.'],
  'now-unreadable': ['Now unreadable', 'Files that became unreadable since the version before: minified or packed.'],
  'binary-code': ['Binary code', 'Code files that aren’t text.'],
  'new-hosts': ['New hosts', 'Hosts its code names that the version before didn’t.'],
}

const STANDING = { known: 'publishes a top package', maintainer: 'a maintainer', new: 'new to the package', unknown: 'unknown' }
// An npm account tinted by its standing, as npm-overview.js publisherBadge tints one.
const ACCOUNT_TINTS = { known: 'is-known', maintainer: 'is-maintainer' }
const account = (name, standing) => styled(html`<span class=${`npm-compare-account ${ACCOUNT_TINTS[standing] ?? 'is-unknown'}`}>~${name}</span>`, `~${name}`)
const named = (map, keys) => (keys ?? []).map(key => map.get(key)?.name ?? key).join(', ')
const kindsNamed = file => named(RUNS_CODE, file.kinds)
const servicesNamed = file => named(EXFILTRATION, file.services)
const sizeOf = file => formatBytes(file.bytes)

// What each file of a finding holds, beside its path.
const FILES = {
  ...Object.fromEntries([...CODE_FINDINGS.keys()].map(id => [`held-${id}`, kindsNamed])),
  'held-exfiltration': servicesNamed,
  'held-remote': servicesNamed,
  'held-ip-lookup': servicesNamed,
  'held-obfuscated': file => [file.names ? `${file.names.toLocaleString('en')}${file.names >= OBFUSCATED_COUNTED ? '+' : ''} names such as ` : null,
    file.names ? code('_0x1a2b') : null, file.names && file.loop ? ', ' : null, file.loop ? code('while(!![])') : null].filter(Boolean),
  'held-invisible': file => `${Number(file.characters).toLocaleString('en')} characters`,
  'held-symlinks': file => ['→ ', code(file.link), file.outside ? ', out of the package' : ''],
  'large-code': sizeOf,
  'binary-code': sizeOf,
  'now-unreadable': file => `longest line ${Number(file.was).toLocaleString('en')} → ${Number(file.now).toLocaleString('en')} characters`,
}

function rowsOf(finding, row) {
  const { id } = finding
  if (id === 'malware') return row.malware?.size ? [['Advisories', lines([...row.malware].map(code))]] : []
  if (id === 'deprecated') return finding.message ? [['npm says', finding.message]] : []
  if (id === 'publisher' && finding.now) {
    return [['Before', [account(finding.was, finding.wasStanding), `, ${STANDING[finding.wasStanding] ?? 'unknown'}`]],
      ['Now', [account(finding.now, finding.nowStanding), `, ${STANDING[finding.nowStanding] ?? 'unknown'}`]]]
  }
  if (id === 'trusted-publisher-lost' && finding.now) return [['Before', finding.was], ['Now', account(finding.now)]]
  if (id === 'too-new' && row.risk?.published) return [['Published', new Date(row.risk.published).toLocaleDateString('en', { dateStyle: 'medium' })]]
  if (id === 'popularity' && 'tier' in finding) return [['Downloads', finding.uncounted ? 'None counted by npm yet' : finding.tier === null ? 'Fewer than npm’s top packages' : `npm’s top ${finding.tier.toLocaleString('en')}`]]
  if (FILES[id]) return (finding.files ?? []).map(file => [code(file.path), FILES[id](file)])
  if (id === 'held-install-scripts') {
    return [...(finding.scripts ?? []).map(([script, command]) => [code(script), code(command)]),
      ...(finding.bundled ?? []).map(({ path, script, command }) => [[code(path), ` ${script}`], code(command)]),
      ...(finding.gyp ?? []).map(({ path, command }) => [[code(path), ', new'], code(command)])]
  }
  if (id === 'held-unlisted-scripts') {
    const listed = new Map(finding.listed ?? [])
    return (finding.scripts ?? []).map(([script, command]) => [code(script), [code(command), ', npm lists ', listed.has(script) ? code(listed.get(script)) : 'none']])
  }
  if (id === 'held-non-registry-deps' || id === 'held-unused-deps') return (finding.dependencies ?? []).map(dependency => [code(dependency.name), code(dependency.spec)])
  if (id === 'new-deps') return (finding.dependencies ?? []).map(dependency => [code(dependency.name), [code(dependency.spec), dependency.created ? ', a new package' : '']])
  if (id === 'new-hosts') return (finding.hosts ?? []).map(host => [code(host.host), host.path ? [code(host.path), host.line ? `, line ${host.line}` : ''] : ''])
  return []
}

// What lowers its severity, or how many more it found than its rows.
function noteOf(finding, row, shown) {
  if (finding.id === 'malware' && row.risk?.findings?.some(({ id, takenDown }) => id === 'malware' && takenDown)) return 'Taken down by npm'
  if ((finding.id === 'publisher' || finding.id === 'held-install-scripts') && finding.major && (finding.count ?? 0) <= shown) return 'In a major release'
  if (finding.id === 'popularity' && finding.known) return finding.scope ? `In ${finding.scope}, a scope only a known publisher publishes in` : 'Published by an account that publishes a top package'
  const more = (finding.count ?? 0) - shown
  return more > 0 ? `And ${more.toLocaleString('en')} more` : null
}

// A package's finding's label, and its tooltip (findingTip), of the package
// `row` (its advisories of malware, its published date).
export function packageFindingTip(finding, row) {
  const [label = finding.id, about] = FINDINGS[finding.id] ?? []
  const rows = rowsOf(finding, row)
  return { label, ...findingTip({ label, severity: finding.severity, about, rows, note: noteOf(finding, row, rows.length) }) }
}
