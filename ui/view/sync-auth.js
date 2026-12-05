// The operator password prompt, as triage-sync's AuthenticationResolver: asked
// when the relay's first-action gate fires with no cached password. The string
// is sent as `authenticate { password }`; null cancels, leaving the save pending.
import { setAuthenticationResolver } from './client-sync.js'
// Up front, not in the dialogs' bundle (lazy-dialogs.js says why).
import { openSyncAuthDialog } from './dialogs/sync-auth-dialog.js'

export function installSyncAuthResolver() {
  setAuthenticationResolver(async ({ retry }) => {
    try {
      return await openSyncAuthDialog({ retry })
    } catch (err) {
      // Another modal is open. The resolver must never throw, which would
      // abort triage-sync's `runAuthFlow`.
      console.warn('Sync auth dialog failed to open:', err)
      return null
    }
  })
}
