// Hand-written types for `workspaces.js`.

export interface Workspace {
  id: string
  name: string
  privateKey: string
  reports: string[]
  bundles: string[]
  createdAt: number
}

export type WorkspaceListener = (workspaceId: string) => void

export function listWorkspaces(): Workspace[]
export function workspaceById(id: string | null): Workspace | undefined
export function createWorkspace(name: string): Promise<Workspace | null>
export function onWorkspaceCreated(cb: WorkspaceListener): () => void
export function onWorkspaceDeleted(cb: WorkspaceListener): () => void
export function onWorkspacePrivateKeyChanged(cb: WorkspaceListener): () => void
export function onReportMembershipChanged(cb: WorkspaceListener): () => void
export function onBundleMembershipChanged(cb: WorkspaceListener): () => void
export function deleteWorkspace(id: string): Promise<void>
export function renameWorkspace(id: string, name: string): Promise<boolean>
export function upsertWorkspace(workspace: {
  id: string
  name: string
  privateKey: string
  reports?: string[]
  bundles?: string[]
  /** Ignore `bundles` and keep the persisted ones ([] on first insert). */
  preserveBundles?: boolean
  createdAt?: number
}): Promise<Workspace>
export function setReportWorkspace(
  filename: string,
  workspaceId: string | null,
): Promise<void>
export function addReportToWorkspace(
  filename: string,
  workspaceId: string,
): Promise<void>
export function removeReportFromWorkspace(
  filename: string,
  workspaceId: string,
): Promise<void>
export function setBundleWorkspace(
  integrity: string,
  workspaceId: string | null,
): Promise<void>
export function addBundleToWorkspace(
  integrity: string,
  workspaceId: string,
): Promise<void>
export function removeBundleFromWorkspace(
  integrity: string,
  workspaceId: string,
): Promise<void>

export type AttachSharedResult =
  | { status: 'attached'; workspace: Workspace }
  | { status: 'already-attached'; workspace: Workspace }
  | { status: 'name-collision'; existing: Workspace | null }

export function attachSharedWorkspace(workspace: {
  id: string
  name: string
  privateKey: string
  createdAt?: number
}): Promise<AttachSharedResult>

export function sanitizeWorkspaceName(raw: string | null | undefined): string | null

export function propagateWorkspaceChangesFromStorage(): void
