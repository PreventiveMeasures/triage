// Fronts the sidebar's "Delete current", even with no triage attached. No
// delete-locally-only choice: a peer's Replace would download the bytes back,
// and the remote row would stay listed anyway.
import { html, nothing } from 'lit'
import { defineDialog } from './app-dialog.js'
import { ConfirmationDialog, orphanedTriage, remoteNote } from './confirmation-dialog.js'

class DeleteReportDialog extends ConfirmationDialog {
  static properties = { _triage: { state: true } }

  constructor() {
    super()
    // A re-import of the report resurfaces kept triage.
    this._triage = 'keep'
  }

  confirmationResult(confirmed) {
    return { confirmed, triage: this.triageImpact?.orphanedCount > 0 ? this._triage : 'keep' }
  }

  _onTriageChange = (e) => { this._triage = e.target.value }

  render() {
    return this.prompt({
      title: `Delete ${this.kindLabel}`, action: 'Delete',
      body: html`Delete <strong>"${this.name}"</strong>?`,
      notes: html`${this.inRemote ? remoteNote('report') : nothing}
        ${orphanedTriage({
          name: 'drd-triage', orphaned: this.triageImpact.orphanedCount, shared: this.triageImpact.sharedCount,
          current: this._triage, change: this._onTriageChange, subject: `this ${this.kindLabel}`, sharedSubject: 'this report',
        })}`,
    })
  }
}

// Resolves `{ confirmed, triage }`, `triage` 'keep' or 'wipe'. `inRemote`: the
// workspace's objstore holds a copy; `kindLabel` names what isn't a report (a
// links file, which carries no findings).
export const openDeleteReportDialog = defineDialog('delete-report-dialog', DeleteReportDialog)
