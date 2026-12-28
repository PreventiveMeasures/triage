// The code viewer's Issues and Pull requests tabs: open or closed, the latest
// updated first, as a grid of compact tiles, a page at a time. Each shows its
// item as read latest, by its list or its popup (repository-items.js).
import { html, nothing } from 'lit'
import { StateElement } from '@rray/frontend/state-element'
import { classMap } from 'lit/directives/class-map.js'
import { repeat } from 'lit/directives/repeat.js'
import { styleMap } from './style-map.js'
import { fetchRepositoryIssues } from './client-managed.js'
import { timeAgo } from './repository-history.js'
import { CHECKS, COMMENT_ICON, PACKAGE_ICON, REVIEWS, STATE_ICONS, changedLines, issueState } from './repository-tiles.js'
import { addedVersions, pullDependencies, readsDependencies, reviewFailures, reviewOf, subscribePullDependencies, unreviewedVersions } from './pull-dependencies.js'
import { activityPicker, activitySubtab, pickActivitySubtab, watchActivitySubtabs } from './repository-activity.js'
import { githubUser, githubUserName } from './github-users.js'
import { reviewLine } from './pull-reviews.js'
import { groupAt, groupOf, knowItems, knownItem, knownItems, readAtOf } from './repository-items.js'
import { filtered, modeButtons, moreButton, pagedRead, readingBody, sessionKept, shownElements, staleNote, staleOf, withNew } from './activity-reads.js'
import { grouped, plural } from './count.js'

const MAX_LABELS = 8
// The new package versions a tile's tooltip names, those past them counted.
const TOLD_PACKAGES = 20

// How long before its reader comes to it a list was read to be asked for again;
// a page of pull requests is read whole, their checks with it (http.ts).
const RENEW_MS = { issues: 30_000, pulls: 60_000 }
// How far apart a list's first two pages may be read and still tell of one time.
const TOGETHER_MS = 5000

const sessionLists = sessionKept(new Map())
const { Shown, shown: shownLists, repaint, showing } = shownElements(StateElement)
watchActivitySubtabs(tab => { if (tab === 'issues' || tab === 'pulls') repaint() })
// Each list drawn again as its repository's pull requests have their
// dependencies read, or all may have changed.
subscribePullDependencies(pull => {
  for (const element of shownLists) if (!pull || element.repository?.repoId === pull.repoId) element.requestUpdate()
})

// A server's answer, its items those naming a number, and when it read
// them from GitHub.
function checked(answer) {
  if (!Array.isArray(answer?.items)) throw new TypeError('The server answered with no list.')
  const items = answer.items.filter(item => Number.isSafeInteger(item?.number) && typeof item.title === 'string' && Array.isArray(item.labels))
  return { items, counts: { open: answer.counts?.open ?? 0, closed: answer.counts?.closed ?? 0 }, more: answer.more === true, after: answer.more === true ? answer.after : null,
    readAt: readAtOf(answer), stale: staleOf(answer) }
}

// A list's first page read again: those past it, read before or being read, stay
// beneath it, with where they go on from; those it no longer holds, in the span
// it does, go. None stay where it ends newer than all held: some between were
// read by neither.
function renewed(held, answer) {
  const oldest = answer.items.at(-1)?.updatedAt ?? 0
  const paged = (held.paged || held.loadingMore) && answer.more && oldest <= (held.items[0]?.updatedAt ?? 0)
  const past = paged ? held.items.filter(item => (item.updatedAt ?? 0) <= oldest) : []
  Object.assign(held, { items: withNew(answer.items, past, item => item.number), readAt: answer.readAt, moreError: null },
    paged ? {} : { more: answer.more, after: answer.after, paged: false }, answer.readAt >= held.countsAt ? { counts: answer.counts, countsAt: answer.readAt } : {})
  return held
}

