import assert from 'node:assert/strict'
import { beforeEach, mock, test } from 'node:test'
import './_polyfills.js'
import { keyedValue, templateText, templates } from './_lit.js'

// A repository's directory, its files open, on the tabs reading none of them.
mock.module('../ui/view/render.js', { exports: { render() {} } })
mock.module('../ui/view/dom.js', { exports: { report: null } })
mock.module('../ui/view/scan-navigation.js', { exports: { canScanBundle: () => false, openScan() {} } })
mock.module('../ui/view/ingest.js', { exports: { bundleKind: () => null } })
mock.module('../ui/view/tooltip.js', { exports: { hideTooltip() {}, installPageTooltips() {}, installShadowTooltipListener() {}, showTooltip() {} } })
mock.module('../ui/view/dialogs/advisory-details-dialog.js', { exports: { openAdvisoryDetailsDialog() {} } })
mock.module('../ui/view/dialogs/npm-compare-advisories-dialog.js', { exports: { openNpmCompareAdvisoriesDialog() {} } })
mock.module('../ui/view/dialogs/why-dialog.js', { exports: { openWhyDialog() {} } })
mock.module('../ui/view/prism-highlight.js', { exports: { langForPath: () => null, langForTag: () => null, highlight: () => Promise.resolve(null) } })
mock.module('../ui/view/repository-compare.js', { exports: { repositoryCompareSource: () => null } })
// The Activity views' first reads asked for as their bundle loads.
const prefetches = []
mock.module('../ui/view/activity-load.js', { exports: { withRepositoryActivity: template => template(), prefetchActivityView(...args) { prefetches.push(args) } } })
// The tabs a directory opening was opened on, and the one opening in place
// of the one shown, where one is.
const tabsOpened = []
let pending = null
mock.module('../ui/view/repository-code.js', { exports: {
  browsableRepositories: () => ({ status: 'ready', value: [] }), openRepositoryCodeTab(...args) { tabsOpened.push(args) }, repositoryCodeListing: () => '', repositoryCodeName: ({ repo }) => repo,
  repositoryCodePending: () => pending, repositoryCodeRoute: () => null, repositoryFullName: ({ repo }) => repo, repositoryRefs: () => ({ status: 'loading' }), navigateToRepositoryCode() {}, shownRevision: () => ({}),
} })
const { state } = await import('../client/state.ts')
const { renderBundlesList, renderRepositoryCodeOpening } = await import('../ui/view/render-bundle.js')
const { activityPicker } = await import('../ui/view/repository-activity.js')
globalThis.document = { querySelector: () => null }

const entry = { name: 'org/repo', integrity: 'sha512-repository', repository: { repoId: 7, repo: 'org/repo', commit: 'a'.repeat(40), path: '' } }
beforeEach(() => {
  Object.assign(state, { serverMode: 'managed', localMode: false, currentView: 'bundles', bundles: [entry], selectedBundle: entry.integrity,
    bundleDetails: { integrity: entry.integrity, json: { sources: {} }, repository: entry.repository }, bundleSourceFile: null, triage: new Map() })
})

test('a directory open shows its commits, issues, pull requests, agents, pulse and replay in managed mode as one Activity tab, opening on the view last shown, Pulse till one is, a bundle\'s Issues tab not standing in', () => {
  state.bundleDetailsTab = 'code'
  assert.match(templateText(renderBundlesList([entry])), /data-bundle-tab="pulse" aria-selected=false [^>]*>Activity</u, 'Pulse, none shown yet')
  for (const tab of ['commits', 'issues', 'pulls', 'pulse', 'replay', 'agents']) {
    state.bundleDetailsTab = tab
    const text = templateText(renderBundlesList([entry]))
    assert.equal(state.bundleDetailsTab, tab)
    assert.match(text, ['commits', 'agents', 'pulse', 'replay'].includes(tab) ? new RegExp(`<repository-${tab === 'commits' ? 'history' : tab} `, 'u') : new RegExp(`<repository-issues [^>]*\\.kind=${tab}`, 'u'), tab)
    assert.match(text, new RegExp(`>Treemap<[^]*>Code<[^]*>Search<[^]*data-bundle-tab="${tab}" aria-selected=true [^>]*>Activity<`, 'u'), tab)
    assert.doesNotMatch(text, />(?:History|Issues|Pull requests|Agents|Pulse|Replay)<\/button>/u, 'no tab of their own')
  }
  // Another tab open, Activity opens on the view last shown.
  state.bundleDetailsTab = 'code'
  assert.match(templateText(renderBundlesList([entry])), /data-bundle-tab="agents" aria-selected=false [^>]*>Activity</u)
})

