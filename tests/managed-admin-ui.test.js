import assert from 'node:assert/strict'
import { setImmediate } from 'node:timers/promises'
import { test } from 'node:test'
import './_polyfills.js'
import '../ui/client-managed.js'
import './_scan-bundle.js'
import { ManagedPage } from '../ui/managed/page.js'
import { adminNavigation } from '../ui/managed/navigation.js'
import { ROLES } from '../common/managed/roles.ts'
import { ManagedAppState, managedAppState } from '../ui/managed/state.js'
import { liveAt, templateText, templates } from './_lit.js'

function createPage(Page, appState = new ManagedAppState()) {
  const page = new Page()
  page.appState = appState
  return page
}

// Lit's Node implementation lets us exercise the actual async controllers
// without a document. Browser checks cover the rendered controls separately.
const Repositories = customElements.get('managed-admin-repos')
const Reports = customElements.get('managed-admin-reports')
const repo = { id: 7, fullName: 'owner/repo' }
const impact = { repoId: 7, reports: [{ id: 'r', filename: 'report.json' }], bundles: [], triageCount: 0 }

test('managed report labels, actions and search use decoded product names', (t) => {
  const page = createPage(Reports)
  const report = { id: 'generic', filename: 'Audit%20notes: Product%20A%2FB%20100%25.generic-md', visible: true }
  const name = 'Audit notes: Product A/B 100%'
  function values(value) {
    if (Array.isArray(value)) return value.flatMap(values)
    return value?.strings ? value.values.flatMap(values) : [value]
  }
  const labels = values(page._row(report)).filter(value => typeof value === 'string')
  assert.ok(labels.includes(name), 'visible label and tooltip decode the stored name')
  for (const action of ['Preview', 'Hide', 'Download', 'Delete']) assert.ok(labels.includes(`${action} ${name}`))
  assert.ok(!labels.some(label => label.includes('%20') || label.includes('.generic-md')))
  page._data = { reports: [report] }
  const row = t.mock.method(page, '_row', () => null)
  for (const query of ['Product A/B', '100%', 'Audit notes']) {
    page._query = query
    page._body()
  }
  assert.equal(row.mock.callCount(), 3)
  assert.equal(report.filename, 'Audit%20notes: Product%20A%2FB%20100%25.generic-md')
})

test('managed bundle rows label server builds, which search can find', (t) => {
  const page = createPage(customElements.get('managed-admin-bundles'))
  // Static template text as well as interpolated values.
  function markup(value) {
    if (Array.isArray(value)) return value.map(markup).join('')
    return value?.strings ? value.strings.map((part, i) => part + (i < value.values.length ? markup(value.values[i]) : '')).join('') : String(value ?? '')
  }
  const bundle = { id: 'b', filename: 'org-repo.aaaaaaa.stasis.code.br', kind: 'stasis', byteSize: 1, visible: true }
  assert.match(markup(page._row({ ...bundle, provenance: 'build' })), /class="bundle-provenance"[^>]*>Built</u)
  for (const provenance of ['upload', null]) assert.doesNotMatch(markup(page._row({ ...bundle, provenance })), /bundle-provenance/u)
  page._data = { bundles: [{ ...bundle, provenance: 'build' }, { ...bundle, id: 'u', provenance: 'upload' }] }
  const row = t.mock.method(page, '_row', () => null)
  page._query = 'built'
  page._body()
  assert.deepEqual(row.mock.calls.map(call => call.arguments[0].id), ['b'])
})

test('a connected repository\'s row shows its team by icon and name, or its teams each by icon and two letters, told in its description', () => {
  const page = createPage(Repositories)
  const team = (id, name) => ({ id, name })
  const row = teams => templateText(page._row({ ...repo, installed: true, private: true, teams }, 'repo'))
  assert.doesNotMatch(row([]), /repo-teams/u, 'none, nothing')
  const one = row([team('a', 'Security fixtures')])
  assert.match(one, /aria-describedby=repo-teams-7 [^]*id=repo-teams-7>Team: Security fixtures</u)
  assert.match(one, /class="repo-name">repo<\/span><span class="repo-teams">[^]*class="repo-team-name"[^>]*>Security fixtures<\/span>[^]*<span class="repo-meta">Private · GitHub App</u,
    'after its name, before where it is read from')
  assert.doesNotMatch(one, /compact/u)
  const two = row([team('a', 'Platform review'), team('b', 'Security fixtures')])
  assert.match(two, />Teams: Platform review, Security fixtures</u)
  assert.deepEqual([...two.matchAll(/class="repo-team compact"[^>]*data-tooltip=([^>]+)>[^]*?<span>(\w+)<\/span>/gu)].map(([, name, letters]) => [name, letters]),
    [['Platform review', 'PR'], ['Security fixtures', 'SF']])
  page._scope = 'installed'
  assert.doesNotMatch(row([team('a', 'Security fixtures')]), /repo-teams/u, 'a repository to add is in none')
})

test('repositories found are counted out of all listed, deactivated ones too; the active alone counted where none are searched', () => {
  const page = createPage(Repositories)
  page._data = { repositories: ['acme/a', 'acme/b', 'acme/c', 'other/d'].map((fullName, id) => ({ id, fullName, active: id > 1 })), connectedCount: 2 }
  const count = () => templateText(page.render()).match(/class="result-count" role="status">([^<]*)</u)[1]
  assert.equal(count(), '2 connected')
  page._query = 'acme'
  assert.equal(count(), '3 repositories out of 4 connected')
  Object.assign(page, { _query: '', _organization: 'other' })
  assert.equal(count(), '1 repository out of 4 connected')
})

