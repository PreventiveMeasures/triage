import { html, nothing } from 'lit'
import { styleMap } from './style-map.js'
import { appMarkup } from './markup.js'
import { DELETE_ICON_SVG } from './icons.js'
import { sourceFileIcon } from './source-file-icon.js'
import { appUserBadge } from './github-users.js'
import { REVIEW_VERDICTS, parseReviewNotes } from '../../common/dependency-reviews.js'

export const verdictLabels = { ...REVIEW_VERDICTS, 'accept-with-nits': 'Accept with nits' }
const reviewState = review => review.revokedAt === null ? review.publishedAt === null ? 'Draft' : 'Published' : 'Revoked'
const symbols = { accept: '✓', 'accept-with-nits': '·', 'request-changes': '!', reject: '×' }
export const verdictIcon = status => html`<span class=${`npm-review-verdict-icon ${status ?? 'unchecked'}`} aria-hidden="true">${symbols[status] ?? ''}</span>`
// The reader's own published review of a version: its verdict, and whether partial.
export const yoursSaid = ({ status, partial }) => `${verdictLabels[status]}${partial ? ', partial' : ''}`
export const yoursMark = yours => html`<span class="team-deps-yours" role="img" aria-label=${`Your review: ${yoursSaid(yours)}`}>${verdictIcon(yours.status)}</span>`
export const verdictLabel = status => html`<span class="npm-review-verdict">${verdictIcon(status)}${verdictLabels[status] ?? 'Not reviewed'}</span>`
export const reviewBadge = review => html`<span class=${`npm-review-badge ${review.revokedAt === null ? review.publishedAt === null ? '' : 'published' : 'revoked'}`}>${reviewState(review)}</span>`
// Who wrote a review: the app's user by their avatar and the name they have
// now, the login they reviewed as in its tooltip; that login alone once
// they are no user of the app's.
export const reviewAuthor = review => review.user ? appUserBadge({ id: review.user, login: review.userLogin, name: review.userName?.trim() || null }) : review.userLogin
export const reviewDate = time => html`<time datetime=${new Date(time).toISOString()}>${new Date(time).toLocaleString()}</time>`
export const reviewProgress = (checked, total) => html`<div class="npm-review-progress" role="progressbar" aria-label="Files checked"
  aria-valuemin="0" aria-valuemax=${total || 1} aria-valuenow=${checked}><span style=${styleMap({ width: `${total ? checked / total * 100 : 0}%` })}></span></div>`
// A published review's coverage, a partial one's marked.
export const reviewCoverage = ({ coverage }) => coverage === 'full' ? 'Full' : html`<span class="dependency-review-partial">Partial</span>`
// A reviewed file, by its icon and path.
export const reviewFile = file => html`<span class="dependency-review-entry-file">${sourceFileIcon(file)}<span>${file}</span></span>`
export const notesSaid = notes => `${notes} ${notes === 1 ? 'note' : 'notes'}`
export const discardButton = (disabled, discard) => html`<button type="button" class="dependency-review-discard" aria-label="Discard review" ?disabled=${disabled}
  @click=${discard}>${appMarkup(DELETE_ICON_SVG)}</button>`

export function reviewFileStates(entries = [], nonTextFiles = []) {
  const nonText = new Set(nonTextFiles)
  return new Map(entries.filter(entry => entry.status && !nonText.has(entry.file)).map(entry =>
    [entry.file, { status: entry.status, notes: Number(Boolean(entry.comment.trim())) }]))
}

export function reviewNote(comment) {
  const notes = parseReviewNotes(comment)
  if (notes.length === 0) return nothing
  const bullets = notes.filter(note => note.bullet)
  return html`${notes.filter(note => !note.bullet).map(note => html`<p class="npm-review-note">${note.text}</p>`)}
    ${bullets.length > 0 ? html`<ul class="npm-review-note npm-review-note-list">${bullets.map(note => html`<li>${note.text}</li>`)}</ul>` : nothing}`
}

// A list row opens that exact snapshot, even where a newer draft exists:
// handed to the review page here, without changing app routing.
let selection = null
export const sameReviewContext = (a, b) => ['ecosystem', 'package', 'version', 'integrity', 'patchHash', 'basePackage', 'baseVersion', 'baseIntegrity', 'basePatchHash']
  .every(key => (a[key] ?? null) === (b[key] ?? null))
export function selectReviewOnOpen(review, continueReview = false) { selection = { review, continueReview } }
export function takeReviewSelection(context) {
  if (!selection || !sameReviewContext(selection.review, context)) return null
  const next = selection
  selection = null
  return next
}

// A review's title: its version, patched where it is a patched one's,
// against its base where it has one.
export function reviewTitle(context) {
  const [patched, basePatched] = [context.patchHash, context.basePatchHash].map(hash => hash ? ' (patched)' : '')
  const target = `${context.package} ${context.version}${patched}`
  if (!context.basePackage) return target
  return context.basePackage === context.package
    ? `${context.package} ${context.baseVersion}${basePatched} -> ${context.version}${patched}`
    : `${context.basePackage} ${context.baseVersion}${basePatched} -> ${target}`
}
