// Fronts the sidebar's "Delete current", even with no triage attached. No
// delete-locally-only choice: a peer's Replace would download the bytes back,
// and the remote row would stay listed anyway.
import { html, nothing } from 'lit'
import { openAppDialog } from './app-dialog.js'
import { ConfirmationDialog, orphanedTriage, remoteNote } from './confirmation-dialog.js'

class DeleteReportDialog extends ConfirmationDialog {
  static properties = { _triage: { state: true } }

  constructor() {
    super()
    // A re-import of the report resurfaces kept triage.
    this._triage = 'keep'
  }

  confirmationResult(confirmed) {
    return { confirmed, triage: this.orphanedTriage > 0 ? this._triage : 'keep' }
  }

  _onTriageChange = (e) => { this._triage = e.target.value }

  render() {
    return this.prompt({
      title: `Delete ${this.kindLabel}`, action: 'Delete',
      body: html`Delete <strong>"${this.reportName}"</strong>?`,
      notes: html`${this.inRemote ? remoteNote('report') : nothing}
        ${orphanedTriage({
          name: 'drd-triage', orphaned: this.orphanedTriage, shared: this.sharedTriage,
          current: this._triage, change: this._onTriageChange, subject: `this ${this.kindLabel}`, sharedSubject: 'this report',
        })}`,
    })
  }
}

customElements.define('delete-report-dialog', DeleteReportDialog)

// Resolves `{ confirmed, triage }`, `triage` 'keep' or 'wipe'. `inRemote`: the
// workspace's objstore holds a copy; `kindLabel` names what isn't a report (a
// links file, which carries no findings).
export function openDeleteReportDialog({ name, kindLabel, triageImpact, inRemote } = {}) {
  return openAppDialog('delete-report-dialog', {
    reportName: name ?? '',
    kindLabel: kindLabel || 'report',
    orphanedTriage: triageImpact?.orphanedCount ?? 0,
    sharedTriage: triageImpact?.sharedCount ?? 0,
    inRemote: Boolean(inRemote),
  })
}
