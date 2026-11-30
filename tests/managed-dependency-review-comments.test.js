// The comment a host formats of one's own dependency reviews, for a copy
// button to give (server-managed/dependency-review-comments.ts,
// reviewed-dependencies.ts formatDependencyReviews): of a review, or of
// those of the versions a pull request adds; given one's own published
// reviews alone, never another's, a draft or a revoked one, however asked;
// none told where it formats none, or fails.
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { test } from 'node:test'
import { formattedPull as copyOfPull, withFormatted } from '../server-managed/dependency-review-comments.ts'
import { askedOf } from '../server-managed/pull-dependency-reviews.ts'

// A pull request's comment to copy, its text alone (copyOfPull's versions told apart).
const formattedPull = async (...args) => (await copyOfPull(...args))?.text ?? null
const sri = text => `sha512-${createHash('sha512').update(text).digest('base64')}`
const sha1 = text => createHash('sha1').update(text).digest('hex')
const review = (id, more = {}) => ({ id, user: 'me', userLogin: 'grace', ecosystem: 'npm', package: 'ms', version: '2.1.3', integrity: sri('ms@2.1.3'),
  basePackage: 'ms', baseVersion: '2.1.2', baseIntegrity: sri('ms@2.1.2'), shasum: sha1('ms@2.1.3'), baseShasum: sha1('ms@2.1.2'), time: 1, revision: 1, publishedAt: 100, revokedAt: null, teams: [], files: ['index.js'],
  nonTextFiles: [], coverage: 'full', checkedFiles: 1, totalFiles: 1, verdictLimit: 'accept', status: 'accept-with-nits', comment: 'Fine.',
  entries: [{ id: 'e1', file: 'index.js', status: 'accept-with-nits', comment: 'Rename it.', time: 1 }, { id: 'e2', file: 'old.js', status: null, comment: '', time: 1 }], ...more })

test('each of one\'s own published reviews is formatted alone, as the host formats it; another\'s, a draft and a revoked one never asked of', async () => {
  const given = []
  const reviewed = { lookup: () => Promise.resolve(false), formatDependencyReviews: input => { given.push(input); return Promise.resolve(`Reviewed ${input.reviews[0].new.name}`) } }
  const reviews = [review('mine'), review('theirs', { user: 'them' }), review('draft', { publishedAt: null, status: null }), review('revoked', { revokedAt: 200 })]
  const formatted = await withFormatted(reviewed, 'me', reviews)
  assert.deepEqual(formatted.map(one => [one.id, one.formatted ?? null]), [['mine', 'Reviewed ms'], ['theirs', null], ['draft', null], ['revoked', null]])
  assert.deepEqual(given, [{ reviews: [{ ecosystem: 'npm', old: { name: 'ms', version: '2.1.2', integrity: sri('ms@2.1.2'), shasum: sha1('ms@2.1.2') },
    new: { name: 'ms', version: '2.1.3', integrity: sri('ms@2.1.3'), shasum: sha1('ms@2.1.3') }, status: 'accept-with-nits', coverage: 'full', comment: 'Fine.',
    files: [{ path: 'index.js', status: 'accept-with-nits', comment: 'Rename it.' }], reviewer: 'grace', publishedAt: 100 }] }],
  'its versions, with the integrity and shasum of each tarball reviewed, verdict, coverage and each file\'s, as given; a file neither checked nor commented on left out')
  assert.equal((await withFormatted(reviewed, 'me', [review('whole', { basePackage: null, baseVersion: null, baseIntegrity: null, baseShasum: null, coverage: 'partial' })]))[0].formatted, 'Reviewed ms')
  assert.deepEqual([given.at(-1).reviews[0].old, given.at(-1).reviews[0].coverage], [null, 'partial'])
  await withFormatted(reviewed, 'me', [review('unknown', { shasum: null, baseShasum: null })])
  assert.deepEqual([given.at(-1).reviews[0].old, given.at(-1).reviews[0].new], [{ name: 'ms', version: '2.1.2', integrity: sri('ms@2.1.2') },
    { name: 'ms', version: '2.1.3', integrity: sri('ms@2.1.3') }], 'no shasum where the review kept none')
  await withFormatted(reviewed, 'me', [review('patched', { patchHash: 'patch' })])
  assert.equal(given.at(-1).reviews[0].new.patchHash, 'patch', 'a patched version\'s review with its patch')

  for (const answer of [() => Promise.resolve(''), () => Promise.resolve('  '), () => Promise.resolve(null), () => Promise.resolve(undefined), () => Promise.resolve(3),
    () => Promise.reject(new Error('down'))]) {
    const [one] = await withFormatted({ lookup: reviewed.lookup, formatDependencyReviews: answer }, 'me', [review('mine')])
    assert.equal(Object.hasOwn(one, 'formatted'), false)
  }
  assert.equal((await withFormatted({ lookup: reviewed.lookup }, 'me', reviews)), reviews, 'none registered, none formatted')
})

