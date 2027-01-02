// Servers in a process of their own, on storage of their own.

import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { join } from 'node:path'

// The environment of a server of any mode on SQLite, with everything it stores in `dir`; `values` go over it.
export function serverEnv(dir, values) {
  return {
    ...process.env, VERCEL: '', HOST: '127.0.0.1', PORT: '0', DATABASE_URL: '', E2E_DATABASE_URL: '', MANAGED_DATABASE_URL: '',
    CONFIG_PATH: join(dir, 'config.json'), DB_PATH: join(dir, 'e2e.db'),
    MANAGED_DB_PATH: join(dir, 'managed.db'), OBJSTORE_DIR: join(dir, 'objstore'),
    GITHUB_CLIENT_ID: 'test-client', GITHUB_CLIENT_SECRET: 'test-secret',
    OAUTH_CALLBACK_URL: 'https://example.test/api/oauth/github/callback', SESSION_COOKIE_NAME: 'test-session',
    ...values,
  }
}

// spawnSync's result, without blocking the file's other tests.
export function run(args, { env, timeout = 30000, killSignal = 'SIGTERM' } = {}) {
  return new Promise(resolve => {
    const proc = spawn(process.execPath, args, { env, stdio: ['ignore', 'pipe', 'pipe'] })
    let error, stderr = '', stdout = ''
    proc.stdout.setEncoding('utf8').on('data', data => { stdout += data })
    proc.stderr.setEncoding('utf8').on('data', data => { stderr += data })
    const timer = setTimeout(() => { error = new Error(`Timed out after ${timeout}ms`); proc.kill(killSignal) }, timeout)
    proc.once('error', failure => { error = failure })
    proc.once('close', status => { clearTimeout(timer); resolve({ status, stdout, stderr, error }) })
  })
}

// Runs a module's text, which may mock others: it must get to its end, where it prints `printed`, and exit by itself.
export async function runModule(text, { env, printed, timeout }) {
  const proc = await run(['--experimental-test-module-mocks', '--input-type=module', '--eval', text], { env, timeout, killSignal: 'SIGKILL' })
  assert.equal(proc.status, 0, proc.error?.message || proc.stderr)
  assert.match(proc.stdout, printed)
}