// Its second page read again, on from the `first` as read again: those neither
// holds, in the span they do, go too, unless the two were read apart: one
// updated in between has moved above the second, and the first lacks it. It
// goes on from there where it holds, or is reading, none past it.
function renewedNext(held, first, answer) {
  const oldest = answer.more ? answer.items.at(-1)?.updatedAt ?? 0 : Number.NEGATIVE_INFINITY
  const past = item => (item.updatedAt ?? 0) <= oldest
  const together = Math.abs(answer.readAt - first.readAt) <= TOGETHER_MS
  const read = withNew(first.items, answer.items, item => item.number)
  const items = withNew(read, held.items.filter(item => !together || past(item)), item => item.number)
  const further = items.slice(read.length).some(past)
  Object.assign(held, { items: items.toSorted((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0)) },
    further || held.loadingMore ? {} : { more: answer.more, after: answer.after })
}

// A list as now known: each item as read latest, those read since that are
// now in its state slotted in by update time; and its counts, each known item
// moved between open and closed where it is now in the other than they counted.
function listedNow(repoId, kind, listState, entry) {
  const belongs = item => (item.state === 'open') === (listState === 'open')
  const latest = entry.items.map(item => knownItem(repoId, item.number) ?? { item, readAt: entry.readAt })
  const items = latest.map(({ item }) => item)
  const listed = new Set(items.map(item => item.number))
  const oldest = entry.more ? entry.items.at(-1)?.updatedAt ?? 0 : null
  const arrived = knownItems(repoId, kind).filter(({ item, readAt }) => readAt > entry.readAt && !listed.has(item.number) && belongs(item)
    && (oldest === null || (item.updatedAt ?? 0) >= oldest)).toSorted((a, b) => (b.item.updatedAt ?? 0) - (a.item.updatedAt ?? 0))
  for (const { item } of arrived) {
    const at = items.findIndex(other => (other.updatedAt ?? 0) < (item.updatedAt ?? 0))
    items.splice(at === -1 ? items.length : at, 0, item)
  }
  const countsAt = entry.countsAt ?? entry.readAt
  const counted = held => {
    const now = groupOf(held.item)
    const closedAt = held.item.closedAt ?? held.item.mergedAt ?? null
    if (now === 'closed' ? closedAt !== null && closedAt <= countsAt : (held.item.updatedAt ?? Number.POSITIVE_INFINITY) <= countsAt) return now
    return entry.counted?.get(held.item.number) ?? groupAt(held, countsAt)
  }
  const all = new Map(knownItems(repoId, kind).map(held => [held.item.number, held]))
  for (const held of latest) if (!all.has(held.item.number)) all.set(held.item.number, held)
  let moved = 0
  for (const held of all.values()) {
    const then = counted(held)
    if (then !== groupOf(held.item)) moved += then === listState ? 1 : -1
  }
  const other = listState === 'open' ? 'closed' : 'open'
  const counts = { [listState]: Math.max(0, entry.counts[listState] - moved), [other]: Math.max(0, entry.counts[other] + moved) }
  return { items, counts }
}

// What a list's counts, as it adopts them, counted each known item in, so
// one moving after moves them (listedNow).
function rebase(repoId, kind, entry) {
  const counted = new Map(knownItems(repoId, kind).map(held => [held.item.number, groupAt(held, entry.countsAt)]))
  for (const item of entry.items) if (!counted.has(item.number)) counted.set(item.number, groupOf(item))
  entry.counted = counted
  return entry
}

// Those of `items` matching every word of `filter`: in its number, title,
// author (its login, or its user's name), labels or branch.
export const filterIssues = (items, filter) => filtered(items, filter, item => [`#${item.number}`, item.title, item.author ?? '', githubUserName(item.author) ?? '',
  item.head ?? '', ...item.labels.map(label => label.name)])

const compactThousands = new Intl.NumberFormat('en-US', { notation: 'compact', maximumSignificantDigits: 2 })

// How many comments, as narrow as the rail is: whole below a thousand, else
// two digits at most and their unit ("1.2K", "12K").
export const commentCount = count => count < 1000 ? String(count) : compactThousands.format(count)