test('a pull request\'s, of one\'s own published reviews of the versions it adds, as its lockfile locks them, never another\'s however the store answers', async () => {
  const pkg = { name: 'ms', version: '2.1.3', source: 'registry', integrity: sri('ms@2.1.3'), shasum: 'abc', patchHash: 'patch', lockfile: 'pnpm', was: ['2.1.2'] }
  const told = { base: 'c'.repeat(40), head: 'b'.repeat(40), cut: false, lockfiles: [{ paths: ['pnpm-lock.yaml'], more: 0, moreLocked: 0, added: [pkg], locked: [pkg] },
    { paths: ['web/yarn.lock'], error: 'lockfile-unreadable' }] }
  const published = (id, more = {}) => ({ id, package: 'ms', version: '2.1.3', integrity: sri('ms@2.1.3'), patchHash: 'patch', basePackage: 'ms', baseVersion: '2.1.2',
    reviewer: 'me', status: 'accept', full: true, time: 1, ...more })
  // Those it isn't of, or not one's own, later than one's own of it.
  const state = { required: 1, since: null, canReview: true, lockfiles: { mode: 'exclude', paths: [] }, reviews: [published('mine', { time: 2 }), published('theirs', { reviewer: 'them', time: 9 }),
    published('other-base', { baseVersion: '1.0.0', time: 9 }), published('unpatched', { patchHash: undefined, time: 9 }), published('commented', { id: undefined, comment: true, time: 9 }),
    published('forked', { basePackage: 'ms-fork', baseVersion: '9.0.0', time: 1 })] }
  const asked = []
  // A store answering another's too, which the formatter is never given.
  const db = { listOwnDependencyReviewsById: (user, ids) => { asked.push([user, ids]); return Promise.resolve([review('mine', { patchHash: 'patch' }), review('sneaky', { user: 'them' })]) } }
  const given = []
  const reviewed = { lookup: () => Promise.resolve(false), formatDependencyReviews: input => { given.push(input); return Promise.resolve('Reviewed in #5') } }
  const pullRequest = { repository: 'org/a', number: 5 }
  assert.equal(await formattedPull(reviewed, db, 'me', told, state, pullRequest), 'Reviewed in #5')
  assert.deepEqual(asked, [['me', ['mine']]], 'the latest of those of its versions, of their integrity, patch and a base they were, alone')
  assert.deepEqual([given[0].pullRequest, given[0].reviews.map(one => [one.new.name, one.new.shasum, one.old.shasum, one.new.patchHash])],
    [pullRequest, [['ms', sha1('ms@2.1.3'), sha1('ms@2.1.2'), 'patch']]], 'the shasums the review kept of the tarballs it read, not the lockfile\'s, and the patch it is of')
  assert.equal(await formattedPull(reviewed, db, 'me', told, null, pullRequest), null, 'none where its review is not in effect')
  assert.equal(await formattedPull({ lookup: reviewed.lookup }, db, 'me', told, state, pullRequest), null, 'nor where none is registered')
  assert.equal(await formattedPull(reviewed, db, 'nobody', told, state, pullRequest), null, 'nor for one with no review of its versions')
  assert.equal(asked.length, 1, 'the store asked of none of them')
  await formattedPull(reviewed, db, 'me', told, { ...state, reviews: state.reviews.filter(one => one.id !== 'mine') }, pullRequest)
  assert.deepEqual(asked.at(-1), ['me', ['forked']], 'one compared with another package\'s version too')
  // One compared with the version the host names its base, as its review was told it, too.
  await formattedPull(reviewed, db, 'me', told, state, pullRequest, [], new Map([[askedOf(pkg)[0], { name: 'ms', version: '1.0.0' }]]))
  assert.deepEqual(asked.at(-1), ['me', ['other-base']])
})

