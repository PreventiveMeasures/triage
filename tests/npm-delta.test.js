// The lines a version wanting reviews changes, beside its row
// (ui/view/npm-delta.js): read once the row nears the viewport, those asked
// within a frame asked together, fifty a request, two requests at once, each
// once a session; those a team's Dependencies are told with held, never
// asked; `+x −y` at their fewest, then as published, muted, where more;
// `, binary` where binary files changed too.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { setImmediate } from 'node:timers/promises'
import { mock, test } from 'node:test'
import './_polyfills.js'
import { templateText } from './_lit.js'

const state = { managedSession: { id: 's', role: 'triage' } }
// Each request's versions, and its lines to tell and its end, as the server would.
const asked = []
const pending = []
mock.module('../client/index.js', { exports: { state } })
mock.module('../ui/view/client-managed.js', { exports: {
  fetchNpmDeltas(versions, onLine) {
    asked.push(versions)
    return new Promise((resolve, reject) => { pending.push({ versions, tell: line => onLine(line), resolve, reject }) })
  },
} })
const near = new Map()
mock.module('../ui/view/lazy-render.js', { exports: { watchNearViewport(target, cb) { near.set(target, cb) }, unwatchNearViewport(target) { near.delete(target) } } })
const { npmDelta, reviewBase, seedNpmDeltas } = await import('../ui/view/npm-delta.js')
// Not connected: its watching asked of it alone, its updates none.
const Delta = class extends customElements.get('npm-delta') { requestUpdate() {} }
// A frame past, those asked within it asked for.
const frame = () => new Promise(resolve => { setTimeout(resolve, 5) })

