import assert from 'node:assert/strict'
import { test } from 'node:test'
import { setImmediate } from 'node:timers/promises'
import { readIssues, readPulls } from '../server-managed/repository-pulls.ts'
import { STARTS, TIMED_OUT } from './_managed-repository-graphql.js'

const HOUR = 3_600_000
const since = Date.UTC(2025, 9, 19)
const now = since + 360 * 24 * HOUR
// A repository's pull requests, or issues, `count` of them, `apart` from each other, the
// highest number updated last.
const listed = (count, apart = HOUR) => new Map(Array.from({ length: count }, (_, at) => [count - at, { number: count - at, at: now - at * apart, title: 'As opened' }]))
const node = ({ number, at, title }) => ({ number, title, state: 'OPEN', createdAt: new Date(since).toISOString(), updatedAt: new Date(at).toISOString(), author: null, headRefName: 'fix/x' })
const newest = (one, other) => other.at - one.at || other.number - one.number
// GitHub, listing `items` as they are when it answers, the most recently updated first, from
// where a cursor names, by when the last before it was updated and its number; or as `answer`
// has it; each told once `sent`. `asked`: how many each page asked for, and from which number on; `looked`: from
// where each query of where the next page starts alone did.
function github(items, answer = () => null, sent = () => null) {
  const asked = [], looked = []
  const fetch = async (_url, { body }) => {
    const { query, variables: { first, after } } = JSON.parse(body)
    const [at, number = null] = after?.split('.').map(Number) ?? [Infinity]
    const starts = query.includes(STARTS)
    if (starts) looked.push(number)
    else asked.push([first, number])
    const answered = await answer({ first, number, starts })
    if (answered) return answered
    const left = [...items.values()].toSorted(newest).filter(item => newest(item, { at, number }) > 0)
    const nodes = left.slice(0, first)
    const last = nodes.at(-1)
    const connection = query.includes('issues(') ? 'issues' : 'pullRequests'
    const told = Response.json({ data: { repository: { [connection]: { pageInfo: { hasNextPage: left.length > first, endCursor: last ? `${last.at}.${last.number}` : null },
      nodes: nodes.map(item => starts ? { number: item.number, updatedAt: new Date(item.at).toISOString() } : node(item)) } } } })
    await sent({ number, starts })
    return told
  }
  return { asked, looked, fetch }
}
const tooSlow = () => Response.json(TIMED_OUT)
const numbers = list => list.rows.map(row => row.number)
const all = items => [...items.values()].toSorted(newest).map(item => item.number)

test('a page GitHub is too slow for is read in halves, ending where the whole would, down to a few, or once where GitHub isn\'t reached; past those, or refused, it fails', async t => {
  t.mock.method(console, 'warn', () => {})
  for (const read of [readPulls, readIssues]) {
    const items = listed(250)
    // No page holding number 110 answered where it asks for more than 15.
    const { asked, fetch } = github(items, ({ first, number, starts }) => !starts && first > 15 && number > 110 && number - first <= 110 ? tooSlow() : null)
    const list = await read('org/repo', 'token', since, null, fetch)
    assert.deepEqual([numbers(list), list.next, list.all], [all(items), null, true], 'every one of them')
    assert.deepEqual(asked.toSorted(([one, from], [other, on]) => (on ?? 999) - (from ?? 999) || other - one), [[100, null], [100, 151], [50, 151], [25, 151], [25, 126], [13, 126], [12, 113], [50, 101], [100, 51]])
  }
  for (const [answer, message, asks] of [[tooSlow, 'github-timeout', 5], [() => new Response(null, { status: 504 }), 'github-status-504', 5],
    [() => { throw new TypeError('fetch failed') }, 'github-unreachable', 2], [() => new Response(null, { status: 500 }), 'github-status-500', 1],
    [() => Response.json({}, { status: 403 }), 'github-status-403', 1]]) {
    const { asked, fetch } = github(listed(250), answer)
    await assert.rejects(readPulls('org/repo', 'token', since, null, fetch), { message })
    assert.equal(asked.length, asks, message)
  }
  // Closing the connection on more than fifty, too slow for more than 25.
  const items = listed(100)
  const { asked, fetch } = github(items, ({ first, starts }) => {
    if (!starts && first > 50) throw new TypeError('fetch failed')
    return !starts && first > 25 ? tooSlow() : null
  })
  assert.deepEqual(numbers(await readPulls('org/repo', 'token', since, null, fetch)), all(items))
  assert.deepEqual(asked, [[100, null], [50, null], [25, null], [25, 76], [50, 51], [25, 51], [25, 26]])
})