test('a pull request\'s reviews are read a page at a time, every one formatted, however many', async () => {
  const pkgs = Array.from({ length: 250 }, (_, at) => ({ name: `lib-${at}`, version: '1.0.0', source: 'registry', integrity: sri(`lib-${at}`), lockfile: 'npm' }))
  const told = { base: 'c'.repeat(40), head: 'b'.repeat(40), cut: false, lockfiles: [{ paths: ['package-lock.json'], more: 0, moreLocked: 0, added: pkgs, locked: pkgs }] }
  const state = { required: 1, since: null, canReview: true, lockfiles: { mode: 'exclude', paths: [] }, reviews: pkgs.map((pkg, at) => ({ id: `r${at}`, package: pkg.name,
    version: '1.0.0', integrity: pkg.integrity, basePackage: null, baseVersion: null, reviewer: 'me', status: 'accept', full: true, time: 1 })) }
  const pages = []
  const db = { listOwnDependencyReviewsById: (user, ids) => {
    pages.push(ids.length)
    return Promise.resolve(ids.map(id => review(id, { package: `lib-${id.slice(1)}`, basePackage: null, baseVersion: null, baseIntegrity: null })))
  } }
  let given = null
  const reviewed = { lookup: () => Promise.resolve(false), formatDependencyReviews: input => { given = input; return Promise.resolve(`${input.reviews.length} reviewed`) } }
  assert.equal(await formattedPull(reviewed, db, 'me', told, state, { repository: 'org/a', number: 5 }), '250 reviewed')
  assert.deepEqual([pages, given.reviews.length], [[200, 50], 250])
})


test('a pull request\'s leaves out one\'s reviews of the versions the host\'s lookup passes already, whatever its comments review; nothing to copy where it passes them all', async () => {
  const pkgs = ['kept', 'vouched', 'unanswered'].map(name => ({ name, version: '1.0.0', source: 'registry', integrity: sri(name), lockfile: 'npm' }))
  // The same version locked another way too, which the host doesn't pass.
  const twice = { name: 'vouched-once', version: '1.0.0', source: 'registry', integrity: sri('vouched-once'), lockfile: 'npm' }
  const told = { base: 'c'.repeat(40), head: 'b'.repeat(40), cut: false, lockfiles: [{ paths: ['package-lock.json'], more: 0, moreLocked: 0, added: [...pkgs, twice], locked: [...pkgs, twice] },
    { paths: ['web/yarn.lock'], more: 0, moreLocked: 0, added: [{ ...twice, lockfile: 'yarn1' }], locked: [{ ...twice, lockfile: 'yarn1' }] }] }
  const state = { required: 1, since: null, canReview: true, lockfiles: { mode: 'exclude', paths: [] }, reviews: [...pkgs, twice].map(pkg => ({ id: pkg.name, package: pkg.name,
    version: '1.0.0', integrity: pkg.integrity, basePackage: null, baseVersion: null, reviewer: 'me', status: 'accept', full: true, time: 1 })) }
  const db = { listOwnDependencyReviewsById: (user, ids) => Promise.resolve(ids.map(id => review(id, { package: id, basePackage: null, baseVersion: null, baseIntegrity: null }))) }
  const looked = []
  const lookup = dependency => {
    looked.push(`${dependency.name}:${dependency.lockfile}`)
    if (dependency.name === 'unanswered') return Promise.reject(new Error('down'))
    return Promise.resolve(dependency.name === 'vouched' || (dependency.name === 'vouched-once' && dependency.lockfile === 'npm'))
  }
  let given = null
  const reviewed = { lookup, formatDependencyReviews: input => { given = input; return Promise.resolve(`${input.reviews.length} reviewed`) } }
  assert.equal(await formattedPull(reviewed, db, 'me', told, state, { repository: 'org/a', number: 5 }), '3 reviewed')
  assert.deepEqual(given.reviews.map(one => one.new.name).toSorted(), ['kept', 'unanswered', 'vouched-once'],
    'one it passes left out; one it fails to answer of, and one it passes as one lockfile locks it but not another, kept')
  assert.deepEqual(looked.toSorted(), ['kept:npm', 'unanswered:npm', 'vouched-once:npm', 'vouched-once:yarn1', 'vouched:npm'], 'asked of each version reviewed, as locked, once')

  let formatted = 0
  const all = { lookup: () => Promise.resolve(true), formatDependencyReviews: () => { formatted++; return Promise.resolve('Reviewed') } }
  assert.equal(await formattedPull(all, db, 'me', told, state, { repository: 'org/a', number: 5 }), null)
  assert.equal(formatted, 0, 'the host asked to format none')
})