test('a row\'s lines are read once it nears the viewport, those asked within a frame together, each once; told added and removed at their fewest, binary where binary files changed, and as published where more', async () => {
  const delta = Object.assign(new Delta(), { name: 'ms', version: '2.1.3', base: '2.1.2' })
  delta._watch()
  assert.equal(templateText(delta.render()), '', 'nothing till it nears the viewport')
  near.get(delta)(true)
  assert.match(templateText(delta.render()), /class="npm-delta is-loading"/u)
  npmDelta('a', '1.0.0', '(empty)')
  npmDelta('b', '1.0.0', '(empty)')
  assert.deepEqual(asked, [], 'none asked within the frame')
  await frame()
  assert.deepEqual(asked, [[['ms', '2.1.3', '2.1.2'], ['a', '1.0.0', '(empty)'], ['b', '1.0.0', '(empty)']]], 'those of the frame in one request')
  const [request] = pending
  request.tell({ name: 'ms', version: '2.1.3', otherVersion: '2.1.2', additions: 1234, deletions: 2, best: { additions: 30, deletions: 1 }, binary: true })
  const text = templateText(delta.render())
  assert.match(text, /data-tooltip=Lines it adds and removes, against 2\.1\.2 \.tooltipContent=<div class="compare-tip">[^]*?<\/div>><span class="is-added">\+30<\/span> <span class="is-deleted">−1<\/span><span class="npm-delta-binary">, binary<\/span>/u,
    'each as its line comes')
  assert.match(text, new RegExp(String.raw`<div class="compare-tip-head">Lines changed</div>\s*<div class="compare-tip-rows"><span class="compare-tip-label">Against</span><span>2\.1\.2</span>\s*` +
    String.raw`<span class="compare-tip-label">To review</span><span><span class="is-added">\+30</span> <span class="is-deleted">−1</span></span>\s*` +
    String.raw`<span class="compare-tip-label">Published</span><span><span class="is-added">\+1,234</span> <span class="is-deleted">−2</span></span></div>[^]*` +
    String.raw`<div class="compare-tip-note">Binary files changed too, which no line counts</div>`, 'u'), 'what it tells, formatted, its tooltip')
  assert.match(text, /<span class="npm-delta-published">\(<span class="is-added">\+1,234<\/span> <span class="is-deleted">−2<\/span>\)<\/span><\/span>$/u)
  npmDelta('ms', '2.1.3', '2.1.2')
  await frame()
  assert.equal(asked.length, 1, 'held, not asked again')

  request.tell({ name: 'a', version: '1.0.0', otherVersion: '(empty)', additions: 5, deletions: 0 })
  request.tell({ name: 'b', version: '1.0.0', otherVersion: '(empty)', message: 'Counting its lines took too long.' })
  request.resolve()
  await setImmediate()
  const whole = Object.assign(new Delta(), { name: 'a', version: '1.0.0', base: '(empty)' })
  whole._watch()
  near.get(whole)(true)
  assert.doesNotMatch(templateText(whole.render()), /npm-delta-published|To review/u, 'none as published where no more')
  assert.doesNotMatch(templateText(whole.render()), /binary/u, 'nor binary where none changed')
  assert.match(templateText(whole.render()), /the whole package/u)
  const failed = Object.assign(new Delta(), { name: 'b', version: '1.0.0', base: '(empty)' })
  failed._watch()
  near.get(failed)(true)
  assert.match(templateText(failed.render()), /class="npm-delta is-error" data-tooltip=Counting its lines took too long\. \.tooltipContent=<div class="compare-tip">\s*<div class="compare-tip-head">Lines not counted<\/div><div>Counting its lines took too long\.<\/div><\/div>>\?</u)
  failed._unwatch()
  assert.equal(near.has(failed), false)

  assert.deepEqual([reviewBase({ name: 'ms', version: '2.1.3', was: ['2.1.3', '2.1.2'] }), reviewBase({ name: 'ms', version: '1.0.0' })], [{ name: 'ms', version: '2.1.2' }, null],
    'against the version it was, else whole')
  assert.deepEqual(reviewBase({ name: 'ms', version: '2.1.3', patch: { hash: 'a' }, was: ['2.1.3', '2.1.2'] }), { name: 'ms', version: '2.1.3' }, 'a patched one against the version it patches')
  // Where the host's reviewed dependencies name them, the one they name, of its package or another; else none, whatever it was.
  const named = { reviewedBases: true }
  assert.deepEqual([reviewBase({ name: 'ms', version: '2.1.3', was: ['2.1.2'], base: { name: 'ms', version: '2.0.0' } }, named),
    reviewBase({ name: '@fork/ms', version: '3.0.0', base: { name: 'ms', version: '2.1.3' } }, named), reviewBase({ name: 'ms', version: '2.1.3', was: ['2.1.2'] }, named)],
  [{ name: 'ms', version: '2.0.0' }, { name: 'ms', version: '2.1.3' }, null])
})

test('fifty a request, two requests at once, the rest waiting their turn; one the server told none of, or that failed, failed; those told otherwise never asked', async () => {
  asked.length = 0
  pending.length = 0
  seedNpmDeltas([['told', '1.0.0', '(empty)', { additions: 7, deletions: 0 }], ['bad', '1.0.0', '(empty)', { additions: -1 }]])
  assert.deepEqual(npmDelta('told', '1.0.0', '(empty)'), { status: 'ready', until: Number.POSITIVE_INFINITY, additions: 7, deletions: 0, best: null, binary: false })
  for (let at = 0; at < 120; at++) npmDelta(`many-${at}`, '1.0.0', '(empty)')
  await frame()
  assert.deepEqual(asked.map(versions => versions.length), [50, 50], 'two of fifty, the third waiting')
  assert.ok(!asked.flat().some(([name]) => name === 'told'), 'one told with a team\'s never asked')
  pending[0].resolve()
  await setImmediate()
  assert.deepEqual(asked.map(versions => versions.length), [50, 50, 20], 'the next once one ends')
  assert.equal(npmDelta('many-0', '1.0.0', '(empty)').error, 'The server answered with none of it.')
  pending[1].reject(new Error('Too many packages are being counted. Try again shortly.'))
  await setImmediate()
  assert.equal(npmDelta('many-50', '1.0.0', '(empty)').error, 'Too many packages are being counted. Try again shortly.')
  // One told with a team's while it waits its turn asked no more.
  for (let at = 0; at < 101; at++) npmDelta(`more-${at}`, '1.0.0', '(empty)')
  await frame()
  seedNpmDeltas([['more-100', '1.0.0', '(empty)', { additions: 1, deletions: 1 }]])
  pending[2].resolve()
  await setImmediate()
  pending[3].resolve()
  await setImmediate()
  assert.deepEqual(asked.slice(3).map(versions => versions.length), [50, 50], 'the last of them, told meanwhile, not asked')
  // Those of another session asked again.
  state.managedSession = { id: 'other', role: 'triage' }
  assert.equal(npmDelta('told', '1.0.0', '(empty)').status, 'loading')
  state.managedSession = { id: 's', role: 'triage' }
})

