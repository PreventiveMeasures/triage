import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { tmpdir, totalmem } from 'node:os'
import { join } from 'node:path'
import { mock, test } from 'node:test'
import { bundleBuildDiagnostic } from '../server-managed/bundle-build-diagnostics.js'

// oxlint-disable-next-line unicorn/prefer-event-target
class Worker extends EventEmitter {
  static start
  static env
  static data
  static resourceLimits
  constructor(url, options) {
    super()
    assert.ok(url.href.endsWith('/bundle-build-worker.js'))
    Worker.env = options.env
    Worker.data = options.workerData
    Worker.resourceLimits = options.resourceLimits
    assert.deepEqual(options.execArgv, [])
    Worker.start(this)
  }
  terminate() { this.emit('exit', 1); return Promise.resolve(1) }
}
mock.module('node:worker_threads', { namedExports: { Worker } })
const { BundleBuildError, buildHeapLimitMib, buildRepositoryBundle, buildRepositoryLockfile, parseBundleBuild, workerEnv } = await import('../server-managed/bundle-build.ts')
const token = 'private-test-credential'
const input = parseBundleBuild({ repoId: 12, commit: 'a'.repeat(40), entries: ['src/index.js'], conditions: { preset: 'node', conditions: ['node'] } })
const request = { input, github: 'org/repo', token, maxBytes: 1_000_000, scopes: [null] }

function capture(t) {
  const records = []
  for (const method of ['info', 'error']) {
    t.mock.method(console, method, (prefix, json) => {
      assert.equal(prefix, 'managed-bundle-build:')
      records.push({ ...JSON.parse(json), level: method })
    })
  }
  return records
}

test('the worker env holds the npm tokens upstream reads and VERCEL_ENV alone, each when set', async t => {
  const names = ['NPM_TOKEN', 'PREVENTIVE_MEASURES_NPM_TOKEN', 'STASIS_NPM_TOKEN', 'ACME_CORP_NPM_TOKEN', 'NPM_TOKEN_ACME_CORP', 'EMPTY_NPM_TOKEN', 'NPM_TOKEN_EMPTY',
    'acme_npm_token', 'npm_token_acme', 'MY_NPM_TOKENS', 'NPM_TOKENS', 'A_NPM_TOKEN_B', 'NPM_TOKEN_', 'GITHUB_TOKEN', 'TRIAGE_TEST_SECRET', 'VERCEL_ENV']
  const before = Object.fromEntries(names.map(name => [name, process.env[name]]))
  const set = (name, value) => { if (value === undefined) delete process.env[name]; else process.env[name] = value }
  t.after(() => { for (const name of names) set(name, before[name]) })
  for (const name of names) set(name, undefined)
  const build = async () => {
    Worker.start = worker => queueMicrotask(() => worker.emit('message', { bytes: new Uint8Array(), directory: '', filename: 'bundle.br' }))
    await buildRepositoryBundle('user', request, new AbortController().signal)
    return Worker.env
  }
  assert.deepEqual(await build(), {}, 'none set, none passed')
  // A scope's own (@acme-corp/x's), the two any scope's, NPM_TOKEN, and an
  // NPM_TOKEN_* a later upstream may read; not one empty, nor another name of
  // the token's, nor another credential.
  const tokens = { NPM_TOKEN: 'npm_plain', PREVENTIVE_MEASURES_NPM_TOKEN: 'npm_preventive', STASIS_NPM_TOKEN: 'npm_stasis', ACME_CORP_NPM_TOKEN: 'npm_acme',
    NPM_TOKEN_ACME_CORP: 'npm_acme_later' }
  for (const [name, value] of Object.entries({ ...tokens, EMPTY_NPM_TOKEN: '', NPM_TOKEN_EMPTY: '', acme_npm_token: 'npm_lower', npm_token_acme: 'npm_lower',
    MY_NPM_TOKENS: 'npm_many', NPM_TOKENS: 'npm_many', A_NPM_TOKEN_B: 'npm_both', NPM_TOKEN_: 'npm_bare', GITHUB_TOKEN: 'ghp_secret',
    TRIAGE_TEST_SECRET: 'not for the worker' })) set(name, value)
  assert.deepEqual(await build(), tokens)
  assert.deepEqual(workerEnv({ ...tokens, PATH: '/bin' }), tokens, 'of the env given')
  // Stasis takes VERCEL_ENV as set even when empty, so an empty one passes.
  for (const vercel of ['production', '']) {
    set('VERCEL_ENV', vercel)
    assert.deepEqual(await build(), { ...tokens, VERCEL_ENV: vercel })
  }
})

