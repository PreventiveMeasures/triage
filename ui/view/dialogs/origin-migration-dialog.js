// Says that this build has moved to `target`, with how to take local data along,
// and offers to go there or keep editing here (view/origin-check.js).
import { html, unsafeCSS } from 'lit'
import { openAppDialog } from './app-dialog.js'
import { ConfirmationDialog } from './confirmation-dialog.js'
import originMigrationCSS from './dialog-origin-migration.css'

class OriginMigrationDialog extends ConfirmationDialog {
  static styles = [...ConfirmationDialog.styles, unsafeCSS(originMigrationCSS)]

  render() {
    // A new-tab link, so the new page opens without losing current edits.
    const target = () => html`<a class="om-link" href=${this.target} target="_blank" rel="noopener noreferrer">${this.target}</a>`
    return this.prompt({
      title: 'This deepview build has moved',
      body: html`<code>${location.host}${location.pathname}</code> has moved to ${target()}.`,
      notes: html`
        <p class="lwd-body">
          Workspaces and reports don't migrate automatically — they live in this origin's
          browser storage (OPFS where available, localStorage as a fallback) and have to
          be re-imported on ${target()}.
        </p>
        ${this.supportsSync
          ? html`
            <p class="lwd-body">
              For each workspace, use the <strong>Export workspace</strong> button in the
              sidebar to download a <code>.gz</code> bundle (workspace + its reports + its
              triage), then drop that file on ${target()}. Workspaces that had sync
              configured will pick their triage state back up from the sync server once
              you re-import them with the same key.
            </p>
            <p class="lwd-body">
              For triage attached to loose reports (or as a top-up after re-importing
              workspaces), call <code>DeepView.export()</code> in the browser console —
              that downloads just the triage entries plus saved repo URLs, no reports
              or workspaces.
            </p>
          `
          : html`
            <p class="lwd-body">
              This build has no sync layer. For each workspace, use the
              <strong>Export workspace</strong> button in the sidebar to download a
              <code>.gz</code> bundle (workspace + its reports + its triage), then drop
              that file on ${target()}.
            </p>
            <p class="lwd-body">
              For triage attached to loose reports, call <code>DeepView.export()</code>
              in the browser console — that downloads just the triage entries plus saved
              repo URLs, no reports or workspaces. Reports themselves need to be
              re-dropped from their original JSON on the new origin.
            </p>
          `}`,
      cancel: `Keep editing on ${location.host}`,
      action: 'Switch to triage.space', kind: 'primary',
    })
  }
}

customElements.define('origin-migration-dialog', OriginMigrationDialog)

// Resolves `{ confirmed }`: to go to `target`. `supportsSync` tailors the text.
export function openOriginMigrationDialog({ target, supportsSync }) {
  return openAppDialog('origin-migration-dialog', { target, supportsSync })
}
