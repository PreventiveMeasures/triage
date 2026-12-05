// Workspaces: named scopes, each with a fresh 32-byte private key (base64)
// and an id derived from it. Persisted under `deepview.workspaces` as
// `{ version: 1, workspaces: [...] }`; legacy blobs are a bare array.
import { deriveWorkspaceIdFromPrivateKey } from './workspace-id.js'
import * as secureStorage from './secure-storage.js'
import {
  fireBundleMembershipChanged,
  fireReportMembershipChanged,
  fireWorkspaceCreated,
  fireWorkspaceDeleted,
  fireWorkspacePrivateKeyChanged,
  onBundleMembershipChanged,
  onReportMembershipChanged,
  onWorkspaceCreated,
  onWorkspaceDeleted,
  onWorkspacePrivateKeyChanged,
} from './workspace-listeners.js'

export {
  onBundleMembershipChanged,
  onReportMembershipChanged,
  onWorkspaceCreated,
  onWorkspaceDeleted,
  onWorkspacePrivateKeyChanged,
}

const STORAGE_KEY = 'deepview.workspaces'
const WORKSPACES_VERSION = 1

function readRaw() {
  try {
    const raw = secureStorage.getItem(STORAGE_KEY)
    if (!raw) return []
    const parsed = JSON.parse(raw)
    // Any version is read as v1, and the next write downgrades it to v1.
    if (Array.isArray(parsed?.workspaces)) return parsed.workspaces
    return Array.isArray(parsed) ? parsed : []
  } catch {
    return []
  }
}

// Quota / storage errors propagate to the caller.
async function writeRaw(list) {
  await secureStorage.setItem(STORAGE_KEY, JSON.stringify({
    version: WORKSPACES_VERSION,
    workspaces: list,
  }))
}

// Read-modify-write the blob under a same-origin Web Lock so concurrent tabs
// can't clobber each other. A mutator returning `false` skips the write.
const WORKSPACE_LOCK = STORAGE_KEY
function mutateWorkspaces(mutator) {
  return navigator.locks.request(WORKSPACE_LOCK, async () => {
    // The cache can still hold the pre-sibling-write value (the storage
    // event is a later task), so hydrate first. Relies on STORAGE_KEY being
    // written only via `writeRaw` under this lock, so hydrate never skips it.
    await secureStorage.hydrate()
    const list = readRaw()
    const result = await mutator(list)
    if (result === false) return undefined
    await writeRaw(list)
    return result
  })
}

// Shallow clone of the diffed fields, so callers' arrays can't mutate it.
function snapshotForCache(w) {
  return {
    id: w.id,
    privateKey: w.privateKey,
    reports: Array.isArray(w.reports) ? [...w.reports] : [],
    bundles: Array.isArray(w.bundles) ? [...w.bundles] : [],
  }
}

// The per-id state listeners have observed; the propagate handler fires for
// differences from it. INVARIANT: each mutation marks only what IT changed,
// never the whole blob, or a sibling tab's concurrent change read inside the
// lock would count as observed and its listener fire would be dropped.
// Boot calls `syncObservedAfterHydrate()` once the cache is populated.
let lastSeen = readRaw().map(snapshotForCache)

export function syncObservedAfterHydrate() {
  lastSeen = readRaw().map(snapshotForCache)
}

function markObservedFor(workspace) {
  lastSeen = lastSeen.filter((w) => w.id !== workspace.id)
  lastSeen.push(snapshotForCache(workspace))
}
// Pin only `field` (`reports` or `bundles`): a full snapshot would absorb a
// sibling tab's concurrent change to the other fields.
function markObservedFieldFor(workspace, field) {
  const existing = lastSeen.find((w) => w.id === workspace.id)
  if (existing) existing[field] = Array.isArray(workspace[field]) ? [...workspace[field]] : []
  else lastSeen.push(snapshotForCache(workspace))
}
function markObservedDeleted(id) {
  lastSeen = lastSeen.filter((w) => w.id !== id)
}

export function listWorkspaces() {
  const list = readRaw()
  // Older blobs predate `reports` / `bundles`.
  for (const w of list) {
    if (!Array.isArray(w.reports)) w.reports = []
    if (!Array.isArray(w.bundles)) w.bundles = []
  }
  return list
}

// Keeps one pasted name from blowing the localStorage quota.
const MAX_WORKSPACE_NAME_LEN = 200

