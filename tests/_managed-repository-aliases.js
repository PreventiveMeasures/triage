import assert from 'node:assert/strict'
import { setup } from './_managed-mutation-safety.js'
import { sidOf } from './_managed-reviewers.js'
import { ourRepositoryNames } from '../server-managed/repository-aliases.ts'

export async function checkRepositoryAliases(db) {
  const session = await setup(db), sid = sidOf(session)
  const root = await db.saveRepositoryAlias(sid, null, { oldRepo: 'https://github.com/Org/Old', oldPath: '', repoId: 2, newPath: './projects/a/' })
  assert.deepEqual(root, { id: root.id, oldRepo: 'org/old', oldPath: '', repoId: 2, newPath: 'projects/a' })
  const nested = await db.saveRepositoryAlias(sid, null, { oldRepo: 'org/old', oldPath: 'a/', repoId: 1, newPath: '' })
  assert.deepEqual(await db.getRepositoryImportLocation('ORG/OLD', ''), { repoId: 2, directory: 'projects/a' })
  assert.deepEqual(await db.getRepositoryImportLocation('org/old', 'a/src'), { repoId: 1, directory: 'src' })
  const inferred = await db.saveRepositoryAlias(sid, null, { oldRepo: 'org/c', oldPath: 'a', repoId: 2, newPath: 'projects/a' })
  assert.deepEqual(await db.getRepositoryImportLocation('org/c', '', 'a/src'), { repoId: 2, directory: 'projects' })
  assert.deepEqual(await db.getRepositoryImportLocation('org/c', '', 'another'), { repoId: null, directory: '' })
  await db.deleteRepositoryAlias(sid, inferred.id)
  assert.deepEqual(await db.getRepositoryImportLocation('org/old', 'another/src'), { repoId: 2, directory: 'projects/a/another/src' })
  assert.deepEqual(await db.getRepositoryImportLocation('org/repo1', 'src'), { repoId: 1, directory: 'src' })
  assert.deepEqual(await db.getRepositoryImportLocation('org/missing', ''), { repoId: null, directory: '' })
  assert.equal((await db.listRepositoryAliases()).length, 2)
  await assert.rejects(db.saveRepositoryAlias(sid, null, { ...nested, oldRepo: 'ORG/OLD', oldPath: './a/' }), /alias-exists/u)
  for (const field of ['oldPath', 'newPath']) {
    for (const bad of ['../src', 'a/../b', ' leading', 'trailing ', 'a\\b', 'a\nb', 2]) {
      await assert.rejects(db.saveRepositoryAlias(sid, null, { ...root, [field]: bad }), /bad-directory/u)
    }
  }
  await assert.rejects(db.saveRepositoryAlias(sid, null, { ...root, oldRepo: 'not-a-repo' }), /bad-old-repo/u)
  await assert.rejects(db.saveRepositoryAlias(sid, null, { ...root, repoId: 3 }), /bad-repo/u)
  const edited = await db.saveRepositoryAlias(sid, nested.id, { ...nested, newPath: 'moved' })
  assert.equal(edited.id, nested.id)
  assert.deepEqual(await db.getRepositoryImportLocation('org/old', 'a/src'), { repoId: 1, directory: 'moved/src' })
  await db.deactivateRepo(1)
  assert.deepEqual(await db.getRepositoryImportLocation('org/old', 'a/src'), { repoId: null, directory: 'moved/src' })
  await assert.rejects(db.saveRepositoryAlias(sid, nested.id, nested), /bad-repo/u)
  await db.deleteRepo(1)
  assert.deepEqual((await db.listRepositoryAliases()).map(row => ({ ...row })), [root], 'removing a destination removes its aliases')
  await db.setUserRole(session.userId, 'manage')
  await assert.rejects(db.saveRepositoryAlias(sid, root.id, root), /forbidden/u)
  await assert.rejects(db.deleteRepositoryAlias(sid, root.id), /forbidden/u)
  await db.setUserRole(session.userId, 'admin')
  await db.deleteRepositoryAlias(sid, root.id)
  assert.deepEqual(await db.listRepositoryAliases(), [])
}

