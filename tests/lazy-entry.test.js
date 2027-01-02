import assert from 'node:assert/strict'
import { registerHooks } from 'node:module'
import { beforeEach, mock, test } from 'node:test'
import { html } from 'lit'
import { templateText, templates } from './_lit.js'

// The browser loads a build's lazy entries beside view.js by a runtime path:
// route those imports to a stand-in, or to a failure, and record them.
let failing = true
const asked = []
const entryUrl = new URL('../ui/view/lazy-entry.js', import.meta.url).href
registerHooks({ resolve(specifier, context, nextResolve) {
  if (context.parentURL !== entryUrl || !/^\.\/(?:chunk-)?part\b/u.test(specifier)) return nextResolve(specifier, context)
  asked.push(specifier)
  if (failing) throw new TypeError('Failed to fetch dynamically imported module')
  return { shortCircuit: true, url: 'data:text/javascript,export const part = 1' }
} })
const toasts = []
mock.module('../ui/view/toast.js', { exports: { showToast(message, options) { toasts.push([message, options]) } } })
mock.module('../ui/view/render.js', { exports: { render() {} } })
const { isAppUpdated, lazyEntry, nameLazyFiles, proxied } = await import('../ui/view/lazy-entry.js')
const { lazyTemplate } = await import('../ui/view/lazy-template.js')

// What the server answers of a file asked about alone, and the pages reloaded.
let answer = null, reloads = 0
const probes = []
globalThis.fetch = (url, options) => { probes.push([new URL(url).pathname.split('/').at(-1), options.method]); return answer() }
globalThis.location = { reload() { reloads++ } }
const status = code => () => Promise.resolve({ status: code })
const offline = () => Promise.reject(new TypeError('Failed to fetch'))

beforeEach(() => {
  failing = true; reloads = 0
  asked.length = 0; toasts.length = 0; probes.length = 0
  nameLazyFiles({ './part.js': './chunk-part-1.js' })
})

test('an entry is asked for by its name in this build', async () => {
  failing = false
  assert.equal((await lazyEntry('./part.js').load()).part, 1)
  assert.deepEqual(asked, ['./chunk-part-1.js'])
  assert.deepEqual(probes, [])
})

test('one the server no longer has fails for good, a toast offering a reload each time it is wanted', async () => {
  answer = status(404)
  const entry = lazyEntry('./part.js')
  for (const wanted of [1, 2]) {
    await assert.rejects(entry.load(), err => isAppUpdated(err) && err.message === 'The app was updated. Reload the page.')
    assert.equal(toasts.length, wanted)
  }
  assert.deepEqual(asked, ['./chunk-part-1.js'], 'nothing but a reload gets it')
  assert.deepEqual(probes, [['chunk-part-1.js', 'HEAD']])
  const [message, { action }] = toasts[0]
  assert.equal(message, 'The app was updated.')
  assert.equal(action.label, 'Reload')
  action.run()
  assert.equal(reloads, 1)
})

test('one not had for want of an answer, or on another error, is asked for again', async () => {
  const entry = lazyEntry('./part.js')
  for (const answered of [offline, status(503), status(200)]) {
    answer = answered
    await assert.rejects(entry.load(), err => !isAppUpdated(err) && /Failed to fetch dynamically/u.test(err.message))
  }
  failing = false
  await entry.load()
  assert.deepEqual(asked, ['./chunk-part-1.js', './chunk-part-1.js?retry=1', './chunk-part-1.js?retry=2', './chunk-part-1.js?retry=3'])
  assert.deepEqual(toasts, [])
})

test('a view of an updated app offers Reload in its place, where one not reached offers Retry', async () => {
  for (const [answered, said, button] of [[status(404), /The app was updated\./u, 'Reload'], [offline, /Couldn’t load: Failed to fetch dynamically imported module/u, 'Retry']]) {
    answer = answered
    const shown = lazyTemplate('./part.js')
    const draw = () => shown(() => html`<p>part</p>`)
    assert.match(templateText(draw()), /Loading…/u)
    await assert.rejects(shown.load())
    const failed = draw()
    assert.match(templateText(failed), said)
    assert.match(templates(failed).find(({ strings }) => strings.join('').includes('<button')).strings.at(-1), new RegExp(`>${button}</button>`, 'u'))
    assert.doesNotMatch(templateText(failed), button === 'Reload' ? /Retry/u : /Reload/u)
    failed.values.at(-1)()
  }
  assert.equal(reloads, 1)
  assert.deepEqual(toasts, [], 'said in its place alone')
})

test('each name read from `proxied` calls with that name and its arguments, and answers what the call does', () => {
  const { first, second } = proxied((name, args) => [name, args])
  assert.deepEqual(first(1, 2), ['first', [1, 2]])
  assert.deepEqual(second(), ['second', []])
})
