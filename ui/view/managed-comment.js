import { getPublicShare } from '../../client/managed/public-share.js'
import { html, nothing } from 'lit'
import { commentAuthorName } from '../../common/managed/comments.ts'
import { avatarImage, letterAvatar } from './user-avatar.js'

// A user's avatar (`id`), over the letter of what they show as (`name`: their
// name, else their login), which a public link's readers have alone.
export const managedCommentAvatar = (id, name) => id ? letterAvatar('managed-comment-avatar', name, getPublicShare() ? nothing : avatarImage(id)) : nothing

function commentTime(comment) {
  const edited = comment.version > 1 && comment.updatedAt != null
  const timestamp = comment.createdAt ?? (edited ? comment.updatedAt : null)
  if (timestamp == null) return nothing
  const date = new Date(timestamp)
  const tooltip = [
    comment.createdAt == null ? '' : `Posted ${new Date(comment.createdAt).toLocaleString()}`,
    edited ? `Edited ${new Date(comment.updatedAt).toLocaleString()}` : '',
  ].filter(Boolean).join('\n')
  return html`<time class="managed-comment-time" datetime=${date.toISOString()} data-tooltip=${tooltip}>
    ${comment.createdAt == null ? 'edited ' : ''}${date.toLocaleString(undefined, { dateStyle: 'short', timeStyle: 'short' })}${edited && comment.createdAt != null ? ' (edited)' : ''}
  </time>`
}

// The caller supplies the linkified body and any author-only actions,
// keeping their event handlers local.
export function managedCommentTemplate(comment, body, actions = nothing) {
  const time = commentTime(comment)
  const author = commentAuthorName(comment)
  return html`<div class="managed-comment"><div class="managed-comment-row">
    ${comment.authorId || author ? html`<span class="managed-comment-author"
      data-tooltip=${comment.authorLogin && author !== comment.authorLogin ? `@${comment.authorLogin} on GitHub` : nothing}>
      ${managedCommentAvatar(comment.authorId, author)}
      ${author ? html`<strong>${author}</strong>` : nothing}
    </span>` : nothing}
    <div class="managed-comment-body">${body}</div>
    ${time === nothing && actions === nothing ? nothing : html`<div class="managed-comment-meta">
      ${actions === nothing ? nothing : html`<div class="managed-comment-actions">${actions}</div>`}
      ${time}
    </div>`}
  </div></div>`
}