test('those told patched, or against another package\'s version, held as their rows ask for them, none asked; one an older server tells so skipped', async () => {
  asked.length = 0
  const hash = 'a'.repeat(64), patch = { hash, repoId: 1, commit: 'f'.repeat(40), path: 'patches/p.patch' }
  seedNpmDeltas([['p', '2.0.0', '2.0.0', hash, 'p', { additions: 3, deletions: 1 }], ['forked', '2.0.0', '1.0.0', null, 'upstream', { additions: 4, deletions: 0 }]])
  assert.equal(npmDelta('p', '2.0.0', '2.0.0', patch).additions, 3, 'by its patch')
  assert.equal(npmDelta('forked', '2.0.0', '1.0.0', null, 'upstream').additions, 4, 'against the other package\'s version')
  assert.equal(npmDelta('p', '2.0.0', '2.0.0').status, 'loading', 'the same version unpatched not told so')
  await frame()
  assert.deepEqual(asked.flat().map(([name]) => name), ['p'], 'only that one asked')
  pending.at(-1).resolve()
  await setImmediate()
})

test('its element is a box wherever it is styled, as its viewport\'s observer sees nothing of one with none', () => {
  const sheet = '../ui/styles/repository-marks.css'
  const rule = /(?:^|\n)npm-delta \{([^}]*)\}/u.exec(readFileSync(new URL(sheet, import.meta.url), 'utf8'))?.[1] ?? ''
  assert.match(rule, /display: inline-block/u, sheet)
  assert.match(rule, /min-width: 1px/u, sheet)
  for (const root of ['../ui/view.css', '../ui/view/dialogs/repository-item-dialog.js']) {
    assert.match(readFileSync(new URL(root, import.meta.url), 'utf8'), /styles\/repository-marks\.css'/u, root)
  }
})

test('a delta read draws again its own rows alone, those near the viewport, each no longer watched for it once near', async () => {
  const drawn = []
  const Counted = class extends customElements.get('npm-delta') { requestUpdate() { drawn.push(this.name) } }
  const [one, other, far] = [['one', '1.0.0'], ['other', '1.0.0'], ['one', '1.0.0']].map(([name, version]) => Object.assign(new Counted(), { name, version, base: '(empty)' }))
  for (const element of [one, other, far]) element._watch()
  near.get(one)(true)
  near.get(other)(true)
  assert.equal(near.has(one), false, 'no longer watched once near')
  drawn.length = 0
  one.render()
  other.render()
  await frame()
  const request = pending.at(-1)
  assert.deepEqual(request.versions, [['one', '1.0.0', '(empty)'], ['other', '1.0.0', '(empty)']])
  request.tell({ name: 'one', version: '1.0.0', otherVersion: '(empty)', additions: 1, deletions: 0 })
  assert.deepEqual(drawn, ['one'], 'its own row, not another\'s, nor one not yet near')
  request.tell({ name: 'other', version: '1.0.0', otherVersion: '(empty)', additions: 2, deletions: 0 })
  request.resolve()
  await setImmediate()
  for (const element of [one, other, far]) element._unwatch()
})

