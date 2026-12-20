// A finding raised from an advisory — a dependency audit's, which carries it as
// `advisory` — gets an Advisory section on its card: its title and own
// severity, every id it is known by linked where it has a page, and its facts,
// what the finding's tree installs among them.
import assert from 'node:assert/strict'
import { mock, test } from 'node:test'
import './_polyfills.js'
import { templateText } from './_lit.js'

mock.module('../ui/view/render.js', { namedExports: { render() {} } })
mock.module('../ui/view/dom.js', { namedExports: { report: null } })
const { advisoryIdUrl, findingAdvisoryIds, findingAdvisorySection } = await import('../ui/view/advisory-parts.js')
const { findingCardInnerTemplate } = await import('../ui/view/render-finding.js')

const advisory = {
  ecosystem: 'npm', name: 'lodash', id: 'GHSA-jf85-cpcp-j695', ghsa: 'GHSA-jf85-cpcp-j695',
  url: 'https://github.com/advisories/GHSA-jf85-cpcp-j695', aliases: ['CVE-2019-10744', 'PYSEC-2019-1', 'npm:1065'],
  title: 'Prototype Pollution in lodash', severity: 'critical', cvss: 9.1, cwe: ['CWE-1321'],
  range: '<4.17.12 || >=5.0.0 <5.0.1', versions: ['4.17.11'], cve: 'cve-2019-10744', firstPatchedVersion: '4.17.12',
}
const finding = {
  id: 'f1', file: 'node_modules/lodash/index.js', line: 1, severity: 'high', title: 'Prototype pollution through get()',
  description: 'src/app.js hands get() an object from outside', impact: 'An attacker sets Object.prototype keys.', advisory,
}
// The `href` each id links to, in order.
const hrefs = text => [...text.matchAll(/href=(\S+?) target/gu)].map(m => m[1])

test('lists every id an advisory is known by once, its GHSA first, in the case its database writes it', () => {
  assert.deepEqual(findingAdvisoryIds(advisory), ['GHSA-jf85-cpcp-j695', 'CVE-2019-10744', 'PYSEC-2019-1', 'npm:1065'])
  assert.deepEqual(findingAdvisoryIds({ id: 'GHSA-JF85-CPCP-J695' }), ['GHSA-jf85-cpcp-j695'])
  assert.deepEqual(findingAdvisoryIds({ id: 'MAL-2024-1', aliases: [' ', 7] }), ['MAL-2024-1'])
})

test('links an id to its database\'s page, and no other', () => {
  assert.equal(advisoryIdUrl('GHSA-JF85-cpcp-j695'), 'https://github.com/advisories/GHSA-jf85-cpcp-j695')
  assert.equal(advisoryIdUrl('cve-2019-10744'), 'https://www.cve.org/CVERecord?id=CVE-2019-10744')
  assert.equal(advisoryIdUrl('RUSTSEC-2026-0001'), 'https://osv.dev/vulnerability/RUSTSEC-2026-0001')
  assert.equal(advisoryIdUrl('npm:1065'), null)
  assert.equal(advisoryIdUrl('SNYK-JS-LODASH-450202'), null)
})

test('lays the advisory out: title, its own severity and CVSS, its ids, then its facts a label to a line', () => {
  const text = templateText(findingAdvisorySection(finding))
  assert.match(text, /<div class="section-label">Advisory<\/div>/u)
  assert.match(text, /<span class="advisory-title">Prototype Pollution in lodash<\/span>/u)
  assert.match(text, /<span class=advisory-chip is-critical>Critical · CVSS 9\.1<\/span>/u)
  // The id it is filed under goes to the advisory's own page; the others to theirs.
  assert.deepEqual(hrefs(text), [
    advisory.url,
    'https://www.cve.org/CVERecord?id=CVE-2019-10744',
    'https://osv.dev/vulnerability/PYSEC-2019-1',
    'https://cwe.mitre.org/data/definitions/1321.html',
  ])
  assert.match(text, /<span class=advisory-id>npm:1065<\/span>/u)
  assert.match(text, /<dt>Package<\/dt><dd class=><span class="mono">lodash<\/span><span class="advisory-ecosystem">npm<\/span><\/dd>/u)
  // One range to a line.
  assert.match(text, /<dt>Affected<\/dt><dd class=mono><div><4\.17\.12<\/div><div>>=5\.0\.0 <5\.0\.1<\/div><\/dd>/u)
  assert.match(text, /<dt>Installed<\/dt><dd class=mono advisory-installed>4\.17\.11<\/dd>/u)
  assert.match(text, /<dt>Fixed in<\/dt><dd class=mono advisory-fixed>4\.17\.12<\/dd>/u)
  assert.match(text, /<dt>CWE<\/dt>/u)
  assert.doesNotMatch(text, /Malware/u)
})

test('says what a range of none, a hostile version and a bare advisory mean', () => {
  assert.match(templateText(findingAdvisorySection({ advisory: { ...advisory, range: '' } })), /<dt>Affected<\/dt><dd class=>every version<\/dd>/u)
  // OSV's `medium` is GitHub's `moderate`.
  assert.match(templateText(findingAdvisorySection({ advisory: { ...advisory, severity: 'medium', cvss: undefined } })), /advisory-chip is-moderate>Moderate</u)
  assert.match(templateText(findingAdvisorySection({ malware: true, advisory: { id: 'MAL-2024-1', name: 'evil' } })), /advisory-chip is-critical>Malware</u)
  // An advisory with no title is named by its id, and an unrated one says so.
  const bare = templateText(findingAdvisorySection({ advisory: { id: 'MAL-2024-1' } }))
  assert.match(bare, /<span class="advisory-title">MAL-2024-1<\/span>/u)
  assert.match(bare, /advisory-chip is-unrated>Unrated</u)
  assert.doesNotMatch(bare, /CVSS|<dt>/u)
})

test('adds no section to a finding with no advisory', () => {
  assert.equal(templateText(findingAdvisorySection({ description: 'x' })), '')
  assert.equal(templateText(findingAdvisorySection({ advisory: 'GHSA-jf85-cpcp-j695' })), '')
  assert.equal(templateText(findingAdvisorySection({ advisory: {} })), '')
})

test('puts the section on the card, after the description and before Impact', () => {
  const text = templateText(findingCardInnerTemplate([finding]))
  const at = label => text.indexOf(`<div class="section-label">${label}</div>`)
  assert.ok(at('Advisory') !== -1, 'the card has an Advisory section')
  assert.ok(at('Advisory') > text.indexOf(finding.description))
  assert.ok(at('Advisory') < at('Impact'))
  assert.doesNotMatch(templateText(findingCardInnerTemplate([{ ...finding, advisory: undefined }])), /section-label">Advisory/u)
})