test('a pull request\'s leaves out one\'s reviews its own comments there make already, accepting it as they do, with nits or without, a later one rejecting it too; another\'s comments, or one\'s holding it otherwise, leave it in', async () => {
  const pkgs = ['posted', 'theirs', 'changed', 'unposted', 'superseded', 'nits'].map(name => ({ name, version: '1.0.0', source: 'registry', integrity: sri(name), lockfile: 'npm' }))
  const told = { base: 'c'.repeat(40), head: 'b'.repeat(40), cut: false, lockfiles: [{ paths: ['package-lock.json'], more: 0, moreLocked: 0, added: pkgs, locked: pkgs }] }
  const published = (pkg, more = {}) => ({ package: pkg.name, version: '1.0.0', integrity: pkg.integrity, basePackage: null, baseVersion: null, reviewer: 'me', login: 'grace', status: 'accept',
    full: true, time: 1, ...more })
  const state = { required: 2, since: null, canReview: true, lockfiles: { mode: 'exclude', paths: [] }, reviews: pkgs.map(pkg => published(pkg, { id: pkg.name })) }
  // The reviews its comments make: one's own of the first, another's of the second, one's own of the third asking for changes; of the fifth
  // one's own acceptance, then their later rejection, which posted it all the same; and of the last one's acceptance with nits, as a host may
  // read a comment's one verdict of each version it tells.
  const commented = [published(pkgs[0], { comment: true }), published(pkgs[1], { comment: true, reviewer: 'them' }), published(pkgs[2], { comment: true, status: 'request-changes' }),
    published(pkgs[4], { comment: true, time: 5 }), published(pkgs[4], { comment: true, status: 'reject', time: 9 }), published(pkgs[5], { comment: true, status: 'accept-with-nits' })]
  const db = { listOwnDependencyReviewsById: (user, ids) => Promise.resolve(ids.map(id => review(id, { package: id, basePackage: null, baseVersion: null, baseIntegrity: null, status: 'accept' }))) }
  let given = null
  const reviewed = { lookup: () => Promise.resolve(false), formatDependencyReviews: input => { given = input; return Promise.resolve(`${input.reviews.length} reviewed`) } }
  const pullRequest = { repository: 'org/a', number: 5 }
  assert.equal(await formattedPull(reviewed, db, 'me', told, state, pullRequest, commented), '3 reviewed')
  assert.deepEqual(given.reviews.map(one => one.new.name), ['theirs', 'changed', 'unposted'], 'one their comments there made already left out, though a later one rejects it, and one read as accepted with nits')
  assert.equal(await formattedPull(reviewed, db, 'me', told, state, pullRequest), '6 reviewed', 'all of them where its comments make none')
  assert.equal(await formattedPull(reviewed, db, 'me', told, state, pullRequest, pkgs.map(pkg => published(pkg, { comment: true }))), null, 'nothing to copy once its comments make them all')
})