test('progress messages do not settle a build; success and termination log one outcome', async t => {
  const logs = capture(t)
  const bytes = new Uint8Array([1, 2, 3])
  Worker.start = worker => queueMicrotask(() => {
    worker.emit('message', { type: 'progress', stage: 'build' })
    worker.emit('message', { type: 'progress', stage: 'compress' })
    worker.emit('message', { bytes, directory: 'src', filename: 'bundle.br' })
  })
  assert.deepEqual(await buildRepositoryBundle('user', request, new AbortController().signal),
    { bytes: Buffer.from(bytes), directory: 'src', filename: 'bundle.br' })
  assert.deepEqual(logs.map(log => log.event), ['started', 'progress', 'progress', 'completed'])
  assert.equal(logs.at(-1).stage, 'compress')
  assert.equal(logs.at(-1).byteSize, 3)
  assert.equal(new Set(logs.map(log => log.buildId)).size, 1)
  assert.ok(logs.every(log => log.repoId === 12 && log.entryCount === 1 && log.elapsedMs >= 0))
  assert.ok(!JSON.stringify(logs).includes(token))
})

test('a lockfile’s build asks the worker for one in place of a bundle, and answers the dependencies it tells, logged as one', async t => {
  const logs = capture(t)
  const dependencies = [{ name: 'ms', version: '2.1.3', integrity: 'sha512-x' }, { name: 'tool', version: '1.0.0' }]
  Worker.start = worker => queueMicrotask(() => {
    worker.emit('message', { type: 'progress', stage: 'lockfile' })
    worker.emit('message', { dependencies })
  })
  const asked = { input: { repoId: 12, commit: 'a'.repeat(40), config: 'app/stasis.config.json' }, github: 'org/repo', token, cacheDir: null }
  const leases = { claimBundleBuildLease: () => Promise.resolve(true), releaseBundleBuildLease: () => Promise.resolve() }
  assert.deepEqual(await buildRepositoryLockfile(leases, asked, new AbortController().signal), dependencies)
  assert.deepEqual(Worker.data, { ...asked, instanceDir: join(tmpdir(), 'triage-stasis-cache'), lockfileOnly: true, type: 'managed-bundle-build' })
  assert.deepEqual(logs.map(log => log.event), ['started', 'progress', 'completed'])
  assert.deepEqual([logs.at(-1).stage, logs.at(-1).dependencies, logs.at(-1).config, logs.at(-1).lockfileOnly], ['lockfile', 2, 'app/stasis.config.json', true])
  assert.ok(!JSON.stringify(logs).includes(token))
  Worker.start = worker => queueMicrotask(() => worker.emit('message', { error: 'config-invalid', status: 422, diagnostic: { message: 'stasis.config.json is not valid JSON' } }))
  await assert.rejects(buildRepositoryLockfile(leases, asked, new AbortController().signal), { code: 'config-invalid', status: 422 })
  await assert.rejects(buildRepositoryLockfile({ ...leases, claimBundleBuildLease: () => Promise.resolve(false) }, asked, new AbortController().signal), { code: 'build-busy' },
    'the deployment\'s builds busy')
})

