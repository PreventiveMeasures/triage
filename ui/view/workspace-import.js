import {
  applyWorkspaceImport,
  classifyGzipExport,
  parseWorkspaceBundleBytes,
  parseWorkspaceJson,
  readBundleBytes,
  state,
} from '#client/index.js'
import { render } from './render.js'
import { openWorkspaceUnlockBundleDialog } from './lazy-dialogs.js'
// Up front, not in the dialogs' bundle (lazy-dialogs.js says why).
import { resolveTriageConflicts } from './dialogs/triage-conflict-dialog.js'

// A dropped `.gz` / `.enc` export, around the import pipeline (client/):
//   { kind: 'workspace', workspace }  a bundle, merged in (unlocked first)
//   { kind: 'reports', reports }      a raw reports export, for the caller to import
//   null                              the unlock prompt was closed
export async function importWorkspaceFromGzip(file) {
  const bytes = await readBundleBytes(file)
  const found = await classifyGzipExport(bytes)
  if (found.kind === 'reports') return { kind: 'reports', reports: found.reports }
  let data
  if (found.kind === 'encrypted') {
    data = await openWorkspaceUnlockBundleDialog({
      tryPassword: (password) => parseWorkspaceBundleBytes(bytes, password),
    })
    if (!data) return null
  } else {
    // Decompressed by the classifier; validation and its errors are still parseWorkspaceJson's.
    data = parseWorkspaceJson(found.text)
  }

  const ws = await applyWorkspaceImport(data, {
    conflictResolver: async (conflicts, lookup) => {
      try {
        return await resolveTriageConflicts(conflicts, lookup, {
          title: 'Triage conflicts on import',
          intro: 'disagree with your local triage on',
          trailingNote: 'Reports and non-conflicting triage were already merged; pick which side to keep for these disagreements.',
          importedSideLabel: 'Apply imported',
        })
      } catch {
        // A stacked modal: the user can't pick, so the local side is kept.
        const n = conflicts.length
        alert(`Imported ${file.name}. Kept your local triage on ${n} conflicting entr${n === 1 ? 'y' : 'ies'} because another dialog is open — re-drop the file to pick again.`)
        return null
      }
    },
  })
  // Mutations outside a render don't repaint by themselves.
  if (state.currentFile || state.currentWorkspace) render()
  return { kind: 'workspace', workspace: ws }
}