// Strip control chars (NUL separates `state.ignoredIds` keys) and cap the
// length; null when nothing remains. Name-collision checks compare this form.
export function sanitizeWorkspaceName(raw) {
  const trimmed = (raw ?? '').trim()
  if (!trimmed) return null
  // eslint-disable-next-line no-control-regex
  const cleaned = trimmed.replaceAll(/[\u0000-\u001F\u007F]/gu, "").slice(0, MAX_WORKSPACE_NAME_LEN)
  return cleaned || null
}

export async function createWorkspace(name) {
  const cleaned = sanitizeWorkspaceName(name)
  if (!cleaned) return null
  const privateKey = crypto.getRandomValues(new Uint8Array(32)).toBase64()
  const workspace = {
    id: await deriveWorkspaceIdFromPrivateKey(privateKey),
    name: cleaned,
    privateKey,
    reports: [],
    bundles: [],
    createdAt: Date.now(),
  }
  // The id is already present if the user attached their own share link.
  const result = await mutateWorkspaces((list) => {
    if (list.some((w) => w.id === workspace.id)) return false
    list.push(workspace)
    return workspace
  })
  if (!result) return null
  // No create listener fires for a local create; its UI caller handles it.
  markObservedFor(workspace)
  return workspace
}

export async function deleteWorkspace(id) {
  const removed = await mutateWorkspaces((list) => {
    const idx = list.findIndex((w) => w.id === id)
    if (idx < 0) return false
    list.splice(idx, 1)
    return true
  })
  if (!removed) return
  fireWorkspaceDeleted(id)
  markObservedDeleted(id)
}

// Empty / whitespace-only names are rejected (returns false) so the
// sidebar caller can revert the inline edit.
export async function renameWorkspace(id, name) {
  const cleaned = sanitizeWorkspaceName(name)
  if (!cleaned) return false
  const renamed = await mutateWorkspaces((list) => {
    const ws = list.find((w) => w.id === id)
    if (!ws || ws.name === cleaned) return false
    ws.name = cleaned
    return ws
  })
  // `name` isn't diffed, so lastSeen is left alone.
  return Boolean(renamed)
}

// Insert or replace a workspace by id, firing the create, private-key and
// membership listeners for what changed (membership compares as sets).
// `preserveBundles` keeps the persisted `bundles`, read inside the lock so a
// sibling tab's concurrent detach isn't undone.
export async function upsertWorkspace(workspace) {
  const result = await mutateWorkspaces((list) => {
    const idx = list.findIndex((w) => w.id === workspace.id)
    const previous = idx >= 0 ? list[idx] : null
    const cleanedName = sanitizeWorkspaceName(workspace.name)
      ?? previous?.name
      ?? 'Workspace'
    const resolvedBundles = workspace.preserveBundles
      ? (Array.isArray(previous?.bundles) ? previous.bundles : [])
      : (Array.isArray(workspace.bundles) ? workspace.bundles : [])
    const next = {
      id: workspace.id,
      name: cleanedName,
      privateKey: workspace.privateKey,
      reports: Array.isArray(workspace.reports) ? [...new Set(workspace.reports)] : [],
      bundles: [...new Set(resolvedBundles)],
      createdAt: workspace.createdAt ?? Date.now(),
    }
    if (idx >= 0) list[idx] = next
    else list.push(next)
    return { previous, next }
  })
  const { next } = result
  // Compare against what listeners observed, not the in-blob `previous`,
  // which may already hold a sibling tab's change not yet surfaced here.
  const observed = lastSeen.find((w) => w.id === next.id)
  if (observed) {
    if (observed.privateKey !== next.privateKey) fireWorkspacePrivateKeyChanged(next.id)
    if (!filesSetEqual(observed.reports, next.reports)) fireReportMembershipChanged(next.id)
    if (!filesSetEqual(observed.bundles, next.bundles)) fireBundleMembershipChanged(next.id)
  } else {
    fireWorkspaceCreated(next.id)
  }
  markObservedFor(next)
  return next
}

// Attach a workspace from a share link. The id / name uniqueness checks run
// in the same lock as the insert so a sibling tab can't race them. A name
// that sanitizes to nothing is a 'name-collision' with `existing: null`.
export async function attachSharedWorkspace({ id, name, privateKey, createdAt }) {
  let outcome = null
  await mutateWorkspaces((list) => {
    const sanitisedName = sanitizeWorkspaceName(name)
    if (!sanitisedName) {
      outcome = { status: 'name-collision', existing: null }
      return false
    }
    const existingById = list.find((w) => w.id === id)
    if (existingById) {
      outcome = { status: 'already-attached', workspace: existingById }
      return false
    }
    const existingByName = list.find((w) => sanitizeWorkspaceName(w.name) === sanitisedName)
    if (existingByName) {
      outcome = { status: 'name-collision', existing: existingByName }
      return false
    }
    const workspace = {
      id,
      name: sanitisedName,
      privateKey,
      reports: [],
      bundles: [],
      createdAt: createdAt ?? Date.now(),
    }
    list.push(workspace)
    outcome = { status: 'attached', workspace }
    return undefined
  })
  if (outcome?.status === 'attached') {
    fireWorkspaceCreated(outcome.workspace.id)
    markObservedFor(outcome.workspace)
  }
  return outcome
}

