import assert from 'node:assert/strict'
import { test } from 'node:test'
import { readIssues, readPulls } from '../server-managed/repository-pulls.ts'
import { TIMED_OUT } from './_managed-repository-graphql.js'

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
// has it. `asked`: how many each query asked for, and from which number on.
function github(items, answer = () => null) {
  const asked = []
  const fetch = async (_url, { body }) => {
    const { query, variables: { first, after } } = JSON.parse(body)
    const [at, number] = after?.split('.').map(Number) ?? [Infinity]
    asked.push([first, after === null ? null : number])
    const answered = await answer({ first, number, asked })
    if (answered) return answered
    const left = [...items.values()].toSorted(newest).filter(item => newest(item, { at, number }) > 0)
    const nodes = left.slice(0, first)
    const last = nodes.at(-1)
    const connection = query.includes('issues(') ? 'issues' : 'pullRequests'
    return Response.json({ data: { repository: { [connection]: { pageInfo: { hasNextPage: left.length > first, endCursor: last ? `${last.at}.${last.number}` : null }, nodes: nodes.map(node) } } } })
  }
  return { asked, fetch }
}
const tooSlow = () => Response.json(TIMED_OUT)
const numbers = list => list.rows.map(row => row.number)
const all = items => [...items.values()].toSorted(newest).map(item => item.number)

test('a page GitHub is too slow for is read in halves, ending where the whole would, down to a few; past those, or refused, it fails', async t => {
  t.mock.method(console, 'warn', () => {})
  for (const read of [readPulls, readIssues]) {
    const items = listed(250)
    // No page holding number 110 answered where it asks for more than 15.
    const { asked, fetch } = github(items, ({ first, number }) => first > 15 && number > 110 && number - first <= 110 ? tooSlow() : null)
    const list = await read('org/repo', 'token', since, null, fetch)
    assert.deepEqual([numbers(list), list.next, list.all], [all(items), null, true], 'every one of them')
    assert.deepEqual(asked, [[100, null], [100, 151], [50, 151], [25, 151], [25, 126], [13, 126], [12, 113], [50, 101], [100, 51]])
  }
  for (const [answer, message, asks] of [[tooSlow, 'github-timeout', 5], [() => new Response(null, { status: 504 }), 'github-status-504', 5],
    [() => { throw new TypeError('fetch failed') }, 'github-unreachable', 5], [() => new Response(null, { status: 500 }), 'github-status-500', 1],
    [() => Response.json({}, { status: 403 }), 'github-status-403', 1]]) {
    const { asked, fetch } = github(listed(250), answer)
    await assert.rejects(readPulls('org/repo', 'token', since, null, fetch), { message })
    assert.equal(asked.length, asks, message)
  }
})

test('a page GitHub fails ends an answer that read some before it, the next going on from there; one it refuses, none', async t => {
  t.mock.method(console, 'warn', () => {})
  const items = listed(450)
  let failing = null
  const { asked, fetch } = github(items, ({ number }) => number === 251 ? failing?.() ?? null : null)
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