test('worker construction, runtime errors, and premature exits log the actual failure once', async t => {
  const error = Object.assign(new Error(`cannot load worker ${token}`, { cause: new Error('root cause') }), { code: 'MODULE_NOT_FOUND' })
  for (const kind of ['constructor', 'error', 'exit', 'reported']) { await t.test(kind, async st => {
    const logs = capture(st)
    Worker.start = worker => {
      if (kind === 'constructor') throw error
      queueMicrotask(() => {
        if (kind === 'error') { worker.emit('error', error); worker.emit('exit', 1) }
        if (kind === 'exit') worker.emit('exit', 17)
        if (kind === 'reported') {
          worker.emit('message', { type: 'progress', stage: 'build' })
          worker.emit('message', { error: 'build-failed', status: 422, diagnostic: bundleBuildDiagnostic(error, token) })
        }
      })
    }
    // Reusing the same user also verifies cleanup after every failure path.
    await assert.rejects(buildRepositoryBundle('user', request, new AbortController().signal),
      kind === 'constructor' ? error : { code: 'build-failed', status: 422 })
    const failures = logs.filter(log => log.event === 'failed')
    assert.equal(failures.length, 1)
    const failure = failures[0]
    assert.equal(failure.level, 'error')
    assert.equal(failure.stage, kind === 'reported' ? 'build' : 'worker-start')
    if (kind === 'exit') assert.equal(failure.exitCode, 17)
    else {
      assert.equal(failure.diagnostic.code, 'MODULE_NOT_FOUND')
      assert.match(failure.diagnostic.stack, /cannot load worker \[redacted\]/u)
      assert.equal(failure.diagnostic.cause.message, 'root cause')
    }
    assert.ok(!JSON.stringify(logs).includes(token))
  }) }
})

test('lease timeouts retain their reason and cancellations avoid spurious exit errors', async t => {
  for (const timeout of [false, true]) { await t.test(String(timeout), async st => {
    const controller = new AbortController(), logs = capture(st)
    Worker.start = () => queueMicrotask(() => controller.abort(timeout ? new BundleBuildError(504, 'build-timeout') : undefined))
    await assert.rejects(buildRepositoryBundle('user', request, controller.signal),
      { code: timeout ? 'build-timeout' : 'build-cancelled', status: timeout ? 504 : 499 })
    assert.deepEqual(logs.map(log => log.event), ['started', timeout ? 'failed' : 'cancelled'])
  }) }
})

test('diagnostics redact credentials, omit upstream response bodies, and bound causes', () => {
  const error = Object.assign(new Error('GET https://api.github.com/repos/org/repo 404: private response body'),
    { name: 'HttpError', status: 404, headers: { authorization: token }, request: { token }, response: 'secret body' })
  const diagnostic = bundleBuildDiagnostic(error, token)
  assert.equal(diagnostic.status, 404)
  assert.equal(diagnostic.message, 'GET https://api.github.com/repos/org/repo 404')
  assert.ok(!JSON.stringify(diagnostic).includes('body'))
  assert.ok(!JSON.stringify(diagnostic).includes(token))
  const nested = new Error(`${token} ghp_someToken https://user:password@example.test/?token=secret`, { cause: new Error('nested') })
  nested.cause.cause = nested
  const text = JSON.stringify(bundleBuildDiagnostic(nested, token))
  for (const secret of [token, 'ghp_someToken', 'password', 'secret']) assert.ok(!text.includes(secret))
  assert.equal(bundleBuildDiagnostic('thrown string', null).message, 'thrown string')
  assert.ok(bundleBuildDiagnostic(new Error('x'.repeat(20_000)), null).stack.length <= 8192)
})

test('a build’s heap is the memory the process may use, less what the server and the worker keep beyond it', () => {
  const mib = 1024 ** 2
  assert.equal(buildHeapLimitMib(4096 * mib), 3584, 'a 4 GiB container')
  assert.equal(buildHeapLimitMib(16 * 1024 * mib), 16 * 1024 - 512)
  assert.equal(buildHeapLimitMib(2048 * mib), 1536)
  assert.equal(buildHeapLimitMib(768 * mib), 512, 'never less than the 512 MiB a build always had')
  assert.equal(buildHeapLimitMib(), buildHeapLimitMib(Math.min(process.constrainedMemory() || Infinity, totalmem())), 'of this process’s memory')
})