test('a pull request\'s gives one\'s latest review of a version alone, an older one never, left out once its comments make its verdict', async () => {
  const pkg = { name: 'ms', version: '2.1.3', source: 'registry', integrity: sri('ms@2.1.3'), lockfile: 'npm' }
  const fresh = { name: 'fresh', version: '1.0.0', source: 'registry', integrity: sri('fresh'), lockfile: 'npm' }
  const told = { base: 'c'.repeat(40), head: 'b'.repeat(40), cut: false, lockfiles: [{ paths: ['package-lock.json'], more: 0, moreLocked: 0, added: [pkg, fresh], locked: [pkg, fresh] }] }
  const published = (id, of, status, time, more = {}) => ({ id, package: of.name, version: of.version, integrity: of.integrity, basePackage: null, baseVersion: null, reviewer: 'me',
    login: 'grace', status, full: true, time, ...more })
  // Two of ms, the later one continued from the earlier, of another verdict; one of fresh.
  const state = { required: 1, since: null, canReview: true, lockfiles: { mode: 'exclude', paths: [] },
    reviews: [published('older', pkg, 'accept-with-nits', 1), published('newer', pkg, 'accept', 2), published('fresh', fresh, 'accept', 3)] }
  const db = { listOwnDependencyReviewsById: (user, ids) => Promise.resolve(state.reviews.filter(one => ids.includes(one.id))
    .map(one => review(one.id, { package: one.package, version: one.version, integrity: one.integrity, basePackage: null, baseVersion: null, baseIntegrity: null, status: one.status }))) }
  const reviewed = { lookup: () => Promise.resolve(false), parseComments: () => Promise.resolve([]),
    formatDependencyReviews: input => Promise.resolve(input.reviews.map(one => `${one.new.name} ${one.status}`).join(', ')) }
  const pullRequest = { repository: 'org/a', number: 5 }
  const ask = commented => formattedPull(reviewed, db, 'me', told, state, pullRequest, commented)
  const made = (of, status) => published(undefined, of, status, 9, { comment: true })
  assert.equal(await ask([]), 'ms accept, fresh accept', 'the latest of ms alone where its comments make none')
  // Both of ms posted in one comment, as copied before only the latest was, each read back as of it, as late, the first standing; so too where the host
  // tells no time, every comment of theirs as late. The latest one's verdict among them, accepting it as the first does, it is posted: again, it would tell the same.
  const both = [made(pkg, 'accept-with-nits'), made(pkg, 'accept')]
  assert.equal(await ask(both), 'fresh accept', 'fresh\'s alone, not yet posted')
  assert.equal(await ask([...both, made(fresh, 'accept')]), null, 'nothing to copy once all of them are posted, in the same comment')
  assert.equal(await ask([made(pkg, 'accept'), made(fresh, 'accept')]), null, 'nothing once the latest one is posted')
  // Read as the older one's verdict alone, accepting it as the latest one does: posting that again would change nothing of its review.
  assert.equal(await ask([made(pkg, 'accept-with-nits'), made(fresh, 'accept')]), null)
})

test('a pull request\'s gives none of one\'s reviews posted in one comment its host reads as one verdict of each version, accepting them all with nits as one of them does', async () => {
  const pkgs = ['a', 'b', 'c', 'd', 'nits'].map(name => ({ name, version: '1.0.0', source: 'registry', integrity: sri(name), lockfile: 'npm' }))
  const told = { base: 'c'.repeat(40), head: 'b'.repeat(40), cut: false, lockfiles: [{ paths: ['package-lock.json'], more: 0, moreLocked: 0, added: pkgs, locked: pkgs }] }
  const published = (pkg, more = {}) => ({ package: pkg.name, version: '1.0.0', integrity: pkg.integrity, basePackage: null, baseVersion: null, reviewer: 'me', login: 'grace',
    status: pkg.name === 'nits' ? 'accept-with-nits' : 'accept', full: true, time: 1, ...more })
  const state = { required: 2, since: null, canReview: true, lockfiles: { mode: 'exclude', paths: [] }, reviews: pkgs.map(pkg => published(pkg, { id: pkg.name })) }
  const db = { listOwnDependencyReviewsById: (user, ids) => Promise.resolve(ids.map(id => review(id, { package: id, basePackage: null, baseVersion: null, baseIntegrity: null }))) }
  const reviewed = { lookup: () => Promise.resolve(false), parseComments: () => Promise.resolve([]), formatDependencyReviews: input => Promise.resolve(`${input.reviews.length} reviewed`) }
  const commented = pkgs.map(pkg => published(pkg, { comment: true, status: 'accept-with-nits', time: 5 }))
  assert.equal(await formattedPull(reviewed, db, 'me', told, state, { repository: 'org/a', number: 5 }, commented), null)
  // Read so, one rejected since is given, as the comment no longer stands where it does.
  state.reviews.push(published(pkgs[0], { id: 'a-rejected', status: 'reject', time: 7 }))
  assert.equal(await formattedPull(reviewed, db, 'me', told, state, { repository: 'org/a', number: 5 }, commented), '1 reviewed')
})

