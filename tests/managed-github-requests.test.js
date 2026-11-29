import assert from 'node:assert/strict'
import { test } from 'node:test'
import { setImmediate } from 'node:timers/promises'
import { githubJson, keepTaggedReadsIn } from '../server-managed/github-requests.ts'
import { githubGraphql } from '../server-managed/github-graphql.ts'

const url = 'https://api.github.com/repos/org/repo'
const query = 'query($name: String!) { repository(owner: "org", name: $name) { id } }'

test('overlapping GitHub GETs share the complete body read, then subsequent reads ask again', async () => {
  const body = Promise.withResolvers()
  let calls = 0
  const fetch = () => {
    calls++
    return Promise.resolve({ ok: true, status: 200, json: () => body.promise })
  }
  const first = githubJson(url, 'alice', fetch)
  await setImmediate()
  const second = githubJson(url, 'alice', fetch)
  assert.equal(calls, 1, 'headers arriving does not end the shared read')
  body.resolve({ permissions: { pull: true } })
  const [a, b] = await Promise.all([first, second])
  assert.deepEqual(a, b)
  a.permissions.pull = false
  assert.equal(b.permissions.pull, true, 'each caller owns its parsed answer')
  await githubJson(url, 'alice', fetch)
  assert.equal(calls, 2, 'no completed answers are cached, including access rechecks')
})

test('GitHub GET sharing is scoped to the exact URL, token and transport', async () => {
  const gate = Promise.withResolvers()
  const calls = []
  const fetch = async (input, options) => {
    calls.push([input, options.headers.authorization])
    await gate.promise
    return Response.json({ read: true })
  }
  const otherFetch = (input, options) => fetch(input, options)
  const reads = [
    githubJson(url, 'alice', fetch), githubJson(url, 'alice', fetch),
    githubJson(url, 'bob', fetch), githubJson(url, null, fetch),
    githubJson(`${url}?page=2`, 'alice', fetch), githubJson(url, 'alice', otherFetch),
  ]
  gate.resolve()
  await Promise.all(reads)
  assert.equal(calls.length, 5)
})

test('a GET GitHub answered with an ETag is asked again If-None-Match, a 304 answered by the body kept; by its URL, token and transport', async () => {
  const asked = []
  let body = { name: 'one' }, etag = 'W/"one"'
  const fetch = (input, options) => {
    asked.push([input, options.headers.authorization ?? null, options.headers['if-none-match'] ?? null])
    if (options.headers['if-none-match'] === etag) return Promise.resolve(new Response(null, { status: 304, headers: { etag } }))
    return Promise.resolve(Response.json(body, { headers: { etag } }))
  }
  const first = await githubJson(url, 'alice', fetch)
  first.name = 'changed by its caller'
  assert.deepEqual(await githubJson(url, 'alice', fetch), { name: 'one' }, 'not modified: the body kept, each caller its own')
  assert.deepEqual(asked.at(-1), [url, 'Bearer alice', 'W/"one"'])
  await githubJson(url, 'bob', fetch)
  await githubJson(`${url}?page=2`, 'alice', fetch)
  await githubJson(url, 'alice', (input, options) => fetch(input, options))
  assert.deepEqual(asked.slice(2).map(([, , tag]) => tag), [null, null, null], 'another token, URL or transport its own')
  ;[body, etag] = [{ name: 'two' }, 'W/"two"']
  assert.deepEqual(await githubJson(url, 'alice', fetch), { name: 'two' }, 'modified: read whole, and kept by its new ETag')
  assert.deepEqual(await githubJson(url, 'alice', fetch), { name: 'two' })
  assert.equal(asked.at(-1)[2], 'W/"two"')
  // A POST is never asked so.
  await githubJson(url, 'alice', fetch, 'POST', { name: 'post' })
  await githubJson(url, 'alice', fetch, 'POST', { name: 'post' })
  assert.equal(asked.at(-1)[2], null)
})

test('a GET GitHub refuses after answering it with an ETag is refused, its body kept not answered', async () => {
  let refuse = false
  const fetch = (input, options) => Promise.resolve(refuse ? Response.json({ message: 'Not Found' }, { status: 404 })
    : options.headers['if-none-match'] ? new Response(null, { status: 304 }) : Response.json({ name: 'one' }, { headers: { etag: '"one"' } }))
  await githubJson(url, 'alice', fetch)
  refuse = true
  await assert.rejects(githubJson(url, 'alice', fetch), { status: 404 })
  // One not answered with an ETag is not kept: a 304 to it, never asked for, is a failure.
  const untagged = (input, options) => Promise.resolve(options.headers['if-none-match'] ? new Response(null, { status: 304 }) : Response.json({ name: 'two' }))
  await githubJson(`${url}/untagged`, 'alice', untagged)
  assert.deepEqual(await githubJson(`${url}/untagged`, 'alice', untagged), { name: 'two' })
})