test('a worker is given that heap, and one running out of it is told so, its limit logged', async t => {
  const logs = capture(t)
  Worker.start = worker => queueMicrotask(() => {
    worker.emit('error', Object.assign(new Error('Worker terminated due to reaching memory limit: JS heap out of memory'), { code: 'ERR_WORKER_OUT_OF_MEMORY' }))
    worker.emit('exit', 1)
  })
  await assert.rejects(buildRepositoryBundle('user', request, new AbortController().signal), { code: 'build-memory', status: 413 })
  assert.deepEqual(Worker.resourceLimits, { maxOldGenerationSizeMb: buildHeapLimitMib() })
  const failures = logs.filter(log => log.event === 'failed')
  assert.deepEqual(failures.map(log => [log.code, log.heapLimitMib, log.diagnostic.code]), [['build-memory', buildHeapLimitMib(), 'ERR_WORKER_OUT_OF_MEMORY']])
})

test('one build at a time in a process, each user’s alike', async () => {
  let finish
  Worker.start = worker => { finish = () => worker.emit('message', { bytes: new Uint8Array(), directory: '', filename: 'bundle.br' }) }
  const running = buildRepositoryBundle('one', request, new AbortController().signal)
  await assert.rejects(buildRepositoryBundle('other', request, new AbortController().signal), { code: 'build-busy', status: 429 })
  finish()
  await running
  Worker.start = worker => queueMicrotask(() => worker.emit('message', { bytes: new Uint8Array(), directory: '', filename: 'bundle.br' }))
  await buildRepositoryBundle('other', request, new AbortController().signal)
})

test('the worker’s memory and notes are the log’s alone, beside how this Node was built', async t => {
  const logs = capture(t)
  const memory = { rssMib: 900, heapUsedMib: 700, heapTotalMib: 750, externalMib: 20, arrayBuffersMib: 300 }
  const bytes = new Uint8Array([1])
  Worker.start = worker => queueMicrotask(() => {
    worker.emit('message', { type: 'note', event: 'project', details: { project: 'app', configured: true } })
    worker.emit('message', { type: 'progress', stage: 'build', memory })
    worker.emit('message', { type: 'note', event: 'download', details: { tree: 'repo', bytes: 1234 } })
    worker.emit('message', { type: 'memory', memory: { ...memory, heapUsedMib: 2900 } })
    worker.emit('message', { bytes, directory: 'app', filename: 'bundle.br' })
  })
  assert.deepEqual(await buildRepositoryBundle('user', request, new AbortController().signal), { bytes: Buffer.from(bytes), directory: 'app', filename: 'bundle.br' },
    'the bundle alone, nothing of the worker’s memory')
  assert.deepEqual(logs.map(log => log.event), ['started', 'project', 'progress', 'download', 'memory', 'completed'])
  assert.deepEqual(logs.find(log => log.event === 'project').project, 'app')
  assert.deepEqual(logs.find(log => log.event === 'download').bytes, 1234)
  assert.deepEqual(logs.find(log => log.event === 'progress').memory, memory)
  assert.equal(logs.find(log => log.event === 'memory').memory.heapUsedMib, 2900)
  const [started] = logs
  assert.equal(started.v8, process.versions.v8)
  assert.equal(started.pointerCompression, process.config.variables.v8_enable_pointer_compression)
  assert.equal(started.memoryMib, Math.round(Math.min(process.constrainedMemory() || Infinity, totalmem()) / 1024 ** 2))

  Worker.start = worker => queueMicrotask(() => worker.emit('message', { error: 'build-failed', status: 422, diagnostic: { message: 'x' }, memory }))
  const failure = await buildRepositoryBundle('user', request, new AbortController().signal).then(() => null, error => error)
  assert.deepEqual({ ...failure, message: failure.message }, { status: 422, code: 'build-failed', message: 'build-failed' }, 'the error’s code alone')
  assert.deepEqual(logs.filter(log => log.event === 'failed').map(log => log.memory), [memory])
})
