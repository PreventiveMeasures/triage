// `render()` (ui/view/render.js) over real reports: what the findings page
// draws, read off the templates each slot is handed. Lit's own `render` needs
// a browser, so it only keeps the template here.
import assert from 'node:assert/strict'
import { beforeEach, mock, test } from 'node:test'
import * as lit from 'lit'
import './_polyfills.js'
import { templateText } from './_lit.js'

mock.module('lit', { namedExports: { ...lit, render: (value, slot) => { slot.value = value } } })
let whileDeleting = () => {}
const deleteRemotely = (id) => { whileDeleting(id); return Promise.resolve({ ok: true }) }
mock.module('../ui/view/client-sync.js', { exports: { ...await import('../ui/view/client-sync.js'), deleteFromRemote: deleteRemotely, deleteBundleFromRemote: deleteRemotely } })

// The little of an element the page's slots are asked for.
class Slot extends EventTarget {
  id = ''
  className = ''
  children = []
  classList = { add() {}, remove() {}, toggle() {}, contains: () => false }
  style = {}
  dataset = {}
  get firstElementChild() { return this.children[0] ?? null }
  append(...nodes) {
    for (const node of nodes) node.parentElement = this
    this.children.push(...nodes)
  }
  replaceChildren(...nodes) { this.children = nodes }
  remove() {}
  setAttribute() {}
  removeAttribute() {}
  contains(node) { return this === node || this.children.some(child => child.contains(node)) }
  querySelector(selector) { return this.querySelectorAll(selector)[0] ?? null }
  querySelectorAll(selector) {
    const name = selector.replace(':scope > ', '')
    return this.children.flatMap(child => [
      ...(name === `#${child.id}` || name === `.${child.className.split(' ')[0]}` ? [child] : []), ...child.querySelectorAll(selector)])
  }
}
const page = new Slot()
const landing = Object.assign(new Slot(), { id: 'drop-zone' })
const report = Object.assign(new Slot(), { id: 'report' })
page.append(landing, report)
globalThis.document = Object.assign(page, { createElement: () => new Slot(), body: new Slot(), documentElement: new Slot() })
globalThis.requestAnimationFrame = callback => setImmediate(callback)
globalThis.window = Object.assign(new EventTarget(), { location: new URL('https://triage.test/'), matchMedia: () => new EventTarget() })

const { state } = await import('../client/state.ts')
const { deleteCurrent, deleteCurrentBundle, switchToFile, switchToWorkspace } = await import('../ui/view/ingest.js')
const { render } = await import('../ui/view/render.js')
const { canTriageFinding, findingRepoTarget } = await import('../ui/view/group.js')
const { findingUrl } = await import('../ui/view/format.js')
const { closeLinksPreview, getLinksPreview, openFindingPreview, openLinksPreview } = await import('../ui/view/links-preview.js')
const { listFiles, saveFile } = await import('../client/storage.js')
const { saveRepoUrlFor } = await import('../client/state.ts')
const { addBundleToWorkspace, addReportToWorkspace, createWorkspace, workspaceById } = await import('../client/workspaces.js')
const { ensureBundleFindingsIndexed } = await import('../client/bundle-finding-index.js')

const load = (name, findings, extra = {}) => window.__loadFile(name, JSON.stringify({ type: 'security', ...extra,
  findings: findings.map(f => ({ severity: 'high', line: 1, title: f.id, description: `About ${f.id}.`, ...f })) }))
const drawn = id => templateText(document.querySelector(`#${id}`)?.value)
// Each Kanban column's count, where it holds any.
const columns = () => Object.fromEntries([...drawn('findings-body-slot').matchAll(/data-kanban-target=(\w+)[\s\S]*?<span class="count">(\d+)<\/span>/gu)]
  .map(([, key, count]) => [key, Number(count)]).filter(([, count]) => count > 0))

beforeEach(() => {
  closeLinksPreview()
  report.replaceChildren()
  state.reports = []
  state.triage.clear()
  state.currentView = 'findings'
  state.viewMode = 'kanban'
  state.shownTriage = null
  state.currentWorkspace = null
  state.sortBy = 'severity'
  state.currentFile = null
  state.focusGid = null
})

test('a report without a tree opened from the graph draws the whole board', async () => {
  state.viewMode = 'graph'
  state.triage.set('b2', { triage: 'fixed' })
  await load('b.json', [{ id: 'b1', file: 'src/x.js' }, { id: 'b2', file: 'src/y.js' }])
  assert.equal(state.viewMode, 'kanban')
  assert.deepEqual(columns(), { untriaged: 1, fixed: 1 })
  assert.match(drawn('toolbar-slot'), /2 of 2/u)
  assert.doesNotMatch(drawn('toolbar-slot'), /<triage-selector/u)
  assert.match(report.children[1].className, /\bwith-kanban\b/u)
  render()
  assert.deepEqual(columns(), { untriaged: 1, fixed: 1 })
})