// Compares deduped sets: imported lists may contain duplicates.
function filesSetEqual(a, b) {
  const setA = new Set(a)
  const setB = new Set(b)
  if (setA.size !== setB.size) return false
  for (const x of setA) if (!setB.has(x)) return false
  return true
}

// Moves `identifier` into `workspaceId` (null detaches it), firing for each
// workspace whose `field` changed. `additive` keeps it in other workspaces;
// `from` detaches it from that one workspace only.
async function setWorkspaceMembership({ identifier, workspaceId, field, fire, additive = false, from = undefined }) {
  const result = await mutateWorkspaces((list) => {
    const currentOwnerId = list.find(
      (w) => Array.isArray(w[field]) && w[field].includes(identifier),
    )?.id ?? null
    // No-ops skip the write, which would ripple a storage event to every tab.
    if (currentOwnerId === (workspaceId ?? null)) return false
    // An unknown target must bail before the detach loop orphans the item.
    let target = null
    if (workspaceId != null) {
      target = list.find((w) => w.id === workspaceId) ?? null
      if (!target) return false
    }
    const aff = new Set()
    if (!additive) {
      for (const w of list) {
        if (from !== undefined && w.id !== from) continue
        if (!Array.isArray(w[field])) w[field] = []
        if (w[field].includes(identifier)) {
          w[field] = w[field].filter((x) => x !== identifier)
          aff.add(w.id)
        }
      }
    }
    if (target) {
      if (!Array.isArray(target[field])) target[field] = []
      if (!target[field].includes(identifier)) {
        target[field].push(identifier)
        aff.add(target.id)
      }
    }
    // Additive no-op when the identifier was already in the target too.
    if (aff.size === 0) return false
    return [...aff].map((id) => list.find((w) => w.id === id))
  })
  if (!result) return
  for (const ws of result) {
    fire(ws.id)
    markObservedFieldFor(ws, field)
  }
}

function membershipApi(field, fire) {
  return {
    move: (identifier, workspaceId) => setWorkspaceMembership({ identifier, workspaceId, field, fire }),
    add: (identifier, workspaceId) => setWorkspaceMembership({ identifier, workspaceId, field, fire, additive: true }),
    remove: (identifier, workspaceId) => setWorkspaceMembership({ identifier, field, fire, from: workspaceId }),
  }
}
const reportMembership = membershipApi('reports', fireReportMembershipChanged)
const bundleMembership = membershipApi('bundles', fireBundleMembershipChanged)

// Move: a single owner afterwards (null detaches from all).
export const setReportWorkspace = reportMembership.move
// Add without detaching from other workspaces that list it.
export const addReportToWorkspace = reportMembership.add
// Remove from `workspaceId` only, leaving other workspaces' claims alone.
export const removeReportFromWorkspace = reportMembership.remove
export const setBundleWorkspace = bundleMembership.move
export const addBundleToWorkspace = bundleMembership.add
export const removeBundleFromWorkspace = bundleMembership.remove

// Re-fires local listeners for sibling-tab changes by diffing against
// `lastSeen`. Exported so tests can drive it without storage events.
export function propagateWorkspaceChangesFromStorage() {
  const next = readRaw().map(snapshotForCache)
  const prevById = new Map(lastSeen.map((w) => [w.id, w]))
  const nextById = new Map(next.map((w) => [w.id, w]))
  for (const id of prevById.keys()) {
    if (!nextById.has(id)) fireWorkspaceDeleted(id)
  }
  for (const [id, w] of nextById) {
    const p = prevById.get(id)
    if (!p) {
      fireWorkspaceCreated(id)
      continue
    }
    if (p.privateKey !== w.privateKey) fireWorkspacePrivateKeyChanged(id)
    if (!filesSetEqual(p.reports, w.reports)) fireReportMembershipChanged(id)
    if (!filesSetEqual(p.bundles, w.bundles)) fireBundleMembershipChanged(id)
  }
  lastSeen = next
}

// After-hydrate rather than the raw `storage` event, which fires before
// secure-storage has decrypted the sibling's write into the cache.
secureStorage.onAfterHydrate(() => {
  propagateWorkspaceChangesFromStorage()
})
