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
import { sri } from './_managed-npm.js'
import { dependenciesOf, locked, lockfile } from './_managed-pull-dependencies.js'

// A pull request's comment to copy, its text alone (copyOfPull's versions told apart).
const formattedPull = async (...args) => (await copyOfPull(...args))?.text ?? null
const sha1 = text => createHash('sha1').update(text).digest('hex')
const review = (id, more = {}) => ({ id, user: 'me', userLogin: 'grace', ecosystem: 'npm', package: 'ms', version: '2.1.3', integrity: sri('ms@2.1.3'),
  basePackage: 'ms', baseVersion: '2.1.2', baseIntegrity: sri('ms@2.1.2'), shasum: sha1('ms@2.1.3'), baseShasum: sha1('ms@2.1.2'), time: 1, revision: 1, publishedAt: 100, revokedAt: null, teams: [], files: ['index.js'],
  nonTextFiles: [], coverage: 'full', checkedFiles: 1, totalFiles: 1, verdictLimit: 'accept', status: 'accept-with-nits', comment: 'Fine.',
  entries: [{ id: 'e1', file: 'index.js', status: 'accept-with-nits', comment: 'Rename it.', time: 1 }, { id: 'e2', file: 'old.js', status: null, comment: '', time: 1 }], ...more })

const pullRequest = { repository: 'org/a', number: 5 }
const ms = locked('ms', '2.1.3')
const named = (...names) => names.map(name => locked(name, '1.0.0'))
const adding = (...pkgs) => dependenciesOf(lockfile('package-lock.json', pkgs))
// One's own review of `pkg` as what a pull request's review counts lists it;
// and one its comments there make, of a status.
const published = (id, pkg, more = {}) => ({ id, package: pkg.name, version: pkg.version, integrity: pkg.integrity, basePackage: null, baseVersion: null,
  reviewer: 'me', login: 'grace', status: 'accept', full: true, time: 1, ...more })
const posted = (pkg, status, more = {}) => published(undefined, pkg, { status, comment: true, ...more })
const stateOf = reviews => ({ required: 1, since: null, canReview: true, lockfiles: { mode: 'exclude', paths: [] }, reviews })
// The store keeping those reviews whole, and what is asked of it.
function storing(reviews, more = () => ({})) {
  const asked = []
  return { asked, listOwnDependencyReviewsById: (user, ids) => {
    asked.push(ids)
    return Promise.resolve(ids.map(id => reviews.find(one => one.id === id)).map(one => review(one.id, { package: one.package, version: one.version, integrity: one.integrity,
      basePackage: one.basePackage, baseVersion: one.baseVersion, baseIntegrity: null, status: one.status, ...more(one) })))
  } }
}
// A host passing no version, formatting how many reviews it is given; one
// told apart by what it reads of each; and one that reads comments too.
const host = (hooks = {}) => ({ lookup: () => Promise.resolve(false), formatDependencyReviews: input => Promise.resolve(`${input.reviews.length} reviewed`), ...hooks })
const formatting = tell => ({ formatDependencyReviews: input => Promise.resolve(input.reviews.map(tell).join(', ')) })
const readsComments = { parseComments: () => Promise.resolve([]) }

test('each of one\'s own published reviews is formatted alone, as the host formats it; another\'s, a draft and a revoked one never asked of', async () => {
  const given = []
  const reviewed = host({ formatDependencyReviews: input => { given.push(input); return Promise.resolve(`Reviewed ${input.reviews[0].new.name}`) } })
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
    const [one] = await withFormatted(host({ formatDependencyReviews: answer }), 'me', [review('mine')])
    assert.equal(Object.hasOwn(one, 'formatted'), false)
  }
  assert.equal((await withFormatted({ lookup: reviewed.lookup }, 'me', reviews)), reviews, 'none registered, none formatted')
})