test('a 202, GitHub still working out its answer, is never kept, though it comes with an ETag', async () => {
  const asked = []
  let computed = false
  const fetch = (input, options) => {
    asked.push(options.headers['if-none-match'] ?? null)
    return Promise.resolve(computed ? Response.json([1, 2], { headers: { etag: '"rows"' } }) : Response.json({}, { status: 202, headers: { etag: '"empty"' } }))
  }
  assert.deepEqual(await githubJson(`${url}/stats/commit_activity`, 'alice', fetch), {})
  computed = true
  assert.deepEqual(await githubJson(`${url}/stats/commit_activity`, 'alice', fetch), [1, 2])
  assert.deepEqual(asked, [null, null], 'asked whole again, none If-None-Match')
})

test('an installation\'s tokens, minted anew every few minutes, share the answers kept; a user\'s token its own', async () => {
  const asked = []
  const fetch = (input, options) => {
    asked.push([options.headers.authorization, options.headers['if-none-match'] ?? null])
    return Promise.resolve(options.headers['if-none-match'] === '"one"' ? new Response(null, { status: 304 }) : Response.json({ name: 'one' }, { headers: { etag: '"one"' } }))
  }
  await githubJson(url, 'ghs_first', fetch)
  assert.deepEqual(await githubJson(url, 'ghs_second', fetch), { name: 'one' })
  await githubJson(url, 'gho_user', fetch)
  assert.deepEqual(asked, [['Bearer ghs_first', null], ['Bearer ghs_second', '"one"'], ['Bearer gho_user', null]])
})

test('an answer kept beyond the process is asked again If-None-Match where the process holds none, as an instance starting anew; none larger than a quarter megabyte kept so', async t => {
  const stored = new Map()
  let failing = false
  keepTaggedReadsIn({
    read: key => failing ? Promise.reject(new Error('down')) : Promise.resolve(stored.get(key) ?? null),
    write: (key, read) => { if (failing) return Promise.reject(new Error('down')); stored.set(key, read); return Promise.resolve() },
  })
  t.after(() => keepTaggedReadsIn(null))
  const transport = big => {
    const asked = []
    const fetch = (input, options) => {
      asked.push(options.headers['if-none-match'] ?? null)
      return Promise.resolve(options.headers['if-none-match'] === '"one"' ? new Response(null, { status: 304 })
        : Response.json({ name: 'one', padding: big ? 'x'.repeat(300 * 1024) : '' }, { headers: { etag: '"one"' } }))
    }
    return { fetch, asked }
  }
  const first = transport(false)
  await githubJson(url, 'alice', first.fetch)
  assert.equal(stored.size, 1, 'kept beyond the process')
  const fresh = transport(false)
  assert.deepEqual(await githubJson(url, 'alice', fresh.fetch), { name: 'one', padding: '' }, 'not modified: the body kept beyond it')
  assert.deepEqual(fresh.asked, ['"one"'])
  // One too large for it, held by the process alone.
  const large = transport(true)
  await githubJson(`${url}/large`, 'alice', large.fetch)
  assert.equal(stored.size, 1)
  // The store failing: none kept, none written, GitHub asked whole.
  failing = true
  const down = transport(false)
  assert.deepEqual(await githubJson(`${url}/down`, 'alice', down.fetch), { name: 'one', padding: '' })
  assert.deepEqual(down.asked, [null])
})

test('a full pending-read map lets new reads proceed without evicting work already shared', async () => {
  const gate = Promise.withResolvers()
  let calls = 0
  const fetch = async () => { calls++; await gate.promise; return Response.json({ ok: true }) }
  const reads = Array.from({ length: 1001 }, (_, index) => githubJson(`${url}?page=${index}`, 'alice', fetch))
  reads.push(githubJson(`${url}?page=0`, 'alice', fetch), githubJson(`${url}?page=1000`, 'alice', fetch))
  const started = calls
  gate.resolve()
  await Promise.all(reads)
  assert.equal(started, 1002, 'the overflow read proceeds independently; the first still shares')
})

