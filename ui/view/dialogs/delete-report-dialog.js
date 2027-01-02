// Fronts the sidebar's "Delete current", even with no triage attached. No
// delete-locally-only choice: a peer's Replace would download the bytes back,
// and the remote row would stay listed anyway.
import { html, nothing } from 'lit'
import { defineDialog } from './app-dialog.js'
import { TriageFateDialog, remoteNote } from './confirmation-dialog.js'

class DeleteReportDialog extends TriageFateDialog {
  confirmationResult(confirmed) { return { confirmed, triage: this.triageFate } }

  render() {
    return this.prompt({
      title: `Delete ${this.kindLabel}`, action: 'Delete',
      body: html`Delete <strong>"${this.name}"</strong>?`,
      notes: html`${this.inRemote ? remoteNote('report', { kept: this.remoteKept }) : nothing}
        ${this.triageChoice('drd-triage', `this ${this.kindLabel}`, 'this report')}`,
    })
  }
}

// Resolves `{ confirmed, triage }`, `triage` 'keep' or 'wipe'. `inRemote`: the
// workspace's objstore holds a copy, which goes too unless `remoteKept`;
// `kindLabel` names what isn't a report (a links file, which carries no findings).
export const openDeleteReportDialog = defineDialog('delete-report-dialog', DeleteReportDialog)