test('a patched version\'s lines are asked with where its patch is, held apart from its own by its patch\'s hash', async () => {
  asked.length = 0
  pending.length = 0
  const patch = { hash: 'a'.repeat(64), repoId: 7, commit: 'b'.repeat(40), path: 'patches/pat.patch' }
  npmDelta('pat', '1.0.0', '1.0.0', patch)
  npmDelta('pat', '1.0.0', '1.0.0')
  await frame()
  assert.deepEqual(asked, [[['pat', '1.0.0', '1.0.0', patch], ['pat', '1.0.0', '1.0.0']]])
  pending[0].tell({ name: 'pat', version: '1.0.0', otherVersion: '1.0.0', patchHash: patch.hash, additions: 3, deletions: 1 })
  pending[0].tell({ name: 'pat', version: '1.0.0', otherVersion: '1.0.0', additions: 0, deletions: 0 })
  assert.deepEqual([npmDelta('pat', '1.0.0', '1.0.0', patch).additions, npmDelta('pat', '1.0.0', '1.0.0').additions], [3, 0])
  pending[0].resolve()
})

test('a version\'s lines against another package\'s version, as the host may name its base, are asked with its name, held apart from its own package\'s, its tooltip naming it', async () => {
  asked.length = 0
  pending.length = 0
  const patch = { hash: 'c'.repeat(64), repoId: 7, commit: 'b'.repeat(40), path: 'patches/@fork__ms.patch' }
  const forked = Object.assign(new Delta(), { name: '@fork/ms', version: '3.0.0', base: '2.1.3', baseName: 'ms' })
  forked._watch()
  near.get(forked)(true)
  forked.render()
  npmDelta('@fork/ms', '3.0.0', '2.1.3')
  npmDelta('@fork/ms', '3.0.0', '2.1.3', patch, 'ms')
  await frame()
  assert.deepEqual(asked, [[['@fork/ms', '3.0.0', '2.1.3', null, 'ms'], ['@fork/ms', '3.0.0', '2.1.3'], ['@fork/ms', '3.0.0', '2.1.3', patch, 'ms']]])
  pending[0].tell({ name: '@fork/ms', version: '3.0.0', otherVersion: '2.1.3', otherName: 'ms', additions: 7, deletions: 2 })
  pending[0].tell({ name: '@fork/ms', version: '3.0.0', otherVersion: '2.1.3', additions: 1, deletions: 1 })
  pending[0].tell({ name: '@fork/ms', version: '3.0.0', otherVersion: '2.1.3', otherName: 'ms', patchHash: patch.hash, additions: 9, deletions: 2 })
  assert.deepEqual([npmDelta('@fork/ms', '3.0.0', '2.1.3', null, 'ms').additions, npmDelta('@fork/ms', '3.0.0', '2.1.3').additions,
    npmDelta('@fork/ms', '3.0.0', '2.1.3', patch, 'ms').additions], [7, 1, 9])
  const text = templateText(forked.render())
  assert.match(text, /data-tooltip=Lines it adds and removes, against ms@2\.1\.3 /u)
  assert.match(text, /<span class="compare-tip-label">Against<\/span><span>ms@2\.1\.3<\/span>/u)
  pending[0].resolve()
  forked._unwatch()
})