test('a directory open shows an admin its repository\'s Risk, a tab after Activity, scanning the repository; no one else', t => {
  t.after(() => { state.managedSession = null })
  for (const role of ['manage', 'view']) {
    state.managedSession = { role }
    state.bundleDetailsTab = 'code'
    assert.doesNotMatch(templateText(renderBundlesList([entry])), />Risk</u, role)
  }
  state.managedSession = { role: 'admin' }
  state.bundleDetailsTab = 'code'
  assert.match(templateText(renderBundlesList([entry])), />Activity<[^]*?data-bundle-tab="risk" aria-selected=false [^>]*>Risk</u)
  state.bundleDetailsTab = 'risk'
  const text = templateText(renderBundlesList([entry]))
  assert.match(text, /data-bundle-tab="risk" aria-selected=true [^>]*>Risk</u)
  assert.match(text, /<managed-admin-repo-risk class="repository-risk" \.repo=7\s/u, 'the repository\'s risk, scanned alone')
  state.managedSession = { role: 'admin', publicShare: true }
  assert.match(templateText(renderBundlesList([entry])), /Only admins scan a repository’s risk\./u, 'its route, opened where it may not show, said so')
})

test('an Activity view drawn, as the strip\'s tab switches to it, asks for its first read as its bundle loads; Code none', () => {
  prefetches.length = 0
  state.bundleDetailsTab = 'pulse'
  templateText(renderBundlesList([entry]))
  state.bundleDetailsTab = 'code'
  templateText(renderBundlesList([entry]))
  assert.deepEqual(prefetches, [[7, 'pulse', entry.repository.path]])
})

test('Activity\'s picker: an icon each, Replay\'s a play button, its name to read, no tooltip, opening each view as its tab does, the one shown pressed', () => {
  const text = templateText(activityPicker('pulls'))
  assert.deepEqual([...text.matchAll(/data-bundle-tab=(\w+) aria-label=([^>]+?) aria-pressed=(\w+)>/gu)].map(match => match.slice(1)),
    [['commits', 'Commits', 'false'], ['issues', 'Issues', 'false'], ['pulls', 'Pull requests', 'true'], ['agents', 'Agents', 'false'], ['pulse', 'Pulse', 'false'],
      ['replay', 'Replay', 'false']])
  assert.equal(text.split('<svg ').length - 1, 6)
  assert.match(text, /data-bundle-tab=replay [^>]*><svg [^>]*><path d="M5 3\.25v9\.5L12\.75 8z"\/><\/svg>/u, 'a play button\'s triangle')
  assert.doesNotMatch(text, /tooltip|title=/u)
})

