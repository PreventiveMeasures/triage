// The Packages and Repositories views (ui/view/render-packages.js,
// render-repositories.js), drawn from reports as saved and indexed.
import assert from 'node:assert/strict'
import { afterEach, mock, test } from 'node:test'
import './_polyfills.js'
import { templateText } from './_lit.js'

mock.module('../ui/view/render.js', { exports: { render() {} } })
mock.module('../ui/view/dom.js', { exports: { report: null } })
mock.module('../ui/view/ingest.js', { exports: { bundleKind: () => null } })
mock.module('../ui/view/scan-navigation.js', { exports: { canScanBundle: () => false, openScan() {} } })
const { ensureBundleFindingsIndexed, saveRepoUrlFor, state } = await import('../client/index.js')
const { deleteFile, saveFile } = await import('../client/storage.js')
const { renderRepositoriesView } = await import('../ui/view/render-repositories.js')

const initial = { ...state }
const saved = []
async function save(name, data, repoUrl = null) {
  await saveFile(name, JSON.stringify(data))
  saved.push(name)
  if (repoUrl) saveRepoUrlFor(name, repoUrl)
  await ensureBundleFindingsIndexed()
}
afterEach(async () => {
  Object.assign(state, initial)
  state.triage.clear()
  for (const name of saved.splice(0)) await deleteFile(name)
})
const finding = (id, file, more = {}) => ({ id, file, line: 3, severity: 'high', description: `About ${id}`, ...more })

const drawn = (view, shown) => {
  Object.assign(state, shown)
  return templateText(view()).replaceAll(/\s+/gu, ' ')
}
const githubLinks = text => [...text.matchAll(/href=(https?:[^ ]+)/gu)].map(([, href]) => href)

test('a repository links to GitHub however its URL was typed', async () => {
  for (const [typed, name] of [['github.com/acme/app', 'one'], ['https://github.com/acme/app/', 'two'], ['acme/app', 'three']]) {
    await save(`${name}.json`, { findings: [finding(name, 'src/a.js')] }, typed)
    assert.deepEqual(githubLinks(drawn(renderRepositoriesView, { selectedRepository: typed, repositoryDetailsTab: 'overview' })), ['https://github.com/acme/app'], typed)
    assert.deepEqual(githubLinks(drawn(renderRepositoriesView, { selectedRepository: typed, repositoryDetailsTab: 'issues' })), ['https://github.com/acme/app/blob/HEAD/src/a.js'], typed)
  }
})

test('a repository\'s files link where its report read them: its directory, at its commit', async () => {
  const commit = '0123456789abcdef0123456789abcdef01234567'
  const repo = { github: 'babel/babel', directory: 'packages/babel-core', commit }
  await save('core.json', { repo, findings: [finding('core', 'src/index.js')] })
  // One stamped with a repository of its own is on that one, at its root.
  await save('stamped.json', { repo, findings: [finding('own', 'src/index.js', { repo: { github: 'babel/website' } })] })
  const files = repository => githubLinks(drawn(renderRepositoriesView, { selectedRepository: repository, repositoryDetailsTab: 'issues' }))
  assert.deepEqual(files('babel/babel'), [`https://github.com/babel/babel/blob/${commit}/packages/babel-core/src/index.js`])
  assert.deepEqual(files('babel/website'), ['https://github.com/babel/website/blob/HEAD/src/index.js'])
})
