import { isWipingInThisTab, onVaultStateChange } from '#client/index.js'

// Repaint on each vault-state change but a wipe's in this tab: it fires before
// the wipe removes the OPFS dirs (the page then reloads), so a repaint would race
// the removal (`listFiles` on a removed dir handle, or recreating the dir).
export function repaintOnVaultChange(repaint) {
  return onVaultStateChange(() => {
    if (!isWipingInThisTab()) repaint()
  })
}
