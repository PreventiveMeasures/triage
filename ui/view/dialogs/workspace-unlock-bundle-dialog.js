// The password of an encrypted bundle dropped in. Each attempt calls
// `tryPassword`; a throw keeps the dialog open.
import { defineDialog, rejectStacked } from './app-dialog.js'
import { PasswordDialog } from './workspace-dialog.js'

class WorkspaceUnlockBundleDialog extends PasswordDialog {
  // `tryPassword` holds the file bytes.
  static secrets = { _password: '', tryPassword: null }

  unlock(password) { return this.tryPassword(password) }
  unlocked(result) { this._finish(result) }

  render() {
    return this.frame('Unlock encrypted workspace',
      this.passwordStage('This workspace bundle is password-protected. Enter the password the sender shared with you separately to decrypt and import it.', 'dv-bundle-unlock'))
  }
}

// Resolves what `tryPassword(password)` returned (the decrypted workspace), or
// null on cancel; the password never leaves. Rejects when another modal is
// open, so `addFiles` can say which file it was.
export const openWorkspaceUnlockBundleDialog = defineDialog('workspace-unlock-bundle-dialog', WorkspaceUnlockBundleDialog, { exclusive: true, conflict: rejectStacked })