// Each label after the first is nested in a run of those after it, which
// gives way before it does (report.css). Eight, else seven and how many more.
function labelChips(item) {
  const total = item.labels.length + (item.moreLabels ?? 0)
  const shown = item.labels.slice(0, total > MAX_LABELS ? MAX_LABELS - 1 : MAX_LABELS)
  const chip = label => html`<span class="issue-label" style=${styleMap(label.color ? { '--label': `#${label.color}` } : {})} data-tooltip-truncated data-tooltip=${label.name}>${label.name}</span>`
  const run = labels => html`${chip(labels[0])}${labels.length > 1
    ? html`<span class="issue-labels-rest" style=${styleMap({ '--labels': String(labels.length - 1) })}>${run(labels.slice(1))}</span>` : nothing}`
  return html`${shown.length > 0 ? run(shown) : nothing}${total > shown.length ? html`<span class="issue-label is-more">+${total - shown.length}</span>` : nothing}`
}

// Why a version can't be reviewed, as a tile tells it.
const UNSUPPORTED = { git: 'from git', tarball: 'a tarball not npm’s registry’s', integrity: 'locked with no integrity', unlocked: 'locked by no lockfile read' }
// What fails a pull request's review, as its tile tells it on hover.
function failedTold({ versions, count, unread, unchecked, cut }) {
  const rest = count - Math.min(versions.length, TOLD_PACKAGES)
  return [count > 0 ? `${versions.slice(0, TOLD_PACKAGES).map(pkg => `${pkg.name}${pkg.version ? `@${pkg.version}` : ''} (${UNSUPPORTED[pkg.unsupported]})`).join(', ')}${rest > 0
    ? ` and ${grouped(rest)} more` : ''} can’t be reviewed` : null,
  unread.length > 0 || unchecked > 0 || cut ? 'not every lockfile it changes was read' : null].filter(Boolean).join('; ')
}

// The package versions new to a pull request's lockfiles, once read, each
// named on hover (TOLD_PACKAGES at most); and, where its review is in effect,
// whether they pass, or how many want reviews.
function dependencyLine(entry) {
  if (entry.status !== 'ready') return nothing
  const { versions, fresh, updated, more, toReview } = addedVersions(entry)
  const others = entry.review ? unreviewedVersions(entry).count : 0
  const failed = reviewFailures(entry)
  if (versions.length === 0 && others === 0 && !failed && !entry.pending) return nothing
  const plus = more ? '+' : ''
  const reviewed = pkg => {
    const review = reviewOf(pkg, entry.review)
    return review === 'unsupported' ? `, can’t be reviewed: ${UNSUPPORTED[pkg.unsupported]}` : review === 'baseline' ? ', needs no review'
      : pkg.reviewed ? ', reviewed' : pkg.rejected ? ', rejected'
      : review ? `, ${pkg.reviews}/${entry.review.required} reviews` : ''
  }
  const named = pkg => `${pkg.name}@${pkg.version ?? '?'}${pkg.patch ? ', patched' : ''}${pkg.was ? ` (was ${pkg.was.join(', ')}${reviewed(pkg)})` : ` (new${reviewed(pkg)})`}`
  const rest = versions.length - TOLD_PACKAGES
  const told = [versions.length > 0 ? `New in its lockfiles: ${versions.slice(0, TOLD_PACKAGES).map(named).join(', ')}${rest > 0 ? ` and ${grouped(rest)}${plus} more` : more ? ' and more' : ''}` : null,
    others > 0 ? `${grouped(others)} on the base branch unreviewed` : null,
    failed ? `Its review fails: ${failedTold(failed)}` : null,
    entry.pending ? 'Stasis is still working out what its stasis.config.json’s entries reach' : null].filter(Boolean).join('. ')
  const counted = [fresh ? `${grouped(fresh)} new` : null, updated ? `${grouped(updated)} updated` : null].filter(Boolean).join(', ')
  const wanted = toReview && others ? `${grouped(toReview)} + ${grouped(others)} to review`
    : toReview ? `${grouped(toReview)} to review` : others ? `${grouped(others)} unreviewed` : ''
  return html`<span class="issue-deps" data-tooltip=${told}>${PACKAGE_ICON}<span class="issue-deps-names">${[...new Set(versions.map(pkg => pkg.name))].join(', ')}</span>
    ${counted ? html`<span class="issue-deps-count">${counted}${plus}</span>` : nothing}
    ${failed ? html`<span class="issue-deps-review is-failed">${failed.count > 0 ? `${grouped(failed.count)} can’t be reviewed` : 'lockfiles unread'}</span>`
      : entry.pending ? html`<span class="issue-deps-review is-pending" role="status">${wanted ? `${wanted}, ` : ''}Stasis building…</span>`
      : entry.review ? wanted ? html`<span class="issue-deps-review is-wanted">${wanted}</span>`
      : html`<span class="issue-deps-review is-passed" role="img" aria-label="Every version reviewed">${CHECKS.success[1]}</span>` : nothing}</span>`
}