test('a page GitHub fails ends an answer that read some before it, the next going on from there; one it refuses, none', async t => {
  t.mock.method(console, 'warn', () => {})
  const items = listed(450)
  let failing = null
  const { asked, fetch } = github(items, ({ number, starts }) => number === 251 && !starts ? failing?.() ?? null : null)
  const limited = () => Response.json({ message: 'You have exceeded a secondary rate limit' }, { status: 403, headers: { 'retry-after': '60' } })
  for (failing of [limited, tooSlow, () => new Response('not JSON')]) {
    const part = await readPulls('org/repo', 'token', since, null, fetch)
    assert.deepEqual([numbers(part), part.through, part.next], [all(items).slice(0, 200), null, { after: `${items.get(251).at}.251`, from: now, stop: since, read: 200, to: items.get(251).at }])
    await assert.rejects(readPulls('org/repo', 'token', since, part, fetch, since, true), { name: 'GithubApiError' }, 'none read')
    failing = null
    asked.length = 0
    const list = await readPulls('org/repo', 'token', since, part, fetch, since, true)
    assert.deepEqual([numbers(list), list.through, list.next, asked[0]], [all(items), now, null, [100, 251]])
  }
  for (const [refusal, message] of [[() => new Response(null, { status: 401 }), 'github-unauthorized'], [() => Response.json({}, { status: 403 }), 'github-status-403'],
    [() => Response.json({ errors: [{ type: 'NOT_FOUND' }] }), 'github-not-found']]) {
    failing = refusal
    await assert.rejects(readPulls('org/repo', 'token', since, null, fetch), { message })
  }
})

test('those updated since read, then a page further back failed: they are kept, the next going on from where the list stopped', async () => {
  const items = listed(300)
  let failing = false
  const { asked, fetch } = github(items, ({ number }) => failing && number === 201 ? new Response(null, { status: 500 }) : null)
  const recent = await readPulls('org/repo', 'token', since, null, fetch, now - 50 * HOUR)
  assert.deepEqual([recent.rows.length, recent.reach, recent.next], [100, items.get(201).at, null])
  items.set(5, { ...items.get(5), at: now + HOUR })
  failing = true
  const topped = await readPulls('org/repo', 'token', since, recent, fetch)
  assert.deepEqual([numbers(topped).slice(0, 2), topped.through, topped.next.after, topped.next.to], [[5, 300], now + HOUR, recent.below, recent.reach])
  await assert.rejects(readPulls('org/repo', 'token', since, topped, fetch, since, true), { message: 'github-status-500' })
  failing = false
  asked.length = 0
  assert.deepEqual(numbers(await readPulls('org/repo', 'token', since, topped, fetch, since, true)), all(items))
  assert.deepEqual(asked, [[100, 201], [100, 101]])
})

const ticks = async count => { for (let tick = 0; tick < count; tick++) await setImmediate() }

test('pages are read five at once from where a light query finds each starts, two at once once many are read, each once and in order', async () => {
  const items = listed(2000)
  let most = 0, running = 0
  const { asked, looked, fetch } = github(items, async ({ starts }) => {
    if (!starts) most = Math.max(most, ++running)
    await ticks(starts ? 1 : 20)
    if (!starts) running--
  })
  let list = null
  for (const [pages, peak] of [[5, 5], [5, 5], [5, 5], [5, 2]]) {
    most = 0
    const from = list?.rows.length ?? 0
    list = await readPulls('org/repo', 'token', since, list, fetch, since, true)
    assert.deepEqual(asked.splice(0), Array.from({ length: pages }, (_, page) => [100, from + page === 0 ? null : 2001 - from - page * 100]))
    assert.deepEqual([looked.splice(0).length, most, list.next?.read], [4, peak, list.rows.length === 2000 ? undefined : list.rows.length])
  }
  assert.deepEqual([numbers(list), list.all], [all(items), true])
})