// A workspace loads report by report, and the layer can come with a later one.
test('App view keeps dependency findings from triage once a later report brings the App layer', async () => {
  const triageable = () => Object.fromEntries(state.reports.flatMap(r => r.groups.flat()).map(f => [f.id, canTriageFinding(f)]))
  await load('plain.json', [{ id: 'd1', file: 'node_modules/pkg/a.js', isApp: false }])
  assert.deepEqual(triageable(), { d1: true })
  await load('judged.json', [{ id: 'p1', file: 'src/p.js', isApp: true, revalidate: 'confirmed' },
    { id: 'd2', file: 'node_modules/pkg/c.js', isApp: false, revalidate: 'confirmed' }])
  assert.deepEqual(triageable(), { d1: false, p1: true, d2: false })
})

test('deleting the last bundle leaves its page where no report is open', async () => {
  const shown = async () => {
    state.bundles = [{ integrity: 'sha512-x', name: 'x.js.map' }]
    state.selectedBundle = 'sha512-x'
    state.currentView = 'bundles'
    render()
    assert.equal(report.firstElementChild.id, 'bundles-slot')
    await deleteCurrentBundle()
    assert.deepEqual(state.bundles, [])
    return report.children.map(slot => slot.id)
  }
  assert.deepEqual(await shown(), [], 'the landing page')
  const { id } = await createWorkspace('Mine')
  state.currentWorkspace = id
  assert.deepEqual(await shown(), ['empty-workspace-slot'], 'the workspace it was opened from')
  await saveFile('mine.json', JSON.stringify({ findings: [{ id: 'm1', file: 'src/m.js', line: 1, severity: 'high' }] }))
  await addReportToWorkspace('mine.json', id)
  state.reports = []
  assert.equal((await shown())[0], 'header-slot')
  assert.deepEqual(columns(), { untriaged: 1 }, 'with the findings its bundles page had left unread')
  state.currentWorkspace = null
  state.reports = []
  await load('a.json', [{ id: 'a1', file: 'src/a.js' }])
  assert.equal((await shown())[0], 'header-slot', 'the report open under it')
})

test('a delete goes through in every workspace when another view is opened meanwhile, which stays', async () => {
  const [one, two] = [await createWorkspace('One'), await createWorkspace('Two')]
  const asked = []
  const holders = [one.id, two.id]
  const deleteWhile = async (remove, navigate) => {
    let navigated
    whileDeleting = (id) => {
      asked.push(id)
      navigated ??= navigate()
    }
    await remove({ deleteFromRemoteWorkspaceIds: holders })
    whileDeleting = () => {}
    await navigated
    assert.deepEqual(asked.splice(0), holders)
  }
  const gone = async () => {
    await saveFile('gone.json', JSON.stringify({ findings: [{ id: 'g1', file: 'src/g.js', line: 1, severity: 'high' }] }))
    for (const id of holders) await addReportToWorkspace('gone.json', id)
    await switchToFile('gone.json')
  }
  await saveFile('kept.json', JSON.stringify({ findings: [{ id: 'k1', file: 'src/k.js', line: 1, severity: 'high' }] }))
  await addReportToWorkspace('kept.json', one.id)

  await gone()
  await deleteWhile(deleteCurrent, () => switchToFile('kept.json'))
  assert.equal(state.currentFile, 'kept.json')
  assert.deepEqual(columns(), { untriaged: 1 })
  assert.equal((await listFiles()).includes('gone.json'), false)
  assert.deepEqual(holders.map(id => workspaceById(id).reports), [['kept.json'], []])

  await gone()
  await deleteWhile(deleteCurrent, () => switchToWorkspace(one.id))
  assert.equal(state.currentWorkspace, one.id)
  assert.deepEqual(state.reports.map(r => r.fileName), ['kept.json'], 'without its findings')

  // Opened again, it may be another report imported under its name.
  await gone()
  await deleteWhile(deleteCurrent, () => switchToFile('gone.json'))
  assert.equal(state.currentFile, 'gone.json')
  assert.equal((await listFiles()).includes('gone.json'), true)

  for (const id of holders) await addBundleToWorkspace('sha512-gone', id)
  state.currentView = 'bundles'
  state.selectedBundle = 'sha512-gone'
  await deleteWhile(deleteCurrentBundle, () => switchToFile('kept.json'))
  assert.equal(state.currentFile, 'kept.json')
  assert.equal(state.selectedBundle, null)
  assert.deepEqual(holders.map(id => workspaceById(id).bundles), [[], []])
})

