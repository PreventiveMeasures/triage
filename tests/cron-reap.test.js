// The gates of the Vercel Cron endpoint for the reaper (api/reap.ts), its storage and the sweep itself mocked: without the
// CRON_SECRET bearer it refuses, and without a backend configured it answers 500 rather than throw.
import assert from 'node:assert/strict'
import { mock, test } from 'node:test'
import { env } from 'node:process'

const KEYS = ['CRON_SECRET', 'DATABASE_URL', 'E2E_DATABASE_URL', 'MANAGED_DATABASE_URL', 'BLOB_READ_WRITE_TOKEN']
const opened = []
mock.module('../server-e2e/objstore/store-neon.ts', { namedExports: {
  openNeonObjstore: url => { opened.push(url); return Promise.resolve({}) },
} })
mock.module('../server-e2e/objstore/blob-vercel.ts', { namedExports: { openVercelBlobBackend: () => Promise.resolve({}) } })
mock.module('../server-e2e/objstore/reaper.ts', { namedExports: { reapOrphans: () => Promise.resolve() } })

// `run` with just `values` of KEYS set.
async function withEnv(values, run) {
  const saved = KEYS.map(k => [k, env[k]])
  for (const k of KEYS) delete env[k]
  Object.assign(env, values)
  try { return await run() } finally {
    for (const [k, v] of saved) { if (v === undefined) delete env[k]; else env[k] = v }
  }
}

let importN = 0
// The endpoint as deployed with `values`: called with an Authorization header, it gives what it answered.
async function endpoint(values) {
  const { default: handler } = await withEnv(values, () => import(`../api/reap.ts?case=${++importN}`))
  return async authorization => {
    const res = {
      statusCode: null, body: null,
      writeHead(code) { this.statusCode = code; return this },
      end(body) { this.body = body },
    }
    await withEnv(values, () => handler({ method: 'GET', headers: authorization == null ? {} : { authorization } }, res))
    return res
  }
}

test('cron reap: 401 (fail closed) when CRON_SECRET is unset — even with a bearer', async () => {
  const call = await endpoint({})
  assert.equal((await call('Bearer anything')).statusCode, 401)
})

test('cron reap: 401 when the bearer does not match CRON_SECRET', async () => {
  const call = await endpoint({ CRON_SECRET: 'topsecret' })
  assert.equal((await call()).statusCode, 401, 'missing header')
  assert.equal((await call('Bearer wrong')).statusCode, 401, 'wrong token')
  assert.equal((await call('topsecret')).statusCode, 401, 'missing "Bearer " prefix')
})

test('cron reap: 500 reap-failed when authed but Neon/Blob env is absent', async () => {
  const call = await endpoint({ CRON_SECRET: 'topsecret' })
  const res = await call('Bearer topsecret')
  assert.equal(res.statusCode, 500)
  assert.equal(JSON.parse(res.body).error, 'reap-failed')
})

test('cron reap selects the shared or e2e-specific URL, never the managed URL', async () => {
  for (const urls of [{ DATABASE_URL: 'postgres://shared' }, { E2E_DATABASE_URL: 'postgres://e2e', MANAGED_DATABASE_URL: 'postgres://managed' }]) {
    const call = await endpoint({ CRON_SECRET: 'secret', BLOB_READ_WRITE_TOKEN: 'blob', ...urls })
    assert.equal((await call('Bearer secret')).statusCode, 200)
    assert.equal(opened.at(-1), urls.DATABASE_URL ?? urls.E2E_DATABASE_URL)
  }
  const call = await endpoint({ CRON_SECRET: 'secret', BLOB_READ_WRITE_TOKEN: 'blob', MANAGED_DATABASE_URL: 'postgres://managed' })
  const before = opened.length
  assert.equal((await call('Bearer secret')).statusCode, 500)
  assert.equal(opened.length, before)
})

test('cron reap rejects global/dedicated URL conflicts without touching storage', async () => {
  const before = opened.length
  for (const key of ['E2E_DATABASE_URL', 'MANAGED_DATABASE_URL']) {
    const call = await endpoint({ CRON_SECRET: 'secret', BLOB_READ_WRITE_TOKEN: 'blob', DATABASE_URL: 'postgres://shared', [key]: 'postgres://dedicated' })
    assert.equal((await call('Bearer wrong')).statusCode, 401)
    const response = await call('Bearer secret')
    assert.equal(response.statusCode, 500)
    assert.equal(JSON.parse(response.body).error, 'reap-failed')
  }
  assert.equal(opened.length, before)
})
