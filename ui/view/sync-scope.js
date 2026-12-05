// Which workspace the sync surfaces are about, and which of its files they can
// upload: membership ∩ this device. Not `state.reports`, as a links file never
// loads; and not a member without bytes here, whose upload would fail.
import { listWorkspaces, state } from '#client/index.js'

// The members this device has, in membership order: `stored` the OPFS listing,
// and `loaded` the loaded reports, so a paint beating the first listing has them.
export function syncableMembers(members, stored, loaded) {
  const here = new Set(stored)
  for (const name of loaded) here.add(name)
  return members.filter((name) => here.has(name))
}

// The workspace and files the badge applies to: `mode` 'single' for a member
// opened on its own, 'workspace' for the merged view; null outside any workspace.
export function resolveWorkspaceContext() {
  if (state.currentWorkspace) {
    const ws = listWorkspaces().find((w) => w.id === state.currentWorkspace)
    const loaded = state.reports.map((r) => r.fileName).filter((n) => typeof n === 'string')
    return {
      mode: 'workspace',
      workspaceId: state.currentWorkspace,
      // Without a record for the id, the loaded reports are still what is open.
      fileNames: ws
        ? syncableMembers(ws.reports ?? [], state.storedFiles ?? [], loaded)
        : loaded,
    }
  }
  if (state.currentFile) {
    const ws = listWorkspaces().find((w) => Array.isArray(w.reports) && w.reports.includes(state.currentFile))
    if (!ws) return null
    return { mode: 'single', workspaceId: ws.id, fileNames: [state.currentFile] }
  }
  return null
}