test('a version of a name or a version the server takes none of is never asked, lest it refuse those asked with it, and told not counted', async () => {
  const from = asked.length
  const odd = [['-', '0.0.1', '(empty)'], ['odd', '1.0.0 beta', '(empty)'], ['odd', '1.0.0', '~1'], ['odd', '1.0.0', '1.0.0', null, '~odd']]
  assert.deepEqual(odd.map(args => npmDelta(...args).status), ['error', 'error', 'error', 'error'])
  assert.equal(npmDelta('beside-odd', '1.0.0', '(empty)').status, 'loading')
  await frame()
  assert.deepEqual(asked.slice(from), [[['beside-odd', '1.0.0', '(empty)']]])
  pending.at(-1).tell({ name: 'beside-odd', version: '1.0.0', otherVersion: '(empty)', additions: 5, deletions: 0 })
  pending.at(-1).resolve()
  await setImmediate()
  assert.equal(npmDelta('beside-odd', '1.0.0', '(empty)').additions, 5)
  const row = Object.assign(new Delta(), { name: '-', version: '0.0.1', base: '(empty)' })
  row._watch()
  near.get(row)(true)
  assert.match(templateText(row.render()), /is-error"[^]*?>\?<\/span>$/u)
})

test('a row with a tooltip of its own tells its lines there, its element none of its own: counting, then each count as read, drawn again as it is read; why where not counted', async () => {
  asked.length = 0
  pending.length = 0
  const drawn = []
  const Tip = class extends customElements.get('npm-delta-tip') { requestUpdate() { drawn.push(this.of?.name) } }
  const tip = Object.assign(new Tip(), { of: { name: 'row', version: '2.0.0', base: '1.0.0', patch: null } })
  const row = Object.assign(new Delta(), { name: 'row', version: '2.0.0', base: '1.0.0', tipless: true })
  row._watch()
  near.get(row)(true)
  assert.match(templateText(tip.render()), /<div class="compare-tip-head">Lines changed<\/div>\s*<div class="compare-tip-rows"><span class="compare-tip-label">Against<\/span><span>1\.0\.0<\/span>[^]*<div class="compare-tip-note">Counting…<\/div>/u,
    'counting, asked as its row asks')
  assert.doesNotMatch(templateText(tip.render()), /Published/u)
  tip.connectedCallback()
  await frame()
  assert.deepEqual(asked, [[['row', '2.0.0', '1.0.0']]], 'asked once, for both')
  drawn.length = 0
  pending[0].tell({ name: 'other', version: '1.0.0', otherVersion: '(empty)', additions: 1, deletions: 0 })
  pending[0].tell({ name: 'row', version: '2.0.0', otherVersion: '1.0.0', additions: 1234, deletions: 2, best: { additions: 30, deletions: 1 }, binary: true })
  assert.deepEqual(drawn, ['row'], 'drawn again as its own is read alone')
  const told = []
  tip.dispatchEvent = event => told.push([event.type, event.bubbles])
  tip.updated()
  assert.deepEqual(told, [['tooltip-content-change', true]], 'which tells its tooltip to place itself again')
  const text = templateText(tip.render())
  assert.match(text, new RegExp(String.raw`<span class="compare-tip-label">Against</span><span>1\.0\.0</span>\s*` +
    String.raw`<span class="compare-tip-label">To review</span><span><span class="is-added">\+30</span> <span class="is-deleted">−1</span></span>\s*` +
    String.raw`<span class="compare-tip-label">Published</span><span><span class="is-added">\+1,234</span> <span class="is-deleted">−2</span></span></div>`, 'u'))
  assert.match(text, /<div class="compare-tip-note">Binary files changed too, which no line counts<\/div>/u)
  assert.doesNotMatch(text, /Counting…|To review:/u, 'nor what To review counts told')
  const shown = templateText(row.render())
  // `nothing` an attribute's value, it has none.
  assert.match(shown, /^<span class="npm-delta" data-tooltip= \.tooltipContent=><span class="is-added">\+30<\/span> <span class="is-deleted">−1<\/span><span class="npm-delta-binary">, binary<\/span> <span class="npm-delta-published">/u,
    'its element with no tooltip of its own')
  tip.disconnectedCallback()
  pending[0].tell({ name: 'row', version: '2.0.0', otherVersion: '1.0.0', additions: 1, deletions: 1 })
  assert.deepEqual(drawn, ['row'], 'none once gone')
  pending[0].resolve()
  await setImmediate()

  const failed = Object.assign(new Tip(), { of: { name: 'row-bad', version: '1.0.0' } })
  const failedRow = Object.assign(new Delta(), { name: 'row-bad', version: '1.0.0', tipless: true })
  failedRow._watch()
  near.get(failedRow)(true)
  failedRow.render()
  await frame()
  pending.at(-1).tell({ name: 'row-bad', version: '1.0.0', otherVersion: '(empty)', message: 'Counting its lines took too long.' })
  assert.equal(templateText(failed.render()), '<div class="compare-tip-head">Lines not counted</div><div>Counting its lines took too long.</div>')
  assert.equal(templateText(failedRow.render()), '<span class="npm-delta is-error" data-tooltip= .tooltipContent=>?</span>', 'its row telling why')
  pending.at(-1).resolve()
  row._unwatch()
  failedRow._unwatch()
})