test('the file sort orders by file, then line, in every view', async () => {
  await load('a.json', [['z.js', 5], ['a.js', 9], ['m.js', 1], ['a.js', 2], ['z.js', 1]].map(([file, line]) => ({ id: `${file}:${line}`, file, line })))
  // The table's rows are a property of an element the static slot holds.
  document.querySelector('#findings-body-slot').append(Object.assign(new Slot(), { className: 'finding-table-slot' }))
  state.sortBy = 'file'
  for (const viewMode of ['kanban', 'focus', 'list', 'grouped', 'table']) {
    state.viewMode = viewMode
    render()
    const gids = viewMode === 'table' ? document.querySelector('.finding-table-slot').children[0].items.map(g => g[0].id)
      : [...drawn('findings-body-slot').replace(/<div class=focus-main[\s\S]*?<aside/u, '').matchAll(/data-gid=(\S+)/gu)].map(m => m[1])
    assert.deepEqual(gids, ['a.js:2', 'a.js:9', 'm.js:1', 'z.js:1', 'z.js:5'], viewMode)
  }
})

test('a finding previewed with no report loaded links as it does on its report\'s page', async () => {
  const data = { repo: { github: 'acme/app' }, findings: [
    { id: 'own-repo', file: 'node_modules/lodash/index.js', line: 3, repo: { github: 'lodash/lodash' } },
    { id: 'no-repo', file: 'node_modules/left-pad/index.js', line: 3 },
    { id: 'own', file: 'vendor/a.js', line: 3 },
  ] }
  const links = () => findingUrl(getLinksPreview().group[0], findingRepoTarget(getLinksPreview().group[0]))
  const expected = { 'own-repo': 'https://github.com/lodash/lodash/blob/HEAD/index.js#L3', 'no-repo': null, own: 'https://github.com/acme/app/blob/HEAD/vendor/a.js#L3' }
  await saveFile('app.json', JSON.stringify(data))
  state.currentView = 'links'
  state.currentLinks = { name: 'l.links', groups: [['own', 'own-repo']], skipped: 0 }
  for (const [id, url] of Object.entries(expected)) {
    await openLinksPreview(id, 'app.json')
    render()
    assert.equal(links(), url, `Links: ${id}`)
  }
  state.currentView = 'findings'
  const host = Object.assign(new Slot(), { isConnected: true })
  for (const [id, url] of Object.entries(expected)) {
    assert.equal(openFindingPreview(host, { id, report: { id: 'r', filename: 'app.json', repo: { github: 'acme/app', directory: '' }, data } }), true)
    render()
    assert.equal(links(), url, `another page: ${id}`)
  }
})

test('the Repositories page links a repository typed as any GitHub URL, and its files', async () => {
  const typed = 'github.com/acme/typed/tree/main'
  saveRepoUrlFor('typed.json', typed)
  await saveFile('typed.json', JSON.stringify({ findings: [{ id: 't1', file: 'src/a.js', line: 3, severity: 'high' }] }))
  await ensureBundleFindingsIndexed()
  Object.assign(state, { currentView: 'repositories', selectedRepository: typed, repositoryDetailsTab: 'overview' })
  render()
  assert.match(drawn('repositories-slot'), /href=https:\/\/github\.com\/acme\/typed target/u)
  state.repositoryDetailsTab = 'issues'
  render()
  assert.match(drawn('repositories-slot'), /href=https:\/\/github\.com\/acme\/typed\/blob\/HEAD\/src\/a\.js target/u)
})

test('Focus opens a report on its first finding, wherever the last one was left', async () => {
  const open = async (name) => {
    state.reports = []
    state.currentFile = name
    await load(name, [1, 2, 3].map(line => ({ id: `${name}:${line}`, file: 'src/a.js', line })))
    render()
  }
  const position = () => /(\d+ \/ \d+)/u.exec(drawn('findings-body-slot').replace(/^[\s\S]*Up next/u, ''))[1]
  state.viewMode = 'focus'
  await open('a')
  assert.equal(position(), '1 / 3')
  state.focusGid = 'a:3'
  render()
  assert.equal(position(), '3 / 3')
  // Read again, as after a sync: the finding picked is still the one shown.
  await open('a')
  assert.equal(position(), '3 / 3')
  await open('b')
  assert.equal(position(), '1 / 3', 'with the finding picked in another report')
  state.focusGid = 'b:2'
  render()
  state.triage.set('b:2', { triage: 'fixed' })
  render()
  assert.equal(position(), '2 / 2', 'triaging the one shown moves on to the next')
  // Left for the board, which forgets the pick (events.js).
  Object.assign(state, { viewMode: 'kanban', focusGid: null })
  render()
  state.viewMode = 'focus'
  render()
  assert.equal(position(), '1 / 2')
})