test('a pull request\'s gives one\'s latest review again where a comment telling it beside another verdict, as late, reads as passing it otherwise', async () => {
  const pkg = { name: 'ms', version: '2.1.3', source: 'registry', integrity: sri('ms@2.1.3'), lockfile: 'npm' }
  const told = { base: 'c'.repeat(40), head: 'b'.repeat(40), cut: false, lockfiles: [{ paths: ['package-lock.json'], more: 0, moreLocked: 0, added: [pkg], locked: [pkg] }] }
  const published = (id, status, time, more = {}) => ({ id, package: 'ms', version: '2.1.3', integrity: pkg.integrity, basePackage: null, baseVersion: null, reviewer: 'me', login: 'grace',
    status, full: true, time, ...more })
  const ask = (reviews, commented) => formattedPull({ lookup: () => Promise.resolve(false), parseComments: () => Promise.resolve([]),
    formatDependencyReviews: input => Promise.resolve(input.reviews.map(one => one.status).join(', ')) },
  { listOwnDependencyReviewsById: (user, ids) => Promise.resolve(reviews.filter(one => ids.includes(one.id)).map(one => review(one.id, { status: one.status }))) },
  'me', told, { required: 1, since: null, canReview: true, lockfiles: { mode: 'exclude', paths: [] }, reviews }, { repository: 'org/a', number: 5 }, commented)
  const made = (status, time = 9) => published(undefined, status, time, { comment: true })
  // Accepted, then rejected, both posted in one comment, the acceptance first.
  const rejected = [published('first', 'accept', 1), published('revised', 'reject', 2)]
  assert.equal(await ask(rejected, [made('accept'), made('reject')]), 'reject', 'read as accepting it, its rejection given')
  assert.equal(await ask(rejected, [made('reject'), made('accept')]), null, 'read as rejecting it, nothing')
  assert.equal(await ask(rejected, [made('accept'), made('reject'), made('reject', 10)]), null, 'nothing once posted again, standing')
  // Rejected, then accepted, the rejection first: read as holding it, their acceptance given.
  const accepted = [published('first', 'reject', 1), published('revised', 'accept', 2)]
  assert.equal(await ask(accepted, [made('reject'), made('accept')]), 'accept')
  assert.equal(await ask(accepted, [made('accept'), made('reject')]), null)
})

test('a pull request\'s gives one\'s review continued in a new one, of the same verdict, with its new comment, alone; its version locked twice, once', async () => {
  const pkg = { name: 'ms', version: '2.1.3', source: 'registry', integrity: sri('ms@2.1.3'), lockfile: 'npm' }
  const told = { base: 'c'.repeat(40), head: 'b'.repeat(40), cut: false, lockfiles: [{ paths: ['package-lock.json'], more: 0, moreLocked: 0, added: [pkg], locked: [pkg] },
    { paths: ['web/yarn.lock'], more: 0, moreLocked: 0, added: [{ ...pkg, lockfile: 'yarn1' }], locked: [{ ...pkg, lockfile: 'yarn1' }] }] }
  const published = (id, time) => ({ id, package: 'ms', version: '2.1.3', integrity: pkg.integrity, basePackage: null, baseVersion: null, reviewer: 'me', login: 'grace',
    status: 'accept', full: true, time })
  // The revision published after the review it was continued from, listed first.
  const state = { required: 1, since: null, canReview: true, lockfiles: { mode: 'exclude', paths: [] }, reviews: [published('revised', 7), published('first', 3)] }
  const comments = { revised: 'Fine, the timer reads well too.', first: 'Fine.' }
  const asked = []
  const db = { listOwnDependencyReviewsById: (user, ids) => {
    asked.push(ids)
    return Promise.resolve(state.reviews.filter(one => ids.includes(one.id)).map(one => review(one.id, { basePackage: null, baseVersion: null, baseIntegrity: null, status: 'accept',
      comment: comments[one.id], publishedAt: one.time })))
  } }
  const reviewed = { lookup: () => Promise.resolve(false), parseComments: () => Promise.resolve([]),
    formatDependencyReviews: input => Promise.resolve(input.reviews.map(one => one.comment).join(' / ')) }
  assert.equal(await formattedPull(reviewed, db, 'me', told, state, { repository: 'org/a', number: 5 }), 'Fine, the timer reads well too.')
  assert.deepEqual(asked, [['revised']], 'the one it was continued from never read')
})

