// Openers for the dialogs bundle (ui/dialogs.js), loaded on first use. A click
// can just retry a dialog that failed to load; those the app opens mid-flow
// (proxy auth, triage conflict, passkey unlock, sync password) are imported directly.
import { lazyEntry, proxied } from './lazy-entry.js'

const dialogs = lazyEntry('./dialogs.js')
export const {
  openAdvisoryDetailsDialog, openCommentDialog, openDeleteBundleDialog, openDeleteReportDialog, openDetachBundleDialog, openDetachReportDialog,
  openDiscardReviewDialog, openDownloadBundleDialog, openExportConfirmDialog, openExportViewDialog, openFindingHistoryDialog,
  openFindingSourceDialog, openFixLinkDialog, openImportConflictDialog, openLeaveWorkspaceDialog, openLocalContentImportDialog,
  openLocalTriageImportDialog, openManagedCommentsDialog, openManagedIssueDialog, openManagedShareDialog, openNewWorkspaceDialog,
  openNpmCompareAdvisoriesDialog, openObjstoreRecoveryDialog, openOriginMigrationDialog, openPasskeySetupDialog, openPersistenceDegradedDialog,
  openReportCompareDialog, openRepositoryItemDialog, openRevalidationConflictsDialog, openStoragePersistDialog, openSyncDownloadDialog,
  openSyncSuggestDialog, openSyncUploadDialog, openTriageComparisonDialog, openTriageExportDialog, openWhyDialog, openWorkspaceExportDialog,
  openWorkspaceShareLinkDialog, openWorkspaceUnlockBundleDialog, openWorkspaceUnlockLinkDialog,
} = proxied(async (name, args) => (await dialogs.load())[name](...args))