// Its issues, or its pull requests (`kind` 'pulls').
class RepositoryIssues extends Shown {
  static properties = { kind: {}, _filter: { state: true } }

  constructor() {
    super()
    this.kind = 'issues'
    this._filter = ''
  }

  // More read as their button nears, but not while a filter picks among
  // those read, which could read them all.
  updated() {
    this.watchMore(() => !this._filter.trim())
  }

  // On a next page its counts are the latest read: a page the server kept
  // from before the one they came with leaves them.
  list(listState) {
    const { repoId } = this.repository
    const kind = this.kind
    const ask = (after, asked) => fetchRepositoryIssues(repoId, kind, { state: listState, after, ...asked }).then(checked).then(answer => {
      knowItems(repoId, answer.items, answer.readAt, kind)
      return answer
    })
    const counted = (entry, answer) => {
      if (answer.readAt >= entry.countsAt) rebase(repoId, kind, Object.assign(entry, { counts: answer.counts, countsAt: answer.readAt }))
    }
    return pagedRead(sessionLists, `${repoId}\0${kind}\0${listState}`, { first: asked => ask(null, asked), next: ask, message: 'The list could not be read.',
      repaint, showing, renewMs: RENEW_MS[kind],
      ready: entry => rebase(repoId, kind, { ...entry, countsAt: entry.readAt }), renew: (held, answer) => rebase(repoId, kind, renewed(held, answer)),
      renewNext: (held, first, answer) => {
        renewedNext(held, first, answer)
        counted(held, answer)
      },
      merge: (entry, answer) => {
        entry.items = withNew(entry.items, answer.items, item => item.number)
        counted(entry, answer)
      } })
  }

  pick(listState) {
    pickActivitySubtab(this.repository, this.kind, listState)
  }

  render() {
    if (!this.repository) return nothing
    const listState = activitySubtab(this.kind) ?? 'open'
    const { key, entry, more } = this.list(listState)
    const ready = entry.status === 'ready'
    const noun = this.kind === 'pulls' ? 'pull requests' : 'issues'
    // How many are open and closed, as the list shown read them, else as the
    // other did, the same repository's: switching keeps them while it reads.
    const otherState = listState === 'open' ? 'closed' : 'open'
    const other = sessionLists().get(`${this.repository.repoId}\0${this.kind}\0${otherState}`)
    const now = ready ? listedNow(this.repository.repoId, this.kind, listState, entry) : null
    const counts = now ? now.counts : other?.status === 'ready' ? listedNow(this.repository.repoId, this.kind, otherState, other).counts : null
    const counted = which => counts ? html`<span class="n">${grouped(counts[which])}</span>` : nothing
    const shown = now ? filterIssues(now.items, this._filter) : []
    return html`<div class="history-bar issues-bar">
        ${activityPicker(this.kind)}${modeButtons(this.kind === 'pulls' ? 'Pull requests' : 'Issues', [['open', html`Open${counted('open')}`], ['closed', html`Closed${counted('closed')}`]], listState,
          picked => () => this.pick(picked), { spaced: true })}<input class="issues-filter" type="search" placeholder="Filter" aria-label=${`Filter the ${noun} read`} .value=${this._filter}
          @input=${event => { this._filter = event.target.value }}>
        ${now && this._filter.trim() ? html`<span class="history-summary">${shown.length} of ${now.items.length} read</span>` : nothing}${ready ? staleNote(entry) : nothing}
      </div>
      ${now ? this.renderTiles(entry, now.items, shown, more, `${listState} ${noun}`)
        : readingBody(entry, `Reading the ${noun}…`, () => { sessionLists().delete(key); repaint() })}`
  }