test('a pull request\'s gives none of one\'s reviews of a version their latest doesn\'t accept, compared with a version it doesn\'t replace, as it holds those before it', async () => {
  const pkg = { name: 'ms', version: '2.1.3', source: 'registry', integrity: sri('ms@2.1.3'), lockfile: 'npm', was: ['2.1.2'] }
  const told = { base: 'c'.repeat(40), head: 'b'.repeat(40), cut: false, lockfiles: [{ paths: ['package-lock.json'], more: 0, moreLocked: 0, added: [pkg], locked: [pkg] }] }
  const published = (id, baseVersion, status, time) => ({ id, package: 'ms', version: '2.1.3', integrity: pkg.integrity, basePackage: 'ms', baseVersion, reviewer: 'me', login: 'grace',
    status, full: true, time })
  const db = { listOwnDependencyReviewsById: (user, ids) => Promise.resolve(ids.map(id => review(id))) }
  const asking = more => ({ lookup: () => Promise.resolve(false), formatDependencyReviews: input => Promise.resolve(`${input.reviews.length} reviewed`), ...more })
  const ask = (reviewed, reviews) => formattedPull(reviewed, db, 'me', told, { required: 1, since: null, canReview: true, lockfiles: { mode: 'exclude', paths: [] }, reviews },
    { repository: 'org/a', number: 5 })
  for (const status of ['request-changes', 'reject']) {
    const reviews = [published('accepted', '2.1.2', 'accept', 1), published('since', '1.0.0', status, 2)]
    assert.equal(await ask(asking(), reviews), null, `the acceptance against the version it replaced held by a later ${status}`)
    assert.equal(await ask(asking({ parseComments: () => Promise.resolve([]) }), reviews), '1 reviewed', 'the latest given where the host reads comments')
  }
})

test('a pull request\'s gives one\'s latest review where their latest comment there stands elsewhere, though an older one made its verdict; none where they commented since, not accepting what it accepts', async () => {
  const pkg = { name: 'ms', version: '2.1.3', source: 'registry', integrity: sri('ms@2.1.3'), lockfile: 'npm' }
  const told = { base: 'c'.repeat(40), head: 'b'.repeat(40), cut: false, lockfiles: [{ paths: ['package-lock.json'], more: 0, moreLocked: 0, added: [pkg], locked: [pkg] }] }
  const published = (id, status, time, more = {}) => ({ id, package: 'ms', version: '2.1.3', integrity: pkg.integrity, basePackage: null, baseVersion: null, reviewer: 'me', login: 'grace',
    status, full: true, time, ...more })
  // Rejected, accepted, and rejected again, each but the last posted.
  const state = { required: 1, since: null, canReview: true, lockfiles: { mode: 'exclude', paths: [] },
    reviews: [published('first', 'reject', 1), published('second', 'accept', 3), published('third', 'reject', 5)] }
  const db = { listOwnDependencyReviewsById: (user, ids) => Promise.resolve(state.reviews.filter(one => ids.includes(one.id)).map(one => review(one.id, { status: one.status }))) }
  const reviewed = { lookup: () => Promise.resolve(false), parseComments: () => Promise.resolve([]),
    formatDependencyReviews: input => Promise.resolve(input.reviews.map(one => one.status).join(', ')) }
  const ask = commented => formattedPull(reviewed, db, 'me', told, state, { repository: 'org/a', number: 5 }, commented)
  const made = (status, time) => published(undefined, status, time, { comment: true })
  assert.equal(await ask([made('reject', 2), made('accept', 4)]), 'reject', 'their comments accepting it, as their latest does')
  assert.equal(await ask([made('reject', 2), made('accept', 4), made('reject', 6)]), null, 'nothing once posted')
  assert.equal(await ask([made('reject', 2), made('accept', 6)]), 'reject', 'an acceptance posted since, an older review\'s, given the latest all the same')
  // Their latest accepting it, a comment since rejecting it: it holds the review before it, never undone by copying it.
  state.reviews.pop()
  assert.equal(await ask([made('reject', 2), made('request-changes', 6)]), null, 'nothing where they commented since, not accepting it')
  assert.equal(await ask([made('reject', 2), made('request-changes', 2.5)]), 'accept', 'their acceptance given, later than their comments')
})