test('a pull request\'s, of one\'s own published reviews of the versions it adds, as its lockfile locks them, never another\'s however the store answers', async () => {
  const pkg = locked('ms', '2.1.3', { shasum: 'abc', patchHash: 'patch', lockfile: 'pnpm', was: ['2.1.2'] })
  const told = dependenciesOf(lockfile('pnpm-lock.yaml', [pkg]), { paths: ['web/yarn.lock'], error: 'lockfile-unreadable' })
  const bumped = (id, more) => published(id, pkg, { patchHash: 'patch', basePackage: 'ms', baseVersion: '2.1.2', ...more })
  // Those it isn't of, or not one's own, later than one's own of it.
  const state = stateOf([bumped('mine', { time: 2 }), bumped('theirs', { reviewer: 'them', time: 9 }),
    bumped('other-base', { baseVersion: '1.0.0', time: 9 }), bumped('unpatched', { patchHash: undefined, time: 9 }), bumped(undefined, { comment: true, time: 9 }),
    bumped('forked', { basePackage: 'ms-fork', baseVersion: '9.0.0' })])
  const asked = []
  // A store answering another's too, which the formatter is never given.
  const db = { listOwnDependencyReviewsById: (user, ids) => { asked.push([user, ids]); return Promise.resolve([review('mine', { patchHash: 'patch' }), review('sneaky', { user: 'them' })]) } }
  const given = []
  const reviewed = host({ formatDependencyReviews: input => { given.push(input); return Promise.resolve('Reviewed in #5') } })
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
  const pkgs = named(...Array.from({ length: 250 }, (_, at) => `lib-${at}`))
  const reviews = pkgs.map((pkg, at) => published(`r${at}`, pkg))
  const db = storing(reviews)
  assert.equal(await formattedPull(host(), db, 'me', adding(...pkgs), stateOf(reviews), pullRequest), '250 reviewed')
  assert.deepEqual(db.asked.map(ids => ids.length), [200, 50])
})

test('a pull request\'s leaves out one\'s reviews of the versions the host\'s lookup passes already, whatever its comments review; nothing to copy where it passes them all', async () => {
  // The last locked another way too, which the host doesn't pass.
  const pkgs = named('kept', 'vouched', 'unanswered', 'vouched-once')
  const told = dependenciesOf(lockfile('package-lock.json', pkgs), lockfile('web/yarn.lock', [{ ...pkgs[3], lockfile: 'yarn1' }]))
  const reviews = pkgs.map(pkg => published(pkg.name, pkg))
  const looked = []
  const lookup = dependency => {
    looked.push(`${dependency.name}:${dependency.lockfile}`)
    if (dependency.name === 'unanswered') return Promise.reject(new Error('down'))
    return Promise.resolve(dependency.name === 'vouched' || (dependency.name === 'vouched-once' && dependency.lockfile === 'npm'))
  }
  const names = await formattedPull(host({ lookup, ...formatting(one => one.new.name) }), storing(reviews), 'me', told, stateOf(reviews), pullRequest)
  assert.deepEqual(names.split(', ').toSorted(), ['kept', 'unanswered', 'vouched-once'],
    'one it passes left out; one it fails to answer of, and one it passes as one lockfile locks it but not another, kept')
  assert.deepEqual(looked.toSorted(), ['kept:npm', 'unanswered:npm', 'vouched-once:npm', 'vouched-once:yarn1', 'vouched:npm'], 'asked of each version reviewed, as locked, once')

  let formatted = 0
  const all = { lookup: () => Promise.resolve(true), formatDependencyReviews: () => { formatted++; return Promise.resolve('Reviewed') } }
  assert.equal(await formattedPull(all, storing(reviews), 'me', told, stateOf(reviews), pullRequest), null)
  assert.equal(formatted, 0, 'the host asked to format none')
})

test('a pull request\'s leaves out one\'s reviews its own comments there make already, accepting it as they do, with nits or without, a later one rejecting it too; another\'s comments, or one\'s holding it otherwise, leave it in', async () => {
  const pkgs = named('mine', 'theirs', 'changed', 'unposted', 'superseded', 'nits')
  const [mine, theirs, changed, , superseded, nits] = pkgs
  const reviews = pkgs.map(pkg => published(pkg.name, pkg))
  // One's own acceptance of `superseded`, then their later rejection, which posted it all the same; and of `nits` one's acceptance
  // with nits, as a host may read a comment's one verdict of each version it tells.
  const commented = [posted(mine, 'accept'), posted(theirs, 'accept', { reviewer: 'them' }), posted(changed, 'request-changes'),
    posted(superseded, 'accept', { time: 5 }), posted(superseded, 'reject', { time: 9 }), posted(nits, 'accept-with-nits')]
  const ask = made => formattedPull(host(formatting(one => one.new.name)), storing(reviews), 'me', adding(...pkgs), stateOf(reviews), pullRequest, made)
  assert.equal(await ask(commented), 'theirs, changed, unposted', 'one their comments there made already left out, though a later one rejects it, and one read as accepted with nits')
  assert.equal(await ask(), 'mine, theirs, changed, unposted, superseded, nits', 'all of them where its comments make none')
  assert.equal(await ask(pkgs.map(pkg => posted(pkg, 'accept'))), null, 'nothing to copy once its comments make them all')
})

