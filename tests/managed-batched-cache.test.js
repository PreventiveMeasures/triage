import assert from 'node:assert/strict'
import { test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { batchedCache, databaseOf } from '../server-managed/batched-cache.ts'
import { openSqliteManagedDb } from '../server-managed/db.ts'
import { historyTreeStore, ownKeptPrunes } from '../server-managed/npm-kept.ts'

// A database whose statements take turns, as a request's do, each noted by its method and how many
// keys or rows it is of. `failing` fails those it tells of.
function slowDatabase(failing = () => false) {
  const asked = [], db = openSqliteManagedDb(':memory:')
  let last = Promise.resolve()
  const one = (name, count) => (...args) => {
    const turn = last.then(async () => {
      asked.push([name, count(...args)])
      await delay(5)
      if (failing(name, ...args)) throw new Error(`${name} failed`)
      return db[name](...args)
    })
    last = turn.catch(() => {})
    return turn
  }
  const many = keys => keys.length, single = () => 1
  const slow = Object.assign(Object.create(db), Object.fromEntries([['getUpstreamCacheEntries', many], ['setUpstreamCacheEntries', many], ['getUpstreamCacheEntry', single],
    ['setUpstreamCacheEntry', single], ['deleteUpstreamCacheEntry', single], ['deleteUpstreamCacheEntries', single]].map(([name, count]) => [name, one(name, count)])))
  return { db, slow, asked }
}
const numbered = (from, to) => Array.from({ length: to - from }, (_, i) => `k/${from + i}`)

test('what is asked while a read is under way is read together in the next, each told its own', async () => {
  const { db, slow, asked } = slowDatabase()
  await db.setUpstreamCacheEntries(numbered(0, 50).map(key => [key, `"${key}"`]), 1)
  const cache = batchedCache(slow)
  const first = cache.getUpstreamCacheEntry('k/0')
  while (asked.length === 0) await delay(1)
  const rest = [...numbered(1, 50).map(key => cache.getUpstreamCacheEntry(key)), cache.getUpstreamCacheEntry('k/none')]
  const both = cache.getUpstreamCacheEntries(['k/1', 'k/2', 'k/none'])
  assert.deepEqual(await Promise.all([first, ...rest]), [...numbered(0, 50).map(key => `"${key}"`), null])
  assert.deepEqual(await both, new Map([['k/1', '"k/1"'], ['k/2', '"k/2"']]))
  assert.deepEqual(asked, [['getUpstreamCacheEntries', 1], ['getUpstreamCacheEntries', 50]], 'a key two ask read once')
  assert.deepEqual(await cache.getFirstUpstreamCacheEntries(['k/none'], ['k/3']), { first: false, entries: new Map([['k/3', '"k/3"']]) })
  assert.deepEqual(await cache.getFirstUpstreamCacheEntries(['k/4'], ['k/3']), { first: true, entries: new Map([['k/4', '"k/4"']]) })
})

test('a read that fails fails those it was made for alone', async () => {
  const { slow } = slowDatabase((name, keys) => name === 'getUpstreamCacheEntries' && keys.includes('k/bad'))
  const cache = batchedCache(slow)
  const bad = [cache.getUpstreamCacheEntry('k/bad'), cache.getUpstreamCacheEntry('k/1')]
  assert.deepEqual((await Promise.allSettled(bad)).map(({ status }) => status), ['rejected', 'rejected'])
  assert.equal(await cache.getUpstreamCacheEntry('k/1'), null, 'the next asked anew')
})

test('writes are made behind their writers, together, each row at its own time; read meanwhile as they will be kept', async () => {
  const { db, slow, asked } = slowDatabase()
  const cache = batchedCache(slow)
  for (const [i, key] of numbered(0, 30).entries()) await cache.setUpstreamCacheEntry(key, `"${key}"`, 100 + i)
  await cache.setUpstreamCacheEntry('k/0', '"newer"', 500)
  await cache.setUpstreamCacheEntry('k/0', '"older"', 50)
  assert.deepEqual(asked, [], 'none waited for')
  assert.equal(await cache.getUpstreamCacheEntry('k/0'), '"newer"', 'the newer of two')
  assert.equal(await cache.getUpstreamCacheEntry('k/29'), '"k/29"')
  assert.deepEqual(asked, [], 'nor read of the database')
  await cache.flush()
  assert.deepEqual(asked, [['setUpstreamCacheEntries', 30]])
  assert.equal(await db.getUpstreamCacheEntry('k/0'), '"newer"')
  assert.equal(await db.deleteUpstreamCacheEntries('k/', 110), 9, 'those kept before then, by when each was written: k/1 to k/9')
  await cache.flush()
  assert.equal(asked.length, 1, 'nothing left to write')
})

test('many rows are written at most 200 a statement, and written on their own, none flushing', async () => {
  const { db, slow, asked } = slowDatabase()
  const cache = batchedCache(slow)
  await cache.setUpstreamCacheEntries(numbered(0, 450).map(key => [key, '1']), 1)
  await cache.flush(false)
  assert.deepEqual(asked, [['setUpstreamCacheEntries', 200], ['setUpstreamCacheEntries', 200], ['setUpstreamCacheEntries', 50]])
  assert.equal((await db.getUpstreamCacheEntries(numbered(0, 450))).size, 450)
})

test('a writer waits once too much does, so what waits is bounded', async () => {
  const { slow, asked } = slowDatabase()
  const cache = batchedCache(slow), long = JSON.stringify('x'.repeat(3 * 1024 * 1024))
  for (let i = 0; i < 20; i++) {
    await cache.setUpstreamCacheEntry(`k/${i}`, long, 1)
    assert.ok((i + 1 - asked.length) * long.length <= 16 * 1024 * 1024, `${i + 1 - asked.length} waiting`)
  }
  await cache.flush()
  assert.deepEqual(asked, Array.from({ length: 20 }, () => ['setUpstreamCacheEntries', 1]), 'at most 4 MiB a statement')
})

test('a write that fails is told of, its writer and the rows after it going on', async () => {
  const failures = [], { db, slow } = slowDatabase((name, rows) => name === 'setUpstreamCacheEntries' && rows.some(([key]) => key === 'k/bad'))
  const cache = batchedCache(slow, error => { failures.push(error.message) })
  await cache.setUpstreamCacheEntry('k/bad', '1', 1)
  await cache.flush()
  await cache.setUpstreamCacheEntry('k/good', '1', 1)
  await cache.flush()
  assert.deepEqual(failures, ['setUpstreamCacheEntries failed'])
  assert.deepEqual([await db.getUpstreamCacheEntry('k/bad'), await db.getUpstreamCacheEntry('k/good')], [null, '1'])
})

test('an entry deleted isn\'t kept by a write waiting or under way; those of a prefix are deleted once written', async () => {
  const { db, slow, asked } = slowDatabase()
  const cache = batchedCache(slow)
  await cache.setUpstreamCacheEntry('k/waiting', '1', 1)
  await cache.deleteUpstreamCacheEntry('k/waiting')
  await cache.setUpstreamCacheEntry('k/writing', '1', 1)
  const flushed = cache.flush()
  while (!asked.some(([name]) => name === 'setUpstreamCacheEntries')) await delay(1)
  await cache.deleteUpstreamCacheEntry('k/writing')
  await flushed
  assert.deepEqual([await cache.getUpstreamCacheEntry('k/waiting'), await cache.getUpstreamCacheEntry('k/writing')], [null, null])
  await cache.setUpstreamCacheEntries([['old/a', '1', 1], ['old/b', '1', 9]], 0)
  assert.equal(await cache.deleteUpstreamCacheEntries('old/', 5), 1)
  assert.deepEqual([...(await db.getUpstreamCacheEntries(['old/a', 'old/b', 'k/waiting', 'k/writing'])).keys()], ['old/b'])
})

test('a store writes many values at most 100 a statement, in the order of the database\'s keys, those of one that fails alone lost, and prunes once', async () => {
  const { db, slow, asked } = slowDatabase((name, rows) => name === 'setUpstreamCacheEntries' && rows.length === 50), prunes = [], written = []
  ownKeptPrunes(slow, prune => { prunes.push(prune) })
  const { setUpstreamCacheEntries } = slow
  slow.setUpstreamCacheEntries = (rows, at) => { written.push(...rows.map(([key]) => key)); return setUpstreamCacheEntries(rows, at) }
  const now = Date.now(), store = historyTreeStore(slow)
  await store.writeMany([], now)
  await store.writeMany(numbered(0, 250).map(key => [key, { files: [key] }]), now)
  await Promise.all(prunes)
  assert.deepEqual(asked.filter(([name]) => name.startsWith('set')), [['setUpstreamCacheEntries', 100], ['setUpstreamCacheEntries', 100], ['setUpstreamCacheEntries', 50]])
  assert.deepEqual([written.length, written], [250, written.toSorted()])
  assert.equal(prunes.length, 1)
  const kept = await historyTreeStore(db).readMany(numbered(0, 250))
  assert.equal(kept.size, 200)
  for (const [key, value] of kept) assert.deepEqual(value, { at: now, value: { files: [key] } })
})

test('a store of a batched cache prunes as its database\'s own, once an hour between them, told the database\'s owner', async () => {
  const { slow, asked } = slowDatabase(), prunes = []
  const cache = batchedCache(slow)
  assert.equal(databaseOf(cache), slow)
  assert.equal(databaseOf(batchedCache(cache)), slow)
  assert.equal(databaseOf(slow), slow)
  ownKeptPrunes(slow, prune => { prunes.push(prune) })
  await historyTreeStore(cache).write('one', { files: [] }, Date.now())
  await historyTreeStore(slow).write('two', { files: [] }, Date.now())
  await Promise.all(prunes)
  assert.equal(prunes.length, 1)
  assert.equal(asked.filter(([name]) => name === 'deleteUpstreamCacheEntries').length, 1)
})
