// Cross-instance bus receiver: maps a `BusMessage` from the Postgres
// LISTEN/NOTIFY channel into a local wire broadcast. Hint-only kinds (rev,
// objput) re-fetch the row from the shared DB; objdel is self-contained.
// Broadcasts have no `except`: the originator is on another instance, and
// its own instance already did the local fan-out.

import type { Handle as DbHandle } from './db.ts'
import { type Handle as ObjstoreHandle, getLive, objectMetaWire } from './objstore/store.ts'
import type { BusMessage } from './pubsub.ts'

export type BusReceiverDeps = {
  handle: DbHandle
  objstoreHandle: ObjstoreHandle
  // Pre-serialised payload so the hub stringifies once for N subscribers.
  broadcastLocalRaw: (tag: string, payload: string) => void
  debug: boolean
}

export function createBusReceiver(deps: BusReceiverDeps): (msg: BusMessage) => Promise<void> {
  const { handle, objstoreHandle, broadcastLocalRaw, debug } = deps
  return async (msg) => {
    if (msg.kind === 'rev') {
      const row = await handle.revisionById.get(msg.tag, msg.id)
      if (!row) {
        // Only possible under replication lag (e.g. a future read replica);
        // the client reconciles via chain re-pull on its next subscribe.
        if (debug) console.warn(`pubsub: revision ${msg.id.slice(0, 8)}… not found for ${msg.tag.slice(0, 12)}…`)
        return
      }
      broadcastLocalRaw(msg.tag, JSON.stringify({
        type: 'workspace-state',
        workspaceTag: msg.tag,
        // The DB stores `keyframe` as 0/1; the wire contract is strict `=== true`.
        revisions: [{ ...row, keyframe: row.keyframe === 1 }],
      }))
      return
    }
    if (msg.kind === 'objput') {
      const row = await getLive(objstoreHandle, msg.tag, msg.res)
      if (!row) {
        // A remote delete already landed; its objdel drives the broadcast.
        if (debug) console.warn(`pubsub: objput ${msg.res.slice(0, 8)}… missing for ${msg.tag.slice(0, 12)}…`)
        return
      }
      // The live row may be NEWER than the NOTIFY referred to, so a version
      // can be broadcast twice; client put handlers are idempotent on
      // (resourceTag, version).
      broadcastLocalRaw(msg.tag, JSON.stringify({
        type: 'objstore-put',
        workspaceTag: msg.tag,
        ...objectMetaWire(row),
      }))
      return
    }
    // 'objdel': the row is gone post-commit, so the bus payload IS the wire data.
    broadcastLocalRaw(msg.tag, JSON.stringify({
      type: 'objstore-deleted',
      workspaceTag: msg.tag,
      resourceTag: msg.res,
      version: msg.ver,
      ...(msg.incarnation === undefined ? {} : { incarnation: msg.incarnation }),
    }))
  }
}