test('a pull request\'s gives one\'s review compared with a version it doesn\'t replace only where the host reads comments, what it was compared with then the host\'s to weigh', async () => {
  const pkg = { name: 'fresh', version: '1.0.0', source: 'registry', integrity: sri('fresh'), lockfile: 'npm' }
  const told = { base: 'c'.repeat(40), head: 'b'.repeat(40), cut: false, lockfiles: [{ paths: ['package-lock.json'], more: 0, moreLocked: 0, added: [pkg], locked: [pkg] }] }
  // Of a package new to its lockfiles, compared with an older version of it.
  const state = { required: 1, since: null, canReview: true, lockfiles: { mode: 'exclude', paths: [] }, reviews: [{ id: 'against', package: 'fresh', version: '1.0.0', integrity: pkg.integrity,
    basePackage: 'fresh', baseVersion: '0.9.0', reviewer: 'me', login: 'grace', status: 'accept', full: true, time: 1 }] }
  const db = { listOwnDependencyReviewsById: (user, ids) => Promise.resolve(ids.map(id => review(id, { package: 'fresh', version: '1.0.0', baseVersion: '0.9.0' }))) }
  const hooks = more => ({ lookup: () => Promise.resolve(false), formatDependencyReviews: input => Promise.resolve(`${input.reviews.length} reviewed`), ...more })
  const pullRequest = { repository: 'org/a', number: 5 }
  assert.equal(await formattedPull(hooks(), db, 'me', told, state, pullRequest), null, 'not where reviews published here count, as it counts for nothing there')
  assert.equal(await formattedPull(hooks({ parseComments: () => Promise.resolve([]) }), db, 'me', told, state, pullRequest), '1 reviewed')
})

test('a pull request\'s is told with the versions it is of, each once, as the client tells them: those wanting it, by their patch too', async () => {
  const pkgs = [{ name: 'ms', version: '2.1.3', source: 'registry', integrity: sri('ms@2.1.3'), lockfile: 'npm' },
    { name: 'patched', version: '1.0.0', source: 'registry', integrity: sri('patched'), patchHash: 'ab'.repeat(32), lockfile: 'pnpm' },
    { name: 'vouched', version: '1.0.0', source: 'registry', integrity: sri('vouched'), lockfile: 'npm' },
    { name: 'posted', version: '1.0.0', source: 'registry', integrity: sri('posted'), lockfile: 'npm' }]
  // ms locked twice, in two lockfiles.
  const told = { base: 'c'.repeat(40), head: 'b'.repeat(40), cut: false, lockfiles: [{ paths: ['package-lock.json'], more: 0, moreLocked: 0, added: pkgs, locked: pkgs },
    { paths: ['web/package-lock.json'], more: 0, moreLocked: 0, added: [pkgs[0]], locked: [pkgs[0]] }] }
  const published = (pkg, more = {}) => ({ id: pkg.name, package: pkg.name, version: pkg.version, integrity: pkg.integrity, ...pkg.patchHash ? { patchHash: pkg.patchHash } : {},
    basePackage: null, baseVersion: null, reviewer: 'me', login: 'grace', status: 'accept', full: true, time: 1, ...more })
  const state = { required: 1, since: null, canReview: true, lockfiles: { mode: 'exclude', paths: [] }, reviews: pkgs.map(pkg => published(pkg)) }
  const db = { listOwnDependencyReviewsById: (user, ids) => Promise.resolve(ids.map(id => review(id, { package: id, basePackage: null, baseVersion: null, baseIntegrity: null }))) }
  const reviewed = { lookup: dependency => Promise.resolve(dependency.name === 'vouched'), parseComments: () => Promise.resolve([]),
    formatDependencyReviews: input => Promise.resolve(`${input.reviews.length} reviewed`) }
  const copy = await copyOfPull(reviewed, db, 'me', told, state, { repository: 'org/a', number: 5 }, [{ ...published(pkgs[3]), id: undefined, comment: true }])
  assert.deepEqual(copy, { text: '2 reviewed', versions: [{ name: 'ms', version: '2.1.3' }, { name: 'patched', version: '1.0.0', patch: { hash: 'ab'.repeat(32) } }] },
    'one the host passes, and one posted, of none')
  assert.equal(await copyOfPull({ ...reviewed, formatDependencyReviews: () => Promise.resolve('') }, db, 'me', told, state, { repository: 'org/a', number: 5 }), null,
    'none where the host formats none')
})
