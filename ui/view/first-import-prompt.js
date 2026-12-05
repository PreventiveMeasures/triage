import { isEncryptionEnabled, isPasskeyEnvironmentSupported } from '#client/index.js'
import { openPasskeySetupDialog } from './lazy-dialogs.js'

const PROMPTED_KEY = 'deepview.passkey.firstImportPrompted'

function alreadyPrompted() {
  try { return localStorage.getItem(PROMPTED_KEY) === '1' } catch { return false }
}
function markPrompted() {
  try { localStorage.setItem(PROMPTED_KEY, '1') } catch {}
}

// Awaited before the first action creating local data, so a chosen
// encryption covers it. The flag is set only on a settled answer, so a setup
// cancelled after accepting (or a failed ceremony) asks again.
export async function maybePromptFirstUse() {
  if (isEncryptionEnabled() || !isPasskeyEnvironmentSupported() || alreadyPrompted()) return
  const accept = confirm(
    'Encrypt your DeepView data with a passkey?\n\n'
    + 'Your triage notes, workspaces, and report files are stored on this device. '
    + 'Encryption locks them under a passkey (TouchID, Windows Hello, security key) '
    + 'so scripts running here can\'t read them without the passkey.\n\n'
    + 'You can change this anytime from the lock icon in the sidebar header.',
  )
  if (!accept) {
    markPrompted()
    return
  }
  await openPasskeySetupDialog()
  if (isEncryptionEnabled()) markPrompted()
}