test('repository removal requires valid impact and confirmation, including after a failed load', async (t) => {
  const page = createPage(Repositories)
  let response = new Response('unavailable', { status: 503 })
  const fetch = t.mock.method(globalThis, 'fetch', () => Promise.resolve(response))
  page._openDetail(repo)
  await setImmediate()
  assert.equal(page._impactLoading, false)
  assert.equal(page._impact, null)
  assert.match(page._actionError, /Couldn't load repository data/u)
  page._acknowledge = true
  page._confirmName = repo.fullName
  assert.equal(page._canRemove(repo), false)
  await page._remove(repo)
  assert.equal(fetch.mock.callCount(), 1, 'the removal handler also refuses incomplete impact data')

  response = Response.json({ ok: true })
  page._openDetail(repo)
  await setImmediate()
  assert.equal(page._impact, null, 'malformed success responses do not imply an empty repository')

  response = Response.json(impact)
  page._openDetail(repo)
  assert.equal(page._canRemove(repo), false, 'retry stays disabled while pending')
  await setImmediate()
  assert.equal(page._actionError, null)
  assert.equal(page._canRemove(repo), false, 'successful retry still requires confirmation')
  page._acknowledge = true
  assert.equal(page._canRemove(repo), false, 'attached data requires the typed name')
  page._confirmName = repo.fullName
  assert.equal(page._canRemove(repo), true)
  assert.equal(page._canRemove({ ...repo, id: 8 }), false, 'impact belongs to a specific repository')
})

test('a repository\'s dependency review is switched on or off at once, its required reviews and the commit reviewed since saved together', async (t) => {
  const page = createPage(Repositories)
  page.session = { csrfToken: 'csrf' }
  Object.defineProperty(page, 'isConnected', { value: true })
  const sent = []
  t.mock.method(globalThis, 'fetch', (url, init) => {
    sent.push([url, JSON.parse(init.body), init.headers['x-csrf-token']])
    const { enabled, required, since } = JSON.parse(init.body)
    return Promise.resolve(Response.json({ ok: true, dependencyReview: { enabled, required, since } }))
  })
  const off = { ...repo, dependencyReview: { enabled: false, required: 1, since: null } }
  page._detail = off
  page._data = { repositories: [off] }
  const whole = templateText(page._detailPage(off))
  assert.match(whole, /<h1>[^<]+<\/h1><\/div>\s*<p class="intro ui-hint">[^]*<div class="manage-list repository-detail">\s*<section class="section panel" aria-label="Repository connection">[^]*Permanent removal[^]*<\/section>\s*<\/div>/u,
    'its settings in a pane of their own under its title, as a list\'s rows, none under the page\'s header')
  let text = templateText(page._dependencyReviewSection(off))
  assert.match(text, /<div class="section-head panel-head"><h2>Dependency review<\/h2>\s*<mode-switch [^>]*accessible-label="Review dependencies"/u, 'its switch in its heading')
  assert.doesNotMatch(text, /Reviews each version needs|settings-copy/u, 'its terms only once on, and nothing more')
  const told = []
  const changed = () => told.push('changed')
  globalThis.addEventListener('dependency-review-changed', changed)
  await page._saveDependencyReview(off, { ...off.dependencyReview, enabled: true })
  globalThis.removeEventListener('dependency-review-changed', changed)
  assert.deepEqual(told, ['changed'], 'pull requests\' reviews read before asked again')
  const left = createPage(Repositories)
  left.session = { csrfToken: 'csrf' }
  globalThis.addEventListener('dependency-review-changed', changed)
  await left._saveDependencyReview(off, { ...off.dependencyReview, enabled: true })
  globalThis.removeEventListener('dependency-review-changed', changed)
  assert.deepEqual(told, ['changed', 'changed'], 'the page left while it saved, all the same')
  assert.deepEqual(sent.at(-1), ['/api/admin/repositories/dependency-review', { repoId: 7, enabled: true, required: 1, since: null }, 'csrf'])
  assert.deepEqual(page._detail.dependencyReview, { enabled: true, required: 1, since: null })
  assert.deepEqual(page._data.repositories[0].dependencyReview, page._detail.dependencyReview)
  text = templateText(page._dependencyReviewSection(page._detail))
  assert.match(text, /Reviews each version needs[^]*Reviewed since commit \(optional\)[^]*Save/u)
  assert.doesNotMatch(text, /need no review|With no commit/u, 'with no commit, no hint')
  assert.match(templateText(page._dependencyReviewSection({ ...page._detail, reviewTeams: [] })),
    /is-warning" role="status">No team that reviews\s+dependencies has this repository, so its pull requests show no review\./u)
  assert.doesNotMatch(templateText(page._dependencyReviewSection({ ...page._detail, reviewTeams: [{ id: 'one', name: 'One' }] })), /No team that reviews/u)
  page._reviewDraft = { required: '2', since: 'A'.repeat(40) }
  assert.match(templateText(page._dependencyReviewSection(page._detail)), /need no review/u)
  await page._saveDependencyReview(page._detail, { enabled: true, required: 2, since: 'a'.repeat(40) })
  assert.deepEqual(page._detail.dependencyReview, { enabled: true, required: 2, since: 'a'.repeat(40) })
  assert.equal(page._reviewDraft, null, 'saved, nothing left to save')

  // Where the server registers reviewed dependencies, they replace the commit.
  page._data = { ...page._data, reviewedDependencies: true }
  text = templateText(page._dependencyReviewSection(page._detail))
  assert.doesNotMatch(text, /Reviewed since commit/u)
  assert.match(text, /reviewed dependencies pass need no reviews here/u)
  assert.deepEqual(page._reviewSetting(false, 2, 'a'.repeat(40)), { enabled: false, required: 2 }, 'saved without its commit, the one stored kept')
  await page._saveDependencyReview(page._detail, page._reviewSetting(false, 2, 'a'.repeat(40)))
  assert.deepEqual(sent.at(-1)[1], { repoId: 7, enabled: false, required: 2 })
  page._data = { ...page._data, reviewedDependencies: false }
  assert.deepEqual(page._reviewSetting(true, 1, null), { enabled: true, required: 1, since: null })
})

test('a repository\'s dependency review holds to every lockfile, all but those selected, or those alone, of its default branch\'s or named', async (t) => {
  const page = createPage(Repositories)
  page.session = { csrfToken: 'csrf' }
  Object.defineProperty(page, 'isConnected', { value: true })
  const asked = []
  t.mock.method(globalThis, 'fetch', (url, init) => {
    asked.push([url, init?.body ? JSON.parse(init.body) : null])
    if (String(url).startsWith('/api/admin/repositories/lockfiles')) {
      return Promise.resolve(Response.json({ head: 'a'.repeat(40), lockfiles: [{ path: 'package-lock.json', format: 'npm' }, { path: 'examples/app/yarn.lock', format: 'yarn' }],
        configs: ['apps/wallet/stasis.config.json'] }))
    }
    const { enabled, required, since, lockfiles } = JSON.parse(init.body)
    return Promise.resolve(Response.json({ ok: true, dependencyReview: { enabled, required, since, lockfiles } }))
  })
  const on = { ...repo, dependencyReview: { enabled: true, required: 1, since: null, lockfiles: { mode: 'exclude', paths: [] } } }
  page._detail = on
  page._data = { repositories: [on] }
  let text = templateText(page._dependencyReviewSection(on))
  assert.match(text, /<legend>Lockfiles reviewed<\/legend>[^]*<option value="all">Every lockfile<\/option>/u)
  assert.doesNotMatch(text, /dependency-review-lockfile-list/u, 'every one, none listed')
  assert.deepEqual(asked, [], 'nor read')

  page._reviewDraft = { scope: { mode: 'exclude', paths: ['docs/'] } }
  templateText(page._dependencyReviewSection(on))
  await setImmediate()
  assert.deepEqual(asked.map(([url]) => url), ['/api/admin/repositories/lockfiles?repoId=7'], 'its default branch\'s read once it names some')
  text = templateText(page._dependencyReviewSection(on))
  const listed = [...text.matchAll(/<input type="checkbox" \.checked=(true|false)[^]*?<code>([^<]+)<\/code>(?:<span>([^<]+)<\/span>)?/gu)].map(m => [m[2], m[1], m[3] ?? null])
  assert.deepEqual(listed, [['docs/', 'true', 'every lockfile under it'], ['examples/app/yarn.lock', 'false', null], ['package-lock.json', 'false', null]])
  assert.doesNotMatch(text, /listed, but not reviewed/u)
  assert.match(text, /<button type="submit" class="btn" \?disabled=false>Save<\/button>/u, 'changed, to save')
  assert.doesNotMatch(text, /stasis\.config\.json/u, 'a stasis.config.json is no lockfile to leave out: none offered there')

  // Among those reviewed alone, its stasis.config.json files too, each by what its entries reach.
  const rows = () => [...templateText(page._dependencyReviewSection(on)).matchAll(/<input type="checkbox" \.checked=(true|false)[^]*?<code>([^<]+)<\/code>(?:<span>([^<]+)<\/span>)?/gu)]
    .map(m => [m[2], m[1], m[3] ?? null])
  page._reviewDraft = { scope: { mode: 'include', paths: ['old/stasis.config.json'] } }
  assert.deepEqual(rows(), [['apps/wallet/stasis.config.json', 'false', null], ['examples/app/yarn.lock', 'false', null],
    ['old/stasis.config.json', 'true', 'not on the default branch'], ['package-lock.json', 'false', null]])
  text = templateText(page._dependencyReviewSection(on))
  assert.match(text, /A <code>stasis\.config\.json<\/code> holds the review to the versions its entries reach[^]*can take minutes/u, 'told once one is selected')
  assert.match(text, /Another lockfile, a directory ending in \/, or a stasis\.config\.json/u)
  // Left out instead: those named among them dropped, none sent.
  const select = templateText(page._dependencyReviewSection(on))
  assert.match(select, /aria-label="Lockfiles reviewed" \.value=include /u)
  page._lockfileScope(on, { ...page._reviewDraft, adding: '', scope: { mode: 'include', paths: ['old/stasis.config.json', 'package-lock.json'] } }, false)
    .values.find(value => typeof value === 'function')({ target: { value: 'exclude' } })
  assert.deepEqual(page._reviewDraft.scope, { mode: 'exclude', paths: ['package-lock.json'] })

  await page._saveDependencyReview(on, page._reviewSetting(true, 1, null, { mode: 'include', paths: ['apps/wallet/stasis.config.json', 'package-lock.json'] }))
  assert.deepEqual(asked.at(-1), ['/api/admin/repositories/dependency-review', { repoId: 7, enabled: true, required: 1, since: null,
    lockfiles: { mode: 'include', paths: ['apps/wallet/stasis.config.json', 'package-lock.json'] } }])
  assert.deepEqual(page._detail.dependencyReview.lockfiles, { mode: 'include', paths: ['apps/wallet/stasis.config.json', 'package-lock.json'] })
  text = templateText(page._dependencyReviewSection(page._detail))
  assert.match(text, /aria-label="Lockfiles reviewed" \.value=include /u, 'as saved')
})

test('a lockfile a dependency review is held to stays ticked as one listed before it, unticked, is gone', async (t) => {
  const page = createPage(Repositories)
  t.mock.method(globalThis, 'fetch', () => Promise.resolve(Response.json({ head: 'a'.repeat(40), lockfiles: [{ path: 'web/yarn.lock', format: 'yarn' }], configs: [] })))
  const boxes = paths => templates(page._lockfileScope(repo, { adding: '', scope: { mode: 'exclude', paths } }, false))
    .filter(template => template.strings[0].startsWith('<li>')).map(template => [template.values.find(value => typeof value === 'string'), liveAt(template, '.checked')])
  boxes([])
  await setImmediate()
  assert.deepEqual(boxes(['old/yarn.lock', 'web/yarn.lock']), [['old/yarn.lock', true], ['web/yarn.lock', true]])
  assert.deepEqual(boxes(['web/yarn.lock']), [['web/yarn.lock', true]], 'put back in the box just unticked')
  assert.deepEqual(boxes([]), [['web/yarn.lock', false]])
})

test('a team\'s change reads its repositories again, which teams count reviews for, and pull requests\' reviews read before', async (t) => {
  const page = createPage(customElements.get('managed-admin-teams'))
  const mutate = t.mock.method(page.appState, 'mutate', work => work())
  t.mock.method(page, '_load', () => Promise.resolve())
  const told = []
  const changed = () => told.push('changed')
  globalThis.addEventListener('dependency-review-changed', changed)
  await page._do(() => Promise.resolve())
  globalThis.removeEventListener('dependency-review-changed', changed)
  assert.ok(mutate.mock.calls[0].arguments[1].includes('repos'))
  assert.deepEqual(told, ['changed'])
})

test('a team\'s name is saved by an Enter, not by one that commits an IME composition', t => {
  const page = createPage(customElements.get('managed-admin-teams'))
  const team = { id: 'team', name: 'Team' }
  const saved = []
  t.mock.method(page, '_saveRename', () => saved.push('renamed'))
  t.mock.method(page, '_create', () => saved.push('created'))
  page._renamingId = team.id
  const [create] = templates(page.render()).flatMap(({ strings, values }) => values.filter((_, at) => strings[at].endsWith('@keydown=')))
  for (const isComposing of [true, false]) {
    create({ key: 'Enter', isComposing })
    page._renameKey({ key: 'Enter', isComposing }, team)
    assert.deepEqual(saved, isComposing ? [] : ['created', 'renamed'])
  }
  page._renameKey({ key: 'Escape', isComposing: true }, team)
  assert.equal(page._renamingId, team.id, 'Escape drops the composition alone')
  page._renameKey({ key: 'Escape', isComposing: false }, team)
  assert.equal(page._renamingId, null)
})

test('a team\'s repository picker leaves out the repositories it is granted whole', () => {
  const page = createPage(customElements.get('managed-admin-teams'))
  page._data = { repos: [{ repoId: 1, fullName: 'acme/app' }, { repoId: 2, fullName: 'acme/lib' }, { repoId: 3, fullName: 'acme/web' }] }
  const offered = team => templates(page._addRepoRow(team)).flatMap(template => template.values)
    .find(value => Array.isArray(value) && value.every(option => 'value' in option))?.map(option => option.label)
  const team = repos => ({ name: 'Team', repos })
  assert.deepEqual(offered(team([])), ['acme/app', 'acme/lib', 'acme/web'])
  assert.deepEqual(offered(team([{ repoId: 1, fullName: 'acme/app', path: null }, { repoId: 2, fullName: 'acme/lib', path: 'src' }])),
    ['acme/lib', 'acme/web'], 'one granted a directory alone is offered, for another or the whole of it')
  const all = team([1, 2, 3].map(repoId => ({ repoId, fullName: '', path: null })))
  assert.match(templateText(page._addRepoRow(all)), /Every selected repository is linked\./u)
  assert.doesNotMatch(templateText(page._addRepoRow(all)), /repository-selector/u)
})

test('a team\'s controls wait for its list read again, as each change sends what the rest are there', async (t) => {
  const page = createPage(customElements.get('managed-admin-teams'))
  let answer
  t.mock.method(page, '_load', () => new Promise(resolve => { answer = resolve }))
  const work = t.mock.fn(() => Promise.resolve())
  const changing = page._do(work)
  await setImmediate()
  assert.equal(page._busy, true, 'changed, its list not read yet')
  await page._do(work)
  assert.equal(work.mock.callCount(), 1, 'no other change meanwhile')
  answer()
  await changing
  assert.equal(page._busy, false)
})

test('teams are drawn by id, so that a path or scope typed in one\'s stays with it as another is listed before it', () => {
  const page = createPage(customElements.get('managed-admin-teams'))
  page._data = { repos: [], users: [], teams: ['Alpha', 'Beta'].map(name => ({ id: name.toLowerCase(), name, repos: [], members: [] })) }
  const [teams, key, draw] = page._body().values.at(-1).values
  assert.deepEqual(teams.map(key), ['alpha', 'beta'])
  assert.match(templateText(draw(teams[1])), /aria-label=Beta>/u)
})

test('an open icon picker reads its organizations again as its team\'s repositories change, another team\'s not', async (t) => {
  const page = createPage(customElements.get('managed-admin-teams'))
  page.session = adminSession
  const team = { id: 't', name: 'Team', repos: [], members: [] }
  const other = { ...team, id: 'o', name: 'Other' }
  page._data = { teams: [team, other], repos: [{ repoId: 7, fullName: 'acme/app' }] }
  let linked = false
  const asked = []
  t.mock.method(globalThis, 'fetch', url => {
    const { pathname } = new URL(url, 'https://triage.test')
    if (pathname === '/api/admin/teams/icons') asked.push(url)
    else if (pathname === '/api/admin/teams/set-repo' || pathname === '/api/admin/teams/remove-repo') linked = pathname.endsWith('/set-repo')
    return Promise.resolve(Response.json(pathname === '/api/admin/teams' ? { ...page._data, teams: [{ ...team, repos: linked ? [{ repoId: 7, fullName: 'acme/app', path: null }] : [] }, other] }
      : pathname === '/api/admin/teams/icons' ? { organizations: linked ? [{ id: 5, login: 'acme' }] : [], unchecked: [] } : { ok: true }))
  })
  const settled = async () => { while (page._busy || page._iconPicker?.choices === null) await setImmediate() }
  const link = to => { page._repoChoices = new Map([[to.id, 7]]); page._addRepo(to, { target: { closest: () => null } }); return settled() }
  await page._toggleIconPicker(team)
  assert.match(templateText(page._iconChoices(team)), /Link a repository owned by an organization/u)
  await link(team)
  assert.match(templateText(page._iconChoices(page._data.teams[0])), />acme<[^]*Organizations that own this team’s repositories\./u)
  const remove = templates(page._repoRow(team, { repoId: 7, fullName: 'acme/app', path: null }))[0].values.findLast(value => typeof value === 'function')
  remove()
  await settled()
  assert.match(templateText(page._iconChoices(page._data.teams[0])), /Link a repository owned by an organization/u)
  await link(other)
  assert.equal(asked.length, 3, 'opened, linked and removed')
})

test('a member\'s permission is put back as it is where a change of it failed', () => {
  const page = createPage(customElements.get('managed-admin-teams'))
  page._data = { permissions: ['dependencies', 'security'], users: [{ id: 'a', role: 'view' }, { id: 'm', role: 'manage' }] }
  const shown = member => templates(page._memberRow({ id: 't', name: 'Team' }, member)).filter(template => template.strings[0].includes('class="perm"'))
    .map(template => liveAt(template, '.checked'))
  assert.deepEqual(shown({ userId: 'a', login: 'anna', dependencies: true, security: false }), [true, false])
  assert.deepEqual(shown({ userId: 'm', login: 'mia', dependencies: false, security: false }), [true, true], 'a manager sees all')
  page._busy = true
  assert.deepEqual(shown({ userId: 'a', login: 'anna', dependencies: true, security: false }), [undefined, undefined], 'left as picked while it is saved')
})

test('late report preview success and failure cannot overwrite a newer request, even for the same report', async (t) => {
  const page = createPage(Reports)
  const pending = []
  // Ignore abort deliberately: request identity must also guard body reads
  // and transports that finish after cancellation.
  t.mock.method(globalThis, 'fetch', (_url, { signal }) => new Promise((resolve, reject) => { pending.push({ resolve, reject, signal }) }))
  const a = page._togglePreview({ id: 'a' })
  const b = page._togglePreview({ id: 'b' })
  assert.equal(pending[0].signal.aborted, false, 'navigation keeps shared reads alive')
  pending[1].resolve(new Response('Report B'))
  await b
  pending[0].resolve(new Response('Report A'))
  await a
  assert.equal(page._preview, 'b')
  assert.equal(page._previewText, 'Report B')

  const oldA = page._togglePreview({ id: 'a' })
  await page._togglePreview({ id: 'a' }) // Close A while it is pending.
  page.appState.invalidate(['report-preview:a'])
  const newA = page._togglePreview({ id: 'a' })
  pending[2].reject(new Error('Late failure from old A'))
  await oldA
  assert.equal(page._previewLoading, 'a', 'an old failure cannot finish the new loading state')
  pending[3].resolve(new Response('New report A'))
  await newA
  assert.equal(page._previewText, 'New report A')

  const detached = page._togglePreview({ id: 'b' })
  page.disconnectedCallback()
  pending[4].resolve(new Response('Detached response'))
  await detached
  assert.equal(page._preview, null)
  assert.equal(page._previewText, '')
})

const adminSession = { id: 'me', login: 'admin', role: 'admin', csrfToken: 'current-token' }

for (const [tag, field, path, payload] of [
  ['users', '_users', '/api/admin/users', { users: [{ id: 'me', login: 'admin' }] }],
  ['reports', '_data', '/api/admin/reports', { reports: [{ id: 'r' }], repos: [] }],
  ['bundles', '_data', '/api/admin/bundles', { bundles: [{ id: 'b' }], repos: [] }],
  ['teams', '_data', '/api/admin/teams', { teams: [{ id: 't' }] }],
  ['links', '_data', '/api/admin/links', { shares: [{ id: 'link', teamId: 't', teamName: 'Team', createdBy: 'manager', permissions: { security: false, dependencies: false } }] }],
  ['repos', '_data', '/api/admin/repositories', { repositories: [repo], total: 1 }],
  ['history', '_history', '/api/admin/history', { history: [{ id: 'h', kind: 'triage', reportId: 'r' }], total: 1, page: 1, limit: 100 }],
]) {
  test(`${tag} retains loaded content on refresh and failure without probing the session`, async (t) => {
    const Page = customElements.get(`managed-admin-${tag}`)
    const notices = []
    const appState = new ManagedAppState(message => notices.push(message))
    const page = createPage(Page, appState)
    page.session = adminSession
    let complete
    const network = t.mock.method(globalThis, 'fetch', (url) => {
      assert.notEqual(url, '/api/auth/session')
      if (url.startsWith(path)) return new Promise(resolve => { complete = resolve })
      return Promise.resolve(Response.json({ teams: [] }))
    })
    const first = page._load()
    assert.equal(page._loading, true)
    assert.equal(page[field], null)
    complete(Response.json(payload))
    await first
    const loaded = page[field]
    assert.ok(loaded)
    ManagedPage.prototype.disconnectedCallback.call(page)
    const next = createPage(Page, appState)
    next.session = adminSession
    const refresh = next._load()
    assert.equal(next._loading, true)
    assert.equal(next[field], loaded, 'loaded content remains mounted during revalidation')
    complete(new Response('Unavailable', { status: 503 }))
    await refresh
    assert.equal(next[field], loaded, 'a failed refresh keeps the last successful result')
    assert.equal(next._error, null, 'background failures do not insert an error banner')
    assert.match(notices[0], /503/u)
    assert.equal(notices.length, 1)
    assert.equal(next._loading, false)
    assert.ok(network.mock.callCount() >= 2)
  })
}

test('navigation reuses an in-flight collection request without updating detached pages', async (t) => {
  const appState = new ManagedAppState()
  const firstPage = createPage(Reports, appState)
  let resolve
  let signal
  const fetch = t.mock.method(globalThis, 'fetch', (_url, options) => {
    signal = options.signal
    return new Promise(done => { resolve = done })
  })
  const first = firstPage._load()
  firstPage.disconnectedCallback()
  assert.equal(signal.aborted, false)
  const secondPage = createPage(Reports, appState)
  const second = secondPage._load()
  assert.equal(fetch.mock.callCount(), 1)
  resolve(Response.json({ reports: [{ id: 'current' }] }))
  await Promise.all([first, second])
  assert.equal(firstPage._data, null)
  assert.equal(secondPage._data.reports[0].id, 'current')
})

test('history requests server pages and filters, and an old response cannot replace a newer result', async (t) => {
  const History = customElements.get('managed-admin-history')
  const page = createPage(History)
  page.session = adminSession
  const pending = []
  t.mock.method(globalThis, 'fetch', (url, { signal }) => new Promise(resolve => { pending.push({ url: new URL(url, 'http://localhost'), signal, resolve }) }))
  page._filter = 'access'
  page._query = 'alice & team'
  const older = page._load(2)
  assert.equal(pending[0].url.pathname, '/api/admin/history')
  assert.deepEqual(Object.fromEntries(pending[0].url.searchParams), { page: '2', limit: '100', kind: 'access', q: 'alice & team' })
  page._filter = 'triage'
  const newer = page._load()
  assert.equal(pending[0].signal.aborted, false, 'shared reads can complete for future navigation')
  pending[1].resolve(Response.json({ history: [{ id: 'new' }], total: 205, page: 1, limit: 100 }))
  await newer
  pending[0].resolve(Response.json({ history: [{ id: 'stale' }], total: 1, page: 2, limit: 100 }))
  await older
  assert.equal(page._history[0].id, 'new')
  assert.equal(page._total, 205)
  assert.equal(page._page, 1)
  const next = page._load(3)
  assert.equal(page._page, 1, 'keep the displayed page until the new request succeeds')
  pending[2].resolve(Response.json({ history: [{ id: 'last' }], total: 205, page: 3, limit: 100 }))
  await next
  assert.equal(page._page, 3)
  page._query = 'uncached query'
  const malformed = page._load()
  pending[3].resolve(Response.json({ history: [] }))
  await malformed
  assert.equal(page._history[0].id, 'last')
  assert.match(page._error, /No history/u)
})

test('history search debounces, cancels stale work immediately, and actor navigation reloads the first page', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  globalThis.document = { removeEventListener() {} }
  t.after(() => { delete globalThis.document })
  const History = customElements.get('managed-admin-history')
  const page = createPage(History)
  const pending = []
  t.mock.method(globalThis, 'fetch', (url, { signal }) => new Promise(resolve => { pending.push({ url, signal, resolve }) }))
  const initial = page._load(2)
  const consumer = page._loadRequest
  page._search('a')
  assert.equal(consumer.signal.aborted, true)
  assert.equal(pending[0].signal.aborted, false, 'shared reads survive consumer cancellation')
  pending[0].resolve(Response.json({ history: [], total: 0, page: 1 }))
  await initial
  assert.equal(page._loading, true, 'debounced search remains busy after the aborted request settles')
  page._search('alice')
  t.mock.timers.tick(249)
  assert.equal(pending.length, 1)
  t.mock.timers.tick(1)
  assert.equal(pending.length, 2)
  assert.match(pending[1].url, /q=alice/u)
  page._filter = 'access'
  page._repo = 'owner/one'
  page._actor = 'user:previous'
  page._onActorFilter({ detail: { actor: 'user:bob' } })
  assert.equal(pending[1].signal.aborted, false)
  assert.deepEqual(Object.fromEntries(new URL(pending[2].url, 'http://test').searchParams), { page: '1', limit: '100', kind: 'all', q: '', actor: 'user:bob' })
  page._search('cancelled')
  page.disconnectedCallback()
  t.mock.timers.tick(1000)
  assert.equal(pending.length, 3, 'leaving the page cancels its scheduled request')
})

test('refreshing reports preserves the open preview until that report is removed', async (t) => {
  const page = createPage(Reports)
  page._preview = 'r'
  page._previewText = 'Existing preview'
  let payload = { reports: [{ id: 'r' }] }
  t.mock.method(globalThis, 'fetch', () => Promise.resolve(Response.json(payload)))
  await page._load()
  assert.equal(page._preview, 'r')
  assert.equal(page._previewText, 'Existing preview')
  payload = { reports: [] }
  await page._load()
  assert.equal(page._preview, null)
})

test('successful creation opens the new bundle from the collection and repository entry points', t => {
  const bundle = { id: 'created-bundle', slug: 'created', integrity: 'created-hash', filename: 'created.stasis.code.br', repoId: 7 }
  for (const createRepoId of [null, 7]) {
    const page = createPage(customElements.get('managed-admin-bundles'))
    page.createRepoId = createRepoId
    page._creating = true
    t.mock.method(page, '_load', async () => {})
    t.mock.method(page, '_showCreate', () => {})
    const events = []
    page.dispatchEvent = event => { events.push(event); return true }
    const view = page.render()
    const created = view.values[view.strings.findIndex(string => string.includes('@bundle-created='))]
    created({ detail: bundle })
    assert.equal(events.length, 1)
    assert.equal(events[0].type, 'managed-bundle-open')
    assert.equal(events[0].detail, bundle)
    assert.equal(events[0].bubbles, true)
    assert.equal(events[0].composed, true)
    assert.equal(page._load.mock.callCount(), 0, 'opening the bundle does not reload the collection')
    assert.equal(page._showCreate.mock.callCount(), 0, 'repository creation must not navigate back to the collection')
  }
})

test('bundle location editing retains the collection and directory on failure, then saves with the current token', async (t) => {
  const Bundles = customElements.get('managed-admin-bundles')
  const page = createPage(Bundles)
  page.session = adminSession
  const bundle = { id: 'b', repoId: 7, repoDirectory: 'old' }
  page._data = { bundles: [bundle], repos: [] }
  let token = 'current-token'
  let status = 403
  t.mock.method(globalThis, 'fetch', (_url, options) => {
    if (options.method === 'POST') {
      assert.equal(options.headers['x-csrf-token'], token)
      assert.deepEqual(JSON.parse(options.body), { bundleId: 'b', repoId: 7, directory: '/foo/sub' })
      return Promise.resolve(status === 403 ? Response.json({ error: 'repo-forbidden' }, { status }) : new Response('', { status }))
    }
    return Promise.resolve(Response.json({ bundles: [bundle], repos: [] }))
  })
  page._openLocation(bundle)
  assert.equal(page._locationDirectory, 'old')
  page._locationDirectory = '/foo/sub'
  await page._saveLocation(bundle)
  assert.match(page._error, /choose a repository and directory within your team access/u)
  assert.equal(page._locationId, 'b')
  assert.equal(page._locationDirectory, '/foo/sub')
  assert.deepEqual(page._data.bundles, [bundle])
  status = 200
  token = 'rotated-token'
  page.session = { ...adminSession, csrfToken: token }
  await page._saveLocation(bundle)
  assert.equal(page._locationId, null)
  assert.equal(page._error, null, 'a successful retry clears the previous action error')
})

test('bundle origins load only for open Stasis editors and never replace the assignment', async t => {
  const page = createPage(customElements.get('managed-admin-bundles'))
  const requests = []
  t.mock.method(globalThis, 'fetch', (url, options) => {
    if (url.startsWith('/api/admin/repositories/resolve?')) return Promise.resolve(Response.json({ location: null }))
    const pending = Promise.withResolvers()
    requests.push({ url, options, ...pending })
    return pending.promise
  })
  const first = { id: 'origin-first', kind: 'stasis', repoId: null, repoDirectory: '' }
  const second = { id: 'origin-second', kind: 'stasis', repoId: 7, repoDirectory: 'assigned' }
  page._openLocation({ id: 'map', kind: 'sourcemap' })
  assert.equal(requests.length, 0)
  page._openLocation({ ...first, canChangeRepo: false })
  assert.equal(requests.length, 0)
  page._openLocation(first)
  assert.equal(requests[0].url, '/api/bundles/origin-first/metadata')
  assert.equal(page._locationOrigin, undefined)
  page._openLocation(second)
  page._locationDirectory = 'user edit'
  requests[1].resolve(Response.json({ bundle: { repo: { github: 'source/repo', directory: 'original' } } }))
  await setImmediate()
  assert.deepEqual(page._locationOrigin, { github: 'source/repo', directory: 'original' })
  assert.equal(page._locationRepo, 7)
  assert.equal(page._locationDirectory, 'user edit')
  requests[0].resolve(Response.json({ bundle: { repo: { github: 'stale/repo', directory: 'old' } } }))
  await setImmediate()
  assert.equal(page._locationOrigin.github, 'source/repo', 'late metadata cannot replace the current row')
  page._closeLocation()
  assert.equal(page._locationOrigin, null)
  assert.equal(page._locationId, null)
})

test('bundle metadata shortcuts match supported GitHub origins and apply their declared location', () => {
  const page = createPage(customElements.get('managed-admin-bundles'))
  page._data = { repos: [{ repoId: 7, fullName: 'Owner/Repo' }] }
  for (const [github, available] of [
    ['owner/repo', true],
    ['https://github.com/owner/repo.git', true],
    ['github.com/OWNER/REPO/tree/main', true],
    [' owner/repo.git/ ', true],
    ['https://github.com/owner/other.git', false],
    ['https://gitlab.com/owner/repo.git', false],
    ['not a repository', false],
  ]) {
    page._locationRepo = null
    page._locationDirectory = 'user edit'
    page._locationOrigin = { github, directory: 'original' }
    const view = templates(page._locationEditor({ id: 'origin' }))
    const button = view.find(template => template.values.includes(`Use repository from metadata: ${github}`))
    assert.equal(Boolean(button), available, github)
    assert.ok(view.some(template => template.values.includes(github)), 'display the original metadata value')
    if (button) button.values.find(value => typeof value === 'function')()
    assert.equal(page._locationRepo, available ? 7 : null, github)
    assert.equal(page._locationDirectory, available ? 'original' : 'user edit', 'the repository shortcut also assigns its declared directory')
  }
  for (const directory of ['/', '', null]) {
    page._locationDirectory = 'user edit'
    page._locationOrigin = { github: 'owner/repo', directory }
    const button = templates(page._locationEditor({ id: 'origin' }))
      .find(template => template.values.includes('Use repository from metadata: owner/repo'))
    button.values.find(value => typeof value === 'function')()
    assert.equal(page._locationDirectory, directory ?? 'user edit', 'explicit roots clear the old path; unspecified metadata preserves it')
  }
})

test('bundle origin errors are retryable and cancelled editors ignore late metadata', async t => {
  const page = createPage(customElements.get('managed-admin-bundles'))
  const requests = []
  const notices = []
  t.mock.method(managedAppState, 'notify', message => notices.push(message))
  t.mock.method(globalThis, 'fetch', url => {
    if (url.startsWith('/api/admin/repositories/resolve?')) return Promise.resolve(Response.json({ location: null }))
    const pending = Promise.withResolvers()
    requests.push(pending)
    return pending.promise
  })
  const bundle = { id: 'origin-retry', kind: 'stasis' }
  page._openLocation(bundle)
  requests[0].resolve(new Response('', { status: 503 }))
  await setImmediate()
  assert.match(page._locationOriginError, /Couldn't load/u)
  assert.deepEqual(notices, [], 'active editor errors are shown inline without a duplicate global notice')
  const retry = page._loadLocationOrigin(bundle)
  requests[1].resolve(Response.json({ bundle: { repo: { github: 'source/root', root: true } } }))
  await retry
  assert.equal(page._locationOriginError, null)
  assert.deepEqual(page._locationOrigin, { github: 'source/root', directory: '/' })
  page._openLocation({ id: 'origin-absent', kind: 'stasis' })
  requests[2].resolve(Response.json({ bundle: {} }))
  await setImmediate()
  assert.equal(page._locationOrigin, null)
  assert.equal(page._locationOriginError, null)
  page._openLocation({ id: 'origin-cancelled', kind: 'stasis' })
  page.disconnectedCallback()
  requests[3].resolve(Response.json({ bundle: { repo: { github: 'late/repo' } } }))
  await setImmediate()
  assert.equal(page._locationOrigin, null)
  assert.equal(page._locationId, null)
})

test('bundle metadata suggestions use current aliases without replacing the saved or edited location', async t => {
  const page = createPage(customElements.get('managed-admin-bundles'))
  page._data = { repos: [] }
  page._locationRepo = null
  page._locationDirectory = 'user edit'
  let target = { repoId: 8, github: 'org/mono', directory: 'projects/a', mapped: true }
  t.mock.method(globalThis, 'fetch', (url, options) => {
    if (url.endsWith('/metadata')) return Promise.resolve(Response.json({ bundle: { repo: { github: 'org/old', directory: 'a' } } }))
    assert.equal(url, '/api/admin/repositories/resolve?repo=org%2Fold&directory=a')
    assert.equal(options.cache, 'no-store')
    return Promise.resolve(Response.json({ location: target }))
  })
  await page._loadLocationOrigin({ id: 'origin' })
  assert.deepEqual(page._locationOrigin, { github: 'org/mono', directory: 'projects/a' })
  assert.deepEqual(page._data.repos, [{ repoId: 8, fullName: 'org/mono' }], 'newly connected destinations become selectable')
  assert.equal(page._locationRepo, null)
  assert.equal(page._locationDirectory, 'user edit')
  target = { ...target, directory: 'moved/a' }
  await page._loadLocationOrigin({ id: 'origin' })
  assert.equal(page._locationOrigin.directory, 'moved/a', 'opening again reads current aliases')
  const shortcut = templates(page._locationEditor({ id: 'origin' })).find(template => template.values.includes('Use repository from metadata: org/mono'))
  shortcut.values.find(value => typeof value === 'function')()
  assert.equal(page._locationRepo, 8)
  assert.equal(page._locationDirectory, 'moved/a')
  target = { ...target, directory: '' }
  await page._loadLocationOrigin({ id: 'origin' })
  assert.equal(page._locationOrigin.directory, '/', 'one now at a repository\'s root says so')
})

for (const abandon of ['close', 'switch', 'disconnect']) {
  test(`abandoned bundle origin failures stay silent after ${abandon}`, async t => {
    const page = createPage(customElements.get('managed-admin-bundles'))
    const notices = []
    const pending = Promise.withResolvers()
    let signal
    t.mock.method(managedAppState, 'notify', message => notices.push(message))
    // Deliberately settle after cancellation, as a response may already be in flight.
    t.mock.method(globalThis, 'fetch', (_url, options) => { signal = options.signal; return pending.promise })
    page._openLocation({ id: `origin-abandon-${abandon}`, kind: 'stasis' })
    if (abandon === 'close') page._closeLocation()
    else if (abandon === 'switch') page._openLocation({ id: 'another-bundle', kind: 'sourcemap' })
    else page.disconnectedCallback()
    pending.resolve(new Response('', { status: 503 }))
    await setImmediate()
    assert.deepEqual(notices, [], 'an abandoned editor must not emit a global failure notice')
    assert.equal(signal.aborted, true, 'closing the editor also cancels its request')
    assert.equal(page._locationOrigin, null)
    assert.equal(page._locationOriginError, null)
  })
}

test('upload batches preserve arrival order, use the current token without location overrides, and continue past failures', async t => {
  for (const kind of ['report', 'bundle']) {
    const page = createPage(customElements.get(`managed-admin-${kind}s`))
    page.session = adminSession
    const first = Promise.withResolvers()
    const firstStarted = Promise.withResolvers()
    const requests = []
    let refreshes = 0
    const fetch = t.mock.method(globalThis, 'fetch', (url, options) => {
      if (url === '/api/config') return Promise.resolve(Response.json({ managed: {} }))
      // A server without sealed uploads receives the file itself.
      if (url === '/api/admin/uploads/key') return Promise.resolve(Response.json({ error: 'not-found' }, { status: 404 }))
      assert.equal(url, `/api/admin/${kind}s`)
      if (options.method !== 'POST') {
        refreshes++
        return Promise.resolve(Response.json({ [`${kind}s`]: [], repos: [] }))
      }
      requests.push({ name: options.body.name, headers: options.headers })
      firstStarted.resolve()
      if (requests.length === 1) return first.promise
      return Promise.resolve(options.body.name === 'second.json' ? new Response('', { status: 500 }) : Response.json({ ok: true }))
    })
    try {
      await page._upload([])
      assert.equal(refreshes, 0, 'an empty selection must not reload the page')
      const pending = page._upload([new File(['{}'], 'first.json'), new File(['{}'], 'second.json')])
      await page._upload([new File(['{}'], 'dropped.json')])
      await firstStarted.promise // report uploads may read and split Markdown before sending
      assert.equal(page._busy, true)
      assert.equal(requests.length, 1, 'only one upload runs at a time')
      page.session = { ...adminSession, csrfToken: 'rotated' }
      first.resolve(Response.json({ ok: true }))
      await pending
      assert.deepEqual(requests.map(request => request.name), ['first.json', 'second.json', 'dropped.json'], 'a failed file does not stop the batch')
      for (const request of requests) {
        assert.equal(request.headers['x-repo-id'], undefined)
        assert.equal(request.headers['x-repo-directory'], undefined)
      }
      assert.equal(requests[2].headers['x-csrf-token'], 'rotated')
      assert.deepEqual(page._queue, [])
      assert.equal(page._busy, false)
      assert.equal(page._error, 'Upload failed for 1 of 3 files: second.json: HTTP 500')
      assert.equal(refreshes, 1, 'the batch refreshes once')

      fetch.mock.mockImplementation((url, options) => {
        if (url === '/api/config') return Promise.resolve(Response.json({ managed: {} }))
        if (url === '/api/admin/uploads/key') return Promise.resolve(Response.json({ error: 'not-found' }, { status: 404 }))
        if (options.method !== 'POST') return Promise.resolve(Response.json({ [`${kind}s`]: [], repos: [] }))
        return Promise.resolve(options.body.name === 'ok.json' ? Response.json({ ok: true }) : new Response('', { status: 503 }))
      })
      await page._upload([new File(['{}'], 'one.json')])
      assert.equal(page._error, 'Upload failed: one.json: HTTP 503')
      await page._upload([new File(['{}'], 'ok.json')])
      assert.equal(page._error, null, 'a successful batch clears the previous failure')
      await page._upload([new File(['{}'], 'a.json'), new File(['{}'], 'ok.json'), new File(['{}'], 'b.json')])
      assert.equal(page._error, 'Upload failed for 2 of 3 files: a.json: HTTP 503; b.json: HTTP 503')
    } finally { fetch.mock.restore() }
  }
})

test('split Markdown imports upload every product and name the ones that failed', async t => {
  const { genericMarkdown } = await import('./_generic-markdown.js')
  const { uploadReport } = await import('../ui/managed/admin-api.js')
  const names = []
  t.mock.method(globalThis, 'fetch', (url, options) => {
    if (url === '/api/config') return Promise.resolve(Response.json({ managed: {} }))
    if (url === '/api/admin/uploads/key') return Promise.resolve(Response.json({ error: 'not-found' }, { status: 404 }))
    const name = decodeURIComponent(options.headers['x-report-filename'])
    names.push(name)
    return Promise.resolve(name.endsWith('Product A.generic-md') ? new Response('', { status: 500 }) : Response.json({ id: name }))
  })
  await assert.rejects(uploadReport(new File([genericMarkdown], 'audit.md'), 'csrf'),
    { message: '1 of 2 products failed (audit: Product A.generic-md: HTTP 500)' })
  assert.deepEqual(names, ['audit: Product A.generic-md', 'audit: Product B.generic-md'], 'the product after a failure is still uploaded')
})

test('cached repository details remain visible but cannot authorize removal after a failed refresh', async (t) => {
  const notices = []
  const appState = new ManagedAppState(message => notices.push(message))
  await appState.load('repo-impact:7', 'repository data', () => impact)
  const page = createPage(Repositories, appState)
  let complete
  t.mock.method(globalThis, 'fetch', () => new Promise(resolve => { complete = resolve }))
  page._openDetail(repo)
  assert.equal(page._impact, impact)
  page._acknowledge = true
  page._confirmName = repo.fullName
  assert.equal(page._canRemove(repo), false)
  complete(new Response('', { status: 503 }))
  await setImmediate()
  assert.equal(page._impact, impact)
  assert.equal(page._impactLoading, false)
  assert.equal(page._actionError, null)
  assert.equal(page._canRemove(repo), false)
  assert.match(notices[0], /repository data: HTTP 503/u)
})

test('managed scan model controls reuse the cached catalogue and share a failing background refresh', async (t) => {
  const appState = new ManagedAppState()
  const catalogue = { models: [{ id: 'test-model', efforts: ['high'] }], defaultModel: 'test-model' }
  await appState.load('models', 'models', () => catalogue)
  const scan = createPage(customElements.get('managed-admin-scans'), appState)
  let complete
  const fetch = t.mock.method(globalThis, 'fetch', () => new Promise(resolve => { complete = resolve }))
  const Picker = customElements.get('scan-model-picker')
  const Regimes = customElements.get('scan-regime-editor')
  const picker = new Picker()
  const regimes = new Regimes()
  picker.loadModels = regimes.loadModels = scan._loadModels
  const loads = [picker._load(), regimes._load()]
  assert.deepEqual(picker._models, catalogue.models)
  assert.equal(picker.value, 'test-model')
  assert.equal(regimes._loading, false)
  assert.equal(regimes._rows[0].model, 'test-model')
  assert.equal(fetch.mock.callCount(), 1)
  complete(new Response('', { status: 503 }))
  await Promise.all(loads)
  assert.equal(picker._error, null)
  assert.equal(regimes._error, null)
  assert.equal(regimes._rows[0].model, 'test-model')
})

test('managed scan report inputs remain usable while cached sources refresh or fail', async (t) => {
  const appState = new ManagedAppState()
  const sources = { merge: { bundles: [{ id: 'b', filename: 'src.zip' }], results: [{ id: 'r', bundleId: 'b' }] }, link: { repositories: [], reports: [] } }
  await appState.load('scan-sources', 'report inputs', () => sources)
  const scan = createPage(customElements.get('managed-admin-scans'), appState)
  const Inputs = customElements.get('scan-report-inputs')
  const inputs = new Inputs()
  inputs.mode = 'merge'
  inputs.loadSources = scan._loadReportSources
  let complete
  t.mock.method(globalThis, 'fetch', url => url === '/api/admin/reports'
    ? new Promise(resolve => { complete = resolve }) : Promise.resolve(Response.json({})))
  const loading = inputs._load()
  assert.equal(inputs._loading, false)
  inputs._selectSource('b')
  assert.deepEqual(inputs.selection.inputs.map(input => input.id), ['r'])
  complete(new Response('', { status: 503 }))
  await loading
  assert.equal(inputs._error, null)
  assert.deepEqual(inputs.selection.inputs.map(input => input.id), ['r'])
})


test('history user and repository filters intersect, reset paging, and keep independent cached results', async t => {
  const page = createPage(customElements.get('managed-admin-history'))
  const requests = []
  const filters = {
    repos: ['owner/one', 'owner/two'],
    users: [{ id: 'user:one', login: 'alice', detail: null }, { id: 'user:two', login: 'bob', detail: null }],
  }
  t.mock.method(globalThis, 'fetch', url => new Promise(resolve => { requests.push({ params: new URL(url, 'http://test').searchParams, resolve }) }))
  const finish = (index, id) => requests[index].resolve(Response.json({ history: [{ id }], total: 201, page: Number(requests[index].params.get('page')), filters }))
  page._query = 'alice & bob'
  page._filter = 'triage'
  const initial = page._load(3)
  finish(0, 'all')
  await initial
  assert.deepEqual(page._options, filters)
  const repoLoad = page._setRepo('owner/one')
  assert.deepEqual(Object.fromEntries(requests[1].params), { page: '1', limit: '100', kind: 'triage', q: 'alice & bob', repo: 'owner/one' })
  finish(1, 'repo')
  await repoLoad
  const user = page._setActor('user:one')
  assert.deepEqual(Object.fromEntries(requests[2].params), { page: '1', limit: '100', kind: 'triage', q: 'alice & bob', repo: 'owner/one', actor: 'user:one' })
  finish(2, 'user')
  await user
  const secondPage = page._load(2)
  assert.equal(requests[3].params.get('actor'), 'user:one')
  assert.equal(requests[3].params.get('page'), '2')
  finish(3, 'second page')
  await secondPage
  const otherRepo = page._setRepo('owner/two')
  assert.equal(requests[4].params.get('actor'), 'user:one', 'repository changes keep the selected user')
  assert.equal(requests[4].params.get('page'), '1')
  finish(4, 'other repo')
  await otherRepo
  const returnToRepo = page._setRepo('owner/one')
  assert.equal(page._history[0].id, 'user', 'each user/repository selection has its own cache')
  finish(5, 'updated user')
  await returnToRepo
  const allUsers = page._setActor('')
  assert.equal(page._history[0].id, 'repo', 'resetting the user restores the unfiltered repository cache')
  assert.equal(requests[6].params.has('actor'), false)
  finish(6, 'updated repo')
  await allUsers
  const selected = page._setActor('user:two')
  finish(7, 'bob')
  await selected
  const clear = page._clearContext()
  assert.equal(requests[8].params.has('repo'), false)
  assert.equal(requests[8].params.has('actor'), false)
  assert.equal(requests[8].params.get('q'), 'alice & bob')
  finish(8, 'clear')
  await clear
})

test('installed Show all defaults off, resets organization filtering, and ignores a late all-repos response', async (t) => {
  const page = createPage(Repositories)
  const pending = []
  t.mock.method(globalThis, 'fetch', (url) => new Promise(resolve => { pending.push({ url: new URL(url, 'http://localhost'), resolve }) }))
  page._open('installed')
  assert.equal(page._showAll, false)
  assert.equal(pending[0].url.searchParams.get('showAll'), 'false')
  pending[0].resolve(Response.json({ repositories: [repo], total: 1 }))
  await setImmediate()
  page._organization = 'owner'
  page._setShowAll(true)
  assert.equal(page._organization, null)
  assert.equal(page._data, null)
  assert.equal(pending[1].url.searchParams.get('showAll'), 'true')
  page._setShowAll(false)
  pending[2].resolve(Response.json({ repositories: [repo], total: 1 }))
  await setImmediate()
  pending[1].resolve(Response.json({ repositories: [{ id: 999, fullName: 'other/private' }], total: 1 }))
  await setImmediate()
  assert.deepEqual(page._data.repositories, [repo])
  const refresh = page._load(true)
  assert.equal(pending[3].url.searchParams.get('refresh'), 'true')
  pending[3].resolve(Response.json({ repositories: [repo], total: 1 }))
  await refresh
  page._open('installed')
  assert.equal(page._showAll, false)
  pending[4].resolve(Response.json({ repositories: [repo], total: 1 }))
  await setImmediate()
})

for (const scope of ['connected', 'installed', 'public']) {
  test(`${scope} loads every repository once and filters locally by organization and search`, async (t) => {
    const page = createPage(Repositories)
    const repositories = [...Array.from({ length: 35 }, (_, i) => ({ id: i, fullName: `acme/repo-${i}` })), { id: 50, fullName: 'other/only' }]
    const network = t.mock.method(globalThis, 'fetch', (url) => {
      const params = new URL(url, 'http://localhost').searchParams
      assert.equal(params.get('scope'), scope)
      for (const name of ['q', 'page', 'limit']) assert.equal(params.has(name), false)
      return Promise.resolve(Response.json({ repositories, total: repositories.length }))
    })
    page._open(scope)
    await setImmediate()
    let choices = page._repositoryChoices()
    assert.equal(choices.count, 36)
    assert.equal(choices.showFacets, true)
    assert.deepEqual(choices.facets.map(org => [org.name, org.count]), [['acme', 35], ['other', 1]])
    page._organization = 'other'
    assert.deepEqual(page._repositoryChoices().sections[0].options.map(option => option.repo.id), [50])
    page._search('repo-34')
    assert.equal(page._repositoryChoices().count, 0, 'search stays within the selected organization')
    page._organization = null
    choices = page._repositoryChoices()
    assert.equal(choices.count, 1)
    assert.equal(choices.sections[0].options[0].repo.id, 34, 'repos beyond the old first page are searchable')
    assert.equal(network.mock.callCount(), 1)
    page._data = { repositories: repositories.slice(0, 35) }
    page._search('')
    assert.equal(page._repositoryChoices().showFacets, false, 'one organization needs no sidebar')
  })
}

test('repository labels do not infer public visibility from the stored private flag', () => {
  const page = createPage(Repositories)
  assert.equal(page._accessLabel({ installed: true, private: false, visibility: 'internal' }), 'Internal · GitHub App')
  assert.equal(page._accessLabel({ installed: true, private: false, visibility: 'public' }), 'Public · GitHub App')
  assert.equal(page._accessLabel({ installed: true, private: false }), 'GitHub App', 'stored records with unknown visibility stay neutral')
  assert.equal(page._accessLabel({ installed: true, private: true }), 'Private · GitHub App')
})

test('public repository form submits with CSRF, retains failures and refreshes the connected catalogue on success', async t => {
  const page = createPage(Repositories)
  page.session = adminSession
  page._publicRepoOpen = true
  page._publicRepository = ' owner/repo '
  let status = 403
  let posts = 0
  t.mock.method(globalThis, 'fetch', (url, options) => {
    if (options.method === 'POST') {
      posts++
      assert.equal(url, '/api/admin/repositories/add-public')
      assert.equal(options.headers['x-csrf-token'], adminSession.csrfToken)
      assert.deepEqual(JSON.parse(options.body), { repository: 'owner/repo' })
      return Promise.resolve(Response.json({}, { status }))
    }
    assert.match(url, /scope=connected/u)
    return Promise.resolve(Response.json({ repositories: [repo], canAddAnyPublicRepository: true }))
  })
  await page._addPublicRepository()
  assert.equal(page._publicRepoOpen, true)
  assert.equal(page._publicRepository, ' owner/repo ')
  assert.match(page._publicRepoError, /permission/u)
  assert.equal(page._addingPublic, false)
  status = 200
  const adding = page._addPublicRepository()
  await page._addPublicRepository()
  await adding
  assert.equal(posts, 2, 'double submission is ignored')
  assert.equal(page._publicRepoOpen, false)
  assert.equal(page._publicRepository, '')
  assert.equal(page._publicRepoError, null)
  assert.deepEqual(page._data.repositories, [repo])
})

test('connecting the App submits only the repository ID with CSRF and refreshes list and detail', async t => {
  const page = createPage(Repositories)
  Object.defineProperty(page, 'isConnected', { value: true })
  page.session = adminSession
  page._detail = { ...repo, active: false }
  let finish
  let posts = 0
  t.mock.method(globalThis, 'fetch', (url, options) => {
    if (options.method === 'POST') {
      posts++
      assert.equal(url, '/api/admin/repositories/connect-app')
      assert.equal(options.headers['x-csrf-token'], adminSession.csrfToken)
      assert.deepEqual(JSON.parse(options.body), { repoId: repo.id })
      return new Promise(resolve => { finish = resolve })
    }
    return Promise.resolve(Response.json({ repositories: [{ ...repo, installed: true }] }))
  })
  const pending = page._connectApp(repo)
  await page._connectApp(repo)
  assert.equal(posts, 1)
  assert.equal(page._connectingApp, true)
  finish(Response.json({ connected: true }))
  await pending
  assert.deepEqual(page._detail, { ...repo, active: false, installed: true })
  assert.equal(page._data.repositories[0].installed, true)
  assert.equal(page._busy, null)
  assert.equal(page._connectingApp, false)
})

test('connecting the App redirects only for a valid installation response; failures remain retryable', async t => {
  const page = createPage(Repositories)
  Object.defineProperty(page, 'isConnected', { value: true })
  page.session = adminSession
  const oldLocation = Object.getOwnPropertyDescriptor(globalThis, 'location')
  let destination
  Object.defineProperty(globalThis, 'location', { configurable: true, value: { assign: url => { destination = url } } })
  t.after(() => { if (oldLocation) Object.defineProperty(globalThis, 'location', oldLocation); else delete globalThis.location })
  let result = Response.json({ error: 'github-status-403' }, { status: 502 })
  t.mock.method(globalThis, 'fetch', () => Promise.resolve(result))
  await page._connectApp(repo)
  assert.match(page._actionError, /Could not connect/u)
  assert.equal(destination, undefined)
  assert.equal(page._busy, null)
  result = Response.json({ connected: false, installUrl: 'https://evil.test/install' })
  await page._connectApp(repo)
  assert.equal(destination, undefined)
  assert.match(page._actionError, /Invalid GitHub/u)
  result = Response.json({ connected: false, installUrl: 'https://github.com/apps/triage-test/installations/new' })
  await page._connectApp(repo)
  assert.equal(destination, 'https://github.com/apps/triage-test/installations/new')
  assert.equal(page._actionError, null)
})

test('bundle deletion warns of the reports that use the bundle, and deletes nothing without knowing them', async t => {
  const page = createPage(customElements.get('managed-admin-bundles'))
  page.session = adminSession
  page.appState.setSession(adminSession)
  const bundle = { id: 'bundle', filename: 'app.map', repoId: 7, visible: true }
  const named = count => Array.from({ length: count }, (_, i) => ({ id: `r${i}`, filename: `report-${i}.json`, linked: i % 2 === 0 }))
  let usage = new Response('', { status: 503 })
  const requests = []
  t.mock.method(globalThis, 'fetch', (url, options = {}) => {
    requests.push({ url, method: options.method ?? 'GET', csrf: options.headers?.['x-csrf-token'] })
    if (url === '/api/admin/bundles/bundle/usage') return Promise.resolve(usage)
    if (options.method === 'DELETE') return Promise.resolve(Response.json({ ok: true }))
    return Promise.resolve(Response.json({ bundles: [], repos: [] }))
  })
  const messages = []
  let answer = false
  const previous = Object.getOwnPropertyDescriptor(globalThis, 'confirm')
  globalThis.confirm = message => { messages.push(message); return answer }
  t.after(() => { if (previous) Object.defineProperty(globalThis, 'confirm', previous); else delete globalThis.confirm })
  const deletes = () => requests.filter(request => request.method === 'DELETE')

  await page._delete(bundle)
  assert.equal(messages.length, 0, 'no confirmation without the usage')
  assert.equal(deletes().length, 0)
  assert.match(page._error, /Couldn't check which reports use “app\.map”/u)
  assert.equal(page._deleting, null)

  usage = Response.json({ bundleId: 'other', reports: [], otherReports: 0 })
  await page._delete(bundle)
  assert.equal(messages.length, 0, 'nor with another bundle\'s')

  usage = Response.json({ bundleId: 'bundle', reports: [{ id: 'g', filename: 'Audit%20notes: Product%20A.generic-md', linked: true }], otherReports: 1 })
  await page._delete(bundle)
  assert.equal(page._error, null)
  assert.equal(messages.at(-1), [
    'Delete “app.map”?', '', '2 reports use this bundle:', '• Audit notes: Product A', '• 1 report you can\'t access', '',
    'Their findings will show no code from it until the same bundle is uploaded again.',
  ].join('\n'))
  assert.equal(deletes().length, 0, 'declining deletes nothing')

  usage = Response.json({ bundleId: 'bundle', reports: named(7), otherReports: 2 })
  await page._delete(bundle)
  const lines = messages.at(-1).split('\n')
  assert.equal(lines[2], '9 reports use this bundle:')
  assert.deepEqual(lines.slice(3, 9), ['• report-0.json', '• report-1.json', '• report-2.json', '• report-3.json', '• report-4.json', '• 2 more, and 2 reports you can\'t access'])

  usage = Response.json({ bundleId: 'bundle', reports: named(1), otherReports: 0 })
  await page._delete(bundle)
  assert.match(messages.at(-1), /\n1 report uses this bundle:\n• report-0\.json\n\nIts findings will show no code/u)

  answer = true
  usage = Response.json({ bundleId: 'bundle', reports: [], otherReports: 0 })
  await page._delete(bundle)
  assert.equal(messages.at(-1), 'Delete “app.map”? No reports use it.')
  assert.deepEqual(deletes(), [{ url: '/api/admin/bundles/bundle', method: 'DELETE', csrf: 'current-token' }])
  assert.equal(requests.at(-1).url, '/api/admin/bundles', 'the collection reloads after the delete')
  assert.equal(page._deleting, null)
})

test('bundle visibility changes use CSRF, refresh catalogs and retain state on failure', async t => {
  const page = createPage(customElements.get('managed-admin-bundles'))
  page.session = adminSession
  page.appState.setSession(adminSession)
  const bundle = { id: 'bundle', filename: 'app.map', repoId: 7, visible: true }
  const requests = []
  const invalidated = t.mock.method(page.appState, 'invalidate')
  let fail = false
  t.mock.method(globalThis, 'fetch', (url, options) => {
    requests.push({ url, options })
    if (url.endsWith('/set-visible')) return Promise.resolve(fail ? new Response('', { status: 403 }) : Response.json({ ok: true }))
    return Promise.resolve(Response.json({ bundles: [{ ...bundle }], repos: [] }))
  })
  await page._setVisible(bundle, false)
  assert.equal(bundle.visible, false)
  assert.ok(invalidated.mock.calls.some(call => ['bundles', 'teams'].every(key => call.arguments[0].includes(key))))
  assert.equal(requests[0].url, '/api/admin/bundles/set-visible')
  assert.equal(requests[0].options.headers['x-csrf-token'], 'current-token')
  assert.deepEqual(JSON.parse(requests[0].options.body), { bundleId: 'bundle', visible: false })
  assert.equal(page._data.bundles[0].visible, false)
  assert.equal(page._visibilityBusy, null)
  fail = true
  await page._setVisible(bundle, true)
  assert.equal(bundle.visible, false)
  assert.match(page._error, /Couldn't change bundle visibility/u)
  assert.equal(page._visibilityBusy, null)
})

test('report location suggestions load per open editor, apply connected destinations and retry failures', async t => {
  const page = createPage(Reports)
  page._data = { reports: [], repos: [{ repoId: 7, fullName: 'org/repo' }] }
  const requests = []
  const notices = []
  t.mock.method(managedAppState, 'notify', message => notices.push(message))
  t.mock.method(globalThis, 'fetch', url => {
    const pending = Promise.withResolvers()
    requests.push({ url, ...pending })
    return pending.promise
  })
  const shortcut = (field, value) => templates(page._locationEditor({ id: 'second' }))
    .find(template => template.values.includes(`Use ${field} from report: ${value}`))
  page._openLocation({ id: 'first', canChangeRepo: false })
  assert.equal(requests.length, 0)
  page._openLocation({ id: 'first', repoId: null, repoDirectory: '' })
  assert.equal(requests[0].url, '/api/admin/reports/first/location')
  assert.equal(page._locationOrigin, undefined)
  page._openLocation({ id: 'second', repoId: 7, repoDirectory: 'assigned' })
  page._locationDirectory = 'user edit'
  requests[1].resolve(Response.json({ location: { repoId: 8, github: 'org/new', directory: '' } }))
  await setImmediate()
  assert.deepEqual(page._locationOrigin, { github: 'org/new', repoId: 8, directory: '/' })
  assert.deepEqual(page._data.repos.map(item => item.repoId), [7, 8], 'newly connected destinations become selectable')
  assert.equal(page._locationRepo, 7, 'suggestions never replace the editor values')
  assert.equal(page._locationDirectory, 'user edit')
  requests[0].resolve(Response.json({ location: { repoId: 7, github: 'org/repo', directory: 'stale' } }))
  await setImmediate()
  assert.equal(page._locationOrigin.github, 'org/new', 'late suggestions cannot replace the current row')
  shortcut('repository', 'org/new').values.find(value => typeof value === 'function')()
  assert.equal(page._locationRepo, 8)
  assert.equal(page._locationDirectory, '/', 'a resolved root clears the old path')

  page._locationDirectory = 'user edit'
  page._locationOrigin = { github: 'org/missing', repoId: null, directory: null }
  assert.equal(shortcut('repository', 'org/missing'), undefined, 'unconnected repositories are shown without a shortcut')
  assert.ok(templates(page._locationEditor({ id: 'second' })).some(template => template.values.includes('Directory not specified')))
  page._locationOrigin = { github: 'org/repo', repoId: 7, directory: null }
  shortcut('repository', 'org/repo').values.find(value => typeof value === 'function')()
  assert.deepEqual([page._locationRepo, page._locationDirectory], [7, 'user edit'], 'an unspecified directory keeps the edited path')

  page._openLocation({ id: 'retry' })
  requests[2].resolve(new Response('', { status: 503 }))
  await setImmediate()
  assert.match(page._locationOriginError, /suggested location/u)
  assert.deepEqual(notices, [], 'editor failures stay inline')
  const retry = page._loadLocationOrigin({ id: 'retry' })
  requests[3].resolve(Response.json({ location: null }))
  await retry
  assert.equal(page._locationOriginError, null)
  assert.equal(page._locationOrigin, null)
  page._openLocation({ id: 'cancelled' })
  page.disconnectedCallback()
  requests[4].resolve(Response.json({ location: { repoId: 7, github: 'org/repo', directory: 'late' } }))
  await setImmediate()
  assert.equal(page._locationOrigin, null)
  assert.equal(page._locationId, null)
})

for (const kind of ['report', 'bundle']) {
  test(`no other ${kind}'s location is opened while one is saved, which would close it`, async t => {
    const page = createPage(customElements.get(`managed-admin-${kind}s`))
    const items = ['a', 'b'].map(id => ({ id, filename: `${id}.json`, repoId: null }))
    page._data = { [`${kind}s`]: items, repos: [] }
    t.mock.method(page, '_loadLocationOrigin', () => {})
    t.mock.method(page, '_load', () => Promise.resolve())
    const saved = Promise.withResolvers()
    t.mock.method(page.appState, 'mutate', () => saved.promise)
    const button = () => templateText(page._row(items[1])).match(/<button [^>]*aria-label=Set location for b[^>]*>/u)[0]
    page._openLocation(items[0])
    const saving = page._saveLocation(items[0])
    page._openLocation(items[1])
    assert.equal(page._locationId, 'a')
    assert.match(button(), /\?disabled=true/u)
    saved.resolve()
    await saving
    assert.match(button(), /\?disabled=false/u)
    page._openLocation(items[1])
    assert.equal(page._locationId, 'b')
  })
}

test('upload and location refusals name team access only when the server reports it', async t => {
  const { setRepo, uploadBundle, uploadReport } = await import('../ui/managed/admin-api.js')
  let refusal
  t.mock.method(globalThis, 'fetch', url => Promise.resolve(url === '/api/config' ? Response.json({ managed: {} }) : refusal()))
  const calls = [
    () => uploadReport(new File(['{}'], 'report.json'), 'csrf'),
    () => uploadBundle(new File(['x'], 'bundle.br'), 'csrf'),
    () => setRepo('report', 'report', 7, '', 'csrf'),
    () => setRepo('bundle', 'bundle', 7, '', 'csrf'),
  ]
  for (const [response, message] of [
    [() => Response.json({ error: 'repo-forbidden' }, { status: 403 }), 'choose a repository and directory within your team access'],
    [() => Response.json({ error: 'forbidden' }, { status: 403 }), 'choose a repository and directory within your team access'],
    [() => Response.json({ error: 'csrf-mismatch' }, { status: 403 }), 'HTTP 403: csrf-mismatch'],
    [() => Response.json({ error: 'origin-denied' }, { status: 403 }), 'HTTP 403: origin-denied'],
    [() => new Response('<html>Forbidden</html>', { status: 403 }), 'HTTP 403'],
  ]) {
    refusal = response
    for (const call of calls) await assert.rejects(call(), { message })
  }
})

test('Risk is an admin\'s Manage tab of its own, after Repositories, whose page keeps Aliases alone beneath its list', () => {
  const page = createPage(Repositories)
  page.session = adminSession
  page._data = { repositories: [], connectedCount: 0 }
  const pages = templates(page.render()).find(template => template.strings.join('').includes('class="repository-pages"'))
  assert.match(pages.strings.join(''), />Aliases<\/button>\s*<\/div>$/u, 'Aliases alone')
  const tabs = (current, role) => adminNavigation(current, role).values[0].map(template => [template.values.at(-1), template.values[0] === 'page'])
  const admin = tabs('manage-repo-risk', 'admin')
  assert.deepEqual(admin[admin.findIndex(([label]) => label === 'Repositories') + 1], ['Risk', true], 'after Repositories, current on its page')
  assert.equal(admin.find(([label]) => label === 'Repositories')[1], false, 'Repositories no longer current there')
  assert.equal(customElements.get('managed-admin-repo-risk').view, 'manage-repo-risk')
  assert.equal(tabs('manage', 'manage').some(([label]) => label === 'Risk'), false, 'an admin\'s alone')
  page.session = { ...adminSession, role: 'manage' }
  assert.equal(templates(page.render()).some(template => template.strings.join('').includes('class="repository-pages"')), false, 'an admin\'s alone')
})

test('history rows show who acted by the name they chose over their avatar, their login in its tooltip, and a legacy login alone', () => {
  const page = createPage(customElements.get('managed-admin-history'))
  // Template text, with a `keyed` directive's template spelled out too.
  const text = value => Array.isArray(value) ? value.map(text).join('')
    : value?.strings ? value.strings.map((part, i) => part + text(value.values[i])).join('')
    : value?.['_$litDirective$'] ? text(value.values[1])
    : typeof value === 'symbol' ? '' : String(value ?? '')
  const row = entry => text(page._row({ id: 'h', kind: 'triage', action: 'updated triage', at: 1, ...entry }))
  const named = row({ actor: 'alice', actorId: 'u1', actorName: 'Alice Example' })
  assert.match(named, /<strong class="actor" data-tooltip=@alice on GitHub>Alice Example<\/strong>/u)
  assert.match(named, /class=avatar aria-hidden="true">\s*<span>A<\/span>\s*<img [^>]*src=\/api\/avatar\/u1/u, 'the user\'s avatar over their name\'s letter')
  assert.match(named, /data-tooltip=Alice Example updated triage/u)
  for (const actorName of [null, '  ']) {
    const unnamed = row({ actor: 'bob', actorId: 'u2', actorName })
    assert.match(unnamed, /<strong class="actor" data-tooltip=>bob<\/strong>/u, 'a login shown needs no tooltip telling it')
    assert.match(unnamed, /src=\/api\/avatar\/u2/u)
  }
  const legacy = row({ actor: 'old-login', actorId: null, actorName: null })
  assert.match(legacy, /<span>O<\/span><\/span>/u)
  assert.doesNotMatch(legacy, /api\/avatar/u, 'a legacy login names no user to show the avatar of')
  assert.match(row({ actor: null, actorId: null }), />Unknown user</u)
})

test('history type filter offers each kind by the chip its rows show, Access to admins alone', () => {
  const page = createPage(customElements.get('managed-admin-history'))
  const options = role => {
    page.session = { role }
    return [...templateText(page._kindFilter()).matchAll(/<option value="?(\w+)"?[^>]*>(.*?)<\/option>/gu)].map(([, value, label]) => [value, label])
  }
  const chip = kind => `<span class=kind ${kind}>${kind[0].toUpperCase()}${kind.slice(1)}</span>`
  assert.deepEqual(options('admin'), [['all', 'All activity'], ...['triage', 'review', 'visibility', 'upload', 'repository', 'access', 'delete'].map(kind => [kind, chip(kind)])])
  assert.deepEqual(options('manage').map(([value]) => value), ['all', 'triage', 'review', 'visibility', 'upload', 'repository', 'delete'])
  assert.match(templateText(page._row({ id: 'h', kind: 'upload', at: 1 })), new RegExp(`^<div class="row">${chip('upload')}`, 'u'), 'the rows\' chip')
  page._filter = 'upload'
  assert.match(templateText(page._kindFilter()), /<option value=upload \?selected=true>/u)
  assert.match(templateText(page._kindFilter()), /<selectedcontent><\/selectedcontent>/u, 'the picked one shows its chip')
})

test('a user\'s role is put back in its list however it was picked before, as a search hands the row to another user', () => {
  const page = createPage(customElements.get('managed-admin-users'))
  page._teams = []
  const options = templates(page._row({ id: 'a', login: 'anna', role: 'triage' })).filter(template => template.strings[0].startsWith('<option'))
  assert.deepEqual(options.map(option => [option.values[0], liveAt(option, '.selected')]), ROLES.map(role => [role, role === 'triage']))
})
