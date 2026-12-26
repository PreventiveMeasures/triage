// A managed server over HTTP, its bundles, reports and caches on disk, and
// requests to it as each of its users.
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { mkdtemp, rm } from 'node:fs/promises'
import { createServer, request } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { brotliDecompressSync } from 'node:zlib'
import { createBundleCache } from '../server-managed/bundle-cache.ts'
import { bundleIntegrity } from '../server-managed/bundle.ts'
import { openSqliteManagedDb } from '../server-managed/db.ts'
import { createDiskObjectStorage } from '../server-managed/object-storage-disk.ts'
import { repo, serverConfig } from './_managed-repository.js'
import { cookieOf, routesOf, signIn } from './_managed-server.js'
import { managedStores } from './_managed-storage.js'

// `roles` are its users' by name, `members` those in its team, which has the
// first of its two private repositories. Storage is encrypted with a `key`;
// `deps` adds to what the routes are given, of the stores and the database.
export async function bundleServer(t, { roles, members, key = null, deps = () => ({}) }) {
  const dir = await mkdtemp(join(tmpdir(), 'triage-bundles-'))
  const db = openSqliteManagedDb(':memory:', { storageEncryptionKey: key })
  if (key) await db.enableStorageEncryption()
  const stores = await managedStores(t, createDiskObjectStorage(dir), { db, key, disk: true })
  const cache = createBundleCache(stores.cacheStorage, db, stores.bundleStore)
  const pending = new Set()
  const track = work => { pending.add(work); work.finally(() => pending.delete(work)).catch(() => {}) }
  const server = createServer(routesOf(db, { config: { ...serverConfig, allowShare: true }, bundleStore: stores.bundleStore, reportStore: stores.reportStore,
    bundleCache: cache, track, ...deps(stores, db) }))
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(async () => {
    const stopped = once(server, 'close')
    server.close()
    // Those a streamed response left open would hold it until they expire.
    server.closeAllConnections()
    await stopped
    await Promise.allSettled([...pending])
    await db.close()
    await rm(dir, { recursive: true, force: true })
  })
  const users = {}
  for (const [i, [name, role]] of Object.entries(roles).entries()) users[name] = await signIn(db, name, { role, githubUserId: i + 1 })
  for (const repoId of [1, 2]) await db.selectRepo({ ...repo, repoId, fullName: `org/repo${repoId}`, private: true }, Date.now())
  const team = randomUUID()
  await db.createTeam(team, 'Team', Date.now())
  await db.setTeamRepo(team, 1, null)
  for (const name of members) await db.setTeamMember(team, users[name].userId, { dependencies: true, security: true })

  const port = server.address().port
  // What `who`, or no one, is answered; a `body` not bytes or text is sent as JSON.
  async function send(path, who = 'viewer', method = 'GET', body = undefined, headers = {}) {
    const user = users[who]
    const req = request({ hostname: '127.0.0.1', port, path, method, headers: { ...user ? { cookie: cookieOf(user), 'x-csrf-token': user.csrfToken } : {}, ...headers } })
    req.end(body === undefined || typeof body === 'string' || Buffer.isBuffer(body) ? body : JSON.stringify(body))
    const [res] = await once(req, 'response')
    const bytes = Buffer.concat(await res.toArray())
    const text = () => (res.headers['content-encoding'] === 'br' ? brotliDecompressSync(bytes) : bytes).toString()
    return { status: res.statusCode, headers: res.headers, bytes, text, json: () => JSON.parse(text()) }
  }
  // What the team's public link is answered.
  async function publicLink() {
    const { path } = (await send(`/api/teams/${team}/share`, 'admin', 'POST', {})).json()
    return (url, who = null) => send(url, who, 'GET', undefined, { 'x-deepview-share': path.split('.').at(-1) })
  }
  // A bundle of `bytes` as `owner` uploaded it: its row.
  async function keep(bytes, { kind = 'stasis', owner = 'admin', repoId = null, repoDirectory = '' } = {}) {
    const id = randomUUID()
    const dataKey = await stores.bundleStore.put(id, bytes, kind)
    await db.insertBundle({ id, integrity: bundleIntegrity(bytes), filename: kind === 'stasis' ? 'app.stasis.code.br' : 'app.map', kind, byteSize: bytes.length, dataKey,
      uploadedBy: users[owner].userId, uploadedByLogin: owner, repoId, repoDirectory }, Date.now())
    return db.getBundle(id)
  }
  // Once what goes on behind its answers is done.
  const settled = () => Promise.all([...pending])
  return { dir, db, stores, cache, users, team, send, publicLink, keep, settled, baseUrl: `http://127.0.0.1:${port}` }
}
