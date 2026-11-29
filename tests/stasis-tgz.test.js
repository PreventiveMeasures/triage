import assert from 'node:assert/strict'
import { test } from 'node:test'
import { gunzipSync, gzipSync } from 'node:zlib'
import { pack, unpack } from '@preventive/archive/tar.js'
import { isGzip, isStasisBundleName, isStasisTgzName } from '../common/stasis-files.js'
import { parseStasisTgz, readStasisTgz } from '../common/stasis-tgz.js'
import { sampleBundle, stasisRead, stasisTgz } from './_stasis-tgz.js'

test('a stasis bundle is named stasis.code.br or stasis.tgz, alone or after a name and a dot', () => {
  for (const name of ['stasis.code.br', 'app.stasis.code.br', 'stasis.tgz', 'org-repo.app.aaaaaaa.stasis.tgz']) assert.equal(isStasisBundleName(name), true, name)
  for (const name of ['app.br', 'app.tgz', 'appstasis.tgz', 'stasis.tgz.bak', 'app.stasis.lock.json', 'app.stasis.tar.gz']) assert.equal(isStasisBundleName(name), false, name)
})

test('a .stasis.tgz is told by its name, as Stasis tells one, a browser’s duplicate counter and case aside', () => {
  for (const name of ['stasis.tgz', 'App.Stasis.TGZ', 'app.stasis (2).tgz']) assert.equal(isStasisTgzName(name), true, name)
  for (const name of ['app.stasis.code.br', 'app.tgz', 'appstasis.tgz', 'app.stasis.tgz.br']) assert.equal(isStasisTgzName(name), false, name)
})

test('a .stasis.tgz is told by its gzip, a stasis.code.br never so', () => {
  assert.equal(isGzip(stasisTgz(sampleBundle())), true)
  assert.equal(isGzip(sampleBundle().serializedBytes()), false)
  assert.equal(isGzip(new Uint8Array([0x1f])), false)
})

test('a .stasis.tgz reads as the bundle Stasis reads of it, every file, format and execute bit kept', async () => {
  const bytes = stasisTgz(sampleBundle())
  const bundle = await parseStasisTgz(bytes)
  assert.equal(bundle.serialize(), stasisRead(bytes).serialize())
  assert.deepEqual({ ...bundle.repo }, { github: 'org/repo', commit: 'a'.repeat(40), directory: 'app' })
  assert.deepEqual([...bundle.entries], ['src/main.js'])
  assert.equal(bundle.sources.get('icon.png'), 'AP8=')
  assert.deepEqual([...bundle.executable], ['bin.js'])
  const { size } = await readStasisTgz(bytes)
  assert.equal(size, gunzipSync(bytes).length, 'with the bytes its tar takes')
})

test('a .stasis.tgz Stasis refuses is refused: a file other than it attests, one more, none, or bytes past its gzip', async () => {
  const entries = unpack(gunzipSync(stasisTgz(sampleBundle())))
  const repacked = changed => gzipSync(pack(changed.map(({ name, mode, data }) => ({ name, mode, data }))))
  const edited = entries.map(entry => entry.name === 'node_modules/dep/index.js' ? { ...entry, data: new TextEncoder().encode('export default 3\n') } : entry)
  const unflagged = entries.map(entry => entry.name === 'bin.js' ? { ...entry, mode: 0o644 } : entry)
  for (const [what, bytes, message] of [
    ['a file other than attested', repacked(edited), /node_modules\/dep\/index\.js does not match the lockfile/u],
    ['an execute bit other than attested', repacked(unflagged), /bin\.js's execute bit differs from stasis\.lock\.json/u],
    ['a file it doesn’t attest', repacked([...entries, { name: 'extra.js', mode: 0o644, data: new Uint8Array(1) }]), /extra\.js is not in stasis\.lock\.json/u],
    ['no stasis.lock.json', repacked(entries.filter(entry => entry.name !== 'stasis.lock.json')), /no top-level stasis\.lock\.json/u],
    ['stasis.lock.json not first', repacked([...entries.slice(1), entries[0]]), /stasis\.lock\.json is not its first entry/u],
    ['bytes past its gzip', Buffer.concat([stasisTgz(sampleBundle()), Buffer.from('x')]), /decompress/u],
    ['no gzip', sampleBundle().serializedBytes(), /decompress/u],
  ]) {
    await assert.rejects(parseStasisTgz(bytes), message, what)
    assert.throws(() => stasisRead(bytes), Error, `Stasis refuses ${what} too`)
  }
  await assert.rejects(parseStasisTgz(stasisTgz(sampleBundle()), { limit: 100 }), /limit|large|decompress/iu, 'its tar held to `limit`')
})