for (const failure of ['network', '401', '429', 'json', 'body']) {
  test(`a shared GitHub ${failure} failure releases the read for a retry`, async () => {
    const gate = Promise.withResolvers()
    let calls = 0, failed = true
    const fetch = async () => {
      calls++
      await gate.promise
      if (!failed) return Response.json({ recovered: true })
      if (failure === 'network') throw new TypeError('offline')
      if (failure === 'json') return new Response('not JSON')
      if (failure === 'body') return { ok: true, status: 200, json: () => Promise.reject(new TypeError('terminated')) }
      return Response.json({ message: 'refused' }, { status: Number(failure), headers: { 'retry-after': '1' } })
    }
    const reads = Promise.allSettled([githubJson(url, 'alice', fetch), githubJson(url, 'alice', fetch)])
    gate.resolve()
    const answers = await reads
    assert.equal(calls, 1)
    assert.ok(answers.every(answer => answer.status === 'rejected'))
    assert.equal(answers[0].reason.message, answers[1].reason.message)
    failed = false
    assert.deepEqual(await githubJson(url, 'alice', fetch), { recovered: true })
    assert.equal(calls, 2)
  })
}

test('GraphQL queries share matching reads but keep variables, tokens and error policies separate', async () => {
  const gate = Promise.withResolvers()
  let calls = 0
  const fetch = async () => {
    calls++
    await gate.promise
    return Response.json({ data: { repository: { id: 'one' } }, errors: [{ type: 'FORBIDDEN', path: ['repository', 'checks'] }] })
  }
  const allow = () => true
  const reads = Promise.allSettled([
    githubGraphql(query, { name: 'repo' }, 'alice', fetch, allow),
    githubGraphql(query, { name: 'repo' }, 'alice', fetch),
    githubGraphql(query, { name: 'another' }, 'alice', fetch, allow),
    githubGraphql(query, { name: 'repo' }, 'bob', fetch, allow),
    githubGraphql(query + ' ', { name: 'repo' }, 'alice', fetch, allow),
  ])
  gate.resolve()
  const answers = await reads
  assert.equal(calls, 4)
  assert.deepEqual(answers[0].value, { repository: { id: 'one' } })
  assert.equal(answers[1].status, 'rejected', 'each caller applies its own tolerated errors')
  assert.equal(answers[1].reason.message, 'github-status-403')
  await githubGraphql(query, { name: 'repo' }, 'alice', fetch, allow)
  assert.equal(calls, 5, 'a finished query is read again')
})

test('POST requests, including GraphQL mutations, are never implicitly shared', async () => {
  const gate = Promise.withResolvers()
  let calls = 0
  const fetch = async () => { calls++; await gate.promise; return Response.json({ ok: true }) }
  const mutation = { query: 'mutation { updateIssue(input: { id: "issue", title: "Title" }) { clientMutationId } }' }
  const reads = [
    ...Array.from({ length: 2 }, () => githubJson(url, 'alice', fetch, 'POST', { title: 'Title' })),
    ...Array.from({ length: 2 }, () => githubJson('https://api.github.com/graphql', 'alice', fetch, 'POST', mutation)),
  ]
  gate.resolve()
  await Promise.all(reads)
  assert.equal(calls, 4)
})

test('a redirect is never followed: it fails as github-moved, with the repository by id GitHub sends it to, where it names one', async () => {
  const { HttpError } = await import('@preventive/upstream/github.js')
  const { upstreamGithub } = await import('../server-managed/github-errors.ts')
  for (const [location, movedTo] of [['https://api.github.com/repositories/7', 7], ['https://api.github.com/repositories/7/branches?per_page=100', 7],
    ['https://example.com/repositories/7', null], [null, null]]) {
    const redirect = { asked: null }
    const fetch = (_url, options) => {
      redirect.asked = options.redirect
      return Promise.resolve(new Response(null, { status: 301, headers: location ? { location } : {} }))
    }
    await assert.rejects(githubJson(`${url}/branches?per_page=100`, null, fetch), error => error.message === 'github-moved' && error.status === 502 && error.movedTo === movedTo)
    assert.equal(redirect.asked, 'manual')
    const headers = new Headers(location ? { location } : {})
    await assert.rejects(upstreamGithub(() => Promise.reject(new HttpError(301, 'moved', headers))), error => error.message === 'github-moved' && error.movedTo === movedTo)
  }
  const failed = await githubJson(url, null, () => Promise.reject(new TypeError('fetch failed'))).catch(error => error)
  assert.equal(failed.message, 'github-unreachable', 'GitHub not reached is told apart')
  assert.equal(failed.movedTo, null)
})
