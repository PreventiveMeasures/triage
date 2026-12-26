// The confirmations that only ask: each opener below gives its prompt
// (ConfirmationDialog `prompt`) and resolves `{ confirmed }`.
import { html, nothing } from 'lit'
import { openAppDialog } from './app-dialog.js'
import { ConfirmationDialog, remoteNote } from './confirmation-dialog.js'

class ConfirmDialog extends ConfirmationDialog {
  // Without an action there is nothing to confirm.
  confirmationResult(confirmed) {
    return super.confirmationResult(confirmed && Boolean(this.ask.action))
  }

  render() { return this.prompt(this.ask) }
}

customElements.define('confirm-dialog', ConfirmDialog)

const confirm = (ask, signal) => openAppDialog('confirm-dialog', { ask, signal })

const quoted = (name) => html`<strong>"${name}"</strong>`

// Fronts the sidebar's "Delete current" for a bundle. No delete-locally-only
// choice: see delete-report-dialog.js. `inRemote`: an owning workspace's
// objstore holds a copy, so the delete reaches it too, unless `remoteKept`.
export function openDeleteBundleDialog({ name, inRemote, remoteKept } = {}) {
  return confirm({
    title: 'Delete bundle', action: 'Delete',
    body: html`Delete ${quoted(name)}?`,
    notes: inRemote ? remoteNote('bundle', { kept: remoteKept }) : nothing,
  })
}

// Front dragging a report or bundle out of a workspace whose remote inventory
// holds it (sidebar.js onSidebarDrop): the drag drops the remote tag too, or a
// fresh open of the workspace would download it straight back, as it will
// where the tag is `remoteKept`.
const detach = (kind) => ({ name, workspaceName, remoteKept } = {}) => confirm({
  title: `Detach ${kind}`, action: 'Detach', notes: remoteNote(kind, { kept: remoteKept, detach: true }),
  body: html`Detach ${quoted(name)} from workspace ${quoted(workspaceName)}?`,
})
export const openDetachBundleDialog = detach('bundle')
export const openDetachReportDialog = detach('report')

export function openDiscardReviewDialog({ reviewTitle, signal }) {
  return confirm({
    title: 'Discard unpublished review?', titleId: 'discard-review-title', action: 'Discard review',
    body: html`<strong>${reviewTitle}</strong>`,
    notes: html`<p class="lwd-note">This permanently deletes this review and all its file verdicts and notes. This cannot be undone.</p>`,
  }, signal)
}

// Fronts the bundle Overview's "Download bundle": the file is plaintext, even
// with the vault on (`encrypted`), and carries every source the bundle holds,
// so it asks first.
export function openDownloadBundleDialog({ name, encrypted } = {}) {
  return confirm({
    title: 'Download bundle', action: 'Download', kind: 'primary',
    body: html`Download ${quoted(name)} to disk?`,
    notes: encrypted
      ? html`<p class="lwd-note">
        The bundle is saved <strong>unencrypted</strong> — even though your vault keeps its stored copy encrypted — and the file contains <strong>all of the bundle's related sources</strong>. Anyone with access to the downloaded file can read every bundled source, so store or share it with care.
      </p>`
      : html`<p class="lwd-note">
        The downloaded file is <strong>unencrypted</strong> and contains <strong>all of the bundle's related sources</strong>. Anyone with access to it can read every bundled source, so store or share it with care.
      </p>`,
  })
}

// Imports the triage of `matched` of the `available` local entries.
export function openLocalTriageImportDialog({ matched, available, signal }) {
  const any = matched > 0
  return confirm({
    title: 'Import local triage', titleId: 'import-title',
    body: html`<strong>${matched}</strong> of <strong>${available}</strong> local triage ${available === 1 ? 'entry' : 'entries'} can be imported.`,
    notes: html`<p class="lwd-note">${any
      ? 'Import saved triage and comments for these findings? Conflicting values will prompt for resolution.'
      : available > 0 ? 'None match findings in managed reports.' : 'There is no saved local triage to import.'}</p>
    ${available > matched ? html`<p class="lwd-empty">Unmatched entries stay in this browser.</p>` : nothing}`,
    cancel: any ? 'Cancel' : 'Close',
    action: any ? 'Import triage' : null, kind: 'primary',
  }, signal)
}
