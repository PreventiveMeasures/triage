import assert from 'node:assert/strict'
import { afterEach, mock, test } from 'node:test'
import './_polyfills.js'
import { templateText } from './_lit.js'

mock.module('../ui/view/render.js', { exports: { render() {} } })
mock.module('../ui/view/dom.js', { exports: { report: null } })
mock.module('../ui/view/ingest.js', { exports: { bundleKind: () => null } })
mock.module('../ui/view/scan-navigation.js', { exports: { canScanBundle: () => false, openScan() {} } })
const { deleteFile, ensureBundleFindingsIndexed, listFiles, saveFile, saveRepoUrlFor, state } = await import('../client/index.js')
const { renderPackagesView } = await import('../ui/view/render-packages.js')
const { renderRepositoriesView } = await import('../ui/view/render-repositories.js')

const initial = { ...state }
afterEach(async () => {
  Object.assign(state, initial)
  state.triage.clear()
  for (const name of await listFiles()) await deleteFile(name)
})
async function save(name, findings, repo) {
  await saveFile(name, JSON.stringify({ repo, findings }))
  await ensureBundleFindingsIndexed()
}
const finding = (id, file, more = {}) => ({ id, file, severity: 'high', ...more })
const drawn = (view, shown) => {
  Object.assign(state, shown)
  return templateText(view()).replaceAll(/\s+/gu, ' ')
}
const repositoryLinks = (selectedRepository, repositoryDetailsTab) =>
  [...drawn(renderRepositoriesView, { selectedRepository, repositoryDetailsTab }).matchAll(/href=(https?:[^ ]+)/gu)].map(([, href]) => href)

test('a repository links to GitHub however its URL was typed', async () => {
  for (const [typed, name] of [['github.com/acme/app', 'one'], ['https://github.com/acme/app/', 'two'], ['acme/app', 'three'], ['github.com/acme/app/tree/main', 'four']]) {
    saveRepoUrlFor(`${name}.json`, typed)
    await save(`${name}.json`, [finding(name, 'src/a.js')])
    assert.deepEqual(repositoryLinks(typed, 'overview'), ['https://github.com/acme/app'], typed)
    assert.deepEqual(repositoryLinks(typed, 'issues'), ['https://github.com/acme/app/blob/HEAD/src/a.js'], typed)
  }
})

test('a repository\'s files link where its report read them: its directory, at its commit', async () => {
  const commit = '0123456789abcdef0123456789abcdef01234567'
  const repo = { github: 'babel/babel', directory: 'packages/babel-core', commit }
  await save('core.json', [finding('core', 'src/index.js')], repo)
  await save('stamped.json', [finding('own', 'src/index.js', { repo: { github: 'babel/website' } })], repo)
  assert.deepEqual(repositoryLinks('babel/babel', 'issues'), [`https://github.com/babel/babel/blob/${commit}/packages/babel-core/src/index.js`])
  assert.deepEqual(repositoryLinks('babel/website', 'issues'), ['https://github.com/babel/website/blob/HEAD/src/index.js'])
})

test('a package and a repository count and list the reports of the findings shown alone', async () => {
  const dependency = (id, version) => finding(id, 'node_modules/left-pad/a.js', { package: { npm: { name: 'left-pad', version } } })
  const own = id => finding(id, 'src/a.js', { repo: { github: 'acme/left' } })
  await save('open.json', [dependency('p1', '1.0.0'), own('r1')])
  await save('done.json', [dependency('p2', '1.0.0'), own('r2')])
  // The open one again, at another version.
  await save('other.json', [dependency('p1', '2.0.0')])
  state.triage.set('p2', { triage: 'fixed' })
  state.triage.set('r2', { triage: 'fixed' })
  const listed = text => [...text.matchAll(/data-package-report=(\S+\.json)/gu)].map(([, report]) => report)

  const repository = drawn(renderRepositoriesView, { selectedRepository: 'acme/left', repositoryDetailsTab: 'overview' })
  assert.match(repository, /1 finding across 1 report</u)
  assert.match(repository, /1 finding · 1 file · 1 report</u)
  assert.deepEqual(listed(repository), ['open.json'])
  assert.deepEqual(listed(drawn(renderRepositoriesView, { shownTriage: 'fixed' })), ['done.json'])

  const version = drawn(renderPackagesView, { shownTriage: null, selectedPackage: 'left-pad', selectedPackageVersion: '1.0.0', packageDetailsTab: 'overview' })
  assert.match(version, /across 2 reports</u, 'both versions have it')
  assert.deepEqual(listed(version), ['open.json'])
  const fixed = drawn(renderPackagesView, { shownTriage: 'fixed' })
  assert.match(fixed, /1 finding across 1 report</u)
  assert.deepEqual(listed(fixed), ['done.json'])

  // The slide goes by its own triage tabs, the live one counting the fixed too.
  const slide = shown => /bundles-slide-integrity">([^<]*)</u.exec(drawn(renderRepositoriesView, { repositoryDetailsTab: 'issues', ...shown }))[1]
  assert.equal(slide({ shownTriage: null, repositorySlideTriage: null }), '2 issues · 1 file · 2 reports')
  state.triage.set('r2', { triage: 'invalid' })
  assert.equal(slide({ repositorySlideTriage: null }), '1 issue · 1 file · 1 report')
  assert.equal(slide({ repositorySlideTriage: 'invalid' }), '1 invalid issue · 1 file · 1 report')
})