// A repository GitHub renamed or transferred is renamed here, its old name an
// alias of the whole of it, but where GitHub gives that name to another
// repository, or something here has it: a repository connected, active or
// not, or an alias of a whole repository.
export async function checkRepositoryRenames(db) {
  const session = await setup(db), sid = sidOf(session)
  const connect = (repoId, fullName) => db.selectRepo({ repoId, fullName, private: false, installationId: null, defaultBranch: 'main',
    htmlUrl: `https://github.com/${fullName}`, addedBy: session.userId }, Date.now())
  const rename = (repoId, from, fullName, redirected = true) => db.renameRepository({ repoId, fullName, htmlUrl: `https://github.com/${fullName}` }, from, redirected)
  const named = async repoId => (await db.listAllRepos()).find(repo => repo.repoId === repoId)
  const aliases = async () => (await db.listRepositoryAliases()).map(({ id: _id, ...alias }) => ({ ...alias }))
  const whole = (oldRepo, repoId) => ({ oldRepo, oldPath: '', repoId, newPath: '' })

  assert.equal(await rename(1, 'org/repo1', 'Org/Renamed'), true)
  assert.equal((await named(1)).fullName, 'Org/Renamed')
  assert.equal((await named(1)).htmlUrl, 'https://github.com/Org/Renamed')
  assert.deepEqual(await aliases(), [whole('org/repo1', 1)])
  for (const github of ['org/repo1', 'ORG/RENAMED']) assert.deepEqual(await db.getRepositoryImportLocation(github, 'src'), { repoId: 1, directory: 'src' })
  assert.equal(await rename(1, 'org/repo1', 'org/other'), false, 'no longer of the name it was renamed from')
  assert.equal((await named(1)).fullName, 'Org/Renamed')
  assert.equal(await rename(1, 'Org/Renamed', 'org/renamed'), true)
  assert.equal((await named(1)).fullName, 'org/renamed')
  assert.deepEqual(await aliases(), [whole('org/repo1', 1)], 'none of its name in another case')

  // Another repository connected by that name, though inactive: none.
  await connect(3, 'org/shared')
  await db.deactivateRepo(3)
  await connect(4, 'Org/Shared')
  assert.equal(await rename(4, 'Org/Shared', 'org/four'), true)
  assert.deepEqual(await aliases(), [whole('org/repo1', 1)])

  // An alias of the whole of that name: kept as it is. One of a directory in
  // it only: the alias of the whole beside it, which it is more specific than.
  const legacy = await db.saveRepositoryAlias(sid, null, { oldRepo: 'org/repo2', oldPath: '', repoId: 1, newPath: 'two' })
  assert.equal(await rename(2, 'org/repo2', 'org/second'), true)
  assert.deepEqual(await aliases(), [whole('org/repo1', 1), { oldRepo: legacy.oldRepo, oldPath: '', repoId: 1, newPath: 'two' }])
  await db.saveRepositoryAlias(sid, null, { oldRepo: 'org/second', oldPath: 'sub', repoId: 1, newPath: '' })
  assert.equal(await rename(2, 'org/second', 'org/third'), true)
  assert.deepEqual((await aliases()).filter(alias => alias.oldRepo === 'org/second'),
    [whole('org/second', 2), { oldRepo: 'org/second', oldPath: 'sub', repoId: 1, newPath: '' }])
  assert.deepEqual(await db.getRepositoryImportLocation('org/second', 'sub/x'), { repoId: 1, directory: 'x' })
  assert.deepEqual(await db.getRepositoryImportLocation('org/second', 'other'), { repoId: 2, directory: 'other' })

  // GitHub gives the old name to another repository since: none.
  assert.equal(await rename(2, 'org/third', 'org/fourth', false), true)
  assert.ok(!(await aliases()).some(alias => alias.oldRepo === 'org/third'))

  // Our names: as connected, and each alias's of an active repository.
  assert.deepEqual(new Set(await ourRepositoryNames(db)), new Set(['org/renamed', 'org/fourth', 'org/four', 'org/repo1', 'org/repo2', 'org/second']))
  await db.deactivateRepo(2)
  assert.deepEqual(new Set(await ourRepositoryNames(db)), new Set(['org/renamed', 'org/four', 'org/repo1', 'org/repo2', 'org/second']),
    'org/second still by its alias of a directory, to repository 1')

  // Another repository takes the old name since, connected or renamed to it: the
  // name is its own, but where an administrator maps it while it has it.
  const located = async github => (await db.getRepositoryImportLocation(github, 'src')).repoId
  await connect(11, 'org/app')
  await connect(12, 'org/app-next')
  assert.equal(await rename(11, 'org/app', 'org/app-legacy'), true)
  assert.equal(await located('org/app'), 11)
  assert.equal(await rename(12, 'org/app-next', 'Org/App'), true)
  assert.deepEqual([await located('org/app'), await located('org/app-next')], [12, 12])
  await connect(13, 'org/lib')
  assert.equal(await rename(13, 'org/lib', 'org/lib-old'), true)
  await db.saveRepositoryAlias(sid, null, { oldRepo: 'org/lib', oldPath: 'sub', repoId: 11, newPath: '' })
  await connect(14, 'Org/Lib')
  assert.equal(await located('org/lib'), 14)
  assert.deepEqual((await aliases()).filter(alias => alias.oldRepo === 'org/lib'), [{ oldRepo: 'org/lib', oldPath: 'sub', repoId: 11, newPath: '' }])
  await db.saveRepositoryAlias(sid, null, whole('org/lib', 13))
  await connect(14, 'org/lib')
  assert.equal(await rename(14, 'org/lib', 'Org/Lib'), true)
  assert.equal(await located('org/lib'), 13)
}