  renderTiles(entry, items, shown, more, what) {
    if (items.length === 0) return html`<div class="bundles-slide-placeholder">No ${what}.</div>`
    const repo = this.repo ?? this.repository.repo
    const path = this.kind === 'pulls' ? 'pull' : 'issues'
    return html`<div class="issues-scroll">
      ${shown.length === 0 ? html`<p class="history-note">None of the ${what} read match.</p>` : html`<ol class="issues-grid" aria-label=${what}>${repeat(shown, item => item.number, item => {
        const [stateClass, stateName] = issueState(this.kind, item)
        const body = this.renderTile(item, stateClass, stateName)
        return html`<li class=${classMap({ 'issue-tile': true, [`is-${stateClass}`]: true })}>${repo
          ? html`<a class="issue-body" href=${`https://github.com/${repo}/${path}/${item.number}`} target="_blank" rel="noopener noreferrer"
              @click=${event => this.openTile(event, item)}>${body}</a>`
          : html`<div class="issue-body" @click=${event => this.openTile(event, item)}>${body}</div>`}</li>`
      })}</ol>`}
      ${moreButton(entry, more, 'More', 'history-more issues-more')}
    </div>`
  }

  openTile(event, item) {
    this.openPopup(event, { number: item.number, preview: { ...item, kind: this.kind } })
  }

  renderTile(item, stateClass, stateName) {
    const pulls = this.kind === 'pulls'
    const dependencies = pulls && item.state === 'open' && readsDependencies(item) ? pullDependencies(this.repository.repoId, item.number, true, { listed: true }) : null
    const checks = pulls && item.checks ? CHECKS[item.checks] : null
    const review = pulls && item.state === 'open' && item.review ? REVIEWS[item.review] : null
    const comments = item.comments > 0 ? plural(item.comments, 'comment') : null
    const marked = (kind, [name, glyph]) => html`<span class=${`issue-${kind} is-${item[kind]}`} role="img" aria-label=${name} data-tooltip=${name}>${glyph}</span>`
    return html`<span class="issue-rail">
        <span class="issue-state" role="img" aria-label=${stateName}>${STATE_ICONS[this.kind][stateClass]}</span>
        ${pulls ? html`<span class="issue-marks">${review ? marked('review', review) : nothing}${checks ? marked('checks', checks) : nothing}</span>` : nothing}
        ${comments ? html`<span class="issue-comments" role="img" aria-label=${comments} data-tooltip=${comments}>${COMMENT_ICON}<span>${commentCount(item.comments)}</span></span>` : nothing}
      </span>
      <span class="issue-lines">
        <span class="issue-name">${item.title || '(no title)'}</span>
        <span class="issue-meta">
          <span class="issue-number">#${item.number}</span>
          <span class="issue-author">${githubUser(item.author, item.author ?? 'ghost')}</span>
          ${timeAgo(item.updatedAt)}
        </span>
        ${item.labels.length > 0 || item.moreLabels > 0 ? html`<span class="issue-labels">${labelChips(item)}</span>` : nothing}
        ${pulls && item.head ? html`<span class="issue-branch"><code>${item.head}</code>${item.base ? html`<span aria-hidden="true">→</span><code>${item.base}</code>` : nothing}
          <span class="issue-diff">${changedLines(item)}</span></span>` : nothing}
        ${pulls && item.state === 'open' ? reviewLine(item.reviews) : nothing}
        ${dependencies ? dependencyLine(dependencies) : nothing}
      </span>`
  }
}
if (!customElements.get('repository-issues')) customElements.define('repository-issues', RepositoryIssues)