test('a pull request\'s gives one\'s latest review of a version alone, an older one never, left out once its comments make its verdict', async () => {
  const [fresh] = named('fresh')
  // Two of ms, the later one continued from the earlier, of another verdict; one of fresh.
  const reviews = [published('older', ms, { status: 'accept-with-nits' }), published('newer', ms, { time: 2 }), published('fresh', fresh, { time: 3 })]
  const ask = commented => formattedPull(host({ ...readsComments, ...formatting(one => `${one.new.name} ${one.status}`) }), storing(reviews), 'me', adding(ms, fresh), stateOf(reviews), pullRequest, commented)
  const made = (pkg, status) => posted(pkg, status, { time: 9 })
  assert.equal(await ask([]), 'ms accept, fresh accept', 'the latest of ms alone where its comments make none')
  // Both of ms posted in one comment, as copied before only the latest was, each read back as of it, as late, the first standing; so too where
  // the host tells no time, every comment of theirs as late. The latest one's verdict among them, accepting it as the first does, it is posted: again, it would tell the same.
  const both = [made(ms, 'accept-with-nits'), made(ms, 'accept')]
  assert.equal(await ask(both), 'fresh accept', 'fresh\'s alone, not yet posted')
  assert.equal(await ask([...both, made(fresh, 'accept')]), null, 'nothing to copy once all of them are posted, in the same comment')
  assert.equal(await ask([made(ms, 'accept'), made(fresh, 'accept')]), null, 'nothing once the latest one is posted')
  // Read as the older one's verdict alone, accepting it as the latest one does: posting that again would change nothing of its review.
  assert.equal(await ask([made(ms, 'accept-with-nits'), made(fresh, 'accept')]), null)
})

test('a pull request\'s gives none of one\'s reviews posted in one comment its host reads as one verdict of each version, accepting them all with nits as one of them does', async () => {
  const pkgs = named('a', 'b', 'c', 'd', 'nits')
  const reviews = pkgs.map(pkg => published(pkg.name, pkg, { status: pkg.name === 'nits' ? 'accept-with-nits' : 'accept' }))
  const ask = () => formattedPull(host(readsComments), storing(reviews), 'me', adding(...pkgs), stateOf(reviews), pullRequest, pkgs.map(pkg => posted(pkg, 'accept-with-nits', { time: 5 })))
  assert.equal(await ask(), null)
  // Read so, one rejected since is given, as the comment no longer stands where it does.
  reviews.push(published('a-rejected', pkgs[0], { status: 'reject', time: 7 }))
  assert.equal(await ask(), '1 reviewed')
})

test('a pull request\'s gives one\'s latest review again where a comment telling it beside another verdict, as late, reads as passing it otherwise', async () => {
  const ask = (reviews, commented) => formattedPull(host({ ...readsComments, ...formatting(one => one.status) }), storing(reviews), 'me', adding(ms), stateOf(reviews), pullRequest, commented)
  const revised = (first, then) => [published('first', ms, { status: first }), published('revised', ms, { status: then, time: 2 })]
  const made = (status, time = 9) => posted(ms, status, { time })
  // Accepted, then rejected, both posted in one comment, the acceptance first.
  const rejected = revised('accept', 'reject')
  assert.equal(await ask(rejected, [made('accept'), made('reject')]), 'reject', 'read as accepting it, its rejection given')
  assert.equal(await ask(rejected, [made('reject'), made('accept')]), null, 'read as rejecting it, nothing')
  assert.equal(await ask(rejected, [made('accept'), made('reject'), made('reject', 10)]), null, 'nothing once posted again, standing')
  // Rejected, then accepted, the rejection first: read as holding it, their acceptance given.
  const accepted = revised('reject', 'accept')
  assert.equal(await ask(accepted, [made('reject'), made('accept')]), 'accept')
  assert.equal(await ask(accepted, [made('accept'), made('reject')]), null)
})

test('a pull request\'s gives one\'s review continued in a new one, of the same verdict, with its new comment, alone; its version locked twice, once', async () => {
  const told = dependenciesOf(lockfile('package-lock.json', [ms]), lockfile('web/yarn.lock', [{ ...ms, lockfile: 'yarn1' }]))
  // The revision published after the review it was continued from, listed first.
  const reviews = [published('revised', ms, { time: 7 }), published('first', ms, { time: 3 })]
  const comments = { revised: 'Fine, the timer reads well too.', first: 'Fine.' }
  const db = storing(reviews, one => ({ comment: comments[one.id], publishedAt: one.time }))
  assert.equal(await formattedPull(host({ ...readsComments, ...formatting(one => one.comment) }), db, 'me', told, stateOf(reviews), pullRequest), comments.revised)
  assert.deepEqual(db.asked, [['revised']], 'the one it was continued from never read')
})

