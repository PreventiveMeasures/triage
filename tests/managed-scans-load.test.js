import assert from 'node:assert/strict'
import { mock, test } from 'node:test'
import './_polyfills.js'
import { templateText, templates } from './_lit.js'

// Scans' own bundle (ui/scan.js), failing to load as `failure` says.
let failure = null
mock.module('../ui/view/scan-load.js', { exports: { loadScanPage: () => Promise.reject(failure) } })
await import('../ui/client-managed.js')
const { ManagedAppState } = await import('../ui/managed/state.js')

test('Scans whose code an update of the app replaced offers Reload, one not reached Retry', async t => {
  t.mock.method(globalThis, 'fetch', () => Promise.resolve(Response.json({ repos: [], bundles: [] })))
  for (const [err, button] of [[Object.assign(new Error('The app was updated. Reload the page.'), { code: 'app-updated' }), 'Reload'], [new TypeError('Failed to fetch'), 'Retry']]) {
    failure = err
    const page = new (customElements.get('managed-admin-scans'))()
    page.appState = new ManagedAppState()
    await page._load()
    const shown = page.render()
    assert.ok(templateText(shown).includes(`Couldn’t load scan sources: ${err.message} `))
    assert.deepEqual(templates(shown).flatMap(({ strings }) => /^<button.*>(\w+)<\/button>$/su.exec(strings.join(''))?.[1] ?? []), [button])
  }
})
