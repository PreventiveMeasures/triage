// Workspace pub/sub, fired by the mutations in `workspaces.js` and by
// `propagateWorkspaceChangesFromStorage` for sibling-tab changes. A throwing
// subscriber is logged so it can't strand the rest.

function makeListenerRegistry(label) {
  const listeners = new Set()
  function on(cb) {
    listeners.add(cb)
    return () => listeners.delete(cb)
  }
  function fire(arg) {
    for (const cb of listeners) {
      try { cb(arg) } catch (err) { console.warn(`workspace ${label} listener failed:`, err) }
    }
  }
  return { on, fire }
}

const createReg = makeListenerRegistry('create')
const deleteReg = makeListenerRegistry('delete')
const privateKeyReg = makeListenerRegistry('privateKey')
const reportMembershipReg = makeListenerRegistry('report-membership')
const bundleMembershipReg = makeListenerRegistry('bundle-membership')

export const onWorkspaceCreated = createReg.on
export const onWorkspaceDeleted = deleteReg.on
export const onWorkspacePrivateKeyChanged = privateKeyReg.on
export const onReportMembershipChanged = reportMembershipReg.on
export const onBundleMembershipChanged = bundleMembershipReg.on

export const fireWorkspaceCreated = createReg.fire
export const fireWorkspaceDeleted = deleteReg.fire
export const fireWorkspacePrivateKeyChanged = privateKeyReg.fire
export const fireReportMembershipChanged = reportMembershipReg.fire
export const fireBundleMembershipChanged = bundleMembershipReg.fire
