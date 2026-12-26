// npm registry fixtures for the managed npm tests: packages as npm packs
// them, and a registry serving them.
import { createHash } from 'node:crypto'
import { gzipSync } from 'node:zlib'

export const REGISTRY = 'https://registry.npmjs.org'

// What a lockfile says of a package the registry has: its tarball's address,
// and an integrity, here any text's.
export const tarballUrl = (name, version) => `${REGISTRY}/${name}/-/${name.split('/').at(-1)}-${version}.tgz`
export const sri = text => `sha512-${createHash('sha512').update(text).digest('base64')}`

// A ustar archive of `entries`, each `{ name, data, type, prefix }`, as npm pack writes one.
export function tar(entries) {
  const blocks = []
  for (const { name, data = '', type = '0', prefix = '', linkname = '', mode = '644' } of entries) {
    const body = Buffer.from(data)
    const header = Buffer.alloc(512)
    header.write(name, 0, 100)
    header.write(`${mode.padStart(7, '0')}\0`, 100)
    header.write(`${body.length.toString(8).padStart(11, '0')}\0`, 124)
    header.write('00000000000\0', 136)
    header.write(type, 156)
    header.write(linkname, 157, 100)
    header.write('ustar\0', 257)
    header.write('00', 263)
    header.write(prefix, 345, 155)
    header.write('        ', 148)
    let sum = 0
    for (const byte of header) sum += byte
    header.write(`${sum.toString(8).padStart(6, '0')}\0 `, 148)
    blocks.push(header, body, Buffer.alloc((512 - body.length % 512) % 512))
  }
  return Buffer.concat([...blocks, Buffer.alloc(1024)])
}

export function packageOf(name, version, files, extra = {}) {
  const tgz = gzipSync(tar(Object.entries(files).map(([path, data]) => ({ name: `package/${path}`, data }))))
  const doc = { name, version, description: `${name} for tests`, license: 'MIT', main: 'lib/index.js',
    repository: { type: 'git', url: 'git+https://github.com/org/repo.git', directory: 'packages/pkg' }, gitHead: 'a'.repeat(40),
    dependencies: { dep: '^1.0.0' }, scripts: { postinstall: 'node setup.js', test: 'node --test' }, _npmUser: { name: 'publisher-1', email: 'p@example.com' },
    dist: { tarball: tarballUrl(name, version), integrity: sri(tgz), shasum: createHash('sha1').update(tgz).digest('hex'), unpackedSize: 100, fileCount: 2 }, ...extra }
  return { doc, tgz }
}

// npm's advisories, as `npm audit` asks them, of whatever is asked; and
// OSV's batch query of versions, which upstream asks of npm packages anyone
// may read (bundle-advisories.ts), and OSV's answer of no records to it.
export const ADVISORIES = `${REGISTRY}/-/npm/v1/security/advisories/bulk`
export const OSV = 'https://api.osv.dev/v1/querybatch'
export const osvNone = (init = {}) => Response.json({ results: JSON.parse(init.body).queries.map(() => ({})) })

// The registry: public packages answer anyone; private ones only the token.
// A package's whole document lists the `versions` it has, those of them that
// are packages here in full, and its `time` adds to, or replaces, what the
// document says. Its advisories have none, nor OSV records.
export function registry(t, packages) {
  const calls = []
  // A private one is read with NPM_TOKEN, or with the token it names.
  const readBy = (auth, { private: secret }) => !secret || auth === `Bearer ${typeof secret === 'string' ? secret : process.env['NPM_TOKEN']}`
  t.mock.method(globalThis, 'fetch', (input, init = {}) => {
    const url = String(input)
    const headers = new Headers(init.headers)
    const auth = headers.get('authorization')
    calls.push({ url, auth })
    if (url === ADVISORIES) return Promise.resolve(Response.json({}))
    if (url === OSV) return Promise.resolve(osvNone(init))
    const readable = packages.filter(pkg => readBy(auth, pkg))
    for (const { doc, tgz, versions, time: times = {} } of readable) {
      if (url === `${REGISTRY}/${doc.name}/${encodeURIComponent(doc.version)}` || url === `${REGISTRY}/${doc.name}/latest`) return Promise.resolve(Response.json(doc))
      if (url === `${REGISTRY}/${doc.name}`) {
        const listed = versions ?? [doc.version]
        // The whole document has when each was published, the abbreviated one not.
        const time = headers.get('accept') === 'application/json'
          ? { time: { created: '2020-01-01T00:00:00.000Z', modified: '2026-01-01T00:00:00.000Z', ...Object.fromEntries(listed.map((v, i) => [v, `2025-0${i + 1}-01T00:00:00.000Z`])), ...times } } : {}
        return Promise.resolve(Response.json({ name: doc.name, 'dist-tags': { latest: doc.version, next: '9.9.9' }, versions: Object.fromEntries(listed.map(v => [v, v === doc.version ? doc : readable.find(pkg => pkg.doc.name === doc.name && pkg.doc.version === v)?.doc ?? {}])), ...time }))
      }
      if (url === doc.dist.tarball) return Promise.resolve(new Response(tgz))
    }
    return Promise.resolve(Response.json({ error: 'Not found' }, { status: 404 }))
  })
  return calls
}

// fetch, answered by `route(url, init)` where it answers, a Response as it
// is or anything else as JSON, else as it was. Returns the URLs asked for.
export function intercept(t, route) {
  const asked = [], rest = globalThis.fetch
  t.mock.method(globalThis, 'fetch', async (input, init = {}) => {
    asked.push(String(input))
    const answer = await route(String(input), init)
    if (answer == null) return rest(input, init)
    return answer instanceof Response ? answer : Response.json(answer)
  })
  return asked
}

// The environment's `name`, for a test: `value`, or unset where it is null.
export function withEnv(t, name, value) {
  const set = to => { if (to == null) delete process.env[name]; else process.env[name] = to }
  const previous = process.env[name]
  t.after(() => set(previous))
  set(value)
}

// A server npm token, for a test.
export const withToken = (t, token = 'server-token', name = 'NPM_TOKEN') => withEnv(t, name, token)