test('a pull request\'s gives none of one\'s reviews of a version their latest doesn\'t accept, compared with a version it doesn\'t replace, as it holds those before it', async () => {
  const pkg = { ...ms, was: ['2.1.2'] }
  for (const status of ['request-changes', 'reject']) {
    const reviews = [published('accepted', pkg, { basePackage: 'ms', baseVersion: '2.1.2' }), published('since', pkg, { basePackage: 'ms', baseVersion: '1.0.0', status, time: 2 })]
    const ask = hooks => formattedPull(host(hooks), storing(reviews), 'me', adding(pkg), stateOf(reviews), pullRequest)
    assert.equal(await ask(), null, `the acceptance against the version it replaced held by a later ${status}`)
    assert.equal(await ask(readsComments), '1 reviewed', 'the latest given where the host reads comments')
  }
})

test('a pull request\'s gives one\'s latest review where their latest comment there stands elsewhere, though an older one made its verdict; none where they commented since, not accepting what it accepts', async () => {
  // Rejected, accepted, and rejected again, each but the last posted.
  const reviews = [published('first', ms, { status: 'reject' }), published('second', ms, { time: 3 }), published('third', ms, { status: 'reject', time: 5 })]
  const ask = (...commented) => formattedPull(host({ ...readsComments, ...formatting(one => one.status) }), storing(reviews), 'me', adding(ms), stateOf(reviews), pullRequest,
    commented.map(([status, time]) => posted(ms, status, { time })))
  assert.equal(await ask(['reject', 2], ['accept', 4]), 'reject', 'their comments accepting it, as their latest does')
  assert.equal(await ask(['reject', 2], ['accept', 4], ['reject', 6]), null, 'nothing once posted')
  assert.equal(await ask(['reject', 2], ['accept', 6]), 'reject', 'an acceptance posted since, an older review\'s, given the latest all the same')
  // Their latest accepting it, a comment since rejecting it: it holds the review before it, never undone by copying it.
  reviews.pop()
  assert.equal(await ask(['reject', 2], ['request-changes', 6]), null, 'nothing where they commented since, not accepting it')
  assert.equal(await ask(['reject', 2], ['request-changes', 2.5]), 'accept', 'their acceptance given, later than their comments')
})

test('a pull request\'s gives one\'s review compared with a version it doesn\'t replace only where the host reads comments, what it was compared with then the host\'s to weigh', async () => {
  // Of a package new to its lockfiles, compared with an older version of it.
  const [fresh] = named('fresh')
  const reviews = [published('against', fresh, { basePackage: 'fresh', baseVersion: '0.9.0' })]
  const ask = hooks => formattedPull(host(hooks), storing(reviews), 'me', adding(fresh), stateOf(reviews), pullRequest)
  assert.equal(await ask(), null, 'not where reviews published here count, as it counts for nothing there')
  assert.equal(await ask(readsComments), '1 reviewed')
})

test('a pull request\'s is told with the versions it is of, each once, as the client tells them: those wanting it, by their patch too', async () => {
  const patchHash = 'ab'.repeat(32)
  const pkgs = [ms, locked('patched', '1.0.0', { patchHash, lockfile: 'pnpm' }), ...named('vouched', 'posted')]
  // ms locked twice, in two lockfiles.
  const told = dependenciesOf(lockfile('package-lock.json', pkgs), lockfile('web/package-lock.json', [ms]))
  const reviews = pkgs.map(pkg => published(pkg.name, pkg, pkg.patchHash ? { patchHash } : {}))
  const ask = hooks => copyOfPull(host({ lookup: dependency => Promise.resolve(dependency.name === 'vouched'), ...readsComments, ...hooks }), storing(reviews), 'me', told, stateOf(reviews), pullRequest,
    [posted(pkgs[3], 'accept')])
  assert.deepEqual(await ask(), { text: '2 reviewed', versions: [{ name: 'ms', version: '2.1.3' }, { name: 'patched', version: '1.0.0', patch: { hash: patchHash } }] },
    'one the host passes, and one posted, of none')
  assert.equal(await ask({ formatDependencyReviews: () => Promise.resolve('') }), null, 'none where the host formats none')
})
