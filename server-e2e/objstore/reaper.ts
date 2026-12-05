// Orphan reaper / GC for the v1.objstore byte plane, backend-agnostic via
// `handle.blob.*`. Two passes, neither taking a lock:
//   1. Unreferenced live blobs: GC a content-addressed blob once NO live row
//      references its hash AND it's older than the grace window (one staging
//      TTL). The grace protects a commit between promote and CAS, whose blob
//      isn't referenced yet; a live-set re-read before each unlink catches a
//      CAS that landed mid-sweep.
//   2. Stale staging: drop rows older than the TTL via an atomic conditional
//      delete (a just-refreshed upload can't match), then unlink their blobs;
//      also unlink staging blobs that have no row.
// Multi-replica deploys run reapers concurrently; idempotent unlinks plus the
// above keep that safe.

import { type Handle, STAGING_TTL_MS_DEFAULT, isValidContentHash, isValidStagingId, isValidTag } from './store.ts'
import { debugId, debugTag } from '../util.ts'

// Unlink IFF the hash is well-formed (never touch foreign files), the blob is
// past the grace window, and — re-read right before the unlink — no live row
// references it. Keyed on the hash, not the resource: that's all the blob
// path carries, so no per-resource lock could cover it.
async function gcBlobIfUnreferenced(
  handle: Handle, tag: string, hash: string, modifiedMs: number, now: number, grace: number,
): Promise<boolean> {
  if (!isValidContentHash(hash)) return false
  if (now - modifiedMs < grace) return false
  const refs = await liveHashSet(handle, tag)
  if (refs.has(hash)) return false
  await handle.blob.unlinkLive(tag, hash)
  // Always logged (not behind `debug`): the only record that the GC removed
  // bytes. A burst across many workspaces is the signature of mass data loss.
  console.warn(`objstore-reaper: GC live blob ${debugTag(tag)}/${debugId(hash)} (unreferenced, age ${Math.round((now - modifiedMs) / 1000)}s ≥ grace ${Math.round(grace / 1000)}s)`)
  return true
}

async function liveHashSet(handle: Handle, tag: string): Promise<Set<string>> {
  const rows = await handle.selectLive.all(tag)
  return new Set(rows.map((r) => r.content_hash))
}

// Returns the number of blobs GC'd for this tag.
async function reapUnreferencedForTag(handle: Handle, tag: string, now: number, grace: number): Promise<number> {
  if (!isValidTag(tag)) return 0
  const blobs = await handle.blob.listLiveBlobs(tag)
  if (blobs.length === 0) return 0
  const referenced = await liveHashSet(handle, tag)
  let gc = 0
  for (const { hash, modifiedMs } of blobs) {
    // Only unreferenced blobs need the grace + re-read path.
    if (referenced.has(hash)) continue
    if (await gcBlobIfUnreferenced(handle, tag, hash, modifiedMs, now, grace)) gc++
  }
  return gc
}

// Every row field that reaches a backend call is re-validated, so a tampered
// row can't steer the reaper onto unintended keys.
async function reapStaleStagingRows(handle: Handle, now: number, stagingTtlMs: number): Promise<void> {
  const staleBefore = now - stagingTtlMs
  const staging = await handle.listAllStaging.all(staleBefore)
  for (const s of staging) {
    if (!isValidTag(s.workspace_tag) || !isValidTag(s.resource_tag) || !isValidStagingId(s.staging_id)) {
      // Truncated: the full workspace_tag is a public key.
      console.warn(`reaper: skipping malformed staging row tag=${String(s.workspace_tag).slice(0, 12)}… res=${String(s.resource_tag).slice(0, 8)}… sid=${String(s.staging_id).slice(0, 8)}…`)
      continue
    }
    // Atomic CAS on the same `staleBefore`: an upload that just finished
    // bumped `begun_at` via `refreshStagingBegunAt`, so its row isn't deleted
    // and we skip the unlink, leaving it for that PUT's commit.
    const deleted = await handle.deleteStagingIfStale.get(s.workspace_tag, s.resource_tag, s.staging_id, staleBefore)
    if (!deleted) continue
    // Row first, then bytes: a crash in between leaves an orphan blob that
    // the orphan-staging pass cleans later.
    await handle.blob.unlinkStaging(s.workspace_tag, s.staging_id)
  }
}

// Staging blobs whose row is gone (a crash between row drop and unlink, or a
// failed unlink). The row lookup is per blob rather than a snapshot so a
// concurrent beginPut's fresh row is seen; a same-sid collision between the
// SELECT and the unlink is ~1/2^128. Lookup ignores resource_tag, so even a
// row with a malformed resource_tag still pins its blob.
async function reapOrphanedStagingFiles(handle: Handle, tag: string): Promise<void> {
  if (!isValidTag(tag)) return
  for (const stagingId of await handle.blob.listStagingIds(tag)) {
    if (!isValidStagingId(stagingId)) continue
    if (await handle.selectStagingByWsSid.get(tag, stagingId)) continue
    await handle.blob.unlinkStaging(tag, stagingId)
  }
}

export async function reapOrphans(handle: Handle, stagingTtlMs: number = STAGING_TTL_MS_DEFAULT): Promise<void> {
  const now = Date.now()
  const grace = stagingTtlMs
  let liveGc = 0
  const liveTags = (await handle.listLiveTags.all()).map((r) => r.workspace_tag)
  for (const tag of liveTags) liveGc += await reapUnreferencedForTag(handle, tag, now, grace)
  // Whole-workspace deletes leave residue the live table no longer lists;
  // their referenced set is empty, but grace + re-read still protect a
  // racing first commit on such a tag.
  const topLevel = await handle.blob.listWorkspaceTags()
  const liveSet = new Set(liveTags)
  for (const tag of topLevel) {
    if (liveSet.has(tag) || !isValidTag(tag)) continue
    liveGc += await reapUnreferencedForTag(handle, tag, now, grace)
  }
  // Always logged: a large count over a short window is the mass-loss signature.
  if (liveGc > 0) {
    console.warn(`objstore-reaper: swept ${liveTags.length} live + ${topLevel.length} store tag(s); GC'd ${liveGc} live blob(s)`)
  }
  await reapStaleStagingRows(handle, now, stagingTtlMs)
  for (const tag of topLevel) {
    await reapOrphanedStagingFiles(handle, tag)
  }
}