test('a directory too large to open, or opening, draws its Treemap from its files\' sizes as its tree lists them; its Code, and any other failure, say why', () => {
  const tooLarge = { repoId: 7, repo: 'org/repo', commit: 'a'.repeat(40), path: 'vendor', revision: null, error: 'This directory is too large to open here.', code: 'directory-too-large' }
  let text = templateText(renderRepositoryCodeOpening({ ...tooLarge, tab: 'treemap' }))
  assert.match(text, /<repository-treemap \.repository=\[object Object\]><\/repository-treemap>/u)
  assert.doesNotMatch(text, /Couldn't open/u)
  text = templateText(renderRepositoryCodeOpening({ ...tooLarge, tab: 'code' }))
  assert.match(text, /<p role="alert">Couldn't open org\/repo at aaaaaaa: This directory is too large to open here\.<\/p>/u)
  assert.doesNotMatch(text, /<repository-treemap/u)
  text = templateText(renderRepositoryCodeOpening({ ...tooLarge, tab: 'treemap', error: 'GitHub couldn’t be reached.', code: 'github-unreachable' }))
  assert.match(text, /<p role="alert">Couldn't open org\/repo at aaaaaaa: GitHub couldn’t be reached\.<\/p>/u)
  assert.doesNotMatch(text, /<repository-treemap/u)
  // Still opening, its Treemap draws them at its commit meanwhile; at none
  // known yet, or on another tab, it says it opens.
  const opening = { ...tooLarge, error: null, code: null }
  assert.match(templateText(renderRepositoryCodeOpening({ ...opening, tab: 'treemap' })), /<repository-treemap /u)
  for (const shown of [{ ...opening, tab: 'treemap', commit: null }, { ...opening, tab: 'code' }]) {
    text = templateText(renderRepositoryCodeOpening(shown))
    assert.match(text, /role="status">Opening org\/repo(?: at aaaaaaa)?…/u, shown.tab)
    assert.doesNotMatch(text, /<repository-treemap/u, shown.tab)
  }
})

test('a whole repository\'s view draws while the commit is read, its header saying it opens till then, an element a repository; one refused says why', () => {
  const draw = opening => {
    state.repositoryCodeOpening = opening
    return renderRepositoryCodeOpening(opening)
  }
  const keyOf = drawn => templates(drawn).flatMap(part => part.values).find(keyedValue).values[0]
  const pulse = { repoId: 7, repo: 'org/repo', commit: null, ref: null, path: '', tab: 'pulse', revision: null, error: null, historyOnly: true }
  const opening = templateText(draw(pulse))
  assert.match(opening, /role="progressbar" aria-label=Opening org\/repo[^]*<repository-pulse /u)
  assert.doesNotMatch(opening, /role="status">Opening/u)
  const opened = templateText(draw({ ...pulse, commit: 'a'.repeat(40) }))
  assert.match(opened, /<repository-pulse /u)
  assert.doesNotMatch(opened, /role="progressbar"/u)
  assert.deepEqual([pulse, { ...pulse, commit: 'a'.repeat(40) }, { ...pulse, repoId: 8 }].map(each => keyOf(draw(each))), [7, 7, 8], 'kept as the commit arrives')
  for (const tab of ['commits', 'issues', 'pulls', 'agents', 'replay']) assert.deepEqual([7, 8].map(repoId => keyOf(draw({ ...pulse, repoId, commit: 'a'.repeat(40), tab }))), [7, 8], tab)
  const refused = templateText(draw({ ...pulse, historyOnly: false, error: 'This repository is not available to you.' }))
  assert.match(refused, /<p role="alert">Couldn't open org\/repo: This repository is not available to you\.<\/p>/u)
  assert.doesNotMatch(refused, /<repository-pulse|role="progressbar"/u)
  state.repositoryCodeOpening = null
})

test('while a directory opens, each of its tabs opens it on that tab, none disabled; one opening in place of the one shown names its own tab, its tabs opening it', () => {
  // A tab's button, by its label, and its click.
  const tabOf = (value, label) => templates(value).find(part => part.strings.join('').includes('role="tab"') && part.values.includes(label))
  const click = (value, label) => tabOf(value, label).values.find(each => typeof each === 'function')()
  const opening = { repoId: 7, repo: 'org/repo', commit: null, ref: null, path: '', tab: 'code', revision: null, error: null }
  const shown = renderRepositoryCodeOpening(opening)
  assert.doesNotMatch(templateText(shown), /role="tab"[^>]*\?disabled=true/u, 'none disabled')
  click(shown, 'Search')
  click(shown, 'Activity')
  assert.deepEqual(tabsOpened.splice(0).map(([at, tab]) => [at, tab]), [[opening, 'search'], [opening, 'pulse']])
  // In place of the one shown: its own tab named, its tabs opening it.
  pending = { repoId: 7, repo: 'org/repo', commit: null, ref: 'heads/develop', path: '', revision: { kind: 'branch', name: 'develop' }, tab: 'search' }
  state.bundleDetailsTab = 'code'
  const list = renderBundlesList([entry])
  assert.match(templateText(tabOf(list, 'Search')), /aria-selected=true/u)
  assert.match(templateText(tabOf(list, 'Code')), /aria-selected=false/u)
  click(list, 'Compare')
  assert.deepEqual(tabsOpened.splice(0), [[pending, 'compare']])
  pending = null
})

