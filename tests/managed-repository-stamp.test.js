// A repository's change stamp (server-managed/repository-stamp.ts): what
// moves as anything its tabs read of it changes, but its pull requests'
// checks, in one cheap query; none where GitHub's answer tells no counts.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { besideIssues, repositoryStamp } from '../server-managed/repository-stamp.ts'
import { mockGraphql, stampAnswer } from './_managed-repository-graphql.js'

test('a repository\'s stamp: when it was pushed to, its default branch, its branches and tags counted, its pull requests and issues counted and the one updated last; moving as each does', async t => {
  let told = stampAnswer()
  const asked = mockGraphql(t, () => told)
  const { stamp } = await repositoryStamp('org/repo', 'token')
  assert.deepEqual(JSON.parse(stamp), ['2026-10-19T00:00:00Z', 'main', 3, 1, 5, '2026-10-18T00:00:00Z', 0, null])
  assert.deepEqual(asked[0].variables, { owner: 'org', name: 'repo' })
  assert.match(asked[0].query, /pullRequests\(first: 1, orderBy: \{ field: UPDATED_AT, direction: DESC \}\)/u)
  assert.doesNotMatch(asked[0].query, /statusCheckRollup|body|title/u, 'nothing but what moves')
  for (const moved of [{ pushedAt: '2026-10-19T01:00:00Z' }, { defaultBranchRef: { name: 'trunk' } }, { heads: { totalCount: 2 } }, { tags: { totalCount: 2 } },
    { pullRequests: { totalCount: 5, nodes: [{ updatedAt: '2026-10-19T02:00:00Z' }] } }, { issues: { totalCount: 1, nodes: [{ updatedAt: '2026-10-19T02:00:00Z' }] } }]) {
    told = stampAnswer(moved)
    const now = (await repositoryStamp('org/repo', 'token')).stamp
    assert.notEqual(now, stamp, JSON.stringify(moved))
    assert.equal(besideIssues(now) === besideIssues(stamp), 'issues' in moved, JSON.stringify(moved))
  }
  // One telling no counts tells nothing.
  told = stampAnswer({ issues: null })
  await assert.rejects(repositoryStamp('org/repo', 'token'), { message: 'github-malformed' })
  told = { data: { repository: null } }
  await assert.rejects(repositoryStamp('org/repo', 'token'), { message: 'github-not-found' })
})