test('none is read ahead where a page is all that is wanted, past as far back as is, or once GitHub fails to tell where one starts', async () => {
  const items = listed(900)
  let failing = false
  const { asked, looked, fetch } = github(items, async ({ starts }) => {
    await ticks(starts ? 1 : 20)
    return failing && starts ? new Response(null, { status: 502 }) : null
  })
  const read = async (...args) => {
    const list = await readPulls('org/repo', 'token', since, ...args)
    return [asked.splice(0).map(([, from]) => from), looked.splice(0), list]
  }
  const [first, none, page] = await read(null, fetch, Infinity)
  assert.deepEqual([first, none, page.reach, page.next], [[null], [], items.get(801).at, null])
  assert.deepEqual((await read(null, fetch, items.get(650).at)).slice(0, 2), [[null, 801, 701], [null, 801, 701]])
  // Those updated since the newest read, on from ten of them, all of them however few are wanted.
  const [, , whole] = await read(null, fetch, since + 1)
  for (let at = 1; at <= 150; at++) items.set(at, { ...items.get(at), at: now + at * HOUR })
  for (const need of [since, now + 100 * HOUR]) {
    const [pages, starts, { through, reach, next }] = await read({ ...whole, next: null, through: now }, fetch, need)
    assert.deepEqual([pages, starts, through, reach, next], [[null, 141, 41], [141, 41], now + 150 * HOUR, undefined, null])
  }
  failing = true
  assert.deepEqual((await read(null, fetch)).slice(0, 2), [[null, 51, 851, 751, 651], [null]])
})

// The list as told, once those updated since are read, and as the repository has it.
const told = list => list.rows.map(row => [row.number, row.updatedAt, row.title])
const had = items => [...items.values()].toSorted(newest).map(item => [item.number, item.at, item.title])

test('once a page fails, no more than the one whose turn it is are asked for of those after it, nor where they start, nor halves of those GitHub is too slow for', async t => {
  t.mock.method(console, 'warn', () => {})
  const items = listed(2000)
  for (const [from, failing, asks, slow = () => null] of [
    // Of two at once, the first failing before the second is answered; and before where the next page starts is.
    [501, 20, [3, 4]], [null, 1, [1, 1]],
    // Before those after it are found too slow; and once each's first half is asked for.
    [null, 20, [5, 4], tooSlow], [null, 60, [9, 4], ({ first }) => first > 50 ? tooSlow() : null]]) {
    const { asked, looked, fetch } = github(items, async ({ first, number, starts }) => {
      await ticks(starts ? 2 : number === from ? failing : 40)
      return starts ? null : number === from ? new Response(null, { status: 500 }) : slow({ first })
    })
    const kept = from === null ? null : { rows: [], since, through: null, next: { after: `${items.get(from).at}.${from}`, from: now, stop: since, read: 1500, to: items.get(from).at } }
    await assert.rejects(readPulls('org/repo', 'token', since, kept, fetch, since, true), { message: 'github-status-500' })
    await ticks(400)
    assert.deepEqual([asked.length, looked.length], asks)
  }
})

test('one updated between a page and the query of where it ends is told, and so are those it moves, whichever GitHub answers first', async () => {
  // Of the first page, from no number, or the second, from 501: its last, its last with one further down, the one before it, or one further down.
  for (const [from, updated] of [[null, [501]], [null, [501, 40]], [null, [40]], [501, [401]], [501, [450]], [501, [402, 401]], [501, [40]]]) {
    for (const first of ['starts', 'page']) {
      const items = listed(600)
      const answered = Promise.withResolvers()
      let moved = false
      const update = () => {
        if (!moved) for (const [at, number] of updated.entries()) items.set(number, { number, at: now + (at + 1) * HOUR, title: 'Updated' })
        moved = true
        answered.resolve()
      }
      const { asked, fetch } = github(items, () => null, async ({ number, starts }) => {
        if (number === from && starts === (first === 'starts')) update()
        await ticks(starts ? 1 : 40)
      })
      // The one answered second is asked once the first is.
      const list = await readPulls('org/repo', 'token', since, null, async (...args) => {
        const { query, variables: { after } } = JSON.parse(args[1].body)
        if ((after === null ? null : Number(after.split('.')[1])) === from && query.includes(STARTS) === (first !== 'starts')) await answered.promise
        return fetch(...args)
      })
      assert.ok(moved)
      assert.deepEqual(told(await readPulls('org/repo', 'token', since, list, fetch)), had(items), `${updated} from ${from}, ${first} first`)
      assert.ok(asked.length < 12)
    }
  }
})

// What a read GitHub fails leaves kept.
const unread = list => err => { if (err.name !== 'GithubApiError') throw err; return list }

test('a list read while it moves ends as one read once it no longer does', async t => {
  t.mock.method(console, 'warn', () => {})
  let seed = 1
  const random = count => { seed = seed * 48_271 % 2_147_483_647; return seed % count }
  for (let round = 0; round < 150; round++) {
    // Some updated in the same second as others, some opened since.
    const items = listed(350 + random(400), (1 + random(20)) * HOUR), together = 1 + random(4)
    for (const item of items.values()) item.at = items.get(Math.min(items.size, Math.ceil(item.number / together) * together)).at
    let clock = 0, moving = true
    const move = () => {
      const number = random(20) === 0 ? items.size + 1 : 1 + random(items.size)
      items.set(number, { number, at: now + Math.floor(++clock / 2) * 1000, title: `Updated ${clock}` })
    }
    const often = 1 + random(6), slow = 1 + random(12)
    const { fetch } = github(items, async ({ starts }) => {
      await ticks(random(starts ? 3 : 3 * slow))
      if (moving && random(often) === 0) move()
      return moving && random(25) === 0 ? tooSlow() : moving && random(40) === 0 ? new Response(null, { status: 500 }) : null
    }, () => ticks(random(slow)))
    let list = null
    for (let answers = 0; answers < 6 || list === null; answers++) {
      // The year, a period of it, or as far as was read before, else a page; or as far as one
      // left unfinished got (http.ts keptList, agentPullsAnswer).
      const before = list ? list.next ? since : list.reach ?? since : Infinity
      const need = [since, since, now - 60 * 24 * HOUR, before, list?.next?.to ?? before][random(5)]
      list = await readPulls('org/repo', 'token', since, list, fetch, need, random(2) === 0).catch(unread(list))
      if (list?.next?.stop === since) assert.equal(list.next.read, list.rows.length, 'each counted once')
    }
    moving = false
    let still = null
    do list = await readPulls('org/repo', 'token', since, list, fetch); while (list.next)
    // Those updated since one left unfinished began.
    do list = await readPulls('org/repo', 'token', since, list, fetch); while (list.next)
    do still = await readPulls('org/repo', 'token', since, still, fetch); while (still.next)
    // Those told otherwise than they are.
    const [as, is] = [told(list), had(items).filter(([, at]) => at >= since)].map(rows => rows.map(String))
    assert.deepEqual([as.filter(row => !is.includes(row)), is.filter(row => !as.includes(row))], [[], []], `round ${round}`)
    assert.deepEqual(list, still)
  }
})

test('a year\'s read left off a while ago goes on once those updated since are read, never reading again what it had', async () => {
  const items = listed(1200)
  const { asked, fetch } = github(items)
  const left = await readPulls('org/repo', 'token', since, null, fetch)
  assert.equal(left.next.read, 500)
  items.set(9, { number: 9, at: now + HOUR, title: 'Updated' })
  asked.length = 0
  const at = await readPulls('org/repo', 'token', since, left, fetch, since, true)
  assert.deepEqual([asked.splice(0)[0], at.next.read, at.rows.some(row => row.number === 9)], [[100, 701], 1000, false], 'one going on')
  const later = await readPulls('org/repo', 'token', since, left, fetch)
  assert.deepEqual([asked.splice(0).slice(0, 2), later.next.read, later.rows[0].number], [[[10, null], [100, 701]], 1001, 9])
  // As far back as is wanted already: those updated since alone.
  const recent = await readPulls('org/repo', 'token', since, left, fetch, left.next.to)
  assert.deepEqual([asked.splice(0), recent.rows.length, recent.next, recent.reach, recent.below], [[[10, null]], 501, null, left.next.to, left.next.after])
  const whole = await readPulls('org/repo', 'token', since, later, fetch, since, true)
  assert.deepEqual(told(whole), had(items))
})
